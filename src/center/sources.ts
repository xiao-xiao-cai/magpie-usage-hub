import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readPrivateOrigin } from '../options.ts'
import { readStateJson, writeStateJson } from '../state/store.ts'
import { readDigest, readRevision, readSourceId, readTimestamp, type ReportingIssue } from '../sync/protocol.ts'
import { failure, isRecord, jsonReply, readJsonBody } from './http.ts'
import { CenterFailure, createCenterLedger, openCenterLedger, readSourceName as readName, type CenterLedger, type Registration } from './ledger.ts'
import { removeSqliteRebuildTemps } from '../state/preview-rebuild.ts'

const stateFile = 'center-state.json'
const createWindowMs = 2 * 60_000
const invitationWindowMs = 10 * 60_000
const pendingLimit = 250

type State = { id: string; revision: string; initialized: boolean; registrations: Registration[] }
type Confirmation = { revision: string; target: string; expires: number; completed?: boolean }
type Invitation = { nonce: string; expires: number }

function readState(value: unknown): State {
  if (!isRecord(value) || !readRevision(value.id) || !readRevision(value.revision) || typeof value.initialized !== 'boolean'
    || !Array.isArray(value.registrations) || value.registrations.length > pendingLimit) throw new CenterFailure(503, 'state_invalid')
  const ids = new Set<string>()
  const digests = new Set<string>()
  for (const raw of value.registrations) {
    if (!isRecord(raw)) throw new CenterFailure(503, 'state_invalid')
    const id = readRevision(raw.id)
    const digest = readDigest(raw.digest)
    if (!id || !digest || ids.has(id) || digests.has(digest) || !readName(raw.name) || typeof raw.enabled !== 'boolean'
      || (raw.seenAt !== null && readTimestamp(raw.seenAt) === null)) throw new CenterFailure(503, 'state_invalid')
    ids.add(id)
    digests.add(digest)
  }
  return value as State
}

export async function readCenterState(directory: string): Promise<State | undefined> {
  const value = await readStateJson(directory, stateFile)
  return value === undefined ? undefined : readState(value)
}

