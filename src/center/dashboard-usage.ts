import { addTotals, emptyTotals, metricKeys, speedStats, type Totals } from '../sync/summary.ts'
import type { ReportingIssue } from '../sync/protocol.ts'
import type { CenterLedger, SourceStatus } from './ledger.ts'
import type { Bucket, Period, Range, createCalendar } from './time.ts'

export type Binding = string | number
export type Calendar = ReturnType<typeof createCalendar>
export type Filters = { sourceId: string | null; agent: string | null; model: string | null }
export type Query = Filters & { period: Period; range: Range }
export type Position = { timeMs: number; sourceId: string; key: string }
export type WeekHour = { slot: number; tokens: number; calls: number }
type UsageRow = { sourceId: string; timeMs: number; agent: string; model: string; totals: string }

const usageJoin = `FROM usage_buckets AS u JOIN sources AS s
  ON s.id = u.source_id AND s.active_generation = u.generation`

export function usageSelection(query: Query) {
  const bindings: Binding[] = [query.range.from, query.range.to]
  if (query.sourceId !== null) bindings.push(query.sourceId)
  if (query.agent !== null) bindings.push(query.agent)
  if (query.model !== null) bindings.push(query.model)
  return { sql: `${usageJoin} WHERE u.time_ms >= ? AND u.time_ms < ?
    ${query.sourceId === null ? '' : 'AND u.source_id = ?'}
    ${query.agent === null ? '' : 'AND u.agent = ?'}${query.model === null ? '' : 'AND u.model = ?'}`, bindings }
}

export function earliestUsage(db: CenterLedger['db'] | undefined, sourceId: string | null, now: number): number | null {
  return db?.query<{ first: number | null }, Binding[]>(`
    SELECT min(u.time_ms) AS first ${usageJoin} WHERE u.time_ms <= ?${sourceId === null ? '' : ' AND u.source_id = ?'}
  `).get(now, ...(sourceId === null ? [] : [sourceId]))?.first ?? null
}

export function trendIntervals(query: Query, bucket: Bucket | null, calendar: Calendar) {
  const hourly = query.period === 'today' || query.period === '24h'
    || (query.period === 'custom' && query.range.to - query.range.from <= 86_400_000)
  let grain = bucket ?? (hourly ? 'hour' : 'day')
  let intervals = calendar.buckets(query.range, grain)
  if (bucket === null && intervals === null) {
    grain = 'week'
    intervals = calendar.buckets(query.range, grain)
  }
  return { grain, intervals }
}

export function tokenCount(totals: Pick<Totals, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>) {
  return totals.input + totals.output + totals.cacheRead + totals.cacheWrite
}

export function publicTotals(totals: Totals) {
  return Object.fromEntries(metricKeys.map(key => [key, totals[key]])) as Pick<Totals, typeof metricKeys[number]>
}

function describeTotals(totals: Totals) {
  return { totals: publicTotals(totals), speed: speedStats(totals) }
}

export function addWeekHour(slots: Map<number, WeekHour>, slot: number,
  totals: Pick<Totals, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'calls'>) {
  const entry = slots.get(slot) ?? { slot, tokens: 0, calls: 0 }
  entry.tokens += tokenCount(totals)
  entry.calls += totals.calls
  slots.set(slot, entry)
}

export function weekHours(slots: Map<number, WeekHour>): WeekHour[] {
  return [...slots.values()].sort((left, right) => left.slot - right.slot)
}

function groupTotals(groups: Map<string, Totals>, name: string, totals: Totals) {
  const sum = groups.get(name) ?? emptyTotals()
  addTotals(sum, totals)
  groups.set(name, sum)
}

function emptyGroup() {
  return { totals: emptyTotals(), models: new Map<string, Totals>(), agents: new Map<string, Totals>() }
}

function emptyUsage() {
  return { ...emptyGroup(), buckets: new Map<number, ReturnType<typeof emptyGroup>>(), slots: new Map<number, WeekHour>() }
}

function addGroup(group: ReturnType<typeof emptyGroup>, agent: string, model: string, totals: Totals) {
  addTotals(group.totals, totals)
  groupTotals(group.agents, agent, totals)
  groupTotals(group.models, model, totals)
}

function addUsage(usage: ReturnType<typeof emptyUsage>, row: UsageRow, totals: Totals, index: number, slot: number) {
  addGroup(usage, row.agent, row.model, totals)
  const bucket = usage.buckets.get(index) ?? emptyGroup()
  addGroup(bucket, row.agent, row.model, totals)
  usage.buckets.set(index, bucket)
  addWeekHour(usage.slots, slot, totals)
}

function describeGroup(group: ReturnType<typeof emptyGroup>) {
  function ranked(groups: Map<string, Totals>) {
    return [...groups.entries()].sort(([left, a], [right, b]) => b.calls - a.calls || left.localeCompare(right))
  }
  return { ...describeTotals(group.totals),
    models: ranked(group.models).map(([model, totals]) => ({ model, ...describeTotals(totals) })),
    agents: ranked(group.agents).map(([name, totals]) => ({ name, ...describeTotals(totals) })) }
}

function describeUsage(usage: ReturnType<typeof emptyUsage>, intervals: Range[], calendar: Calendar) {
  return { ...describeGroup(usage), heatmap: weekHours(usage.slots),
    buckets: intervals.map(({ from, to }, index) => ({ from: calendar.format(from), to: calendar.format(to),
      ...describeGroup(usage.buckets.get(index) ?? emptyGroup()) })) }
}

