import { isRecord, readBoundedJson } from '../center/http.ts'
import { pageLimit, readCursor, readCursorFailure, type CursorFailure } from '../sync/protocol.ts'
import { requestDirect } from './direct.ts'

const maxResponseBytes = 1_048_576

export type GatewayConnection = { url: URL; key: string }

export type GatewayFailureCode = 'timeout' | 'unavailable' | 'connection_refused' | 'network_unreachable'
  | 'tls_failed' | 'source_error' | 'incompatible_response'
  | 'unauthorized' | 'forbidden' | 'scope_limited' | 'key_not_read_only' | 'redirect' | 'rate_limited'
  | 'response_too_large' | 'invalid_gateway_identity' | 'center_owner_mismatch' | CursorFailure

export class GatewayFailure extends Error {
  constructor(readonly code: GatewayFailureCode, readonly httpStatus?: number) {
    super(code)
  }
}

function networkFailure(url: URL, signal: AbortSignal, error: unknown, fallback: GatewayFailureCode, remote: boolean) {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (signal.aborted || code === 'ETIMEDOUT') return new GatewayFailure('timeout')
  if (!remote) return new GatewayFailure(fallback)
  if (url.protocol === 'https:' && /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_|INVALID_CA|HOSTNAME_MISMATCH)/u.test(code)) {
    return new GatewayFailure('tls_failed')
  }
  if (code === 'ECONNREFUSED') return new GatewayFailure('connection_refused')
  if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH') return new GatewayFailure('network_unreachable')
  return new GatewayFailure(fallback)
}

