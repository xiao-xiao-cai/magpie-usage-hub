import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { readSourceId, readTimestamp } from '../sync/protocol.ts'
import { emptySessionTotals, emptyTotals, metricKeys, readLabel, sessionMetricKeys,
  type Origin, type SessionTotals, type Totals } from '../sync/summary.ts'
import { failure, jsonReply } from './http.ts'
import type { CenterLedger, SourceStatus } from './ledger.ts'
import { createCalendar, type Range } from './time.ts'

type Binding = string | number
type Query = { sourceId: string | null; model: string | null; origin: Origin | null; range: Range }
type WeekHour = { slot: number; tokens: number; calls: number }
type Position = { timeMs: number; sourceId: string; sessionKey: string }
type Session = Position & { agent: string; firstHour: number; models: string; totals: string }

const queryParameters = ['sourceId', 'model', 'via', 'period', 'from', 'to']
const scopeOrigins = new Map<string, Origin>([['through', 'gateway'], ['conversation', 'session'], ['reported', 'reported']])
const staleAfterMs = 3 * 60_000
const metrics = metricKeys.map(key => `COALESCE(SUM(json_extract(totals, '$.${key}')), 0) AS ${key}`).join(', ')
const sessionMetrics = sessionMetricKeys.map(key => `COALESCE(SUM(json_extract(session_totals, '$.${key}')), 0) AS ${key}`).join(', ')
const sessionColumns = 'source_id AS sourceId, last_hour AS timeMs, session_key AS sessionKey, agent, first_hour AS firstHour, models, totals'
const recentOrder = 'last_hour DESC, source_id DESC, session_key DESC'

function readQuery(params: URLSearchParams, calendar: ReturnType<typeof createCalendar>, now: number): Query | null {
  const sourceId = params.get('sourceId')
  const model = params.get('model')
  const via = params.get('via')
  if (sourceId !== null && !readSourceId(sourceId)) return null
  if (model !== null && (model.length > 512 || /[\u0000-\u001f\u007f]/u.test(model))) return null
  const origin = via !== null ? scopeOrigins.get(via) : null
  if (origin === undefined) return null

  const period = params.get('period')
  if (params.has('from') || params.has('to')) {
    const from = readTimestamp(params.get('from'))
    const to = readTimestamp(params.get('to'))
    if (period !== null || from === null || to === null || from >= to || !calendar.isHourBoundary(from)
      || !calendar.isHourBoundary(to) || [params.get('from'), params.get('to')].some(value => /\.\d*[1-9]\d*(?:Z|[+-]\d{2}:\d{2})$/u.test(value!))) return null
    return { sourceId, model, origin, range: { from, to } }
  }
  if (period !== null && period !== 'today' && period !== '7d' && period !== '30d') return null
  return { sourceId, model, origin, range: calendar.period(period ?? '7d', now) }
}

function freshness(source: SourceStatus, now: number) {
  if (!source.enabled || source.phase === 'paused') return 'paused'
  if (source.phase === 'recovery_required' || source.phase === 'rebuilding') return source.phase
  if (source.lastSeenAt === null) return 'new'
  if (now - Date.parse(source.lastSeenAt) > staleAfterMs) return 'offline'
  if (source.lastPageAt !== null && now - Date.parse(source.lastPageAt) > staleAfterMs) return 'stalled'
  if (source.phase === 'backfill' || source.hasMore) return 'catching_up'
  return 'current'
}

function describeSource(source: SourceStatus, now: number) {
  const { id, name, enabled, isLocal, transport, phase, hasMore, lastSeenAt, lastSyncedAt, lastPageAt, recoveryReason, gap } = source
  return { id, name, enabled, isLocal, transport, phase, hasMore, lastSeenAt, lastSyncedAt, lastPageAt, recoveryReason, gap,
    hasPublishedData: source.activeGeneration !== null, freshness: freshness(source, now), runtime: source.runtime }
}

