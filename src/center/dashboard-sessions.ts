import { emptySessionTotals, emptyTotals, metricKeys, sessionMetricKeys, type SessionTotals, type Totals } from '../sync/summary.ts'
import { addWeekHour, publicTotals, usageSelection, weekHours,
  type Binding, type Calendar, type Position, type Query, type WeekHour } from './dashboard-usage.ts'
import type { CenterLedger, SourceStatus } from './ledger.ts'
import type { Bucket, Range } from './time.ts'

type Session = Position & { agent: string; firstHour: number; models: string; totals: string; title: string | null }
const metrics = metricKeys.map(key => `COALESCE(SUM(json_extract(totals, '$.${key}')), 0) AS ${key}`).join(', ')
const sessionMetrics = sessionMetricKeys.map(key => `COALESCE(SUM(json_extract(u.session_totals, '$.${key}')), 0) AS ${key}`).join(', ')
const sessionColumns = `source_id AS sourceId, last_hour AS timeMs, session_key AS key, agent, first_hour AS firstHour, models, totals,
  (SELECT title FROM session_titles AS titles WHERE titles.source_id = session_summaries.source_id
    AND titles.generation = session_summaries.generation AND titles.session_key = session_summaries.session_key) AS title`
const recentOrder = 'last_hour DESC, source_id DESC, session_key DESC'

function sessionSelection(query: Query) {
  const bindings: Binding[] = [query.range.from, query.range.to]
  if (query.sourceId !== null) bindings.push(query.sourceId)
  if (query.agent !== null) bindings.push(query.agent)
  const sql = `
    FROM session_summaries JOIN sources ON sources.id = session_summaries.source_id
      AND sources.active_generation = session_summaries.generation
    WHERE last_hour >= ? AND first_hour < ?${query.sourceId === null ? '' : ' AND source_id = ?'}${query.agent === null ? '' : ' AND agent = ?'}`
  return { sql, bindings }
}

export function readSessions(db: CenterLedger['db'] | undefined, query: Query, position: Position | null, limit: number) {
  const { sql, bindings } = sessionSelection(query)
  const cursor = position ? [position.timeMs, position.sourceId, position.key] : []
  return db?.query<Session, Binding[]>(`
    SELECT ${sessionColumns} ${sql}
    ${position ? 'AND (last_hour, source_id, session_key) < (?, ?, ?)' : ''}
    ORDER BY ${recentOrder} LIMIT ?
  `).all(...bindings, ...cursor, limit + 1) ?? []
}

export function describeSession({ sourceId, timeMs, firstHour, agent, models, totals, title }: Session, calendar: Calendar) {
  return { sourceId, title, first: calendar.format(firstHour), last: calendar.format(timeMs), agent,
    models: JSON.parse(models) as string[], totals: publicTotals(JSON.parse(totals) as Totals) }
}

function summarizeActivity(sources: SourceStatus[], query: Query, calendar: Calendar) {
  const result = { activeSeconds: null as number | null, projectCount: null as number | null, coveredSources: 0,
    totalSources: sources.length, sampledAt: null as string | null }
  if (query.agent !== null || query.period === '24h' || query.period === 'custom') return result
  const from = calendar.date(query.range.from)
  const to = calendar.date(query.range.to - 1)
  for (const source of sources) {
    const snapshot = source.activity
    if (!snapshot) continue
    const period = snapshot.periods.find(period => period.period === query.period && period.to === to
      && (query.period === 'all' || period.from === from))
    if (!period) continue
    result.activeSeconds = (result.activeSeconds ?? 0) + period.activeSeconds
    result.projectCount = (result.projectCount ?? 0) + period.projectCount
    result.coveredSources++
    if (result.sampledAt === null || Date.parse(snapshot.sampledAt) < Date.parse(result.sampledAt)) result.sampledAt = snapshot.sampledAt
  }
  return result
}

function addSessionTotals(sum: SessionTotals, totals: SessionTotals) {
  for (const metric of sessionMetricKeys) sum[metric] += totals[metric]
}

export function sessionFacets(db: CenterLedger['db'] | undefined, query: Query) {
  const { sql, bindings } = sessionSelection({ ...query, agent: null })
  return { agents: db?.query<{ agent: string }, Binding[]>(`SELECT DISTINCT agent ${sql} ORDER BY agent`)
    .all(...bindings).map(row => row.agent) ?? [] }
}

