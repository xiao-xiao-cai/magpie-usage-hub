import { createHash, createHmac } from 'node:crypto'
import { isRecord } from '../center/http.ts'
import { GatewayFailure } from '../gateway/client.ts'
import { isCount, pageLimit, readCursor, readTimestamp, type NativePage, type UsageRow } from './protocol.ts'
import { publicAgent, publicModel } from './public-ids.ts'

function invalid(): never { throw new GatewayFailure('incompatible_response') }

function readChange(value: unknown) {
  if (!isRecord(value) || typeof value.id !== 'string' || !/^u_[a-f0-9]{20}$/u.test(value.id)
    || !isCount(value.seq, 1)) return invalid()
  return { rowKey: createHash('sha256').update(value.id).digest('hex'), seq: value.seq }
}

export function deriveSessionKey(secret: string, agent: string, id: string) {
  return createHmac('sha256', secret).update(JSON.stringify([agent, id])).digest('hex')
}

function sessionKey(row: Record<string, unknown>, secret: string, agent: string) {
  const ids = isRecord(row.original_ids) ? row.original_ids : {}
  const id = [ids.native_session_id, row.native_session, ids.session_id, row.session].find(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 1024)
  return typeof id === 'string' ? deriveSessionKey(secret, agent, id) : null
}

function optionalCount(value: unknown) {
  return value === undefined || isCount(value)
}

export function mapNativePage(value: unknown, cursor: string, secret: string): NativePage {
  if (!isRecord(value) || Object.keys(value).length !== 4 || !Array.isArray(value.rows) || !Array.isArray(value.deleted)
    || value.rows.length + value.deleted.length > pageLimit || typeof value.has_more !== 'boolean') return invalid()
  const nextCursor = readCursor(value.next_cursor)
  if (!nextCursor || nextCursor === 'start') return invalid()
  const removals = value.deleted.map(change => {
    if (!isRecord(change) || Object.keys(change).length !== 2) return invalid()
    return readChange(change)
  })
  const upserts: UsageRow[] = []
  for (const row of value.rows) {
    if (!isRecord(row) || (row.computer !== undefined && typeof row.computer !== 'string')
      || (row.origin !== 'gateway' && row.origin !== 'session' && row.origin !== 'reported' && row.origin !== '')) return invalid()
    const change = readChange(row)
    const { origin, t, priced, status, ms, ttft_ms: ttft, tries, handed_on: handed, cache_unknown: cacheUnknown,
      canceled, rejected, reasoning = 0, reasoning_hidden: reasoningHidden, first_text_ms: firstText,
      first_reasoning_ms: firstReasoning, flow_ms: flow, up_bytes: upBytes = 0, down_bytes: downBytes = 0,
      image_files_saved: imageFilesSaved = 0, compaction, in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite } = row
    if (row.computer || origin === '' || rejected === true || (row.provider === '' && isCount(status, 400, 599))) {
      removals.push(change)
      continue
    }
    if (typeof t !== 'string' || readTimestamp(t) === null || !isCount(input) || !isCount(output) || !isCount(cacheRead)
      || !isCount(cacheWrite) || !isCount(reasoning) || typeof priced !== 'boolean'
      || [row.agent, row.client, row.model, row.provider, row.err].some(field => field !== undefined && typeof field !== 'string')
      || (priced && (typeof row.cost !== 'number' || !Number.isFinite(row.cost) || row.cost < 0))
      || [handed, cacheUnknown, reasoningHidden, canceled, rejected, compaction].some(flag => flag !== undefined && typeof flag !== 'boolean')
      || (status !== undefined && status !== 0 && !isCount(status, 100, 599))
      || ![ms, ttft, firstText, firstReasoning, flow, tries].every(optionalCount)
      || !isCount(upBytes) || !isCount(downBytes) || typeof imageFilesSaved !== 'number' || !Number.isSafeInteger(imageFilesSaved)) return invalid()
    const agent = typeof row.agent === 'string' ? row.agent : ''
    const rawAgent = typeof row.client === 'string' && row.client !== '' ? row.client : agent
    upserts.push({ ...change, t, agent: publicAgent(agent), model: publicModel(row.model), sessionFile: origin === 'session',
      sessionKey: sessionKey(row, secret, rawAgent), handedOn: handed === true, cacheUnknown: cacheUnknown === true
        || (cacheRead + cacheWrite === 0 && (row.provider === 'kiro' || row.provider === 'kiro-plugin')),
      input, output, cacheRead, cacheWrite, reasoning, cost: priced ? row.cost as number : null,
      status: isCount(status, 100, 599) ? status : null, durationMs: isCount(ms, 1) ? ms : null,
      ttftMs: isCount(ttft, 1) ? ttft : null, firstTextMs: isCount(firstText, 1) ? firstText : null,
      firstReasoningMs: isCount(firstReasoning, 1) ? firstReasoning : null, flowMs: isCount(flow, 1) ? flow : null,
      reasoningHidden: reasoningHidden === true, upBytes, downBytes, imageFilesSaved, compaction: typeof compaction === 'boolean' ? compaction : null,
      tries: isCount(tries, 1) ? tries : 1, canceled: canceled === true,
      failed: isCount(status, 400, 599) || (typeof row.err === 'string' && row.err.length > 0),
    })
  }
  const changes = [...upserts, ...removals]
  if ((nextCursor === cursor && (value.has_more || changes.length > 0))
    || new Set(changes.map(change => change.rowKey)).size !== changes.length
    || new Set(changes.map(change => change.seq)).size !== changes.length) return invalid()
  return { nextCursor, hasMore: value.has_more, upserts, removals }
}
