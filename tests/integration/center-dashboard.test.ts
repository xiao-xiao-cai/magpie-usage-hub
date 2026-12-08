import { expect, test } from 'bun:test'
import { createDashboard } from '../../src/center/dashboard.ts'
import { createCenterLedger, type CenterLedger } from '../../src/center/ledger.ts'
import { createCalendar, readTimeZone } from '../../src/center/time.ts'
import type { PageSubmission, UsageRow } from '../../src/sync/protocol.ts'
import { addTotals, emptySessionTotals, sessionMetricKeys, usageTotals, summaryId, type BucketKey, type Summary } from '../../src/sync/summary.ts'

const window = { from: '2026-11-01T04:00:00Z', to: '2026-11-02T05:00:00Z' }
const windowInside = '2026-11-01T01:05:00-04:00'
const hourMs = 3_600_000
const now = Date.parse('2026-12-08T03:14:00Z')

function row(seq: number, t: string, values: Partial<UsageRow> = {}): UsageRow {
  const rowKey = seq.toString(16).padStart(64, 'f')
  return { rowKey, seq, t, agent: 'codex', model: 'gpt-5', sessionKey: rowKey, sessionFile: false, handedOn: false,
    input: 10, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1, cacheUnknown: false,
    cost: 0.125, status: 200, durationMs: 250, ttftMs: null, firstTextMs: null, firstReasoningMs: null,
    flowMs: null, reasoningHidden: false, upBytes: 0, downBytes: 0, imageFilesSaved: 0, compaction: null,
    tries: 1, failed: false, canceled: false, ...values }
}

function commit(ledger: CenterLedger, id: string, rows: UsageRow[], hasMore = false,
  snapshots: Pick<PageSubmission, 'runtime' | 'activity'> = {}) {
  const { revision, timeZone } = ledger.checkpoint(id)
  const calendar = createCalendar(timeZone)
  const summaries = new Map<string, Summary>()
  for (const item of rows) {
    const { model, agent, sessionKey } = item
    const hour = calendar.hourStart(Date.parse(item.t))
    const key: BucketKey = { hour, model, agent }
    const id = summaryId(key)
    const totals = usageTotals(item)
    const previous = summaries.get(id)
    if (previous && !('sessionKey' in previous)) {
      addTotals(previous.totals, totals)
      if (sessionKey !== null) for (const metric of sessionMetricKeys) previous.sessionTotals[metric] += totals[metric]
    } else {
      const sessionTotals = emptySessionTotals()
      if (sessionKey !== null) for (const metric of sessionMetricKeys) sessionTotals[metric] = totals[metric]
      summaries.set(id, { ...key, totals: usageTotals(item), sessionTotals })
    }
    if (sessionKey !== null) {
      const session = summaries.get(sessionKey)
      if (session && 'sessionKey' in session) {
        session.firstHour = Math.min(session.firstHour, hour)
        session.lastHour = Math.max(session.lastHour, hour)
        if (!session.models.includes(model) && session.models.length < 3) session.models.push(model)
        addTotals(session.totals, totals)
      } else {
        summaries.set(sessionKey, { sessionKey, agent, models: [model], firstHour: hour, lastHour: hour, totals })
      }
    }
  }
  return ledger.commit({ sourceId: id, revision, nextCursor: `fixture-${revision}`, hasMore,
    upserts: [...summaries.values()], removals: [], ...snapshots })
}

function register(ledger: CenterLedger) {
  const id = crypto.randomUUID()
  ledger.editSource({ action: 'create', revision: ledger.managementSnapshot().revision,
    registration: { id, name: 'Windows 模拟来源', digest: id.replaceAll('-', '').repeat(2), enabled: true, seenAt: null } })
  return id
}

function request(dashboard: ReturnType<typeof createDashboard>, path: string, params: Record<string, string> = {}) {
  return dashboard(new URL(`http://127.0.0.1/api/${path}?${new URLSearchParams(params)}`), new AbortController().signal)
}