function freshness(source: SourceStatus, now: number) {
  const staleAfterMs = 3 * 60_000
  if (!source.enabled || source.phase === 'paused') return 'paused'
  if (source.phase === 'recovery_required' || source.phase === 'rebuilding') return source.phase
  if (source.lastSeenAt === null) return 'new'
  if (now - Date.parse(source.lastSeenAt) > staleAfterMs) return 'offline'
  if (source.lastPageAt !== null && now - Date.parse(source.lastPageAt) > staleAfterMs) return 'stalled'
  if (source.phase === 'backfill' || source.hasMore) return 'catching_up'
  return 'current'
}

function describeSource(source: SourceStatus, now: number, reportingIssue: ReportingIssue | null) {
  const { id, name, enabled, isLocal, transport, phase, hasMore, lastSeenAt, lastSyncedAt, lastPageAt, recoveryReason, gap } = source
  return { id, name, enabled, isLocal, transport, phase, hasMore, lastSeenAt, lastSyncedAt, lastPageAt, recoveryReason, gap, reportingIssue,
    hasPublishedData: source.activeGeneration !== null, freshness: freshness(source, now), runtime: source.runtime }
}

export function usageFacets(db: CenterLedger['db'] | undefined, query: Query) {
  function names(column: 'agent' | 'model') {
    const { sql, bindings } = usageSelection({ ...query, [column]: null })
    return db?.query<{ name: string }, Binding[]>(`
      SELECT DISTINCT u.${column} AS name ${sql} ORDER BY name
    `).all(...bindings).map(row => row.name) ?? []
  }
  return { agents: names('agent'), models: names('model') }
}

export function summarizeUsage(db: CenterLedger['db'] | undefined, sources: SourceStatus[], query: Query,
  intervals: Range[], calendar: Calendar, now: number, getReportingIssue: (id: string) => ReportingIssue | null) {
  const overall = emptyUsage()
  const perSource = new Map(sources.map(source => [source.id, emptyUsage()]))
  const { sql, bindings } = usageSelection(query)
  const rows = db?.query<UsageRow, Binding[]>(`
    SELECT u.source_id AS sourceId, u.time_ms AS timeMs, u.agent, u.model, u.totals ${sql} ORDER BY u.time_ms
  `).iterate(...bindings) ?? []
  let index = 0
  let lastHour = NaN
  let slot = 0
  for (const row of rows) {
    if (row.timeMs !== lastHour) {
      while (index + 1 < intervals.length && row.timeMs >= intervals[index].to) index++
      slot = calendar.weekHour(row.timeMs).slot
      lastHour = row.timeMs
    }
    const totals = JSON.parse(row.totals) as Totals
    addUsage(overall, row, totals, index, slot)
    addUsage(perSource.get(row.sourceId)!, row, totals, index, slot)
  }

  const coverage = db?.query<{ first: number | null; last: number | null }, Binding[]>(`
    SELECT min(time_ms) AS first, max(time_ms) AS last
    FROM usage_buckets WHERE source_id = ? AND generation = ? AND time_ms <= ?
  `)
  return { ...describeUsage(overall, intervals, calendar), sources: sources.map(source => {
    const span = source.activeGeneration === null ? null : coverage?.get(source.id, source.activeGeneration, now)
    return { ...describeSource(source, now, getReportingIssue(source.id)),
      ...describeUsage(perSource.get(source.id)!, source.activeGeneration === null ? [] : intervals, calendar),
      coverage: span?.first != null && span.last != null ? {
        from: new Date(span.first).toISOString(), to: new Date(Math.min(calendar.weekHour(span.last).end, now)).toISOString(),
      } : null }
  }) }
}

export function summarizeHeatmap(db: CenterLedger['db'] | undefined, query: Query, days: Range[], calendar: Calendar) {
  const { sql, bindings } = usageSelection(query)
  const totals = days.map(() => emptyTotals())
  let index = 0
  const rows = db?.query<{ timeMs: number; totals: string }, Binding[]>(`
    SELECT u.time_ms AS timeMs, u.totals ${sql} ORDER BY u.time_ms
  `).iterate(...bindings) ?? []
  for (const row of rows) {
    while (index + 1 < days.length && row.timeMs >= days[index].to) index++
    addTotals(totals[index], JSON.parse(row.totals) as Totals)
  }
  return days.map(({ from, to }, index) => ({ date: calendar.date(from), from: calendar.format(from), to: calendar.format(to),
    totals: publicTotals(totals[index]), tokens: tokenCount(totals[index]), calls: totals[index].calls }))
}

export function readHours(db: CenterLedger['db'] | undefined, query: Query, position: Position | null, limit: number) {
  const { sql, bindings } = usageSelection(query)
  const cursor = position ? [position.timeMs, position.sourceId, position.key] : []
  return db?.query<UsageRow & Position, Binding[]>(`
    SELECT u.source_id AS sourceId, u.time_ms AS timeMs, u.bucket_key AS key, u.agent, u.model, u.totals ${sql}
    ${position ? 'AND (u.time_ms, u.source_id, u.bucket_key) < (?, ?, ?)' : ''}
    ORDER BY u.time_ms DESC, u.source_id DESC, u.bucket_key DESC LIMIT ?
  `).all(...bindings, ...cursor, limit + 1) ?? []
}

export function describeHour(row: UsageRow, calendar: Calendar, range: Range) {
  return { sourceId: row.sourceId, agent: row.agent, model: row.model, from: calendar.format(row.timeMs),
    to: calendar.format(Math.min(calendar.weekHour(row.timeMs).end, range.to)), ...describeTotals(JSON.parse(row.totals) as Totals) }
}