function summarizeSource(db: CenterLedger['db'], source: SourceStatus, query: Query, intervals: Range[],
  calendar: ReturnType<typeof createCalendar>, now: number) {
  const status = describeSource(source, now)
  const generation = source.activeGeneration
  if (generation === null) return { ...status, coverage: null, totals: emptyTotals(), buckets: [], models: [], agents: [], providers: [], heatmap: [] }

  const coverage = db.query<{ first: number | null; last: number | null }, Binding[]>(`
    SELECT min(time_ms) AS first, max(time_ms) AS last FROM usage_buckets WHERE source_id = ? AND generation = ?
  `).get(source.id, generation)
  const dimension = `${query.model === null ? '' : ' AND model = ?'}${query.origin === null ? '' : ' AND origin = ?'}`
  const dimensions = [source.id, generation, ...(query.model === null ? [] : [query.model]), ...(query.origin === null ? [] : [query.origin])]
  const scopedRows = `FROM usage_buckets WHERE source_id = ? AND generation = ?${dimension} AND time_ms >= ? AND time_ms < ?`
  const values = [...dimensions, query.range.from, query.range.to]
  const totals = db.query<Totals, Binding[]>(`SELECT ${metrics} ${scopedRows}`).get(...values) ?? emptyTotals()
  const models = groups('model').map(({ name: model, totals }) => ({ model, totals }))
  const agents = groups('agent')
  const providers = groups('provider')
  function groups(column: 'model' | 'agent' | 'provider') {
    return db.query<Totals & { name: string }, Binding[]>(`
      SELECT ${column} AS name, ${metrics} ${scopedRows} GROUP BY ${column} ORDER BY calls DESC, name
    `).all(...values).map(({ name, ...groupTotals }) => ({ name, totals: groupTotals }))
  }
  const buckets = intervals.length === 0 ? [] : db.query<Totals & { fromMs: number; toMs: number }, Binding[]>(`
    WITH bounds (from_ms, to_ms) AS (VALUES ${intervals.map(() => '(?, ?)').join(', ')})
    SELECT from_ms AS fromMs, to_ms AS toMs, ${metrics}
    FROM bounds LEFT JOIN usage_buckets ON source_id = ? AND generation = ?${dimension}
      AND time_ms >= from_ms AND time_ms < to_ms
    GROUP BY from_ms, to_ms ORDER BY from_ms
  `).all(...intervals.flatMap(({ from, to }) => [from, to]), ...dimensions)
    .map(({ fromMs, toMs, ...bucketTotals }) => ({ from: calendar.format(fromMs), to: calendar.format(toMs), totals: bucketTotals }))
  const slots = new Map<number, WeekHour>()
  const hours = db.query<{ hour: number; tokens: number; calls: number }, Binding[]>(`
    SELECT time_ms AS hour, SUM(json_extract(totals, '$.input') + json_extract(totals, '$.output')) AS tokens,
      SUM(json_extract(totals, '$.calls')) AS calls ${scopedRows} GROUP BY time_ms
  `)
  for (const hour of hours.iterate(...values)) {
    const { slot } = calendar.weekHour(hour.hour)
    const entry = slots.get(slot) ?? { slot, tokens: 0, calls: 0 }
    entry.tokens += hour.tokens
    entry.calls += hour.calls
    slots.set(slot, entry)
  }
  const heatmap = [...slots.values()].sort((left, right) => left.slot - right.slot)
  return { ...status, totals, buckets, models, agents, providers, heatmap, coverage: coverage?.first != null && coverage.last != null ? {
    from: new Date(coverage.first).toISOString(), to: new Date(Math.min(calendar.weekHour(coverage.last).end, now)).toISOString(),
  } : null }
}