test('queries published device, agent and model aggregates across the repeated DST hour', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'America/New_York')
  try {
    const remoteId = register(ledger)
    commit(ledger, 'local', [
      row(1, window.from),
      row(2, windowInside, { handedOn: true, cost: 0 }),
      row(3, '2026-11-01T01:15:00-05:00', { agent: 'claude', model: 'gpt-5-mini', cost: null, cacheUnknown: true, status: null }),
      row(4, '2026-11-01T01:15:00-05:00', { agent: 'claude', model: 'gpt-5-mini', input: 0, output: 0, reasoning: 0, cost: null }),
      row(5, window.to),
    ], false, { runtime: { sampledAt: window.to, capacity: { requests: 0, waiting: 0 }, modelCount: 7, providerCount: 2 } })
    const dashboard = createDashboard(ledger, 'America/New_York', () => now)
    const before = await (await request(dashboard, 'usage', { ...window, sourceId: remoteId })).json()
    expect(before.sources[0]).toMatchObject({ transport: 'push', phase: 'backfill', freshness: 'new', hasPublishedData: false,
      totals: { priced: 0, unpriced: 0 }, speed: { tps: null, ttftSamples: 0 }, buckets: [], heatmap: [] })
    commit(ledger, remoteId, [row(1, windowInside, { input: 42 }), row(2, windowInside, { model: 'gpt-5-mini', input: 5 })])
    ledger.db.run('UPDATE sources SET last_seen_at = ? WHERE id = ?', ['2026-01-01T00:00:00Z', remoteId])
    const response = await request(dashboard, 'usage', { ...window, bucket: 'hour' })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.range).toEqual({ from: '2026-11-01T04:00:00.000Z', to: '2026-11-02T05:00:00.000Z', timeZone: 'America/New_York' })
    const [local, remote] = result.sources
    expect(local).toMatchObject({ transport: 'local', runtime: { modelCount: 7, providerCount: 2, capacity: { requests: 0, waiting: 0 } } })
    expect(local.totals).toMatchObject({ calls: 3, input: 30, output: 6, cacheRead: 12, cacheWrite: 16,
      reasoning: 3, cost: 0.125, priced: 2, unpriced: 1, cacheUnknownCalls: 1, cacheUnknownInput: 17 })
    expect(result.totals).toMatchObject({ calls: 5, input: 77, output: 10, cacheRead: 18, cacheWrite: 24 })
    expect(local.buckets).toHaveLength(25)
    expect(local.buckets[1]).toMatchObject({ from: '2026-11-01T01:00:00.000-04:00', to: '2026-11-01T01:00:00.000-05:00',
      totals: { calls: 0, input: 10, cost: 0, priced: 1, unpriced: 0 } })
    expect(local.buckets[2]).toMatchObject({ from: '2026-11-01T01:00:00.000-05:00', to: '2026-11-01T02:00:00.000-05:00',
      totals: { calls: 2, input: 10 }, models: [{ model: 'gpt-5-mini', totals: { calls: 2 } }], agents: [{ name: 'claude' }] })
    expect(local.heatmap).toEqual([{ slot: 144, tokens: 19, calls: 1 }, { slot: 145, tokens: 45, calls: 2 }])
    expect(local.models).toMatchObject([{ model: 'gpt-5-mini', totals: { calls: 2, priced: 0, unpriced: 1 } },
      { model: 'gpt-5', totals: { calls: 1, priced: 2, unpriced: 0 } }])
    expect(local.coverage).toEqual({ from: result.range.from, to: '2026-11-02T06:00:00.000Z' })
    expect(remote).toMatchObject({ id: remoteId, transport: 'push', phase: 'sync', freshness: 'offline',
      totals: { calls: 2, input: 47 }, lastSyncedAt: expect.any(String) })
    expect(remote.heatmap).toEqual([{ slot: 145, tokens: 65, calls: 2 }])
    expect(remote).not.toHaveProperty('activeGeneration')
    expect(remote).not.toHaveProperty('providers')
    expect(remote).not.toHaveProperty('credentialConfigured')
    ledger.db.run('UPDATE sources SET last_seen_at = ?, last_page_at = ? WHERE id = ?',
      [new Date(now).toISOString(), '2026-01-01T00:00:00Z', 'local'])
    const stalled = await (await request(dashboard, 'usage', { ...window, sourceId: 'local' })).json()
    expect(stalled.sources[0]).toMatchObject({ freshness: 'stalled', totals: { calls: 3, input: 30 } })
    const filtered = await (await request(dashboard, 'usage', { ...window, sourceId: 'local', agent: 'claude' })).json()
    expect(filtered.sources).toHaveLength(1)
    expect(filtered.sources[0]).toMatchObject({ id: 'local', totals: { calls: 2, input: 10, unpriced: 1 },
      heatmap: [{ slot: 145, tokens: 26, calls: 2 }] })
    expect(filtered.facets).toMatchObject({ agents: ['claude', 'codex'], models: ['gpt-5-mini'],
      sources: [{ id: 'local' }, { id: remoteId }] })
    const scoped = await (await request(dashboard, 'usage', { ...window, model: 'gpt-5' })).json()
    expect(scoped.totals).toMatchObject({ calls: 2, input: 62 })
    expect(scoped.facets).toMatchObject({ models: ['gpt-5', 'gpt-5-mini'], agents: ['codex'] })
  } finally {
    ledger.db.close()
  }
})