function deadline(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readGatewayJson(url: URL, signal: AbortSignal, key?: string): Promise<unknown> {
  let response: Response
  try {
    response = await requestDirect(url, {
      method: 'GET', headers: key === undefined ? undefined : { Authorization: `Bearer ${key}` },
    }, signal)
  } catch (error) {
    throw networkFailure(url, signal, error, 'unavailable', key !== undefined)
  }

  if (response.ok) {
    try {
      return await readBoundedJson(response, maxResponseBytes)
    } catch (error) {
      const disconnected = isRecord(error) && (error.code === 'ECONNRESET' || error.code === 'EPIPE')
      throw networkFailure(url, signal, error,
        error instanceof RangeError ? 'response_too_large' : disconnected ? 'unavailable' : 'incompatible_response', key !== undefined)
    }
  }

  const { status } = response
  if (status === 403 || ((status === 400 || status === 410) && url.searchParams.has('cursor'))) {
    const value = await readBoundedJson(response, maxResponseBytes).catch(() => undefined)
    if (signal.aborted) throw new GatewayFailure('timeout')
    const code = isRecord(value) && isRecord(value.error) ? value.error.code : null
    if (status === 403) throw new GatewayFailure(code === 'gateway_key_held' ? 'scope_limited' : 'forbidden', status)
    throw new GatewayFailure(readCursorFailure(code) ?? 'incompatible_response', status)
  } else {
    void response.body?.cancel().catch(() => {})
  }
  const code = status >= 300 && status < 400 ? 'redirect' : status === 401 ? 'unauthorized'
    : status === 429 ? 'rate_limited' : status < 500 ? 'incompatible_response' : key ? 'source_error' : 'unavailable'
  throw new GatewayFailure(code, status)
}

export async function readNativeChanges(
  gateway: URL | GatewayConnection, cursor: string, timeoutMs: number, signal?: AbortSignal,
): Promise<unknown> {
  const remote = gateway instanceof URL ? null : gateway
  const url = new URL('/v1/magpie/usage/requests', gateway instanceof URL ? gateway : gateway.url)
  const requestSignal = deadline(timeoutMs, signal)
  for (let limit = remote ? pageLimit : 100; ; limit = Math.max(1, Math.floor(limit / 2))) {
    url.search = new URLSearchParams({ ...(remote ? { computer: 'this' } : {}), cursor, limit: String(limit) }).toString()
    try {
      const value = await readGatewayJson(url, requestSignal, remote?.key)
      if (!isRecord(value) || !Array.isArray(value.rows) || !Array.isArray(value.deleted)
        || value.rows.length + value.deleted.length > limit) throw new GatewayFailure('incompatible_response')
      return value
    } catch (error) {
      if (limit === 1 || !(error instanceof GatewayFailure) || error.code !== 'response_too_large') throw error
    }
  }
}

export async function readNativeBackfillTotal(
  gateway: URL | GatewayConnection, timeoutMs: number, signal?: AbortSignal,
): Promise<number | null> {
  const base = gateway instanceof URL ? gateway : gateway.url
  const key = gateway instanceof URL ? undefined : gateway.key
  const requestSignal = deadline(timeoutMs, signal)
  const totals = await Promise.all(['through', 'direct'].map(async via => {
    const url = new URL('/v1/magpie/usage/requests', base)
    url.search = new URLSearchParams({ period: 'all', computer: 'this', via, limit: '1' }).toString()
    const payload = await readGatewayJson(url, requestSignal, key).catch(() => null)
    return isRecord(payload) && payload.period === 'all' && typeof payload.total === 'number'
      && Number.isSafeInteger(payload.total) && payload.total >= 0 ? payload.total : null
  }))
  const [gatewayTotal, sessionTotal] = totals
  if (gatewayTotal === null || sessionTotal === null) return null
  const total = gatewayTotal + sessionTotal
  return Number.isSafeInteger(total) ? total : null
}

export async function verifyNativeSourceScope(gateway: GatewayConnection, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const limits = await readGatewayJson(new URL('/v1/magpie/limit', gateway.url), deadline(timeoutMs, signal), gateway.key)
  if (!isRecord(limits) || typeof limits.key !== 'string' || typeof limits.limited !== 'boolean') {
    throw new GatewayFailure('incompatible_response')
  }
  if (!limits.key.trim()) throw new GatewayFailure('unauthorized')
  if (limits.limited || (limits.heldTo !== undefined && limits.heldTo !== null &&
    (!Array.isArray(limits.heldTo) || limits.heldTo.length > 0))) throw new GatewayFailure('scope_limited')
  if (limits.full === true) throw new GatewayFailure('key_not_read_only')
}

export async function verifyNativeSource(gateway: GatewayConnection, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const probeSignal = deadline(timeoutMs, signal)
  await verifyNativeSourceScope(gateway, timeoutMs, probeSignal)

  const summaryUrl = new URL('/v1/magpie/usage', gateway.url)
  const probePeriod = '1970-01-01..1970-01-01'
  summaryUrl.searchParams.set('period', probePeriod)
  const summary = await readGatewayJson(summaryUrl, probeSignal, gateway.key)
  if (!isRecord(summary) || summary.period !== probePeriod || typeof summary.calls !== 'number' ||
    !Number.isSafeInteger(summary.calls) || summary.calls < 0) {
    throw new GatewayFailure('incompatible_response')
  }

  const page = await readNativeChanges(gateway, 'now', timeoutMs, probeSignal)
  if (!isRecord(page) || !Array.isArray(page.rows) || page.rows.length || !Array.isArray(page.deleted) || page.deleted.length
    || page.has_more !== false || !readCursor(page.next_cursor) || page.next_cursor === 'start') {
    throw new GatewayFailure('incompatible_response')
  }
}

export async function readGatewayPid(baseUrl: URL, timeoutMs: number): Promise<number> {
  const payload = await readGatewayJson(new URL('/', baseUrl), AbortSignal.timeout(timeoutMs))
  if (!isRecord(payload) || payload.name !== 'magpie' || typeof payload.pid !== 'number'
    || !Number.isSafeInteger(payload.pid) || payload.pid <= 0) {
    throw new GatewayFailure('invalid_gateway_identity')
  }
  return payload.pid
}
