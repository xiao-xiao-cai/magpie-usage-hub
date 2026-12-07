import { expect, test } from 'bun:test'
import { createDashboard } from '../../src/center/dashboard.ts'
import { createCenterLedger, type CenterLedger } from '../../src/center/ledger.ts'
import { createCalendar, readTimeZone } from '../../src/center/time.ts'
import type { UsageRow } from '../../src/sync/protocol.ts'
import { addTotals, emptySessionTotals, sessionMetricKeys, usageTotals, summaryId, type BucketKey, type Summary } from '../../src/sync/summary.ts'

const window = { from: '2026-11-01T04:00:00Z', to: '2026-11-02T05:00:00Z' }
const windowInside = '2026-11-01T01:05:00-04:00'

function row(seq: number, t: string, values: Partial<UsageRow> = {}): UsageRow {
  return { rowKey: seq.toString(16).padStart(64, 'f'), seq, t, origin: 'gateway', agent: 'agent', provider: 'provider', sessionKey: null, model: 'sample', handedOn: false,
    input: 10, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1, cacheUnknown: false,
    cost: 0.125, status: 200, durationMs: 250, ttftMs: null, tries: 1, credits: null, failed: false, canceled: false, ...values }
}

function commit(ledger: CenterLedger, id: string, rows: UsageRow[], hasMore = false) {
  const { revision, timeZone } = ledger.checkpoint(id)
  const calendar = createCalendar(timeZone)
  const summaries = new Map<string, Summary>()
  for (const item of rows) {
    const { origin, provider, model, agent } = item
    const hour = calendar.hourStart(Date.parse(item.t))
    const key: BucketKey = { hour, origin, provider, model, agent }
    const id = summaryId(key)
    const usage = usageTotals(item)
    const previous = summaries.get(id)
    if (previous && !('sessionKey' in previous)) {
      addTotals(previous.totals, usage)
      for (const metric of sessionMetricKeys) previous.sessionTotals[metric] += usage[metric]
    } else {
      const sessionTotals = emptySessionTotals()
      for (const metric of sessionMetricKeys) sessionTotals[metric] = usage[metric]
      summaries.set(id, { ...key, totals: usage, sessionTotals })
    }
    summaries.set(item.rowKey, { sessionKey: item.rowKey, agent, firstHour: hour, lastHour: hour,
      models: [model], totals: usageTotals(item) })
  }
  return ledger.commit({ sourceId: id, revision, nextCursor: `fixture-${revision}`, hasMore, upserts: [...summaries.values()], removals: [] })
}

function register(ledger: CenterLedger) {
  const { sources } = ledger.editSource({ action: 'create', revision: ledger.managementSnapshot().revision,
    registration: { id: crypto.randomUUID(), name: 'Windows 模拟来源', digest: 'b'.repeat(64), enabled: true, seenAt: null } })
  return sources.find(source => !source.isLocal)!.id
}

function remoteRow(seq: number, origin: UsageRow['origin'], values: Partial<UsageRow> = {}): UsageRow {
  return row(seq, windowInside, { origin, ...values })
}

function request(dashboard: ReturnType<typeof createDashboard>, path: string, params: Record<string, string>) {
  return dashboard(new URL(`http://127.0.0.1/api/${path}?${new URLSearchParams(params)}`), new AbortController().signal)
}