test('merges speed and TTFT samples across devices and trend dimensions', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const remote = register(ledger)
    const from = '2026-11-01T02:00:00Z'
    const secondHour = '2026-11-01T03:00:00Z'
    const range = { from, to: '2026-11-01T04:00:00Z', bucket: 'hour' }
    commit(ledger, 'local', [row(1, from, { output: 100, reasoning: 0, durationMs: 11_000, ttftMs: 1_000,
      upBytes: 700, downBytes: 100, compaction: false }),
      row(2, secondHour, { output: 50, reasoning: 0, durationMs: 2_500, ttftMs: 2_000 })])
    commit(ledger, remote, [
      ...Array.from({ length: 3 }, (_, index) => row(index + 1, from, { agent: 'claude', output: 100, reasoning: 0,
        durationMs: 3_000, ttftMs: 2_000, upBytes: 100, downBytes: 200, compaction: index === 0 })),
      row(4, secondHour, { model: 'gpt-5-mini', agent: 'claude', sessionFile: true, output: 2_000, durationMs: 20_000, reasoning: 0 }),
      row(5, secondHour, { model: 'gpt-5-mini', canceled: true, durationMs: 1_000, ttftMs: 100, output: 100, reasoning: 0 }),
    ])
    const dashboard = createDashboard(ledger, 'UTC', () => now)
    const result = await (await request(dashboard, 'usage', range)).json()
    expect(result.speed).toMatchObject({ speedSamples: 5, floorSamples: 1, floorTps: 100, rankRequests: 4,
      rankSpeedSamples: 4, ttftSamples: 5, meanTtftMs: 1800 })
    expect(result.speed.tps).toBeGreaterThan(98)
    expect(result.speed.tps).toBeLessThan(102)
    expect(result.speed.rankTps).toBeGreaterThan(98)
    expect(result.speed.rankTtftMs).toBeGreaterThan(1950)
    expect(result.speed.rankTtftMs).toBeLessThan(2050)
    expect(result.sources[0].buckets[0].speed).toMatchObject({ tps: 10, speedSamples: 1, meanTtftMs: 1000 })
    expect(result.buckets[0].speed).toMatchObject({ speedSamples: 4, ttftSamples: 4, meanTtftMs: 1750 })
    expect(result.buckets[0].speed.tps).toBeGreaterThan(98)
    expect(result.buckets[0].agents).toMatchObject([
      { name: 'claude', totals: { calls: 3, upBytes: 300, downBytes: 600 }, speed: { speedSamples: 3 } },
      { name: 'codex', totals: { calls: 1, upBytes: 700, downBytes: 100 }, speed: { tps: 10 } },
    ])
    expect(result.buckets[1].models).toMatchObject([
      { model: 'gpt-5-mini', speed: { floorTps: 100, floorSamples: 1, tps: null, ttftSamples: 0, rankTps: null } },
      { model: 'gpt-5', speed: { tps: 100, speedSamples: 1, rankTps: null } },
    ])
    expect(result.totals).toMatchObject({ upBytes: 1000, downBytes: 700, compactions: 1, compactionSamples: 4 })
    expect(result.models[0]).toMatchObject({ model: 'gpt-5', speed: { rankRequests: 4, rankSpeedSamples: 4 } })
    expect(result.totals).not.toHaveProperty('speedHistogram')
  } finally {
    ledger.db.close()
  }
})

