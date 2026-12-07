import { expect, test } from 'bun:test'
import { lstat, mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDashboard } from '../../src/center/dashboard.ts'
import { createIngest } from '../../src/center/ingest.ts'
import { startCenter } from '../../src/center/runtime.ts'
import { isPrivateAddress } from '../../src/gateway/address.ts'
import { createCenterLedger, openCenterLedger } from '../../src/center/ledger.ts'
import { openCenterManagement } from '../../src/center/sources.ts'
import { createDiagnostics, serveDiagnostics } from '../../src/diagnostics.ts'
import { createSourceEnrollment } from '../../src/gateway/enrollment.ts'
import { openReportingTarget } from '../../src/gateway/reporting.ts'
import { tryAcquireRoleLock } from '../../src/state/lock.ts'
import { applyLedgerRetention } from '../../src/state/retention.ts'
import { readStateJson } from '../../src/state/store.ts'
import { ingestPaths } from '../../src/sync/protocol.ts'
import { openAggregate } from '../../src/sync/aggregate.ts'
import { synchronizeRound } from '../../src/sync/runner.ts'

const day = 86_400_000
const id = () => crypto.randomUUID()
const exists = async (path: string) => Boolean(await lstat(path, { throwIfNoEntry: false }))

async function scratch() {
  const root = await realpath(tmpdir())
  const directory = await mkdtemp(join(root, 'mpu-role-'))
  return { directory, remove: () => rm(directory, { recursive: true, force: true }) }
}

function admin(management: Pick<Awaited<ReturnType<typeof openCenterManagement>>, 'manage'>) {
  const url = 'http://127.0.0.1/api/sources'
  return async (body?: Record<string, unknown>) => {
    const request = body ? new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      : new Request(url)
    const response = await management.manage(request)
    return { status: response.status, body: await response.json() }
  }
}