test('queries native local and remote usage by device and provenance', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'America/New_York')
  try {
    const windows = register(ledger)
    commit(ledger, 'local', [
      row(1, window.from),
      row(2, windowInside, { handedOn: true, cost: 0 }),
      row(3, '2026-11-01T01:15:00-05:00', { origin: 'session', model: 'other', cost: null, cacheUnknown: true, status: null }),
      row(4, '2026-11-01T01:15:00-05:00', { origin: 'session', model: 'other', input: 0, output: 0, cost: null }),
      row(5, window.to),
    ])
    const dashboard = createDashboard(ledger, 'America/New_York')
    const before = await (await request(dashboard, 'usage', { ...window, sourceId: windows })).json()
    expect(before.sources[0]).toMatchObject({ transport: 'push', phase: 'backfill', freshness: 'new', hasPublishedData: false,
      totals: { priced: 0, unpriced: 0 } })
    expect(before.sources[0].heatmap).toEqual([])
    commit(ledger, windows, [remoteRow(1, 'gateway', { input: 42 }), remoteRow(2, 'session', { model: 'session', input: 5 })])
    ledger.db.run('UPDATE sources SET last_seen_at = ? WHERE id = ?', ['2026-01-01T00:00:00Z', windows])
    const response = await request(dashboard, 'usage', { ...window, bucket: 'hour' })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.range).toEqual({ from: '2026-11-01T04:00:00.000Z', to: '2026-11-02T05:00:00.000Z', timeZone: 'America/New_York' })
    const [local, remote] = result.sources
    expect(local).toMatchObject({ transport: 'local' })
    expect(local.totals).toMatchObject({ calls: 3, input: 30, output: 6, cacheRead: 12, cacheWrite: 16,
      reasoning: 4, cost: 0.125, priced: 2, unpriced: 1, cacheUnknownCalls: 1 })
    expect(local.buckets).toHaveLength(25)
    expect(local.buckets[1]).toMatchObject({ from: '2026-11-01T01:00:00.000-04:00', to: '2026-11-01T01:00:00.000-05:00',
      totals: { calls: 0, input: 10, cost: 0, priced: 1, unpriced: 0 } })
    expect(local.buckets[2]).toMatchObject({ from: '2026-11-01T01:00:00.000-05:00', to: '2026-11-01T02:00:00.000-05:00', totals: { calls: 2, input: 10 } })
    expect(local.heatmap).toEqual([{ slot: 144, tokens: 12, calls: 1 }, { slot: 145, tokens: 24, calls: 2 }])
    expect(local.models).toMatchObject([{ model: 'other', totals: { calls: 2, priced: 0, unpriced: 1 } },
      { model: 'sample', totals: { calls: 1, priced: 2, unpriced: 0 } }])
    expect(local.coverage).toEqual({ from: result.range.from, to: '2026-11-02T06:00:00.000Z' })
    expect(remote).toMatchObject({ id: windows, transport: 'push', phase: 'sync', freshness: 'offline',
      totals: { calls: 2, input: 47 }, lastSyncedAt: expect.any(String) })
    expect(remote.heatmap).toEqual([{ slot: 145, tokens: 51, calls: 2 }])
    expect(remote).not.toHaveProperty('activeGeneration')
    expect(remote).not.toHaveProperty('endpoint')
    expect(remote).not.toHaveProperty('keyConfigured')
    ledger.db.run('UPDATE sources SET last_page_at = ? WHERE id = ?', ['2026-01-01T00:00:00Z', 'local'])
    const stalled = await (await request(dashboard, 'usage', { ...window, sourceId: 'local' })).json()
    expect(stalled.sources[0]).toMatchObject({ freshness: 'stalled', totals: { calls: 3, input: 30 } })
    const filtered = await (await request(dashboard, 'usage', { ...window, sourceId: 'local', via: 'conversation', model: 'other' })).json()
    expect(filtered.sources).toHaveLength(1)
    expect(filtered.sources[0]).toMatchObject({ id: 'local', totals: { calls: 2, input: 10, unpriced: 1 } })
    expect(filtered.sources[0].heatmap).toEqual([{ slot: 145, tokens: 12, calls: 2 }])
    const session = await (await request(dashboard, 'usage/sessions', { ...window, sourceId: windows })).json()
    expect(session.rows.map((item: { models: string[] }) => item.models[0]).sort()).toEqual(['sample', 'session'])
  } finally {
    ledger.db.close()
  }
})