test('returns zero-filled daily activity for 53 Monday-based weeks with dimension filters', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'America/New_York')
  try {
    const remote = register(ledger)
    const clock = Date.parse('2026-12-06T18:30:00Z')
    commit(ledger, 'local', [
      row(1, '2025-12-01T04:00:00Z'),
      row(2, '2025-12-01T05:00:00Z'),
      row(3, '2026-11-01T01:30:00-04:00'),
      row(4, '2026-11-01T01:30:00-05:00', { input: 20 }),
      row(5, '2026-12-06T18:00:00Z', { model: 'gpt-5-mini' }),
      row(6, '2026-12-06T18:00:00Z', { agent: 'claude' }),
    ])
    commit(ledger, remote, [row(1, '2026-11-01T01:30:00-04:00')])
    const dashboard = createDashboard(ledger, 'America/New_York', () => clock)
    const response = await request(dashboard, 'usage/heatmap', { sourceId: 'local', model: 'gpt-5', agent: 'codex' })
    expect(response.status).toBe(200)
    const result = await response.json()
    expect(result.range).toEqual({ from: '2025-12-01T05:00:00.000Z', to: new Date(clock).toISOString(), timeZone: 'America/New_York' })
    expect(result.days).toHaveLength(371)
    expect(result.days[0]).toMatchObject({ date: '2025-12-01', tokens: 19, calls: 1 })
    const repeated = result.days.find((day: { date: string }) => day.date === '2026-11-01')
    expect(repeated).toMatchObject({ from: '2026-11-01T00:00:00.000-04:00', to: '2026-11-02T00:00:00.000-05:00', tokens: 48, calls: 2 })
    expect(result.days.at(-1)).toMatchObject({ date: '2026-12-06', tokens: 0, calls: 0 })
    expect(result.days.filter((day: { calls: number }) => day.calls > 0)).toHaveLength(2)
    const all = await (await request(dashboard, 'usage/heatmap')).json()
    expect(all.days.find((day: { date: string }) => day.date === '2026-11-01').calls).toBe(3)
    expect(all.days.at(-1).calls).toBe(2)
    expect((await request(dashboard, 'usage/heatmap', { period: 'today' })).status).toBe(400)
  } finally {
    ledger.db.close()
  }
})

test('summarizes lifetime overlap and hourly session usage independently of pagination', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const range = { from: '2026-11-01T23:00:00Z', to: '2026-11-02T01:00:00Z' }
    const midnight = '2026-11-02T00:00:00Z'
    const remote = register(ledger)
    commit(ledger, 'local', [
      ...Array.from({ length: 51 }, (_, index) => row(index + 1, range.from, { cost: null })),
      row(52, midnight, { input: 50, cost: 0 }),
      row(53, midnight, { agent: 'other', cost: null }),
      row(54, midnight, { input: 1000, cost: 100, sessionKey: null }),
    ])
    const sessionKey = 'c'.repeat(64)
    commit(ledger, remote, [row(60, midnight, { agent: 'claude', cost: 1 }),
      row(61, '2026-11-01T22:00:00Z', { agent: 'claude', cost: 2, sessionKey }),
      row(62, range.from, { agent: 'claude', cost: null, sessionKey, model: 'gpt-5-mini' }),
      row(63, midnight, { agent: 'claude', cost: null, sessionKey, model: 'claude-sonnet-4-6' }),
      row(64, midnight, { agent: 'claude', cost: null, sessionKey, model: 'claude-haiku-4-5' }),
      row(65, range.to, { agent: 'claude', cost: 0, sessionKey }), row(66, range.to)])
    const dashboard = createDashboard(ledger, 'UTC', () => now)
    const sessions = (params: Record<string, string> = {}) => request(dashboard, 'usage/sessions', { ...range, ...params })

    const first = await (await sessions({ summary: '1' })).json()
    expect(first.rows).toHaveLength(50)
    expect(first.facets.agents).toEqual(['claude', 'codex', 'other'])
    expect(first.summary).toMatchObject({
      count: 55, grain: 'hour', totals: { calls: 59, priced: 4, unpriced: 55, cost: 3 },
      agents: [{ agent: 'codex', count: 52, totals: { calls: 52 } }, { agent: 'claude', count: 2, totals: { calls: 4 } },
        { agent: 'other', count: 1, totals: { calls: 1 } }],
      buckets: [{ count: 51, totals: { calls: 52, cacheRead: 156, cacheWrite: 208 } }, { count: 3, totals: { calls: 5, cost: 1 } }],
      heatmap: [{ slot: 0, tokens: 135, calls: 5 }, { slot: 167, tokens: 988, calls: 52 }],
    })
    expect(first.summary.models).toMatchObject([{ model: 'gpt-5', totals: { calls: 54 } },
      { model: 'claude-haiku-4-5', totals: { calls: 1 } }, { model: 'claude-sonnet-4-6', totals: { calls: 1 } },
      { model: 'gpt-5-mini', totals: { calls: 1 } }])
    expect(first.summary.top.tokens).toHaveLength(5)
    expect(first.summary.top.tokens[0]).toMatchObject({ title: null, totals: { calls: 5 }, models: ['gpt-5', 'gpt-5-mini', 'claude-sonnet-4-6'] })
    expect(first.summary.top.cost.map((item: { totals: { cost: number } }) => item.totals.cost)).toEqual([2, 1, 0])
    expect(first.summary.top.cost[0]).not.toHaveProperty('sessionKey')
    const rest = await (await sessions({ page: first.nextPage })).json()
    expect(rest).toMatchObject({ nextPage: null })
    expect(rest.rows).toHaveLength(5)
    expect(rest).not.toHaveProperty('summary')
    expect((await sessions({ page: first.nextPage, agent: 'codex' })).status).toBe(400)
    expect((await sessions({ page: first.nextPage, summary: '1' })).status).toBe(400)
    expect((await sessions({ summary: '0' })).status).toBe(400)
    expect((await sessions({ agent: 'a\nb' })).status).toBe(400)
    expect((await sessions({ model: 'gpt-5' })).status).toBe(400)

    const filtered = await (await sessions({ sourceId: 'local', agent: 'other', summary: '1' })).json()
    expect(filtered.rows).toHaveLength(1)
    expect(filtered.facets.agents).toEqual(['codex', 'other'])
    expect(filtered.summary).toMatchObject({ count: 1, totals: { priced: 0, unpriced: 1 }, top: { cost: [] },
      agents: [{ agent: 'other', count: 1 }], buckets: [{ count: 0 }, { count: 1 }] })
    const zero = await (await sessions({ sourceId: 'local', agent: 'codex', summary: '1' })).json()
    expect(zero.summary.top.cost).toMatchObject([{ totals: { priced: 1, cost: 0 } }])
  } finally {
    ledger.db.close()
  }
})