function encodePage(position: Position, scope: string, key: Buffer): string {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(Buffer.from(scope))
  const body = Buffer.concat([cipher.update(JSON.stringify([position.timeMs, position.sourceId, position.sessionKey])), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString('base64url')
}

function decodePage(token: string, scope: string, key: Buffer): Position | null {
  if (!/^[a-z0-9_-]{38,512}$/iu.test(token)) return null
  try {
    const bytes = Buffer.from(token, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      .setAuthTag(bytes.subarray(12, 28)).setAAD(Buffer.from(scope))
    const body = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
    const [timeMs, sourceId, sessionKey] = JSON.parse(body.toString('utf8')) as [number, string, string]
    return { timeMs, sourceId, sessionKey }
  } catch {
    return null
  }
}

function sessionSelection(query: Query, agent: string | null) {
  const bindings: Binding[] = [query.range.from, query.range.to]
  if (query.sourceId !== null) bindings.push(query.sourceId)
  if (agent !== null) bindings.push(agent)
  const sql = `
    FROM session_summaries JOIN sources ON sources.id = session_summaries.source_id
      AND sources.active_generation = session_summaries.generation
    WHERE last_hour >= ? AND first_hour < ?${query.sourceId === null ? '' : ' AND source_id = ?'}${agent === null ? '' : ' AND agent = ?'}`
  return { sql, bindings }
}

function readSessions(db: CenterLedger['db'], { sql, bindings }: ReturnType<typeof sessionSelection>, position: Position | null, limit: number) {
  const cursor = position ? [position.timeMs, position.sourceId, position.sessionKey] : []
  return db.query<Session, Binding[]>(`
    SELECT ${sessionColumns} ${sql}
    ${position ? 'AND (last_hour, source_id, session_key) < (?, ?, ?)' : ''}
    ORDER BY ${recentOrder} LIMIT ?
  `).all(...bindings, ...cursor, limit + 1)
}

function describeSession({ sourceId, timeMs, firstHour, agent, models, totals }: Session, calendar: ReturnType<typeof createCalendar>) {
  return { sourceId, title: null, first: calendar.format(firstHour), last: calendar.format(timeMs), agent,
    models: JSON.parse(models) as string[], totals: JSON.parse(totals) as Totals }
}

function summarizeSessions(db: CenterLedger['db'] | undefined, query: Query, agent: string | null, hourly: boolean,
  calendar: ReturnType<typeof createCalendar>) {
  const grain = hourly ? 'hour' : 'day'
  const intervals = calendar.buckets(query.range, grain)
  const { sql, bindings } = sessionSelection(query, agent)
  const { count, ...totals } = db?.query<Totals & { count: number }, Binding[]>(`
    SELECT COUNT(*) AS count, ${metrics} ${sql}
  `).get(...bindings) ?? { count: 0, ...emptyTotals() }
  const facet = sessionSelection(query, null)
  const agents = db?.query<{ agent: string; count: number }, Binding[]>(`
    SELECT agent, COUNT(*) AS count ${facet.sql} GROUP BY agent ORDER BY count DESC, agent
  `).all(...facet.bindings) ?? []
  const hours = intervals && count ? db?.query<{ hour: number; count: number }, Binding[]>(`
    SELECT last_hour AS hour, COUNT(*) AS count ${sql} AND last_hour < ? GROUP BY last_hour ORDER BY last_hour
  `).all(...bindings, query.range.to) ?? [] : []
  const usageHours = intervals && count ? db?.query<SessionTotals & { hour: number }, Binding[]>(`
    SELECT time_ms AS hour, ${sessionMetrics}
    FROM usage_buckets JOIN sources ON sources.id = usage_buckets.source_id
      AND sources.active_generation = usage_buckets.generation
    WHERE time_ms >= ? AND time_ms < ?${query.sourceId === null ? '' : ' AND source_id = ?'}${agent === null ? '' : ' AND agent = ?'}
    GROUP BY time_ms ORDER BY time_ms
  `).all(...bindings) ?? [] : []
  let index = 0
  let usageIndex = 0
  const buckets = intervals?.map(({ from, to }) => {
    let count = 0
    while (index < hours.length && hours[index].hour < to) count += hours[index++].count
    const totals = emptySessionTotals()
    while (usageIndex < usageHours.length && usageHours[usageIndex].hour < to) {
      const hour = usageHours[usageIndex++]
      for (const metric of sessionMetricKeys) totals[metric] += hour[metric]
    }
    return { from: calendar.format(from), to: calendar.format(to), count, totals }
  }) ?? []
  const top = {
    tokens: db?.query<Session, Binding[]>(`
      SELECT ${sessionColumns} ${sql}
      ORDER BY json_extract(totals, '$.input') + json_extract(totals, '$.output') DESC, ${recentOrder} LIMIT 5
    `).all(...bindings).map(row => describeSession(row, calendar)) ?? [],
    cost: db?.query<Session, Binding[]>(`
      SELECT ${sessionColumns} ${sql} AND json_extract(totals, '$.priced') > 0
      ORDER BY json_extract(totals, '$.cost') DESC, ${recentOrder} LIMIT 5
    `).all(...bindings).map(row => describeSession(row, calendar)) ?? [],
  }
  return { count, totals, grain: intervals ? grain : null, buckets, agents, top }
}

export function createDashboard(storage: Pick<CenterLedger, 'db' | 'getSources'> | (() => CenterLedger | undefined), timeZone: string) {
  const calendar = createCalendar(timeZone)
  const pageKey = randomBytes(32)

  return async (url: URL, signal: AbortSignal): Promise<Response> => {
    const sessionsRequested = url.pathname === '/api/usage/sessions'
    if (!sessionsRequested && url.pathname !== '/api/usage') return failure(404, 'not_found')
    if (signal.aborted) return failure(503, 'dashboard_unavailable')
    const params = url.searchParams
    const allowed = sessionsRequested ? ['sourceId', 'period', 'from', 'to', 'limit', 'page', 'summary', 'agent'] : [...queryParameters, 'bucket']
    if ([...params.keys()].some(key => !allowed.includes(key) || params.getAll(key).length > 1)) return failure(400, 'invalid_query')
    const now = Date.now()
    const query = readQuery(params, calendar, now)
    if (!query) return failure(400, 'invalid_query')
    const range = { from: new Date(query.range.from).toISOString(), to: new Date(query.range.to).toISOString(), timeZone }
    const ledger = typeof storage === 'function' ? storage() : storage
    const sources = (ledger?.getSources() ?? []).filter(source =>
      (!source.isLocal || source.enabled || source.activeGeneration !== null) && (query.sourceId === null || query.sourceId === source.id))
    if (query.sourceId !== null && sources.length === 0) return failure(404, 'source_not_found')

    if (sessionsRequested) {
      const limit = params.get('limit') ?? '50'
      if (!/^(?:[1-9]\d?|100)$/u.test(limit)) return failure(400, 'invalid_query')
      const token = params.get('page')
      const summary = params.get('summary')
      const agent = params.get('agent')
      if ((summary !== null && (summary !== '1' || token !== null)) || (agent !== null && !readLabel(agent))) return failure(400, 'invalid_query')
      const scope = JSON.stringify([params.get('period'), params.get('from'), params.get('to'), query.sourceId, agent,
        sources.map(source => `${source.id}:${source.activeGeneration}`).sort()])
      const position = token === null ? null : decodePage(token, scope, pageKey)
      if (token !== null && !position) return failure(400, 'invalid_page')
      const page = ledger ? readSessions(ledger.db, sessionSelection(query, agent), position, Number(limit)) : []
      const rows = page.slice(0, Number(limit))
      const nextPage = page.length > rows.length ? encodePage(rows[rows.length - 1], scope, pageKey) : null
      const hourly = params.get('period') === 'today' || (params.has('from') && query.range.to - query.range.from <= 86_400_000)
      return jsonReply({ range, rows: rows.map(row => describeSession(row, calendar)), nextPage,
        ...(summary === '1' ? { summary: summarizeSessions(ledger?.db, query, agent, hourly, calendar) } : {}) })
    }

    const bucket = params.get('bucket')
    if (bucket !== null && bucket !== 'hour' && bucket !== 'day') return failure(400, 'invalid_query')
    const intervals = bucket === null ? [] : calendar.buckets(query.range, bucket)
    if (!intervals) return failure(400, 'bucket_range_too_large')
    return jsonReply({ range, sources: sources.map(source => summarizeSource(ledger!.db, source, query, intervals, calendar, now)) })
  }
}
