import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readSourceId, readTimestamp, type ReportingIssue } from '../sync/protocol.ts'
import { describeSession, readSessions, sessionFacets, summarizeSessions } from './dashboard-sessions.ts'
import { describeHour, earliestUsage, readHours, summarizeHeatmap, summarizeUsage, trendIntervals, usageFacets,
  type Calendar, type Filters, type Position, type Query } from './dashboard-usage.ts'
import { failure, jsonReply } from './http.ts'
import type { CenterLedger } from './ledger.ts'
import { createCalendar, type Period, type Range } from './time.ts'

const dimensions = ['sourceId', 'agent', 'model']
const rangeParameters = ['period', 'from', 'to']
const periods: Period[] = ['today', '24h', '7d', '30d', '90d', 'all', 'custom']
const paths = new Map<string, string[]>([
  ['/api/usage', [...dimensions, ...rangeParameters, 'bucket']],
  ['/api/usage/hours', [...dimensions, ...rangeParameters, 'limit', 'page']],
  ['/api/usage/heatmap', dimensions],
  ['/api/usage/sessions', ['sourceId', 'agent', ...rangeParameters, 'bucket', 'limit', 'page', 'summary']],
])

function readFilters(params: URLSearchParams): Filters | null {
  const sourceId = params.get('sourceId')
  const agent = params.get('agent')
  const model = params.get('model')
  if (sourceId !== null && !readSourceId(sourceId)) return null
  if ([agent, model].some(value => value !== null && (value.length > 512 || /[\u0000-\u001f\u007f]/u.test(value)))) return null
  return { sourceId, agent, model }
}

function readQuery(params: URLSearchParams, filters: Filters, calendar: Calendar, now: number, db: CenterLedger['db'] | undefined): Query | null {
  const period = params.get('period')
  if (period === 'custom' || params.has('from') || params.has('to')) {
    const from = readTimestamp(params.get('from'))
    const to = readTimestamp(params.get('to'))
    if ((period !== null && period !== 'custom') || from === null || to === null || from >= to || !calendar.isHourBoundary(from)
      || !calendar.isHourBoundary(to) || [params.get('from'), params.get('to')].some(value => /\.\d*[1-9]\d*(?:Z|[+-]\d{2}:\d{2})$/u.test(value!))) return null
    return { ...filters, period: 'custom', range: { from, to } }
  }
  const preset = periods.find(value => value === (period ?? '7d'))
  if (!preset || preset === 'custom') return null
  const firstHour = preset === 'all' ? earliestUsage(db, filters.sourceId, now) : null
  return { ...filters, period: preset, range: calendar.period(preset, now, firstHour) }
}

function encodePage(position: Position, range: Range, scope: string, key: Buffer): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(scope))
  const body = Buffer.concat([cipher.update(JSON.stringify([position.timeMs, position.sourceId, position.key, range.from, range.to])), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url')
}

function decodePage(token: string, scope: string, key: Buffer): (Position & { range: Range }) | null {
  if (!/^[a-z0-9_-]{38,512}$/iu.test(token)) return null
  try {
    const bytes = Buffer.from(token, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      .setAuthTag(bytes.subarray(12, 28)).setAAD(Buffer.from(scope))
    const body = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
    const [timeMs, sourceId, positionKey, from, to] = JSON.parse(body.toString('utf8')) as [number, string, string, number, number]
    return { timeMs, sourceId, key: positionKey, range: { from, to } }
  } catch {
    return null
  }
}

export function createDashboard(storage: Pick<CenterLedger, 'db' | 'getSources'> | (() => CenterLedger | undefined), timeZone: string,
  clock = Date.now, getReportingIssue: (id: string) => ReportingIssue | null = () => null) {
  const calendar = createCalendar(timeZone)
  const pageKey = randomBytes(32)
  const describeRange = ({ from, to }: Range) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString(), timeZone })

  return async (url: URL, signal: AbortSignal): Promise<Response> => {
    const allowed = paths.get(url.pathname)
    if (!allowed) return failure(404, 'not_found')
    if (signal.aborted) return failure(503, 'dashboard_unavailable')
    const params = url.searchParams
    if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length > 1)) return failure(400, 'invalid_query')
    const filters = readFilters(params)
    if (!filters) return failure(400, 'invalid_query')
    const now = clock()
    const ledger = typeof storage === 'function' ? storage() : storage
    const db = ledger?.db
    const visible = (ledger?.getSources() ?? []).filter(source => !source.isLocal || source.enabled || source.activeGeneration !== null)
    const sources = visible.filter(source => filters.sourceId === null || filters.sourceId === source.id)
    if (filters.sourceId !== null && sources.length === 0) return failure(404, 'source_not_found')
    const sourceFacets = visible.map(({ id, name }) => ({ id, name }))

    if (url.pathname === '/api/usage/heatmap') {
      const { range, days } = calendar.heatmap(now)
      return jsonReply({ range: describeRange(range), days: summarizeHeatmap(db, { ...filters, period: 'all', range }, days, calendar) })
    }

    const query = readQuery(params, filters, calendar, now, db)
    if (!query) return failure(400, 'invalid_query')
    const bucket = params.get('bucket')
    if (bucket !== null && bucket !== 'hour' && bucket !== 'day' && bucket !== 'week') return failure(400, 'invalid_query')

    if (url.pathname === '/api/usage') {
      const { grain, intervals } = trendIntervals(query, bucket, calendar)
      if (!intervals) return failure(400, 'bucket_range_too_large')
      return jsonReply({ range: describeRange(query.range), grain,
        facets: { sources: sourceFacets, ...usageFacets(db, query) }, ...summarizeUsage(db, sources, query, intervals, calendar, now, getReportingIssue) })
    }

    const limit = params.get('limit') ?? '50'
    const token = params.get('page')
    const summary = params.get('summary')
    if (!/^(?:[1-9]\d?|100)$/u.test(limit) || (summary !== null && (summary !== '1' || token !== null))) return failure(400, 'invalid_query')
    const scope = JSON.stringify([url.pathname, ...rangeParameters.map(name => params.get(name)), bucket, filters,
      sources.map(source => `${source.id}:${source.activeGeneration}`).sort()])
    const position = token === null ? null : decodePage(token, scope, pageKey)
    if (token !== null && !position) return failure(400, 'invalid_page')
    if (position) query.range = position.range
    const range = describeRange(query.range)

    if (url.pathname === '/api/usage/hours') {
      const page = readHours(db, query, position, Number(limit))
      const rows = page.slice(0, Number(limit))
      const nextPage = page.length > rows.length ? encodePage(rows[rows.length - 1], query.range, scope, pageKey) : null
      return jsonReply({ range, rows: rows.map(row => describeHour(row, calendar, query.range)), nextPage })
    }

    const page = readSessions(db, query, position, Number(limit))
    const rows = page.slice(0, Number(limit))
    const nextPage = page.length > rows.length ? encodePage(rows[rows.length - 1], query.range, scope, pageKey) : null
    const result = { range, rows: rows.map(row => describeSession(row, calendar)), nextPage }
    if (summary !== '1') return jsonReply(result)
    const { grain, intervals } = trendIntervals(query, bucket, calendar)
    if (!intervals) return failure(400, 'bucket_range_too_large')
    return jsonReply({ ...result, facets: { sources: sourceFacets, ...sessionFacets(db, query) },
      summary: summarizeSessions(db, sources, query, grain, intervals, calendar) })
  }
}