test('pages aggregate hours across tied devices and keeps the initial time window', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const remote = register(ledger)
    let clock = Date.parse('2026-11-02T00:30:00Z')
    const firstHour = '2026-11-01T01:00:00Z'
    const lastHour = '2026-11-02T00:00:00Z'
    commit(ledger, 'local', [row(1, firstHour), row(2, firstHour),
      row(3, firstHour, { model: 'gpt-5-mini' }), row(4, lastHour)])
    commit(ledger, remote, [row(1, firstHour)])
    const dashboard = createDashboard(ledger, 'UTC', () => clock)
    const fetchPage = async (params: Record<string, string> = {}) =>
      (await request(dashboard, 'usage/hours', { period: '24h', limit: '1', ...params })).json()
    const first = await fetchPage()
    expect(first.rows[0]).toMatchObject({ sourceId: 'local', from: '2026-11-02T00:00:00.000Z',
      to: '2026-11-02T00:30:00.000Z', agent: 'codex', model: 'gpt-5', totals: { calls: 1 } })
    clock += hourMs
    const second = await fetchPage({ page: first.nextPage })
    const third = await fetchPage({ page: second.nextPage })
    const fourth = await fetchPage({ page: third.nextPage })
    const all = [first, second, third, fourth]
    expect(all.map(item => item.range)).toEqual(Array(4).fill(first.range))
    const rows = all.flatMap(item => item.rows)
    expect(new Set(rows.map(item => JSON.stringify([item.sourceId, item.from, item.agent, item.model]))).size).toBe(4)
    expect(rows.map(item => item.totals.calls).sort()).toEqual([1, 1, 1, 2])
    expect(fourth.nextPage).toBe(null)
    expect(rows[0]).not.toHaveProperty('key')
    expect(await fetchPage({ model: 'gpt-5', page: first.nextPage })).toEqual({ error: { code: 'invalid_page' } })
    const sessions = await (await request(dashboard, 'usage/sessions', { period: '24h', page: first.nextPage })).json()
    expect(sessions).toEqual({ error: { code: 'invalid_page' } })
    const filtered = await (await request(dashboard, 'usage/hours', { period: 'all', sourceId: 'local', model: 'gpt-5-mini', agent: 'codex' })).json()
    expect(filtered.rows).toMatchObject([{ sourceId: 'local', model: 'gpt-5-mini', agent: 'codex', totals: { calls: 1 } }])
  } finally {
    ledger.db.close()
  }
})