test('source contacts center, confirms creation, pushes native history and resumes through pause and rebuild', async () => {
  const { directory, remove } = await scratch()
  const source = join(directory, 'source')
  const state = join(directory, 'magpie-usage-hub', 'push')
  await mkdir(source, { mode: 0o700 })
  await mkdir(state, { recursive: true, mode: 0o700 })
  const path = join(state, 'center.sqlite')
  const management = await openCenterManagement(state, new URL('http://192.168.0.100:3494/'), () => {})
  const diagnostics = serveDiagnostics(createDiagnostics(id(), 'center'), 0, undefined, management.manage)
  const ingest = Bun.serve({ hostname: '127.0.0.1', port: 0,
    fetch: createIngest(management.currentLedger, management.notePending, management.redeemInvitation) })
  const aggregate = openAggregate(join(source, 'summary.sqlite'))
  let nativeReads: string[] = []
  const native = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    expect(searchParams.get('computer')).toBe('this')
    const cursor = searchParams.get('cursor')!
    nativeReads.push(cursor)
    const start = cursor === 'start'
    const last = cursor === 'live'
    const seq = start ? 1 : 2
    return Response.json({ rows: last ? [] : [{ id: `u_${String(seq).repeat(20)}`, seq, origin: 'gateway',
      t: `2026-10-0${seq}T08:00:00Z`, model: 'synthetic', in: 3, out: 4, cache_read: 0, cache_write: 0, priced: false }], deleted: [],
      next_cursor: start ? 'part-2' : 'live', has_more: start })
  } })
  try {
    const send = admin(management)
    const enroll = createSourceEnrollment(source, (url, init, signal) => fetch(new URL(url.pathname, ingest.url), { ...init, signal }))
    async function connect(sourceId: string, revision: string) {
      const invitation = await send({ action: 'invite', id: sourceId, revision })
      expect(invitation.status).toBe(200)
      const accepted = await enroll(new Request('http://127.0.0.1/api/source-enrollment', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: invitation.body.code }),
      }))
      expect(accepted.status).toBe(200)
      const { enrollmentFile } = await accepted.json() as { enrollmentFile: string }
      return await readStateJson(join(source, 'magpie-usage-hub', 'credentials'), enrollmentFile) as {
        token: string; centerId: string; centerUrl: string
      }
    }
    const initial = (await send()).body
    expect(initial).toMatchObject({ ledger: 'absent', localEnabled: false, sources: [] })
    const dashboard = createDashboard(management.currentLedger, 'UTC')
    const query = new URL('http://127.0.0.1/api/usage?period=7d')
    expect(await (await dashboard(query, AbortSignal.timeout(1000))).json()).toMatchObject({ sources: [] })
    const sourceId = id()
    const registered = await send({ action: 'create', id: sourceId, revision: initial.revision, name: 'Synthetic source' })
    expect(registered).toMatchObject({ status: 201, body: { sources: [{ phase: 'awaiting_contact' }] } })
    expect(nativeReads).toEqual([])
    expect(await exists(path)).toBe(false)
    expect(await exists(join(directory, 'magpie-usage-hub', 'sync.lock.sqlite'))).toBe(false)
    const { token, centerId, centerUrl } = await connect(sourceId, registered.body.revision)
    expect(centerUrl).toBe('http://192.168.0.100:3494/')
    expect(JSON.stringify(registered)).not.toContain(token)
    expect((await fetch(new URL('api/sources', diagnostics.url), {
      headers: { Authorization: `Bearer ${token}` },
    })).status).toBe(403)
    expect((await fetch(new URL(ingestPaths.checkpoint, ingest.url))).status).toBe(401)
    const target = openReportingTarget(ingest.url, token, 2000)
    const cycle = () => synchronizeRound({ gateway: native.url, timeoutMs: 2000, sourceId, centerId, aggregate }, target, () => {})
    await expect(cycle()).rejects.toMatchObject({ code: 'source_pending_approval' })
    expect(nativeReads).toEqual([])
    const pending = (await send()).body
    expect(pending.sources[0].phase).toBe('pending_approval')
    expect((await send({ action: 'confirm_create', id: sourceId, revision: pending.revision, confirmation: id() })).status).toBe(409)
    const confirmation = (await send({ action: 'prepare_create', id: sourceId, revision: pending.revision })).body.confirmation
    expect(await exists(path)).toBe(false)
    const approved = { action: 'confirm_create', id: sourceId, revision: pending.revision, confirmation }
    const results = await Promise.all([send(approved), send(approved)])
    expect(results.map(result => result.status)).toEqual([200, 200])
    expect(await exists(path)).toBe(true)
    expect(await target.checkpoint()).toMatchObject({ sourceId, cursor: 'start' })
    expect(await cycle()).toMatchObject({ phase: 'sync', cursor: 'live' })
    expect(nativeReads).toEqual(['start', 'part-2'])
    expect(management.currentLedger()!.readSyncProgress(sourceId).coverage?.count).toBe(2)
    const first = (await send()).body
    expect((await send({ action: 'update', id: sourceId, revision: first.revision, enabled: false })).status).toBe(200)
    expect(await cycle()).toMatchObject({ phase: 'paused' })
    expect(nativeReads).toHaveLength(2)
    const paused = (await send()).body
    expect((await send({ action: 'update', id: sourceId, revision: paused.revision, enabled: true })).status).toBe(200)
    expect(await cycle()).toMatchObject({ cursor: 'live' })
    expect(nativeReads).toEqual(['start', 'part-2', 'live'])
    const resumed = (await send()).body
    expect((await send({ action: 'rebuild', id: sourceId, revision: resumed.revision })).status).toBe(200)
    expect(nativeReads).toHaveLength(3)
    expect(await cycle()).toMatchObject({ cursor: 'live' })
    expect(nativeReads).toEqual(['start', 'part-2', 'live', 'start', 'part-2'])
    expect(management.currentLedger()!.readSyncProgress(sourceId).coverage?.count).toBe(2)
    const previous = (await send()).body
    const rotated = await connect(sourceId, previous.revision)
    await expect(target.checkpoint()).rejects.toMatchObject({ code: 'report_key_invalid' })
    expect(await openReportingTarget(ingest.url, rotated.token, 2000).checkpoint()).toMatchObject({ cursor: 'live' })
  } finally {
    aggregate.close()
    await Promise.all([native.stop(true), ingest.stop(true), diagnostics.stop(true)])
    management.currentLedger()?.db.close()
    await remove()
  }
})

