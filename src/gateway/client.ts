import { isRecord, readBoundedJson } from '../center/http.ts'
import { readCursorFailure, type CursorFailure } from '../sync/protocol.ts'
import { requestDirect } from './direct.ts'
import { makeRuntimeSnapshot } from '../sync/runtime-snapshot.ts'

const maxResponseBytes = 1_048_576

export type GatewayFailureCode = 'timeout' | 'unavailable' | 'incompatible_response'
  | 'unauthorized' | 'forbidden' | 'scope_limited' | 'redirect' | 'rate_limited'
  | 'response_too_large' | 'invalid_gateway_identity' | 'center_owner_mismatch' | CursorFailure

export class GatewayFailure extends Error {
  constructor(readonly code: GatewayFailureCode, readonly httpStatus?: number) {
    super(code)
  }
}

function networkFailure(signal: AbortSignal, error: unknown, fallback: GatewayFailureCode) {
  const code = isRecord(error) ? error.code : undefined
  return new GatewayFailure(signal.aborted || code === 'ETIMEDOUT' ? 'timeout' : fallback)
}

function deadline(timeoutMs: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readGatewayJson(url: URL, signal: AbortSignal): Promise<unknown> {
  let response: Response
  try {
    response = await requestDirect(url, { method: 'GET' }, signal)
  } catch (error) {
    throw networkFailure(signal, error, 'unavailable')
  }

  if (response.ok) {
    try {
      return await readBoundedJson(response, maxResponseBytes)
    } catch (error) {
      const disconnected = isRecord(error) && (error.code === 'ECONNRESET' || error.code === 'EPIPE')
      throw networkFailure(signal, error,
        error instanceof RangeError ? 'response_too_large' : disconnected ? 'unavailable' : 'incompatible_response')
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
    : status === 429 ? 'rate_limited' : status < 500 ? 'incompatible_response' : 'unavailable'
  throw new GatewayFailure(code, status)
}

export async function readNativeChanges(
  gateway: URL, cursor: string, timeoutMs: number, signal?: AbortSignal, initialLimit = 100,
): Promise<unknown> {
  const url = new URL('/v1/magpie/usage/requests', gateway)
  const requestSignal = deadline(timeoutMs, signal)
  for (let limit = initialLimit; ; limit = Math.max(1, Math.floor(limit / 2))) {
    url.search = new URLSearchParams({ computer: 'this', cursor, limit: String(limit) }).toString()
    try {
      const value = await readGatewayJson(url, requestSignal)
      if (!isRecord(value) || !Array.isArray(value.rows) || !Array.isArray(value.deleted)
        || value.rows.length + value.deleted.length > limit) throw new GatewayFailure('incompatible_response')
      return value
    } catch (error) {
      if (limit === 1 || !(error instanceof GatewayFailure) || error.code !== 'response_too_large') throw error
    }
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

export async function readRuntimeSnapshot(gateway: URL, timeoutMs: number, signal?: AbortSignal) {
  const stop = deadline(Math.min(timeoutMs, 3_000), signal)
  const [concurrency, quotas, models] = await Promise.all(['/v1/magpie/concurrency', '/v1/magpie/quotas?kept=1', '/v1/models']
    .map(path => readGatewayJson(new URL(path, gateway), stop).catch(() => undefined)))
  return makeRuntimeSnapshot(concurrency, quotas, models, new Date().toISOString())
}