test('pages tied sessions across sources with a private cursor scoped to the selection', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const remote = register(ledger)
    commit(ledger, 'local', [row(1, windowInside), row(2, windowInside, { model: 'gpt-5-mini' })])
    commit(ledger, remote, [row(1, windowInside, { model: 'claude-sonnet-4-6' })])
    const dashboard = createDashboard(ledger, 'UTC', () => now)
    const fetchPage = async (params: Record<string, string> = {}) =>
      (await request(dashboard, 'usage/sessions', { ...window, limit: '1', ...params })).json()
    const first = await fetchPage()
    const second = await fetchPage({ page: first.nextPage })
    const third = await fetchPage({ page: second.nextPage })
    expect([first, second, third].map(result => result.rows[0].models[0]).sort()).toEqual(['claude-sonnet-4-6', 'gpt-5', 'gpt-5-mini'])
    expect(third.nextPage).toBe(null)
    expect(first.rows[0]).toMatchObject({ title: null, totals: { calls: 1, durationMs: 250 } })
    expect(first.rows[0]).not.toHaveProperty('sessionKey')
    expect(first.rows[0]).not.toHaveProperty('rowKey')
    expect(first.rows[0]).not.toHaveProperty('timeMs')
    expect(Buffer.from(first.nextPage, 'base64url').toString()).not.toContain(row(2, windowInside).rowKey)
    expect(await fetchPage({ sourceId: remote, page: first.nextPage })).toEqual({ error: { code: 'invalid_page' } })
    expect(await fetchPage({ page: 'a'.repeat(72) })).toEqual({ error: { code: 'invalid_page' } })
  } finally {
    ledger.db.close()
  }
})

test('matches cached activity by complete preset dates and exposes known zero and partial coverage', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'Asia/Shanghai')
  try {
    const remote = register(ledger)
    const stale = register(ledger)
    const sampledAt = '2026-12-08T01:30:00Z'
    commit(ledger, 'local', [row(1, '2026-12-05T01:30:00Z')], false, { activity: { sampledAt, periods: [
      { period: '7d', from: '2026-12-02', to: '2026-12-08', activeSeconds: 0, projectCount: 0 },
      { period: 'all', from: '2020-01-01', to: '2026-12-08', activeSeconds: 500, projectCount: 4 },
    ] } })
    commit(ledger, remote, [], false, { activity: { sampledAt: '2026-12-08T02:00:00Z', periods: [
      { period: '7d', from: '2026-12-02', to: '2026-12-08', activeSeconds: 42, projectCount: 2 },
      { period: 'all', from: '2022-03-01', to: '2026-12-08', activeSeconds: 200, projectCount: 3 },
    ] } })
    commit(ledger, stale, [], false, { activity: { sampledAt: '2026-12-07T02:00:00Z', periods: [
      { period: '7d', from: '2026-12-01', to: '2026-12-07', activeSeconds: 100, projectCount: 10 },
    ] } })
    const dashboard = createDashboard(ledger, 'Asia/Shanghai', () => now)
    const query = async (params: Record<string, string>) => (await request(dashboard, 'usage/sessions', { summary: '1', ...params })).json()
    const allDevices = await query({ period: '7d' })
    expect(allDevices.summary.activity).toEqual({ activeSeconds: 42, projectCount: 2, coveredSources: 2, totalSources: 3, sampledAt })
    const local = await query({ period: '7d', sourceId: 'local' })
    expect(local.summary.activity).toEqual({ activeSeconds: 0, projectCount: 0, coveredSources: 1, totalSources: 1, sampledAt })
    expect((await query({ period: 'all' })).summary.activity).toMatchObject({ activeSeconds: 700, projectCount: 7, coveredSources: 2 })
    for (const params of [{ period: '7d', agent: 'codex' }, { period: 'today' }, { period: '24h' }, { ...window, period: 'custom' }]) {
      expect((await query(params as Record<string, string>)).summary.activity).toMatchObject({ activeSeconds: null, projectCount: null, coveredSources: 0, totalSources: 3, sampledAt: null })
    }
    commit(ledger, 'local', [], false, { activity: null })
    expect((await query({ period: '7d' })).summary.activity).toMatchObject({ coveredSources: 1, activeSeconds: 42 })
  } finally {
    ledger.db.close()
  }
})