test('one-time enrollment expires, retries safely after a lost reply, and binds only the intended source', async () => {
  const center = await scratch()
  const source = await scratch()
  const other = await scratch()
  const origin = new URL('https://192.168.0.100:3494/')
  let time = Date.now()
  const management = await openCenterManagement(center.directory, origin, () => {}, () => time)
  const ingest = createIngest(management.currentLedger, management.notePending, management.redeemInvitation)
  let connections = 0
  const connect: NonNullable<Parameters<typeof createSourceEnrollment>[1]> = async (url, init) => {
    connections++
    expect(url.href).toBe(new URL(ingestPaths.enrollment, origin).href)
    return ingest(new Request(url, init))
  }
  try {
    const send = admin(management)
    const snapshot = (await send()).body
    const sourceId = id()
    const registered = (await send({ action: 'create', id: sourceId, revision: snapshot.revision, name: 'Pairing fixture' })).body
    const invite = { action: 'invite', id: sourceId, revision: registered.revision }
    const expired = (await send(invite)).body.code
    const enroll = (code: string) => new Request('http://127.0.0.1/api/source-enrollment', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    })
    const sourceEnrollment = createSourceEnrollment(source.directory, connect)
    const preview = await sourceEnrollment(enroll(expired), true)
    expect(await preview.json()).toEqual({ centerAddress: 'https://192.168.0.100:3494' })
    expect(connections).toBe(0)
    expect(await exists(join(source.directory, 'magpie-usage-hub'))).toBe(false)
    time += 600_000
    expect(await (await sourceEnrollment(enroll(expired))).json()).toEqual({ error: { code: 'enrollment_expired' } })
    const code = (await send(invite)).body.code
    const lost = createSourceEnrollment(source.directory, async (...args) => {
      expect((await connect(...args)).status).toBe(204)
      throw new Error('fixture_lost_reply')
    })
    expect((await lost(enroll(code))).status).toBe(502)
    expect((await createSourceEnrollment(other.directory, connect)(enroll(code))).status).toBe(400)
    const paired = await createSourceEnrollment(source.directory, connect)(enroll(code))
    expect(paired.status).toBe(200)
    const payload = await paired.json() as { enrollmentFile: string }
    const credentials = join(source.directory, 'magpie-usage-hub', 'credentials')
    const stored = await readStateJson(credentials, payload.enrollmentFile) as { token: string }
    expect(Object.keys(payload)).toEqual(['enrollmentFile'])
    expect(JSON.stringify(payload)).not.toContain(stored.token)
    expect(await exists(join(center.directory, 'center.sqlite'))).toBe(false)
    const checkpoint = () => ingest(new Request(new URL(ingestPaths.checkpoint, origin), {
      headers: { Authorization: `Bearer ${stored.token}` },
    }))
    expect(await (await checkpoint()).json()).toEqual({ error: { code: 'source_pending_approval' } })
    const waiting = (await send()).body
    const { confirmation } = (await send({ ...invite, action: 'prepare_create', revision: waiting.revision })).body
    expect((await send({ ...invite, action: 'confirm_create', revision: waiting.revision, confirmation })).status).toBe(200)
    expect(await (await checkpoint()).json()).toMatchObject({ sourceId, cursor: 'start' })
    const revision = (await send()).body.revision
    const replacement = (await send({ ...invite, revision })).body.code
    expect((await checkpoint()).status).toBe(200)
    expect((await createSourceEnrollment(other.directory, connect)(enroll(replacement))).status).toBe(200)
    expect((await checkpoint()).status).toBe(401)
    expect((await sourceEnrollment(enroll(code))).status).toBe(400)
    expect(JSON.stringify((await send()).body)).not.toContain(replacement)
  } finally {
    management.currentLedger()?.db.close()
    await Promise.all([center.remove(), source.remove(), other.remove()])
  }
})