test('summarizes every matching session and buckets its last active hour independently of pagination', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const range = { from: '2026-11-01T23:00:00Z', to: '2026-11-02T01:00:00Z' }
    const midnight = '2026-11-02T00:00:00Z'
    const remote = register(ledger)
    commit(ledger, 'local', [
      ...Array.from({ length: 51 }, (_, index) => row(index + 1, range.from, { agent: 'codex', cost: null })),
      row(52, midnight, { agent: 'codex', input: 50, cost: 0 }),
      row(53, midnight, { agent: '', cost: null }),
    ])
    const crossing = row(61, range.to, { agent: 'claude', cost: 2 })
    commit(ledger, remote, [row(60, midnight, { agent: 'claude', cost: 1 }), crossing, row(62, range.to)])
    ledger.db.run('UPDATE session_summaries SET first_hour = ? WHERE source_id = ? AND session_key = ?',
      [Date.parse(range.from) - 3_600_000, remote, crossing.rowKey])
    const dashboard = createDashboard(ledger, 'UTC')
    const sessions = (params: Record<string, string> = {}) => request(dashboard, 'usage/sessions', { ...range, ...params })

    const first = await (await sessions({ summary: '1' })).json()
    expect(first.rows).toHaveLength(50)
    expect(first.summary).toMatchObject({
      count: 55, grain: 'hour', totals: { calls: 55, priced: 3, unpriced: 52, cost: 3 },
      agents: [{ agent: 'codex', count: 52 }, { agent: 'claude', count: 2 }, { agent: '', count: 1 }],
      buckets: [{ count: 51 }, { count: 3 }],
    })
    expect(first.summary.top.tokens).toHaveLength(5)
    expect(first.summary.top.tokens[0].totals.input).toBe(50)
    expect(first.summary.top.cost.map((item: { totals: { cost: number } }) => item.totals.cost)).toEqual([2, 1, 0])
    expect(first.summary.top.cost[0]).not.toHaveProperty('sessionKey')
    expect((await (await sessions({ page: first.nextPage })).json())).toMatchObject({ nextPage: null })
    expect(await (await sessions({ page: first.nextPage })).json()).not.toHaveProperty('summary')
    expect((await sessions({ page: first.nextPage, agent: 'codex' })).status).toBe(400)
    expect((await sessions({ page: first.nextPage, summary: '1' })).status).toBe(400)
    expect((await sessions({ summary: '0' })).status).toBe(400)
    expect((await sessions({ agent: 'a\nb' })).status).toBe(400)

    const filtered = await (await sessions({ sourceId: 'local', agent: '', summary: '1' })).json()
    expect(filtered.rows).toHaveLength(1)
    expect(filtered.summary).toMatchObject({ count: 1, totals: { priced: 0, unpriced: 1 }, top: { cost: [] },
      agents: [{ agent: 'codex', count: 52 }, { agent: '', count: 1 }], buckets: [{ count: 0 }, { count: 1 }] })
    const zero = await (await sessions({ sourceId: 'local', agent: 'codex', summary: '1' })).json()
    expect(zero.summary.top.cost).toMatchObject([{ totals: { priced: 1, cost: 0 } }])
  } finally {
    ledger.db.close()
  }
})

test('folds matching local weekday-hours across weeks and keeps the heatmap available without a trend grain', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'Asia/Kathmandu')
  try {
    commit(ledger, 'local', [
      row(1, '2026-11-01T18:14:59.999Z'),
      row(2, '2026-11-01T18:15:00.000Z'),
      row(3, '2026-11-08T18:15:00.000Z', { input: 30, handedOn: true }),
      row(4, '2026-11-08T18:15:00.001Z'),
    ])
    const dashboard = createDashboard(ledger, 'Asia/Kathmandu')
    const range = { from: '2025-10-01T00:15:00Z', to: '2026-11-08T19:15:00Z', via: 'through' }
    const rejectedTrend = await request(dashboard, 'usage', { ...range, bucket: 'day' })
    expect(rejectedTrend.status).toBe(400)
    const summary = await (await request(dashboard, 'usage', range)).json()
    expect(summary.sources[0].buckets).toEqual([])
    expect(summary.sources[0].heatmap).toEqual([{ slot: 0, tokens: 56, calls: 2 }, { slot: 167, tokens: 12, calls: 1 }])
  } finally {
    ledger.db.close()
  }
})