test('includes known zero prices and separates missing prices', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const remote = register(ledger)
    commit(ledger, 'local', [row(1, windowInside, { input: 0, output: 0, reasoning: 0, cost: 0 })])
    commit(ledger, remote, [row(1, windowInside, { input: 0, output: 0, reasoning: 0, cacheWrite: 0 }),
      row(2, windowInside, { input: 0, output: 0, cacheRead: 0, reasoning: 0, cost: null })])
    const dashboard = createDashboard(ledger, 'UTC', () => now)
    const result = await (await request(dashboard, 'usage', { ...window, bucket: 'hour' })).json()
    const expected = { cost: 0.125, priced: 1, unpriced: 0, cacheRead: 3, cacheWrite: 4 }
    const source = result.sources.find((source: { id: string }) => source.id === remote)
    expect(source.totals).toMatchObject(expected)
    expect(source.models).toMatchObject([{ model: 'gpt-5', totals: expected }])
    expect(source.buckets[1].totals).toMatchObject(expected)
    expect(source.buckets[0].totals).toMatchObject({ cost: 0, priced: 0, unpriced: 0 })
    expect(result.sources[0].totals).toMatchObject({ cost: 0, priced: 1, unpriced: 0 })
  } finally {
    ledger.db.close()
  }
})

test('keeps prior history visible during rebuild and switches all endpoints to the published generation', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'UTC')
  try {
    const original = row(1, windowInside)
    commit(ledger, 'local', [original])
    ledger.recover({ sourceId: 'local', revision: ledger.checkpoint('local').revision, reason: 'cursor_expired' })
    commit(ledger, 'local', [row(1, window.from, { rowKey: 'a'.repeat(64), model: 'gpt-5-mini', input: 3 })], true)
    const dashboard = createDashboard(ledger, 'UTC')
    const during = await (await request(dashboard, 'usage', window)).json()
    expect(during.sources[0]).toMatchObject({ freshness: 'rebuilding', hasPublishedData: true, totals: { input: 10 } })
    const duringRows = await (await request(dashboard, 'usage/sessions', window)).json()
    expect(duringRows.rows[0].models[0]).toBe(original.model)
    expect((await (await request(dashboard, 'usage/hours', window)).json()).rows).toMatchObject([{ model: original.model }])
    commit(ledger, 'local', [])
    const after = await (await request(dashboard, 'usage', window)).json()
    expect(after.sources[0]).toMatchObject({ freshness: 'current', gap: { missingRows: 1 }, totals: { input: 3 } })
    const afterRows = await (await request(dashboard, 'usage/sessions', window)).json()
    expect(afterRows.rows[0].models[0]).toBe('gpt-5-mini')
    expect((await (await request(dashboard, 'usage/hours', window)).json()).rows).toMatchObject([{ model: 'gpt-5-mini' }])
  } finally {
    ledger.db.close()
  }
})

test('uses natural 90 days and automatically switches long all-history to Monday weeks', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'Asia/Shanghai')
  try {
    const earliest = '2023-01-05T02:00:00Z'
    commit(ledger, 'local', [row(1, earliest), row(2, '2026-12-07T02:00:00Z')])
    const dashboard = createDashboard(ledger, 'Asia/Shanghai', () => now)
    const all = await (await request(dashboard, 'usage', { period: 'all' })).json()
    expect(all).toMatchObject({ grain: 'week', range: { from: new Date(earliest).toISOString() }, totals: { calls: 2 } })
    expect(all.buckets[0]).toMatchObject({ from: '2023-01-05T10:00:00.000+08:00', to: '2023-01-09T00:00:00.000+08:00', totals: { calls: 1 } })
    expect(all.buckets.at(-1)).toMatchObject({ from: '2026-12-07T00:00:00.000+08:00', totals: { calls: 1 } })
    const sessions = await (await request(dashboard, 'usage/sessions', { period: 'all', summary: '1' })).json()
    expect(sessions.summary).toMatchObject({ grain: 'week', count: 2 })
    const recent = await (await request(dashboard, 'usage', { period: '90d' })).json()
    expect(recent).toMatchObject({ grain: 'day', totals: { calls: 1 } })
    expect(recent.buckets).toHaveLength(90)
  } finally {
    ledger.db.close()
  }
})