export function summarizeSessions(db: CenterLedger['db'] | undefined, sources: SourceStatus[], query: Query,
  grain: Bucket, intervals: Range[], calendar: Calendar) {
  const { sql, bindings } = sessionSelection(query)
  const { count, ...totals } = db?.query<ReturnType<typeof publicTotals> & { count: number }, Binding[]>(`
    SELECT COUNT(*) AS count, ${metrics} ${sql}
  `).get(...bindings) ?? { count: 0, ...publicTotals(emptyTotals()) }
  const agents = new Map<string, { agent: string; count: number; totals: SessionTotals }>()
  for (const row of db?.query<{ agent: string; count: number }, Binding[]>(`
    SELECT agent, COUNT(*) AS count ${sql} GROUP BY agent
  `).iterate(...bindings) ?? []) agents.set(row.agent, { ...row, totals: emptySessionTotals() })

  const buckets = intervals.map(({ from, to }) => ({ from: calendar.format(from), to: calendar.format(to), count: 0,
    totals: emptySessionTotals() }))
  const hours = db?.query<{ hour: number; count: number }, Binding[]>(`
    SELECT last_hour AS hour, COUNT(*) AS count ${sql} AND last_hour < ? GROUP BY last_hour ORDER BY last_hour
  `).iterate(...bindings, query.range.to) ?? []
  let index = 0
  for (const hour of hours) {
    while (index + 1 < intervals.length && hour.hour >= intervals[index].to) index++
    buckets[index].count += hour.count
  }

  const usage = usageSelection(query)
  const usageHours = db?.query<SessionTotals & { hour: number; model: string; agent: string }, Binding[]>(`
    SELECT u.time_ms AS hour, u.agent, u.model, ${sessionMetrics} ${usage.sql} GROUP BY u.time_ms, u.agent, u.model ORDER BY u.time_ms
  `).iterate(...usage.bindings) ?? []
  const models = new Map<string, SessionTotals>()
  const slots = new Map<number, WeekHour>()
  index = 0
  let lastHour = NaN
  let slot = 0
  for (const { hour, agent, model, ...totals } of usageHours) {
    if (!sessionMetricKeys.some(metric => totals[metric] !== 0)) continue
    if (hour !== lastHour) {
      while (index + 1 < intervals.length && hour >= intervals[index].to) index++
      slot = calendar.weekHour(hour).slot
      lastHour = hour
    }
    addSessionTotals(buckets[index].totals, totals)
    const agentGroup = agents.get(agent) ?? { agent, count: 0, totals: emptySessionTotals() }
    addSessionTotals(agentGroup.totals, totals)
    agents.set(agent, agentGroup)
    const modelTotals = models.get(model) ?? emptySessionTotals()
    addSessionTotals(modelTotals, totals)
    models.set(model, modelTotals)
    addWeekHour(slots, slot, totals)
  }

  const top = {
    tokens: db?.query<Session, Binding[]>(`
      SELECT ${sessionColumns} ${sql}
      ORDER BY json_extract(totals, '$.input') + json_extract(totals, '$.output')
        + json_extract(totals, '$.cacheRead') + json_extract(totals, '$.cacheWrite') DESC, ${recentOrder} LIMIT 5
    `).all(...bindings).map(row => describeSession(row, calendar)) ?? [],
    cost: db?.query<Session, Binding[]>(`
      SELECT ${sessionColumns} ${sql} AND json_extract(totals, '$.priced') > 0
      ORDER BY json_extract(totals, '$.cost') DESC, ${recentOrder} LIMIT 5
    `).all(...bindings).map(row => describeSession(row, calendar)) ?? [],
  }
  return { count, totals, grain, buckets, top, heatmap: weekHours(slots),
    agents: [...agents.values()].sort((left, right) => right.count - left.count || left.agent.localeCompare(right.agent)),
    models: [...models.entries()].sort(([left, a], [right, b]) => b.calls - a.calls || left.localeCompare(right))
      .map(([model, totals]) => ({ model, totals })), activity: summarizeActivity(sources, query, calendar) }
}
