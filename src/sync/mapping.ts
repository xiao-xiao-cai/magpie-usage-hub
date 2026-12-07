import { createHash, createHmac } from 'node:crypto'
import { isRecord } from '../center/http.ts'
import { GatewayFailure } from '../gateway/client.ts'
import { isCount, pageLimit, readCursor, readTimestamp, type NativePage, type UsageRow } from './protocol.ts'
import { readLabel } from './summary.ts'

function invalid(): never { throw new GatewayFailure('incompatible_response') }

function readChange(value: unknown) {
  if (!isRecord(value) || typeof value.id !== 'string' || !/^u_[a-f0-9]{20}$/u.test(value.id)
    || !isCount(value.seq, 1)) return invalid()
  return { rowKey: createHash('sha256').update(value.id).digest('hex'), seq: value.seq }
}

function label(value: unknown) {
  return readLabel(value) ? value : ''
}

function sessionKey(row: Record<string, unknown>, secret: string, agent: string) {
  const ids = isRecord(row.original_ids) ? row.original_ids : {}
  const id = [ids.native_session_id, row.native_session, ids.session_id, row.session].find(value =>
    typeof value === 'string' && value.length > 0 && value.length <= 1024)
  return id === undefined ? null : createHmac('sha256', secret).update(JSON.stringify([agent, id])).digest('hex')
}

function amount(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function mapNativePage(value: unknown, cursor: string, secret: string): NativePage {
  if (!isRecord(value) || !Array.isArray(value.rows) || !Array.isArray(value.deleted)
    || value.rows.length + value.deleted.length > pageLimit || typeof value.has_more !== 'boolean') return invalid()
  const nextCursor = readCursor(value.next_cursor)
  if (!nextCursor || nextCursor === 'start') return invalid()
  const removals = value.deleted.map(readChange)
  const upserts: UsageRow[] = []
  for (const row of value.rows) {
    if (!isRecord(row) || (row.computer !== undefined && typeof row.computer !== 'string')
      || (row.origin !== 'gateway' && row.origin !== 'session' && row.origin !== 'reported' && row.origin !== '')) return invalid()
    const change = readChange(row)
    const { origin, t, priced, status, ms, ttft_ms: ttft, credits, tries, handed_on: handed, cache_unknown: cacheUnknown,
      canceled, rejected, reasoning = 0, in: input, out: output, cache_read: cacheRead, cache_write: cacheWrite } = row
    if (row.computer || origin === '' || rejected === true || (row.provider === '' && isCount(status, 400, 599))) {
      removals.push(change)
      continue
    }
    if (typeof t !== 'string' || readTimestamp(t) === null || !isCount(input) || !isCount(output) || !isCount(cacheRead)
      || !isCount(cacheWrite) || !isCount(reasoning) || typeof priced !== 'boolean' || (priced && !amount(row.cost))
      || (handed !== undefined && typeof handed !== 'boolean') || (cacheUnknown !== undefined && typeof cacheUnknown !== 'boolean')
      || (status !== undefined && status !== 0 && !isCount(status, 100, 599))
      || (ms !== undefined && !isCount(ms))) return invalid()
    const agent = label(row.agent)
    upserts.push({ ...change, t, origin, agent, provider: label(row.provider), model: label(row.model),
      sessionKey: sessionKey(row, secret, agent), handedOn: handed === true, cacheUnknown: cacheUnknown === true,
      input, output, cacheRead, cacheWrite, reasoning, cost: priced ? row.cost as number : null,
      status: isCount(status, 100, 599) ? status : null, durationMs: isCount(ms, 1) ? ms : null,
      ttftMs: isCount(ttft, 1) ? ttft : null, credits: amount(credits) ? credits as number : null,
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