test('conversation combines local and remote native sessions in every selection', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'America/New_York')
  try {
    const windows = register(ledger)
    commit(ledger, 'local', [row(1, windowInside, { model: 'gateway' }),
      row(2, windowInside, { origin: 'session', input: 100, output: 30, cacheRead: 40, cacheWrite: 10, reasoning: 8, cost: 0.25 }),
      row(3, windowInside, { origin: 'session', cost: 0 }), row(4, windowInside, { origin: 'session', cost: null })])
    commit(ledger, windows, [remoteRow(1, 'gateway', { model: 'gateway' }),
      remoteRow(2, 'session'), remoteRow(3, 'session', { model: 'comparison' })])
    const dashboard = createDashboard(ledger, 'America/New_York')
    const selection = { ...window, via: 'conversation' }
    const summary = await (await request(dashboard, 'usage', { ...selection, bucket: 'hour' })).json()
    const center = { calls: 3, input: 120, output: 34, cacheRead: 46, cacheWrite: 18, reasoning: 10, cost: 0.25, priced: 2, unpriced: 1 }
    const remote = { calls: 2, input: 20, cost: 0.25, priced: 2, unpriced: 0 }
    expect(summary.sources).toMatchObject([{ id: 'local', totals: center, models: [{ model: 'sample', totals: center }] },
      { id: windows, totals: remote, models: [{ model: 'comparison' }, { model: 'sample' }] }])
    expect(summary.sources[0].buckets[1].totals).toMatchObject(center)
    expect(summary.sources[1].buckets[1].totals).toMatchObject(remote)
    const scoped = await (await request(dashboard, 'usage', { ...selection, model: 'sample', bucket: 'hour' })).json()
    const sample = { calls: 1, input: 10, cost: 0.125, unpriced: 0 }
    expect(scoped.sources[1]).toMatchObject({ id: windows, totals: sample, models: [{ model: 'sample', totals: sample }] })
    expect(scoped.sources[1].buckets[1].totals).toMatchObject(sample)
    const invalid = await request(dashboard, 'usage', { ...selection, via: 'session' })
    expect(invalid.status).toBe(400)
  } finally {
    ledger.db.close()
  }
})

test('includes explicitly priced records and applies the native missing-price rule', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const windows = register(ledger)
    commit(ledger, 'local', [row(1, windowInside, { input: 0, output: 0, reasoning: 0 })])
    commit(ledger, windows, [
      remoteRow(1, 'gateway', { input: 0, output: 0, cacheWrite: 0, reasoning: 0 }),
      remoteRow(2, 'session', { input: 0, output: 0, cacheRead: 0, reasoning: 0, cost: null }),
    ])
    const dashboard = createDashboard(ledger, 'UTC')
    const response = await request(dashboard, 'usage', { ...window, bucket: 'hour' })
    expect(response.status).toBe(200)
    const { sources } = await response.json()
    const expected = { cost: 0.125, priced: 1, unpriced: 0, cacheRead: 3, cacheWrite: 4 }
    const remote = sources.find((source: { id: string }) => source.id === windows)
    expect(remote.totals).toMatchObject(expected)
    expect(remote.models).toMatchObject([{ model: 'sample', totals: expected }])
    expect(remote.buckets[1].totals).toMatchObject(expected)
    expect(remote.buckets[0].totals).toMatchObject({ cost: 0, priced: 0, unpriced: 0 })
    expect(sources.find((source: { id: string }) => source.id === 'local').totals).toMatchObject({ cost: 0.125, priced: 1, unpriced: 0 })
  } finally {
    ledger.db.close()
  }
})

test('pages ties across sources in order with a private cursor scoped to the selection', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const windows = register(ledger)
    commit(ledger, 'local', [row(1, windowInside), row(2, windowInside, { model: 'second' })])
    commit(ledger, windows, [remoteRow(1, 'gateway', { model: 'remote' })])
    const dashboard = createDashboard(ledger, 'UTC')
    const fetchPage = async (params: Record<string, string> = {}) =>
      (await request(dashboard, 'usage/sessions', { ...window, limit: '1', ...params })).json()
    const first = await fetchPage()
    const second = await fetchPage({ page: first.nextPage })
    const third = await fetchPage({ page: second.nextPage })
    expect([first, second, third].map(result => result.rows[0].models[0]).sort()).toEqual(['remote', 'sample', 'second'])
    expect(third.nextPage).toBe(null)
    expect(first.rows[0]).toMatchObject({ title: null, totals: { calls: 1, durationMs: 250 } })
    expect(first.rows[0]).not.toHaveProperty('sessionKey')
    expect(first.rows[0]).not.toHaveProperty('rowKey')
    expect(first.rows[0]).not.toHaveProperty('timeMs')
    expect(Buffer.from(first.nextPage, 'base64url').toString()).not.toContain(row(2, windowInside).rowKey)
    expect(await fetchPage({ sourceId: windows, page: first.nextPage })).toEqual({ error: { code: 'invalid_page' } })
    expect(await fetchPage({ page: 'a'.repeat(72) })).toEqual({ error: { code: 'invalid_page' } })
  } finally {
    ledger.db.close()
  }
})

