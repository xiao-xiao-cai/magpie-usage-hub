import { isRecord, readBoundedJson } from '../center/http.ts'
import { ingestPaths, ProtocolFailure, ReportingFailure, readCheckpoint, readPageReceipt,
  type PageSubmission, type RecoveryReport } from '../sync/protocol.ts'
import type { ReportingTarget } from '../sync/runner.ts'
import { requestDirect } from './direct.ts'

const responseLimit = 16 * 1024

export function openReportingTarget(baseUrl: URL, key: string, timeoutMs: number, stop?: AbortSignal): ReportingTarget {

  async function call(path: string, body?: PageSubmission | RecoveryReport) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = stop ? AbortSignal.any([timeout, stop]) : timeout
    const headers: Record<string, string> = { Authorization: `Bearer ${key}` }
    if (body) headers['Content-Type'] = 'application/json'
    let response: Response
    try {
      response = await requestDirect(new URL(path, baseUrl), {
        method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
      }, signal)
    } catch {
      throw new ReportingFailure(signal.aborted ? 'timeout' : 'unavailable')
    }
    const { status } = response
    if (status >= 300 && status < 400) {
      void response.body?.cancel().catch(() => {})
      throw new ReportingFailure('redirect', status)
    }
    let payload: unknown
    try {
      payload = await readBoundedJson(response, responseLimit)
    } catch {
      if (signal.aborted) throw new ReportingFailure('timeout', status)
    }
    if (status === 200) {
      if (payload === undefined) throw new ReportingFailure('invalid_center_response', status)
      return payload
    }
    const code = isRecord(payload) && isRecord(payload.error) ? payload.error.code : null
    if (status === 401) throw new ReportingFailure('report_key_invalid', status)
    if (status === 403) {
      throw new ReportingFailure(code === 'source_paused' || code === 'source_address_forbidden' ? code : 'source_mismatch', status)
    }
    if (status === 409 && (code === 'checkpoint_conflict' || code === 'source_recovery_required')) {
      throw new ReportingFailure(code, status)
    }
    if (status === 409 && code === 'source_pending_approval') throw new ReportingFailure(code, status)
    if (status === 429) throw new ReportingFailure('rate_limited', status)
    throw new ReportingFailure(status >= 500 ? 'unavailable' : 'center_rejected_page', status)
  }

  async function decode<T>(value: Promise<unknown>, read: (payload: unknown) => T) {
    try {
      return read(await value)
    } catch (error) {
      if (error instanceof ProtocolFailure) throw new ReportingFailure(error.code)
      throw error
    }
  }

  return {
    checkpoint: () => decode(call(ingestPaths.checkpoint), readCheckpoint),
    commit: page => decode(call(ingestPaths.pages, page), payload => readPageReceipt(payload, page)),
    recover: report => decode(call(ingestPaths.recovery, report), readCheckpoint),
  }
}