test('validates whole local hours, periods, details and trend limits', async () => {
  const ledger = createCenterLedger(':memory:', undefined, [], true, 'Asia/Shanghai')
  try {
    const dashboard = createDashboard(ledger, 'Asia/Shanghai', () => now)
    const invalid: Record<string, string>[] = [
      { from: '2026-02-30T04:00:00Z', to: window.to },
      { from: '2026-11-01T04:00:00', to: window.to },
      { from: '2026-11-01T04:00:00.0001Z', to: window.to },
      { ...window, period: '7d' }, { ...window, from: '2026-11-01T04:30:00Z' },
      { period: 'custom', from: window.from }, { period: 'custom' }, { period: '4d' },
      { via: 'through' }, { bucket: 'month' }, { agent: 'a\nb' },
    ]
    for (const params of invalid) expect((await request(dashboard, 'usage', params)).status).toBe(400)
    const wide = { from: '2026-01-01T00:00:00+08:00', to: window.to }
    const trend = await request(dashboard, 'usage', { ...wide, bucket: 'hour' })
    expect(trend.status).toBe(400)
    expect(await trend.json()).toEqual({ error: { code: 'bucket_range_too_large' } })
    const summary = await (await request(dashboard, 'usage', { ...wide, period: 'custom' })).json()
    expect(summary.sources[0]).toMatchObject({ freshness: 'new', hasPublishedData: false, totals: { calls: 0 }, buckets: [] })
    expect(summary.grain).toBe('day')
    expect((await request(dashboard, 'usage/sessions', { ...wide, limit: '101' })).status).toBe(400)
    expect((await request(dashboard, 'usage/hours', { ...wide, limit: '0' })).status).toBe(400)
    expect((await request(dashboard, 'usage/hours', { ...wide, summary: '1' })).status).toBe(400)
    expect((await request(dashboard, 'usage', { sourceId: crypto.randomUUID() })).status).toBe(404)
  } finally {
    ledger.db.close()
  }
})

test('calendar preserves real local hour and Monday week boundaries through offset changes', () => {
  expect(readTimeZone('+05:30')).toBe(null)
  expect(readTimeZone('Not/AZone')).toBe(null)
  expect(readTimeZone('UTC')).toBe('UTC')
  const kolkata = createCalendar('Asia/Kolkata')
  const instant = Date.parse('2026-01-01T21:00:00Z')
  expect(kolkata.period('today', instant)).toEqual({ from: Date.parse('2026-01-01T18:30:00Z'), to: instant })
  expect(kolkata.period('7d', instant)).toEqual({ from: Date.parse('2025-12-26T18:30:00Z'), to: instant })
  const newYork = createCalendar('America/New_York')
  const springDay = { from: Date.parse('2026-03-08T05:00:00Z'), to: Date.parse('2026-03-09T04:00:00Z') }
  expect(newYork.buckets(springDay, 'day')).toEqual([springDay])
  expect(newYork.buckets(springDay, 'hour')).toHaveLength(23)
  const springWeek = { from: Date.parse('2026-03-02T05:00:00Z'), to: Date.parse('2026-03-09T04:00:00Z') }
  expect(newYork.buckets(springWeek, 'week')).toEqual([springWeek])
  for (const instant of ['2026-03-08T08:30:00Z', '2026-11-01T06:00:00Z', '2026-11-01T06:30:00Z']) {
    const time = Date.parse(instant)
    const range = newYork.period('24h', time)
    const buckets = newYork.buckets(range, 'hour')!
    expect(buckets).toHaveLength(24)
    expect(buckets[23].from).toBe(newYork.hourStart(time))
    expect(buckets[0].from).toBe(newYork.hourStart(time) - 23 * hourMs)
  }
  const lordHowe = createCalendar('Australia/Lord_Howe')
  const halfHourChange = { from: Date.parse('2026-04-04T14:00:00Z'), to: Date.parse('2026-04-04T16:30:00Z') }
  expect(lordHowe.buckets(halfHourChange, 'hour')?.map(({ from, to }) => [lordHowe.format(from), lordHowe.format(to)])).toEqual([
    ['2026-04-05T01:00:00.000+11:00', '2026-04-05T01:30:00.000+10:30'],
    ['2026-04-05T01:30:00.000+10:30', '2026-04-05T02:00:00.000+10:30'],
    ['2026-04-05T02:00:00.000+10:30', '2026-04-05T03:00:00.000+10:30'],
  ])
  expect(lordHowe.buckets(lordHowe.period('24h', halfHourChange.to), 'hour')).toHaveLength(24)
  const kathmandu = createCalendar('Asia/Kathmandu')
  expect(kathmandu.weekHour(Date.parse('2026-11-01T18:15:00Z')).slot).toBe(0)
  expect(kathmandu.weekHour(Date.parse('2026-11-01T18:14:59Z')).slot).toBe(167)
})