test('keeps prior history visible during rebuild and switches to verified rows with a gap', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const original = row(1, windowInside)
    commit(ledger, 'local', [original])
    ledger.recover({ sourceId: 'local', revision: ledger.checkpoint('local').revision, reason: 'cursor_expired' })
    commit(ledger, 'local', [row(1, window.from, { rowKey: 'a'.repeat(64), model: 'new', input: 3 })], true)
    const dashboard = createDashboard(ledger, 'UTC')
    const during = await (await request(dashboard, 'usage', window)).json()
    expect(during.sources[0]).toMatchObject({ freshness: 'rebuilding', hasPublishedData: true, totals: { input: 10 } })
    const duringRows = await (await request(dashboard, 'usage/sessions', window)).json()
    expect(duringRows.rows).toHaveLength(1)
    expect(duringRows.rows[0].models[0]).toBe(original.model)
    commit(ledger, 'local', [])
    const after = await (await request(dashboard, 'usage', window)).json()
    expect(after.sources[0]).toMatchObject({ freshness: 'current', gap: { missingRows: 1 }, totals: { input: 3 } })
    const afterRows = await (await request(dashboard, 'usage/sessions', window)).json()
    expect(afterRows.rows).toHaveLength(1)
    expect(afterRows.rows[0].models[0]).toBe('new')
  } finally {
    ledger.db.close()
  }
})

test('validates offset timestamps and separates trend limits from historical summaries', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'Asia/Shanghai')
  try {
    const dashboard = createDashboard(ledger, 'Asia/Shanghai')
    const outcomes = [
      { from: '2026-02-30T04:00:00Z', to: window.to },
      { from: '2026-11-01T04:00:00', to: window.to },
      { from: '2026-11-01T04:00:00.0001Z', to: window.to },
      { ...window, period: '7d' },
      { ...window, from: '2026-11-01T04:30:00Z' },
    ]
    for (const params of outcomes) expect((await request(dashboard, 'usage', params as Record<string, string>)).status).toBe(400)
    const wide = { from: '2026-01-01T00:00:00+08:00', to: window.to }
    const trend = await request(dashboard, 'usage', { ...wide, bucket: 'hour' })
    expect(trend.status).toBe(400)
    expect(await trend.json()).toEqual({ error: { code: 'bucket_range_too_large' } })
    const summary = await (await request(dashboard, 'usage', wide)).json()
    expect(summary.sources[0]).toMatchObject({ freshness: 'new', hasPublishedData: false, totals: { calls: 0 }, buckets: [] })
    expect((await request(dashboard, 'usage/sessions', { ...wide, limit: '101' })).status).toBe(400)
  } finally {
    ledger.db.close()
  }
})

test('calendar periods use local midnight and trend buckets track hour and date changes', () => {
  expect(readTimeZone('+05:30')).toBe(null)
  expect(readTimeZone('Not/AZone')).toBe(null)
  expect(readTimeZone('UTC')).toBe('UTC')
  const kolkata = createCalendar('Asia/Kolkata')
  const now = Date.parse('2026-01-01T21:00:00Z')
  expect(kolkata.period('today', now)).toEqual({ from: Date.parse('2026-01-01T18:30:00Z'), to: now })
  expect(kolkata.period('7d', now)).toEqual({ from: Date.parse('2025-12-26T18:30:00Z'), to: now })
  const newYork = createCalendar('America/New_York')
  const springDay = { from: Date.parse('2026-03-08T05:00:00Z'), to: Date.parse('2026-03-09T04:00:00Z') }
  expect(newYork.buckets(springDay, 'day')).toEqual([springDay])
  expect(newYork.buckets(springDay, 'hour')).toHaveLength(23)
  const lordHowe = createCalendar('Australia/Lord_Howe')
  const halfHourChange = { from: Date.parse('2026-04-04T14:00:00Z'), to: Date.parse('2026-04-04T16:30:00Z') }
  expect(lordHowe.buckets(halfHourChange, 'hour')?.map(({ from, to }) => [lordHowe.format(from), lordHowe.format(to)])).toEqual([
    ['2026-04-05T01:00:00.000+11:00', '2026-04-05T01:30:00.000+10:30'],
    ['2026-04-05T01:30:00.000+10:30', '2026-04-05T02:00:00.000+10:30'],
    ['2026-04-05T02:00:00.000+10:30', '2026-04-05T03:00:00.000+10:30'],
  ])
})
