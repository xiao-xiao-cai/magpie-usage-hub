import { isRecord, readBoundedJson } from '../center/http.ts'
import { ingestPaths, isReportingIssue, ProtocolFailure, ReportingFailure, readCheckpoint, readPageReceipt,
  readReportingProtocolRange, readSelectedReportingProtocol, reportingProtocol, reportingProtocolHeaders, selectReportingProtocol, sessionTitleProtocol,
  type PageSubmission, type RecoveryReport } from '../sync/protocol.ts'
import type { ReportingTarget } from '../sync/runner.ts'
import { requestDirect } from './direct.ts'

const responseLimit = 16 * 1024

function verifySelectedProtocol(headers: Headers, expected: number) {
  const version = readSelectedReportingProtocol(headers)
  selectReportingProtocol(reportingProtocol, { min: version, max: version })
  if (version !== expected) throw new ProtocolFailure('invalid_reporting_protocol')
}

function checkpointProtocol(headers: Headers): number {
  const version = selectReportingProtocol(reportingProtocol, readReportingProtocolRange(headers))
  if (!headers.has(reportingProtocolHeaders.selected) || readSelectedReportingProtocol(headers) !== version) {
    throw new ProtocolFailure('invalid_reporting_protocol')
  }
  return version
}

export function openReportingTarget(baseUrl: URL, key: string, timeoutMs: number, stop?: AbortSignal): ReportingTarget {
  let selectedProtocol: number | undefined

  async function call(path: string, body?: PageSubmission | RecoveryReport, version?: number) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = stop ? AbortSignal.any([timeout, stop]) : timeout
    const headers: Record<string, string> = { Authorization: `Bearer ${key}` }
    if (body) {
      headers['Content-Type'] = 'application/json'
      headers[reportingProtocolHeaders.selected] = String(version)
    } else {
      headers[reportingProtocolHeaders.min] = String(reportingProtocol.min)
      headers[reportingProtocolHeaders.max] = String(reportingProtocol.max)
    }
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
    if (status === 200) return { payload, headers: response.headers }
    const code = isRecord(payload) && isRecord(payload.error) ? payload.error.code : null
    if (status === 401) throw new ReportingFailure('report_key_invalid', status)
    if (status === 403) {
      throw new ReportingFailure(code === 'source_paused' || code === 'source_address_forbidden' ? code : 'source_mismatch', status)
    }
    if (status === 409 && (code === 'checkpoint_conflict' || code === 'source_recovery_required' || isReportingIssue(code))) {
      throw new ReportingFailure(code, status)
    }
    if (status === 409 && code === 'source_pending_approval') {
      if (!body) checkpointProtocol(response.headers)
      throw new ReportingFailure(code, status)
    }
    if (status === 429) throw new ReportingFailure('rate_limited', status)
    throw new ReportingFailure(status >= 500 ? 'unavailable' : 'center_rejected_page', status)
  }

  async function decode<T>(value: ReturnType<typeof call>, read: (response: Awaited<ReturnType<typeof call>>) => T) {
    try {
      return read(await value)
    } catch (error) {
      if (error instanceof ProtocolFailure) throw new ReportingFailure(error.code)
      throw error
    }
  }

  async function submit<T>(path: string, body: PageSubmission | RecoveryReport, read: (payload: unknown) => T) {
    const version = selectedProtocol
    if (version === undefined) throw new ReportingFailure('invalid_reporting_protocol')
    try {
      return await decode(call(path, body, version), ({ payload, headers }) => {
        if (payload === undefined) throw new ReportingFailure('invalid_center_response', 200)
        const result = read(payload)
        verifySelectedProtocol(headers, version)
        return result
      })
    } catch (error) {
      if (error instanceof ReportingFailure && (isReportingIssue(error.code) || error.code === 'invalid_reporting_protocol')) {
        selectedProtocol = undefined
      }
      throw error
    }
  }

  return {
    get supportsSessionTitles() { return selectedProtocol === sessionTitleProtocol },
    checkpoint() {
      selectedProtocol = undefined
      return decode(call(ingestPaths.checkpoint), ({ payload, headers }) => {
        if (payload === undefined) throw new ReportingFailure('invalid_center_response', 200)
        const checkpoint = readCheckpoint(payload)
        if (checkpoint.phase === 'paused') return checkpoint
        selectedProtocol = checkpointProtocol(headers)
        return checkpoint
      })
    },
    async commit(page) {
      if (page.sessionTitles !== undefined && selectedProtocol !== undefined && selectedProtocol < sessionTitleProtocol) {
        throw new ReportingFailure('center_update_required')
      }
      return submit(ingestPaths.pages, page, payload => readPageReceipt(payload, page))
    },
    recover: report => submit(ingestPaths.recovery, report, readCheckpoint),
  }
}
