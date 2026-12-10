import { createHash } from 'node:crypto'
import { ingestPaths, isReportingIssue, pageBodyLimit, ProtocolFailure, readPageSubmission, readRecoveryReport,
  readReportingProtocolRange, readSelectedReportingProtocol, reportingProtocol, reportingProtocolHeaders,
  selectReportingProtocol, sessionTitleProtocol, type ReportingIssue } from '../sync/protocol.ts'
import { failure, jsonReply, readJsonBody } from './http.ts'
import { CenterFailure, type CenterLedger } from './ledger.ts'

const { enrollment: enrollmentPath, checkpoint: checkpointPath, pages: pagesPath, recovery: recoveryPath } = ingestPaths
const recoveryBytes = 4096
const maxConcurrentSubmissions = 16
const maxConcurrentPerSource = 2

function digestOf(request: Request): string {
  const match = request.headers.get('Authorization')?.match(/^(\S+) ([0-9a-f]{64})$/u)
  if (match?.[1]?.toLowerCase() !== 'bearer' || !match[2]) throw new CenterFailure(401, 'report_key_invalid')
  return createHash('sha256').update(match[2], 'ascii').digest('hex')
}

export function createIngest(
  currentLedger: () => CenterLedger | undefined,
  notePending: (digest: string, onAuthenticated: (sourceId: string) => void) => Promise<never>,
  redeemInvitation: (payload: unknown) => Promise<Response>,
  onReportingIssue?: (sourceId: string, issue: ReportingIssue | null) => void,
) {
  const inFlight = new Map<string, number>()
  let pending = 0

  return async function ingest(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url)
    if (search || !Object.values(ingestPaths).some(path => path === pathname)) {
      return failure(404, 'ingest_route_not_found')
    }
    const method = pathname === checkpointPath ? 'GET' : 'POST'
    if (request.method !== method) return new Response(null, { status: 405, headers: { Allow: method } })

    const versionHeaders = new Headers()
    function reply(response: Response): Response {
      for (const [name, value] of versionHeaders) response.headers.set(name, value)
      return response
    }

    function negotiate(sourceId: string, paused = false) {
      if (pathname === checkpointPath) {
        versionHeaders.set(reportingProtocolHeaders.min, String(reportingProtocol.min))
        versionHeaders.set(reportingProtocolHeaders.max, String(reportingProtocol.max))
      }
      try {
        let version: number
        if (pathname === checkpointPath) {
          version = selectReportingProtocol(readReportingProtocolRange(request.headers), reportingProtocol)
        } else {
          const selected = readSelectedReportingProtocol(request.headers)
          version = selectReportingProtocol({ min: selected, max: selected }, reportingProtocol)
        }
        versionHeaders.set(reportingProtocolHeaders.selected, String(version))
        onReportingIssue?.(sourceId, null)
        return version
      } catch (error) {
        if (error instanceof ProtocolFailure && paused) throw new CenterFailure(403, 'source_paused')
        if (error instanceof ProtocolFailure && isReportingIssue(error.code)) {
          onReportingIssue?.(sourceId, error.code)
          throw new CenterFailure(409, error.code)
        }
        throw error
      }
    }

    try {
      if (pathname === enrollmentPath) {
        if (pending >= maxConcurrentSubmissions) return failure(429, 'ingest_rate_limited')
        pending += 1
        try {
          const body = await readJsonBody(request, recoveryBytes)
          return body instanceof Response ? body : await redeemInvitation(body.value)
        } finally { pending -= 1 }
      }
      const digest = digestOf(request)
      const ledger = currentLedger()
      if (pathname === checkpointPath) {
        if (!ledger) return await notePending(digest, sourceId => negotiate(sourceId))
        const sourceId = ledger.authenticate(digest)
        negotiate(sourceId, ledger.checkpoint(sourceId).phase === 'paused')
        return reply(jsonReply(ledger.nodeCheckpoint(digest)))
      }
      if (!ledger) throw new CenterFailure(401, 'report_key_invalid')
      const sourceId = ledger.authenticate(digest)
      if (ledger.checkpoint(sourceId).phase === 'paused') throw new CenterFailure(403, 'source_paused')
      const version = negotiate(sourceId)
      const active = inFlight.get(sourceId) ?? 0
      if (pending >= maxConcurrentSubmissions || active >= maxConcurrentPerSource) {
        return reply(failure(429, 'ingest_rate_limited'))
      }
      inFlight.set(sourceId, active + 1)
      pending += 1
      try {
        const page = pathname === pagesPath
        const body = await readJsonBody(request, page ? pageBodyLimit : recoveryBytes)
        if (body instanceof Response) return reply(body)
        if (!page) return reply(jsonReply(ledger.recover(readRecoveryReport(body.value), digest)))
        const submission = readPageSubmission(body.value)
        if (submission.sessionTitles !== undefined && version < sessionTitleProtocol) throw new ProtocolFailure('invalid_page')
        return reply(jsonReply(ledger.commit(submission, digest)))
      } finally {
        pending -= 1
        const remaining = (inFlight.get(sourceId) ?? 1) - 1
        if (remaining > 0) inFlight.set(sourceId, remaining)
        else inFlight.delete(sourceId)
      }
    } catch (error) {
      if (error instanceof CenterFailure) return reply(failure(error.httpStatus, error.code))
      if (error instanceof ProtocolFailure) return reply(failure(400, error.code))
      return reply(failure(503, 'ingest_unavailable'))
    }
  }
}
