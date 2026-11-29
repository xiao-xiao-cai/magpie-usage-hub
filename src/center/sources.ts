import { readRevision, readSourceId } from '../sync/protocol.ts'
import { failure, isRecord, jsonReply, readJsonBody } from './http.ts'
import { CenterFailure, type CenterLedger, type NativeConnection, type SourceEdit } from './ledger.ts'

export type SyncStatus = {
  syncing: boolean; totalRows: number | null; syncError: string | null; nextAttemptAt: string | null; lastAttemptAt: string | null
}
const emptySyncStatus: SyncStatus = { syncing: false, totalRows: null, syncError: null, nextAttemptAt: null, lastAttemptAt: null }
type SourceSync = {
  status(id: string): SyncStatus | undefined
  changed(id?: string, restartBackfill?: boolean): void
  verify(connection: NativeConnection, signal: AbortSignal): Promise<NativeConnection>
}

function readName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  if (name.length === 0 || [...name].length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) return null
  return name
}

function readConnection(endpoint: unknown, key: unknown): NativeConnection {
  if (typeof endpoint !== 'string' || endpoint.length > 256) throw new CenterFailure(400, 'source_endpoint_invalid')
  if (typeof key !== 'string' || !/^[\x21-\x7e]{1,512}$/u.test(key)) throw new CenterFailure(400, 'source_key_invalid')
  return { endpoint, key }
}

function readEdit(value: Record<string, unknown>, ledger: CenterLedger): SourceEdit | null {
  const revision = readRevision(value.revision)
  if (!revision) return null
  ledger.assertRevision(revision)
  const { action, enabled } = value
  if (action === 'create') {
    const id = value.id === undefined ? undefined : readRevision(value.id)
    const name = readName(value.name)
    if (id === null || !name || (enabled !== undefined && typeof enabled !== 'boolean')) return null
    return { revision, action, id, name, connection: readConnection(value.endpoint, value.key), enabled: enabled ?? true }
  }

  const id = readSourceId(value.id)
  if (!id) return null
  if (action === 'update') {
    const name = value.name === undefined ? undefined : readName(value.name)
    if (name === null || (enabled !== undefined && typeof enabled !== 'boolean')) return null
    const connection = value.endpoint === undefined && value.key === undefined ? undefined :
      readConnection(value.endpoint === undefined ? ledger.getConnection(id).endpoint : value.endpoint, value.key)
    if (name === undefined && enabled === undefined && !connection) return null
    return { revision, action, id, name, enabled, connection }
  }
  return action === 'rebuild' || action === 'retry' ? { revision, action, id } : null
}

export function createSourceManagement(ledger: CenterLedger, sync: SourceSync) {
  function describe(snapshot: ReturnType<CenterLedger['managementSnapshot']>, status = 200): Response {
    return jsonReply({ revision: snapshot.revision, sources: snapshot.sources.map(source => {
      const { activeGeneration, ...summary } = source
      return { ...summary, ...(sync.status(source.id) ?? emptySyncStatus), ...ledger.readSyncProgress(source.id) }
    }) }, status)
  }

  return async function manage(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url)
    if (pathname !== '/api/sources') return failure(404, 'source_not_found')

    try {
      if (request.method === 'GET') return describe(ledger.managementSnapshot())
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } })
      const body = await readJsonBody(request, 16 * 1024)
      if (body instanceof Response) return body
      if (!isRecord(body.value)) return failure(400, 'invalid_source')
      if (body.value.action === 'test') {
        await sync.verify(readConnection(body.value.endpoint, body.value.key), request.signal)
        return jsonReply({ ok: true })
      }
      const edit = readEdit(body.value, ledger)
      if (!edit) return failure(400, 'invalid_source')
      if ((edit.action === 'create' || edit.action === 'update') && edit.connection) {
        edit.connection = await sync.verify(edit.connection, request.signal)
        if (request.signal.aborted) return failure(409, 'source_request_cancelled')
      }
      const current = ledger.editSource(edit)
      sync.changed(edit.id, edit.action === 'rebuild' || edit.action === 'update' && edit.connection !== undefined)
      return describe(current, edit.action === 'create' ? 201 : 200)
    } catch (error) {
      if (error instanceof CenterFailure) return failure(error.httpStatus, error.code)
      return failure(503, 'source_save_failed')
    }
  }
}