test('starting and restarting roles serializes ownership and keeps an empty center file-free', async () => {
  const { directory, remove } = await scratch()
  try {
    const lock = await tryAcquireRoleLock(directory)
    expect(lock).toBeDefined()
    try { expect(await tryAcquireRoleLock(directory)).toBeUndefined() } finally { lock?.release() }
    let collectorStarts = 0
    const management = await openCenterManagement(directory, null, () => { collectorStarts++ })
    const send = admin(management)
    const snapshot = (await send()).body
    const first = await send({ action: 'prepare_create', id: 'local', revision: snapshot.revision })
    const second = await send({ action: 'prepare_create', id: 'local', revision: snapshot.revision })
    expect(await exists(join(directory, 'center.sqlite'))).toBe(false)
    expect(collectorStarts).toBe(0)
    const response = await send({ action: 'confirm_create', id: 'local', revision: snapshot.revision, confirmation: second.body.confirmation })
    expect(response.body).toMatchObject({ localEnabled: true, ledger: 'ready' })
    expect(collectorStarts).toBe(1)
    expect((await send({ action: 'confirm_create', id: 'local', revision: snapshot.revision, confirmation: first.body.confirmation })).status).toBe(409)
    management.currentLedger()?.db.close()
    const successor = await openCenterManagement(directory, null, () => {})
    expect((await admin(successor)()).body).toMatchObject({ localEnabled: true, ledger: 'ready' })
    successor.currentLedger()?.db.close()
  } finally { await remove() }
})

test('role locks isolate directories and release after a process is terminated', async () => {
  const first = await scratch()
  const second = await scratch()
  const module = new URL('../../src/state/lock.ts', import.meta.url).href
  const child = Bun.spawn([process.execPath, '-e', `import { tryAcquireRoleLock } from ${JSON.stringify(module)};
    const lock = await tryAcquireRoleLock(process.argv[1]);
    if (!lock) process.exit(1);
    console.log('locked'); await Bun.sleep(60_000);`, first.directory], { stdout: 'pipe', stderr: 'ignore' })
  try {
    const reader = child.stdout.getReader()
    const response = await reader.read()
    reader.releaseLock()
    expect(new TextDecoder().decode(response.value).trim()).toBe('locked')
    expect(await tryAcquireRoleLock(first.directory)).toBeUndefined()
    const independent = await tryAcquireRoleLock(second.directory)
    expect(independent).toBeDefined()
    independent?.release()
    child.kill()
    await child.exited
    const successor = await tryAcquireRoleLock(first.directory)
    expect(successor).toBeDefined()
    successor?.release()
    successor?.release()
  } finally {
    child.kill()
    await child.exited
    await first.remove()
    await second.remove()
  }
})