export async function openCenterManagement(directory: string, ingestOrigin: URL | null, onLedger: (ledger: CenterLedger) => void,
  now = Date.now, timeZone = 'Asia/Shanghai') {
  const path = join(directory, 'center.sqlite')
  const savedState = await readCenterState(directory)
  let ledger: CenterLedger | undefined
  let ledgerIssue: string | null = null
  try {
    ledger = openCenterLedger(path, timeZone, savedState)
  } catch (error) {
    ledgerIssue = error instanceof CenterFailure ? error.code : 'ledger_invalid'
    if (ledgerIssue === 'ledger_missing') {
      try {
        removeSqliteRebuildTemps(path)
        ledgerIssue = savedState?.initialized ? 'ledger_missing' : null
      } catch { ledgerIssue = 'ledger_file_unprotected' }
    }
  }
  let state: State = savedState ?? { id: ledger?.centerId ?? randomUUID(), revision: randomUUID(), initialized: false, registrations: [] }

  async function saveState(next: State) {
    await writeStateJson(directory, stateFile, next)
    state = next
  }

  if (ledger && (!state.initialized || state.registrations.length)) {
    try { await saveState({ id: ledger.centerId, initialized: true, revision: randomUUID(), registrations: [] }) }
    catch (error) { ledger.db.close(true); throw error }
  } else if (!ledger && state.initialized && ledgerIssue === 'ledger_missing') {
    await saveState({ id: randomUUID(), initialized: false, revision: randomUUID(), registrations: [] })
  }

  let tail = Promise.resolve<unknown>(undefined)
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation)
    tail = result.catch(() => {})
    return result
  }

  const confirmations = new Map<string, Confirmation>()
  const invitations = new Map<string, Invitation>()
  const reportingIssues = new Map<string, ReportingIssue>()
  const getReportingIssue = (id: string) => reportingIssues.get(id) ?? null
  let receiverUnavailable = false
  const revision = () => ledger?.managementSnapshot().revision ?? state.revision

  function describe() {
    const local = ledger?.getSources().find(source => source.id === 'local')
    return {
      revision: revision(), ledger: ledger ? 'ready' : 'absent', ledgerIssue, localEnabled: local?.enabled === true,
      accepting: ingestOrigin !== null,
      receiverStatus: ingestOrigin ? 'listening' : receiverUnavailable ? 'unavailable' : 'disabled',
      sources: ledger ? ledger.getSources().filter(source => !source.isLocal || source.enabled || source.activeGeneration !== null)
        .map(({ activeGeneration, ...source }) => ({ ...source, ...ledger!.readSyncProgress(source.id),
          reportingIssue: getReportingIssue(source.id) }))
        : state.registrations.map(({ id, name, enabled, seenAt }) => {
          const reportingIssue = getReportingIssue(id)
          return { id, name, enabled, isLocal: false, transport: 'push',
            phase: seenAt && !reportingIssue ? 'pending_approval' : 'awaiting_contact', lastSeenAt: seenAt,
            credentialConfigured: true, reportingIssue }
        }),
    }
  }

  async function notePending(digest: string, onAuthenticated?: (sourceId: string) => void): Promise<never> {
    return serial(async () => {
      if (ledger) throw new CenterFailure(409, 'checkpoint_conflict')
      const record = state.registrations.find(entry => entry.digest === digest)
      if (!record) throw new CenterFailure(401, 'report_key_invalid')
      if (!record.enabled) throw new CenterFailure(403, 'source_paused')
      onAuthenticated?.(record.id)
      verifyLedgerIssue()
      if (!record.seenAt) await saveState({ ...state, registrations: state.registrations.map(entry => entry.id === record.id
        ? { ...entry, seenAt: new Date().toISOString() } : entry) })
      throw new CenterFailure(409, 'source_pending_approval')
    })
  }

  function issueInvitation(sourceId: string) {
    if (!ingestOrigin) throw new CenterFailure(409, 'receiver_disabled')
    const issuedAt = now()
    for (const [id, invitation] of invitations) if (invitation.expires <= issuedAt) invitations.delete(id)
    if (!invitations.has(sourceId) && invitations.size >= pendingLimit) {
      throw new CenterFailure(429, 'enrollment_busy')
    }
    const nonce = randomBytes(32).toString('hex')
    const data = { centerUrl: ingestOrigin.href, centerId: ledger?.centerId ?? state.id, sourceId, invitation: nonce }
    invitations.set(sourceId, { nonce, expires: issuedAt + invitationWindowMs })
    return jsonReply({ code: `muh1.${Buffer.from(JSON.stringify(data)).toString('base64url')}` })
  }

  async function redeemInvitation(payload: unknown) {
    const data = isRecord(payload) ? payload : {}
    const id = readRevision(data.sourceId)
    const nonce = readDigest(data.invitation)
    const digest = readDigest(data.reportDigest)
    if (!id || !nonce || !digest) throw new CenterFailure(400, 'enrollment_invalid')
    return serial(async () => {
      verifyLedgerIssue()
      const reject = () => new CenterFailure(401, 'enrollment_expired')
      if (data.centerId !== (ledger?.centerId ?? state.id)) throw reject()
      const source = ledger ? ledger.enrollmentState(id) : state.registrations.find(entry => entry.id === id)
      if (!source) throw reject()
      const paired = source.digest === digest
      if (!paired) {
        const invitation = invitations.get(id)
        if (!invitation || invitation.nonce !== nonce || now() >= invitation.expires) throw reject()
      }
      if (!source.enabled) throw new CenterFailure(403, 'source_paused')
      if (!paired) {
        if (ledger) ledger.editSource({ action: 'update', id, digest, revision: revision() })
        else await saveState({ ...state, revision: randomUUID(), registrations: state.registrations.map(entry => entry.id === id
          ? { ...entry, digest, seenAt: null } : entry) })
        invitations.delete(id)
      }
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
    })
  }

  function verifyTarget(target: string) {
    if (target === 'local') return
    const pending = state.registrations.find(entry => entry.id === target)
    if (!pending?.enabled || !pending.seenAt || reportingIssues.has(target)) throw new CenterFailure(409, 'source_not_waiting')
  }

  function verifyLedgerIssue() {
    if (ledgerIssue && ledgerIssue !== 'ledger_missing') throw new CenterFailure(409, ledgerIssue)
  }

  async function initialize(target: string) {
    verifyTarget(target)
    verifyLedgerIssue()
    ledger = createCenterLedger(path, state.id, state.registrations, target === 'local', timeZone)
    ledgerIssue = null
    onLedger(ledger)
    await saveState({ ...state, registrations: [], initialized: true })
  }

  async function edit(body: Record<string, unknown>) {
    verifyLedgerIssue()
    const { action } = body
    const id = readSourceId(body.id)
    if (action === 'confirm_create') {
      const token = readRevision(body.confirmation)
      const confirmation = token && confirmations.get(token)
      if (!confirmation || confirmation.target !== id || confirmation.revision !== body.revision
        || Date.now() >= confirmation.expires) throw new CenterFailure(409, 'creation_confirmation_expired')
      if (confirmation.completed) return jsonReply(describe())
      if (confirmation.revision !== revision() || ledger) throw new CenterFailure(409, 'source_revision_conflict')
      try { await initialize(confirmation.target) } finally { if (ledger) confirmation.completed = true }
      return jsonReply(describe())
    }

    if (!readRevision(body.revision) || body.revision !== revision()) throw new CenterFailure(409, 'source_revision_conflict')
    const currentRevision = body.revision as string
    if (action === 'prepare_create' && id && !ledger) {
      verifyTarget(id)
      const now = Date.now()
      for (const [token, confirmation] of confirmations) if (confirmation.expires <= now) confirmations.delete(token)
      if (confirmations.size >= 64) throw new CenterFailure(429, 'creation_confirmation_busy')
      const confirmation = randomUUID()
      confirmations.set(confirmation, { revision: currentRevision, target: id, expires: now + createWindowMs })
      return jsonReply({ confirmation })
    }
    if (action === 'local' && ledger && typeof body.enabled === 'boolean') {
      ledger.localEnabled(body.enabled)
      onLedger(ledger)
      return jsonReply(describe())
    }
    if (action === 'create') {
      const name = readName(body.name)
      const sourceId = readRevision(body.id)
      if (!name || !sourceId) throw new CenterFailure(400, 'invalid_source')
      const registered = ledger?.getSources().find(source => source.id === sourceId)
        ?? state.registrations.find(source => source.id === sourceId)
      if (registered) {
        if (registered.name !== name) throw new CenterFailure(409, 'source_id_in_use')
        return jsonReply({ ...describe(), createdId: sourceId })
      }
      if (!ledger && state.registrations.length >= pendingLimit) throw new CenterFailure(409, 'source_limit_reached')
      if (!ingestOrigin) throw new CenterFailure(409, 'receiver_disabled')
      // A source receives its reporting credential when it redeems an invitation.
      const registration = { id: sourceId, name, enabled: true, digest: randomBytes(32).toString('hex'), seenAt: null }
      if (ledger) ledger.editSource({ revision: currentRevision, action, registration })
      else await saveState({ ...state, revision: randomUUID(), registrations: [...state.registrations, registration] })
      return jsonReply({ ...describe(), createdId: sourceId }, 201)
    }
    if (!id) throw new CenterFailure(400, 'invalid_source')
    if (action === 'rebuild' && ledger) {
      ledger.editSource({ revision: currentRevision, action, id })
      onLedger(ledger)
      return jsonReply(describe())
    }
    if (id === 'local' || (action !== 'update' && action !== 'invite')) {
      throw new CenterFailure(400, 'invalid_source')
    }
    const record = ledger ? ledger.getSources().find(source => source.id === id) : state.registrations.find(source => source.id === id)
    if (!record) throw new CenterFailure(404, 'source_not_found')
    if (action === 'invite') {
      if (!record.enabled) throw new CenterFailure(403, 'source_paused')
      return issueInvitation(id)
    }
    const name = body.name === undefined ? record.name : readName(body.name)
    const enabled = body.enabled === undefined ? record.enabled : body.enabled
    if (!name || typeof enabled !== 'boolean') throw new CenterFailure(400, 'invalid_source')
    if (ledger) ledger.editSource({ action: 'update', id, name, enabled, revision: currentRevision })
    else await saveState({ ...state, revision: randomUUID(), registrations: state.registrations.map(entry => entry.id === id
      ? { ...entry, name, enabled } : entry) })
    if (!enabled) invitations.delete(id)
    return jsonReply(describe())
  }

  async function manage(request: Request): Promise<Response> {
    if (request.method === 'GET') return jsonReply(describe())
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } })
    const body = await readJsonBody(request, 16 * 1024)
    if (body instanceof Response) return body
    const value = body.value
    if (!isRecord(value)) return failure(400, 'invalid_source')
    try { return await serial(() => edit(value)) }
    catch (error) {
      if (error instanceof CenterFailure) return failure(error.httpStatus, error.code)
      return failure(503, 'source_save_failed')
    }
  }

  return { manage, notePending, redeemInvitation, currentLedger: () => ledger, ledgerIssue: () => ledgerIssue,
    getReportingIssue,
    setReportingIssue(id: string, issue: ReportingIssue | null) {
      if (issue === null) reportingIssues.delete(id)
      else reportingIssues.set(id, issue)
    },
    setReceiver(origin: URL | null, unavailable = false) {
      ingestOrigin = origin
      receiverUnavailable = unavailable
    } }
}

export function centerIngestOrigin(host: string, port?: number): URL | null {
  if (!host || port === undefined) return null
  const address = host.includes(':') ? `[${host}]` : host
  return readPrivateOrigin(`http://${address}:${port}`) ?? null
}