test('a blocked reporting port preserves local collection and recovers on the saved port', async () => {
  const local = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && isPrivateAddress(item.address))
  if (!local) return
  const state = await scratch()
  const occupied = createServer()
  await new Promise<void>((resolve, reject) => {
    occupied.once('error', reject)
    occupied.listen({ host: local.address, port: 0, exclusive: true }, resolve)
  })
  const port = (occupied.address() as AddressInfo).port
  const releasePort = () => new Promise<void>(resolve => occupied.close(() => resolve()))
  const native = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ rows: [], deleted: [], next_cursor: 'live', has_more: false }) })
  const diagnostics = createDiagnostics(id(), 'center')
  const controller = new AbortController()
  let runtime: Awaited<ReturnType<typeof startCenter>> | undefined
  try {
    runtime = await startCenter(state.directory, { role: 'center', gateway: native.url, timeoutMs: 2000, timeZone: 'UTC',
      ingestHost: local.address, ingestPort: port, sourceAllowedCidrs: [`${local.address}/32`] }, diagnostics, async () => {}, controller.signal)
    expect(diagnostics.getStatus()).toMatchObject({ ready: true, phase: 'ready', receiverStatus: 'unavailable' })
    const send = admin(runtime)
    const initial = (await send()).body
    expect(initial).toMatchObject({ accepting: false, receiverStatus: 'unavailable', ledger: 'absent' })
    expect((await send({ action: 'create', id: id(), revision: initial.revision, name: 'Synthetic source' })).status).toBe(409)
    const prepared = (await send({ action: 'prepare_create', id: 'local', revision: initial.revision })).body
    expect((await send({ action: 'confirm_create', id: 'local', revision: initial.revision, confirmation: prepared.confirmation })).status).toBe(200)
    for (let attempt = 0; attempt < 100 && diagnostics.getStatus().collectorPhase !== 'ready'; attempt++) await Bun.sleep(50)
    expect(diagnostics.getStatus()).toMatchObject({ ledgerPresent: true, collectorPhase: 'ready', receiverStatus: 'unavailable' })
    expect((await runtime.dashboard(new URL('http://127.0.0.1/api/usage?period=7d'), AbortSignal.timeout(1000))).status).toBe(200)
    await releasePort()
    for (let attempt = 0; attempt < 240 && diagnostics.getStatus().receiverStatus !== 'listening'; attempt++) await Bun.sleep(50)
    expect(diagnostics.getStatus()).toMatchObject({ ready: true, receiverStatus: 'listening', ledgerPresent: true })
    const recovered = (await send()).body
    expect(recovered).toMatchObject({ accepting: true, receiverStatus: 'listening', localEnabled: true })
    const sourceId = id()
    const registered = await send({ action: 'create', id: sourceId, revision: recovered.revision, name: 'Synthetic source' })
    expect(registered.status).toBe(201)
    const invitation = (await send({ action: 'invite', id: sourceId, revision: registered.body.revision })).body.code
    expect(JSON.parse(Buffer.from(invitation.split('.')[1], 'base64url').toString()).centerUrl).toBe(`http://${local.address}:${port}/`)
  } finally {
    controller.abort()
    await runtime?.close()
    if (occupied.listening) await releasePort()
    await native.stop(true)
    await state.remove()
  }
}, 20_000)

test('retention cancels before the deadline and removes only the matched ledger on overdue restart', async () => {
  const { directory, remove } = await scratch()
  const data = join(directory, 'push')
  const path = join(data, 'center.sqlite')
  await mkdir(data, { mode: 0o700 })
  let now = Date.now()
  const clock = () => now
  const diagnostics = createDiagnostics(id(), 'source')
  const first = createCenterLedger(path)
  const centerId = first.centerId
  first.db.close()
  try {
    await applyLedgerRetention(directory, 'source', id(), diagnostics, clock)
    expect(diagnostics.getStatus().cleanupAt).toBe(new Date(now + 7 * day).toISOString())
    now += 5 * day
    const cancel = await applyLedgerRetention(directory, 'center', id(), diagnostics, clock, true)
    expect(await exists(join(directory, 'center-cleanup.json'))).toBe(true)
    await cancel?.()
    expect(await exists(join(directory, 'center-cleanup.json'))).toBe(false)
    const reopened = openCenterLedger(path)
    expect(reopened.centerId).toBe(centerId)
    reopened.db.close()
    await applyLedgerRetention(directory, 'source', id(), diagnostics, clock)
    const backup = join(data, 'fixture-backup.sqlite')
    await rename(path, backup)
    const replacement = createCenterLedger(path)
    replacement.db.close()
    now += 7 * day
    await applyLedgerRetention(directory, 'source', id(), diagnostics, clock)
    expect(diagnostics.getStatus().cleanupState).toBe('identity_changed')
    expect(await exists(path)).toBe(true)
    await applyLedgerRetention(directory, 'center', id(), diagnostics, clock)
    await applyLedgerRetention(directory, 'source', id(), diagnostics, clock)
    await Bun.write(path + '-journal', 'synthetic companion')
    now += 7 * day
    await applyLedgerRetention(directory, 'source', id(), diagnostics, clock)
    expect(diagnostics.getStatus().cleanupState).toBe('deleted')
    expect(await exists(path)).toBe(false)
    expect(await exists(path + '-journal')).toBe(false)
    expect(await exists(backup)).toBe(true)
  } finally { await remove() }
})
