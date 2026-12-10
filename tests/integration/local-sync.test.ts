import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCenterLedger, openCenterLedger } from '../../src/center/ledger.ts'
import { createDashboard } from '../../src/center/dashboard.ts'
import { createIngest } from '../../src/center/ingest.ts'
import { startCenter } from '../../src/center/runtime.ts'
import { createDiagnostics } from '../../src/diagnostics.ts'
import { isPrivateAddress } from '../../src/gateway/address.ts'
import { openReportingTarget } from '../../src/gateway/reporting.ts'
import { readStateJson, writeStateJson } from '../../src/state/store.ts'
import { aggregateVersion, openAggregate, type AggregateStore } from '../../src/sync/aggregate.ts'
import { mapNativePage } from '../../src/sync/mapping.ts'
import { runSynchronization, synchronizeRound } from '../../src/sync/runner.ts'
import { startSource } from '../../src/sync/sender.ts'
import { makeRuntimeSnapshot } from '../../src/sync/runtime-snapshot.ts'
import { ingestPaths, readPageSubmission, type Checkpoint } from '../../src/sync/protocol.ts'
import { addTotals, emptyTotals, speedStats, usageTotals } from '../../src/sync/summary.ts'
import type { SessionActivitySnapshot } from '../../src/sync/session-activity.ts'

function nativeRow(seq: number, id: string, origin = 'gateway') {
  return {
    id: `u_${id.repeat(20)}`, seq, origin, t: '2026-11-25T13:59:01.123456789+08:00',
    agent: 'codex', provider: 'fixture-private-provider', model: 'gpt-5.2', in: 13, out: 5, cache_read: 2, cache_write: 1, priced: true, cost: 0,
    status: origin === 'session' ? 0 : 200, ms: 0,
    original_ids: { session_id: 'fixture-private-identifier' }, providerAccount: 'fixture-account',
  }
}

const fixtureSecret = 'a'.repeat(64)

function createLegacyAggregate(path: string, version: number, secret = fixtureSecret) {
  const db = new Database(path)
  db.exec(`CREATE TABLE IF NOT EXISTS progress (id INTEGER PRIMARY KEY, centerId TEXT NOT NULL, generation INTEGER NOT NULL,
    cursor TEXT NOT NULL, timeZone TEXT NOT NULL, pending TEXT) STRICT;
    CREATE TABLE IF NOT EXISTS secret (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS contributions (row_key TEXT PRIMARY KEY, seq INTEGER NOT NULL,
      bucket_key TEXT, session_key TEXT, data TEXT) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS by_bucket ON contributions(bucket_key);
    CREATE INDEX IF NOT EXISTS by_session ON contributions(session_key);`)
  db.run('INSERT INTO secret VALUES (1, ?)', [secret])
  db.exec(`PRAGMA user_version = ${version}`)
  return db
}

function populateLegacyAggregate(db: Database, checkpoint: Checkpoint) {
  db.run('INSERT INTO progress VALUES (1, ?, ?, ?, ?, ?)', [checkpoint.centerId, checkpoint.generation,
    'old-progress', checkpoint.timeZone, JSON.stringify({ revision: checkpoint.revision, nextCursor: 'old-pending' })])
  const rowKey = createHash('sha256').update('u_' + 'a'.repeat(20)).digest('hex')
  db.run('INSERT INTO contributions VALUES (?, ?, ?, ?, ?)', [rowKey, 99, 'old-bucket', 'old-session', JSON.stringify({ obsolete: true })])
}

test('the local collector resumes from its committed page and applies late events and tombstones', async () => {
  const ledger = createCenterLedger(':memory:')
  const aggregate = openAggregate(':memory:')
  const sourceId = 'local'
  const readCursors: string[] = []
  let expire = false
  let resized = false
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
    const url = new URL(request.url)
    const cursor = url.searchParams.get('cursor')
    if (url.pathname !== '/v1/magpie/usage/requests' || cursor === null) return new Response(null, { status: 404 })
    expect(Array.from(url.searchParams.keys())).toEqual(['computer', 'cursor', 'limit'])
    readCursors.push(cursor)
    if (expire && cursor === 'third') return Response.json({ error: { code: 'cursor_expired' } }, { status: 410 })
    if (cursor === 'start' && !expire && !resized) {
      resized = true
      return new Response(' '.repeat(1024 * 1024 + 1))
    }
    if (cursor === 'start') return Response.json({ rows: [nativeRow(1, 'a'), { ...nativeRow(2, 'b', 'reported'), in: 21 }],
      deleted: [], next_cursor: expire ? 'rebuilt' : 'second', has_more: false })
    expect(cursor).toBe('second')
    return Response.json({ rows: [{ ...nativeRow(3, 'c', 'session'), in: 31 }], deleted: [{ id: 'u_' + 'a'.repeat(20), seq: 4 }],
      next_cursor: 'third', has_more: false })
  } })
  const target = { checkpoint: () => ledger.checkpoint(sourceId), commit: ledger.commit, recover: ledger.recover }
  const buckets = () => ledger.db.query(`SELECT agent, model, json_extract(totals, '$.calls') AS calls,
    json_extract(totals, '$.input') AS input FROM usage_buckets ORDER BY agent, model`).all()
  const expected = (input: number) => [{ agent: 'codex', model: 'gpt-5.2', calls: 2, input }]
  try {
    const round = () => synchronizeRound({ gateway: gateway.url, timeoutMs: 1_000, sourceId, aggregate }, target, () => {})
    expect(await round()).toMatchObject({ cursor: 'second', phase: 'sync' })
    expect(buckets()).toEqual(expected(34))
    expect((await round()).cursor).toBe('third')
    expect(readCursors).toEqual(['start', 'start', 'second'])
    expect(buckets()).toEqual(expected(52))
    expire = true
    expect(await round()).toMatchObject({ cursor: 'start', phase: 'rebuilding' })
    expect(buckets()).toEqual(expected(52))
    expect(await round()).toMatchObject({ cursor: 'rebuilt', phase: 'sync' })
    expect(buckets()).toEqual(expected(34))
  } finally {
    await gateway.stop(true)
    aggregate.close()
    ledger.db.close()
  }
})

test('projects reported metrics and keeps native identifiers out of summaries', () => {
  const ledger = createCenterLedger(':memory:')
  const aggregate = openAggregate(':memory:')
  try {
    const checkpoint = ledger.checkpoint('local')
    aggregate.reconcile(checkpoint)
    const native = { rows: [
      { ...nativeRow(1, 'a'), handed_on: true, reasoning: 4, cache_unknown: true },
      { ...nativeRow(2, 'b', 'reported'), priced: false },
      { ...nativeRow(3, 'c'), computer: 'another-instance' },
    ], deleted: [], next_cursor: 'first', has_more: false }
    const page = mapNativePage(native, checkpoint.cursor, 'fixture')
    expect(page.upserts).toMatchObject([
      { seq: 1, sessionFile: false, handedOn: true, reasoning: 4, cacheUnknown: true, cost: 0 },
      { seq: 2, sessionFile: false, handedOn: false, cost: null },
    ])
    expect(page.removals).toEqual([{ rowKey: createHash('sha256').update('u_' + 'c'.repeat(20)).digest('hex'), seq: 3 }])
    const submission = aggregate.prepare(checkpoint, native)
    const serialized = JSON.stringify(submission)
    for (const field of ['fixture-private-identifier', 'fixture-account', 'fixture-private-provider', '"origin"', '"provider"', 'rowKey', 'original_ids']) {
      expect(serialized).not.toContain(field)
    }
    const receipt = ledger.commit(submission)
    // The receipt is intentionally not acknowledged locally.
    expect(aggregate.reconcile(receipt.checkpoint)).toEqual({})
    const correction = aggregate.prepare(receipt.checkpoint, { rows: [{ ...nativeRow(4, 'a'), computer: 'another-instance' }, nativeRow(5, 'c')],
      deleted: [], next_cursor: 'second', has_more: false })
    expect(ledger.commit(correction)).toMatchObject({ upserted: 2, removed: 0 })
    expect(ledger.db.query("SELECT SUM(json_extract(totals, '$.calls')) AS calls FROM usage_buckets").get()).toEqual({ calls: 2 })
  } finally {
    aggregate.close()
    ledger.db.close()
  }
})

test('publishes and updates native titles independently of usage and clears them after consent revocation', async () => {
  const ledger = createCenterLedger(':memory:')
  const aggregate = openAggregate(':memory:')
  const title = { agent: 'codex', app: 'orca', id: 'fixture-private-identifier', title: 'Synthetic session title' }
  const dashboard = createDashboard(ledger, 'Asia/Shanghai')
  const request = async () => (await dashboard(new URL('http://127.0.0.1/api/usage/sessions?period=all&summary=1'), new AbortController().signal)).json()
  try {
    let checkpoint = ledger.checkpoint('local')
    aggregate.reconcile(checkpoint)
    const page = aggregate.prepare(checkpoint, { rows: [{ ...nativeRow(1, 'a'), client: 'orca' }], deleted: [], next_cursor: 'live', has_more: false })
    checkpoint = ledger.commit(page).checkpoint
    aggregate.acknowledge(page)
    expect((await request()).rows[0].title).toBeNull()
    const empty = { rows: [], deleted: [], next_cursor: 'live', has_more: false }
    const titles = aggregate.prepare(checkpoint, empty, null, undefined, [title, { ...title, id: 'unmatched-id' }])
    expect(titles.upserts).toEqual([])
    expect(titles.removals).toEqual([])
    expect(titles.sessionTitles).toEqual([{ sessionKey: expect.stringMatching(/^[a-f0-9]{64}$/), title: title.title }])
    expect(JSON.stringify(titles)).not.toContain(title.id)
    const entry = titles.sessionTitles![0]
    for (const invalid of [{ ...entry, title: 'bad\nline' }, { ...entry, title: 'x'.repeat(162) }, { ...entry, sessionKey: 'raw-id' }, { ...entry, id: 'private' }]) {
      expect(() => readPageSubmission({ ...titles, sessionTitles: [invalid] })).toThrow('invalid_page_row')
    }
    expect(() => readPageSubmission({ ...titles, sessionTitles: [entry, entry] })).toThrow('invalid_page_row')
    const receipt = ledger.commit(titles)
    expect(ledger.commit(titles)).toEqual(receipt)
    checkpoint = receipt.checkpoint
    expect(aggregate.reconcile(checkpoint)).toEqual({})
    const named = await request()
    expect(named.rows[0]).toMatchObject({ title: title.title, agent: 'codex', totals: { calls: 1 } })
    expect(named.rows[0]).not.toHaveProperty('sessionKey')
    expect(named.summary.top.tokens[0].title).toBe(title.title)
    expect(named.summary.top.cost[0].title).toBe(title.title)
    const rename = aggregate.prepare(checkpoint, empty, null, undefined, [{ ...title, title: 'Renamed title' }])
    checkpoint = ledger.commit(rename).checkpoint
    aggregate.acknowledge(rename)
    expect((await request()).rows[0].title).toBe('Renamed title')
    const revoked = aggregate.prepare(checkpoint, empty, null, undefined, null)
    expect(revoked.sessionTitles).toBeNull()
    checkpoint = ledger.commit(revoked).checkpoint
    aggregate.acknowledge(revoked)
    expect((await request()).rows[0]).toMatchObject({ title: null, totals: { calls: 1 } })
  } finally { aggregate.close(); ledger.db.close() }
})

test('sends large title lists in successive bounded pages and removes titles missing from the native list', () => {
  const ledger = createCenterLedger(':memory:')
  const aggregate = openAggregate(':memory:')
  try {
    let checkpoint = ledger.checkpoint('local')
    aggregate.reconcile(checkpoint)
    const titles = Array.from({ length: 501 }, (_, i) => ({ agent: 'codex', id: `fixture-session-${i}`, title: `Session ${i}` }))
    const rows = titles.map(({ id }, i) => ({ ...nativeRow(i + 1, 'a'), id: `u_${i.toString(16).padStart(20, '0')}`,
      original_ids: { session_id: id } }))
    for (let i = 0; i < rows.length; i += 100) {
      const page = aggregate.prepare(checkpoint, { rows: rows.slice(i, i + 100), deleted: [], next_cursor: `part-${i}`,
        has_more: i + 100 < rows.length }, null, undefined, titles)
      checkpoint = ledger.commit(page).checkpoint
      aggregate.acknowledge(page)
      if (page.hasMore) expect(page.sessionTitles).toBeUndefined()
      else expect(page.sessionTitles).toHaveLength(500)
    }
    const empty = { rows: [], deleted: [], next_cursor: checkpoint.cursor, has_more: false }
    const remaining = aggregate.prepare(checkpoint, empty, null, undefined, titles)
    expect(remaining.sessionTitles).toHaveLength(1)
    checkpoint = ledger.commit(remaining).checkpoint
    aggregate.acknowledge(remaining)
    expect(ledger.db.query('SELECT count(*) AS count FROM session_titles').get()).toEqual({ count: 501 })
    const removed = aggregate.prepare(checkpoint, empty, null, undefined, titles.slice(1))
    expect(removed.sessionTitles).toEqual([{ sessionKey: expect.stringMatching(/^[a-f0-9]{64}$/), title: null }])
    checkpoint = ledger.commit(removed).checkpoint
    aggregate.acknowledge(removed)
    expect(ledger.db.query('SELECT count(*) AS count FROM session_titles').get()).toEqual({ count: 500 })
    expect(ledger.db.query('SELECT count(*) AS count FROM session_summaries').get()).toEqual({ count: 501 })
  } finally { aggregate.close(); ledger.db.close() }
})

test('plots a session across its actual usage hours and removes corrected session attribution', async () => {
  const ledger = createCenterLedger(':memory:')
  const aggregate = openAggregate(':memory:')
  try {
    const start = '2026-11-25T23:10:00+08:00'
    const next = '2026-11-26T00:15:00+08:00'
    const first = { ...nativeRow(1, 'a'), t: start, in: 70, out: 10, agent: 'codex' }
    const second = { ...nativeRow(2, 'b'), t: next, in: 15, out: 5, priced: false, agent: 'codex' }
    const unrelated = { ...nativeRow(3, 'c'), t: next, in: 999, original_ids: {}, agent: 'codex' }
    const claude = { ...nativeRow(4, 'd'), t: next, in: 12, cost: 1, agent: 'claude' }
    const dashboard = createDashboard(ledger, 'Asia/Shanghai')
    const params = new URLSearchParams({ summary: '1', agent: 'codex', sourceId: 'local',
      from: '2026-11-25T23:00:00+08:00', to: '2026-11-26T01:00:00+08:00' })
    const request = async () => (await dashboard(new URL(`http://127.0.0.1/api/usage/sessions?${params}`), new AbortController().signal)).json()
    let checkpoint = ledger.checkpoint('local')
    aggregate.reconcile(checkpoint)
    const prepared = aggregate.prepare(checkpoint, { rows: [first, second, unrelated, claude],
      deleted: [], next_cursor: 'two-hours', has_more: false })
    const bucket = prepared.upserts.find(row => 'sessionTotals' in row)!
    expect(() => readPageSubmission({ ...prepared, upserts: [{ ...bucket, sessionTotals: { calls: 3 } }] })).toThrow('invalid_page_row')
    checkpoint = ledger.commit(prepared).checkpoint
    aggregate.acknowledge(prepared)
    expect((await request()).summary).toMatchObject({ count: 1, totals: { input: 85, output: 15 }, buckets: [
      { count: 0, totals: { input: 70, output: 10, cacheRead: 2, cacheWrite: 1, calls: 1, cost: 0, priced: 1, unpriced: 0 } },
      { count: 1, totals: { input: 15, output: 5, cacheRead: 2, cacheWrite: 1, calls: 1, cost: 0, priced: 0, unpriced: 1 } },
    ] })
    const correction = aggregate.prepare(checkpoint, { rows: [{ ...second, seq: 5, original_ids: {} }],
      deleted: [], next_cursor: 'corrected', has_more: false })
    ledger.commit(correction)
    expect((await request()).summary).toMatchObject({ count: 1, totals: { input: 70, output: 10 }, buckets: [
      { count: 1, totals: { input: 70, calls: 1 } },
      { count: 0, totals: { input: 0, calls: 0, unpriced: 0 } },
    ] })
    expect(ledger.db.query("SELECT SUM(json_extract(totals, '$.input')) AS input FROM usage_buckets").get()).toEqual({ input: 1096 })
  } finally {
    aggregate.close()
    ledger.db.close()
  }
})

test('reopens a pending summary and independently refreshes runtime and clears activity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mpu-summary-'))
  const path = join(directory, 'summary.sqlite')
  const ledger = createCenterLedger(':memory:')
  let aggregate = openAggregate(path)
  try {
    let checkpoint = ledger.checkpoint('local')
    aggregate.reconcile(checkpoint)
    const first = aggregate.prepare(checkpoint, { rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'ready', has_more: false })
    checkpoint = ledger.commit(first).checkpoint
    aggregate.acknowledge(first)
    const snapshot = makeRuntimeSnapshot({ requests: 4, waiting: 1, active: [{ session: 'private-content' }] }, {
      data: [
        { id: 'private-model-a', owned_by: 'private-owner' },
        { id: 'private-model-b', owned_by: 'private-owner' },
        { id: 'private-model-c', owned_by: 'private-other-owner' },
      ],
    }, '2026-11-27T08:00:00Z')
    const activity: SessionActivitySnapshot = { sampledAt: '2026-11-27T08:00:00Z', periods: [
      { period: 'today', from: '2026-11-27', to: '2026-11-27', activeSeconds: 123, projectCount: 2 },
    ] }
    const empty = aggregate.prepare(checkpoint, { rows: [], deleted: [], next_cursor: 'ready', has_more: false }, snapshot, activity)
    expect(JSON.stringify(empty)).not.toContain('private-')
    aggregate.close()
    aggregate = openAggregate(path)
    ledger.localEnabled(false)
    ledger.localEnabled(true)
    checkpoint = ledger.checkpoint('local')
    const { pending } = aggregate.reconcile(checkpoint)
    expect(pending).toEqual({ ...empty, revision: checkpoint.revision })
    const receipt = ledger.commit(pending!)
    aggregate.close()
    aggregate = openAggregate(path)
    expect(aggregate.reconcile(receipt.checkpoint)).toEqual({})
    expect(ledger.getSources()[0]).toMatchObject({ runtime: { capacity: { requests: 4, waiting: 1 }, modelCount: 3, providerCount: 2 }, activity })
    const refresh = aggregate.prepare(receipt.checkpoint, { rows: [], deleted: [], next_cursor: 'ready', has_more: false },
      { sampledAt: '2026-11-27T08:01:00Z', capacity: { requests: 2, waiting: 0 }, modelCount: null, providerCount: null })
    checkpoint = ledger.commit(refresh).checkpoint
    aggregate.acknowledge(refresh)
    expect(ledger.getSources()[0]).toMatchObject({ runtime: { capacity: { requests: 2, waiting: 0 } }, activity })
    const clear = aggregate.prepare(checkpoint, { rows: [], deleted: [], next_cursor: 'ready', has_more: false }, null, null)
    const cleared = ledger.commit(clear)
    expect(ledger.getSources()[0]).toMatchObject({ runtime: { capacity: { requests: 2, waiting: 0 } }, activity: null })
    expect(ledger.commit(clear)).toEqual(cleared)
    expect(ledger.db.query("SELECT SUM(json_extract(totals, '$.calls')) AS calls FROM usage_buckets").get()).toEqual({ calls: 1 })
  } finally {
    aggregate.close()
    ledger.db.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('uses the exact native single speed and separately merges fair-rank histograms and session floors', () => {
  const rows = [
    { ...nativeRow(1, 'a'), out: 50, ms: 2200, ttft_ms: 200, cache_unknown: true, up_bytes: 900, down_bytes: 50, image_files_saved: -20, compaction: false },
    { ...nativeRow(2, 'b'), out: 200, reasoning: 100, ms: 3000, ttft_ms: 500, first_text_ms: 1000, compaction: true },
    { ...nativeRow(3, 'c'), out: 300, reasoning: 200, ms: 3400, ttft_ms: 500, first_reasoning_ms: 400, first_text_ms: 1000 },
    { ...nativeRow(4, 'd'), out: 200, ms: 5000, ttft_ms: 2000, flow_ms: 100 },
    { ...nativeRow(5, 'e', 'session'), out: 400, reasoning: 200, ms: 1800, ttft_ms: 600 },
    { ...nativeRow(6, 'f', 'session'), agent: 'claude', out: 1200, ms: 2000 },
    { ...nativeRow(7, '7'), out: 500, ms: 3000, ttft_ms: 1000, status: 500, handed_on: true },
    { ...nativeRow(8, '8'), out: 500, ms: 3000, ttft_ms: 1000, status: 499, canceled: true },
  ]
  const contributions = mapNativePage({ rows, deleted: [], next_cursor: 'next', has_more: false }, 'start', 'fixture').upserts.map(usageTotals)
  expect(speedStats(contributions[0])).toMatchObject({ tps: 25, speedSamples: 1, floorTps: null, rankRequests: 0, meanTtftMs: 200 })
  expect(speedStats(contributions[1])).toMatchObject({ tps: 50, rankRequests: 1, rankSpeedSamples: 1 })
  expect(speedStats(contributions[2])).toMatchObject({ tps: 100, rankRequests: 1, rankSpeedSamples: 1 })
  expect(speedStats(contributions[3])).toMatchObject({ tps: null, rankRequests: 1, rankSpeedSamples: 0, meanTtftMs: 2000 })
  expect(speedStats(contributions[4])).toMatchObject({ tps: null, floorTps: 200_000 / 1200, rankSpeedSamples: 0 })
  expect(speedStats(contributions[5])).toMatchObject({ tps: null, floorTps: 600, rankRequests: 0 })
  const totals = emptyTotals()
  const originalHistogram = { ...contributions[0].speedHistogram }
  for (const contribution of contributions) addTotals(totals, contribution)
  expect(contributions[0].speedHistogram).toEqual(originalHistogram)
  const stats = speedStats(totals)
  expect(stats).toMatchObject({ speedSamples: 3, floorSamples: 2, ttftSamples: 5, meanTtftMs: 760, rankRequests: 4, rankSpeedSamples: 2 })
  expect(Math.abs(stats.tps! / 50 - 1)).toBeLessThan(0.011)
  expect(Math.abs(stats.rankTps! / 75 - 1)).toBeLessThan(0.011)
  expect(Math.abs(stats.rankTtftMs! / 550 - 1)).toBeLessThan(0.011)
  expect(Math.abs(stats.floorTps! / ((200_000 / 1200 + 600) / 2) - 1)).toBeLessThan(0.011)
  expect(totals).toMatchObject({ cacheUnknownInput: 16, cacheUnknownCalls: 1, upBytes: 900, downBytes: 50,
    imageFilesSaved: -20, compactions: 1, compactionSamples: 2, calls: 7, canceled: 1, fallbacks: 1 })
})

test('applies the native 100-token rank thresholds and uses bin medians even for a single ranked request', () => {
  const rows = [
    { ...nativeRow(1, 'a'), out: 99, ms: 3234, ttft_ms: 1234 },
    { ...nativeRow(2, 'b'), out: 100, ms: 3500, ttft_ms: 1234, reasoning: 1, first_text_ms: 1500 },
    { ...nativeRow(3, 'c'), out: 100, ms: 3234, ttft_ms: 1234 },
  ]
  const [short, hiddenReasoning, exact] = mapNativePage({ rows, deleted: [], next_cursor: 'next', has_more: false }, 'start', 'fixture')
    .upserts.map(row => speedStats(usageTotals(row)))
  expect(short).toMatchObject({ tps: 49.5, speedSamples: 1, meanTtftMs: 1234, rankRequests: 0, rankSpeedSamples: 0 })
  expect(hiddenReasoning).toMatchObject({ tps: 49.5, speedSamples: 1, rankRequests: 1, rankSpeedSamples: 0, rankTps: null, rankTtftMs: 1235 })
  expect(exact).toMatchObject({ tps: 50, speedSamples: 1, meanTtftMs: 1234, rankRequests: 1, rankSpeedSamples: 1, rankTtftMs: 1235 })
  expect(exact.rankTps!).toBeCloseTo(49.949819476077884, 10)
})

test('preserves incompatible local aggregate files and versions a fresh calculation store', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-aggregate-version-'))
  try {
    async function refuses(path: string, code: string) {
      await chmod(path, 0o600)
      const previous = await Bun.file(path).arrayBuffer()
      expect(() => openAggregate(path)).toThrow(code)
      expect(await Bun.file(path).arrayBuffer()).toEqual(previous)
    }
    for (const version of [0, 1]) {
      const path = join(directory, `unknown-${version}.sqlite`)
      const db = createLegacyAggregate(path, version)
      db.exec('DROP INDEX by_session; CREATE INDEX by_session ON contributions(bucket_key);')
      db.close()
      await refuses(path, 'aggregate_version_unsupported')
    }
    const unrelatedPath = join(directory, 'unrelated.sqlite')
    const unrelated = createLegacyAggregate(unrelatedPath, 0)
    unrelated.exec('CREATE TABLE unrelated(id INTEGER)')
    unrelated.close()
    await refuses(unrelatedPath, 'aggregate_version_unsupported')
    const futurePath = join(directory, 'future.sqlite')
    createLegacyAggregate(futurePath, aggregateVersion + 1).close()
    await refuses(futurePath, 'aggregate_version_unsupported')
    const corruptPath = join(directory, 'corrupt.sqlite')
    await Bun.write(corruptPath, 'synthetic damaged SQLite file')
    await refuses(corruptPath, 'aggregate_invalid')

    const path = join(directory, 'fresh.sqlite')
    openAggregate(path).close()
    const fresh = new Database(path)
    expect(fresh.query('PRAGMA user_version').get()).toEqual({ user_version: aggregateVersion })
    expect(fresh.query('SELECT count(*) AS count FROM __drizzle_migrations').get()).toEqual({ count: 2 })
    fresh.exec("UPDATE __drizzle_migrations SET hash = 'unexpected'")
    fresh.close()
    await refuses(path, 'aggregate_version_unsupported')
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('rebuilds both historical calculation schemas and retains usable anonymous session keys', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-aggregate-rebuild-'))
  const ledger = createCenterLedger(':memory:')
  try {
    const checkpoint = ledger.checkpoint('local')
    for (const version of [0, 1]) {
      const path = join(directory, `legacy-${version}.sqlite`)
      const db = createLegacyAggregate(path, version)
      populateLegacyAggregate(db, checkpoint)
      db.close()
      await chmod(path, 0o600)
      const aggregate = openAggregate(path)
      try {
        const fresh = new Database(path, { readonly: true })
        try {
          expect(fresh.query('PRAGMA user_version').get()).toEqual({ user_version: aggregateVersion })
          expect(fresh.query('SELECT * FROM secret').all()).toEqual([{ id: 1, value: fixtureSecret }])
          expect(fresh.query('SELECT * FROM progress').all()).toEqual([])
          expect(fresh.query('SELECT * FROM contributions').all()).toEqual([])
        } finally { fresh.close() }
        expect(aggregate.reconcile(checkpoint)).toEqual({})
        const page = { rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'fresh-history', has_more: false }
        const sessionKey = mapNativePage(page, 'start', fixtureSecret).upserts[0].sessionKey
        expect(aggregate.prepare(checkpoint, page).upserts).toContainEqual(expect.objectContaining({ sessionKey }))
      } finally { aggregate.close() }
    }
    for (const secret of ['unusable', null]) {
      const path = join(directory, `new-secret-${secret ?? 'missing'}.sqlite`)
      const db = createLegacyAggregate(path, 0, secret ?? fixtureSecret)
      if (secret === null) db.exec('DELETE FROM secret')
      db.close()
      await chmod(path, 0o600)
      openAggregate(path).close()
      const fresh = new Database(path, { readonly: true })
      try { expect(fresh.query<{ value: string }, []>('SELECT value FROM secret').get()?.value).toMatch(/^[a-f0-9]{64}$/u) }
      finally { fresh.close() }
    }
  } finally {
    ledger.db.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps a legacy source intact until a compatible active checkpoint, then resumes after a lost receipt and reload', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-aggregate-upgrade-'))
  const path = join(directory, 'summary.sqlite')
  const sourceId = crypto.randomUUID()
  const token = 'b'.repeat(64)
  const digest = createHash('sha256').update(token, 'ascii').digest('hex')
  const ledger = createCenterLedger(':memory:', crypto.randomUUID(), [{ id: sourceId, name: 'Fixture', enabled: true, digest, seenAt: null }])
  const old = createLegacyAggregate(path, 0)
  populateLegacyAggregate(old, ledger.checkpoint(sourceId))
  old.close(true)
  await chmod(path, 0o600)
  const original = await Bun.file(path).arrayBuffer()
  const ingest = createIngest(() => ledger, async () => { throw new Error('unexpected_enrollment') },
    async () => new Response(null, { status: 404 }))
  let mode: 'offline' | 'old' | 'new' = 'offline'
  let loseReceipt = true
  let checkpointRequests = 0
  let pageRequests = 0
  let aggregateOpens = 0
  const receiver = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const pathname = new URL(request.url).pathname
    if (pathname === ingestPaths.checkpoint) checkpointRequests++
    if (mode === 'offline') return new Response(null, { status: 503 })
    if (mode === 'old') return Response.json(ledger.checkpoint(sourceId))
    const result = await ingest(request)
    if (pathname === ingestPaths.pages) {
      pageRequests++
      if (loseReceipt) {
        expect(result.status).toBe(200)
        loseReceipt = false
        return new Response(null, { status: 503 })
      }
    }
    return result
  } })
  const nativeCursors: string[] = []
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    const cursor = searchParams.get('cursor')!
    nativeCursors.push(cursor)
    expect(searchParams.get('computer')).toBe('this')
    const first = cursor === 'start'
    if (!first) expect(cursor).toBe('first')
    return Response.json({ rows: [first ? nativeRow(1, 'a') : nativeRow(2, 'b')], deleted: [],
      next_cursor: first ? 'first' : 'second', has_more: false })
  } })
  let aggregate: AggregateStore | undefined
  let target = openReportingTarget(receiver.url, token, 1_000)
  const round = () => synchronizeRound({ gateway: gateway.url, timeoutMs: 1_000, sourceId, centerId: ledger.centerId,
    aggregate: () => {
      if (!aggregate) {
        aggregateOpens++
        aggregate = openAggregate(path)
      }
      return aggregate
    } }, target, () => {})
  try {
    await expect(round()).rejects.toMatchObject({ code: 'unavailable' })
    mode = 'old'
    await expect(round()).rejects.toMatchObject({ code: 'center_update_required' })
    mode = 'new'
    ledger.editSource({ action: 'update', id: sourceId, revision: ledger.managementSnapshot().revision, enabled: false })
    expect((await round()).phase).toBe('paused')
    expect(aggregateOpens).toBe(0)
    expect(await Bun.file(path).arrayBuffer()).toEqual(original)
    expect(nativeCursors).toEqual([])
    expect(pageRequests).toBe(0)
    expect(checkpointRequests).toBe(3)

    ledger.editSource({ action: 'update', id: sourceId, revision: ledger.managementSnapshot().revision, enabled: true })
    await expect(round()).rejects.toMatchObject({ code: 'unavailable' })
    expect(ledger.checkpoint(sourceId).cursor).toBe('first')
    aggregate!.close()
    aggregate = undefined
    target = openReportingTarget(receiver.url, token, 1_000)
    expect(await round()).toMatchObject({ cursor: 'second', phase: 'sync' })
    expect(nativeCursors).toEqual(['start', 'first'])
    expect(aggregateOpens).toBe(2)
    expect(checkpointRequests).toBe(5)
    expect(pageRequests).toBe(2)
    const sessionKey = mapNativePage({ rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'first', has_more: false },
      'start', fixtureSecret).upserts[0].sessionKey
    expect(ledger.db.query(`SELECT session_key AS sessionKey, json_extract(totals, '$.calls') AS calls
      FROM session_summaries WHERE source_id = ?`).all(sourceId)).toEqual([{ sessionKey, calls: 2 }])
  } finally {
    aggregate?.close()
    ledger.db.close()
    await Promise.all([receiver.stop(true), gateway.stop(true)])
    await rm(directory, { recursive: true, force: true })
  }
})

test('an upgraded calculation store asks a progressed center to rebuild before sending fresh history', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-aggregate-restart-'))
  const path = join(directory, 'summary.sqlite')
  const ledger = createCenterLedger(':memory:')
  const sourceId = 'local'
  let checkpoint = ledger.checkpoint(sourceId)
  const initial = openAggregate(':memory:')
  initial.reconcile(checkpoint)
  checkpoint = ledger.commit(initial.prepare(checkpoint, { rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'previous', has_more: false })).checkpoint
  initial.close()
  const old = createLegacyAggregate(path, 1)
  populateLegacyAggregate(old, checkpoint)
  old.close(true)
  await chmod(path, 0o600)
  const aggregate = openAggregate(path)
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    expect(searchParams.get('cursor')).toBe('start')
    return Response.json({ rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'rebuilt', has_more: false })
  } })
  try {
    const target = { checkpoint: () => ledger.checkpoint(sourceId), commit: ledger.commit, recover: ledger.recover }
    const round = () => synchronizeRound({ gateway: gateway.url, timeoutMs: 1_000, sourceId, aggregate }, target, () => {})
    expect(await round()).toMatchObject({ cursor: 'start', phase: 'rebuilding', generation: checkpoint.generation + 1 })
    expect(await round()).toMatchObject({ cursor: 'rebuilt', phase: 'sync' })
    expect(ledger.db.query("SELECT SUM(json_extract(totals, '$.calls')) AS calls FROM usage_buckets").get()).toEqual({ calls: 1 })
  } finally {
    aggregate.close()
    ledger.db.close()
    await gateway.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})

test('reports a damaged calculation file as a state failure after a valid checkpoint', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-aggregate-diagnostics-'))
  const path = join(directory, 'summary.sqlite')
  await Bun.write(path, 'synthetic damaged SQLite file')
  await chmod(path, 0o600)
  const ledger = createCenterLedger(':memory:')
  const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
  const stop = new AbortController()
  const update = diagnostics.update
  diagnostics.update = status => {
    update(status)
    if (status.collectorFailure) stop.abort()
  }
  try {
    await runSynchronization({ gateway: new URL('http://127.0.0.1:1'), timeoutMs: 1_000, sourceId: 'local', signal: stop.signal,
      aggregate: () => openAggregate(path) }, async () => ({ checkpoint: () => ledger.checkpoint('local'), commit: ledger.commit, recover: ledger.recover }), diagnostics)
    expect(diagnostics.getStatus()).toMatchObject({ collectorPhase: 'blocked', collectorFailure: { stage: 'state', code: 'aggregate_invalid' } })
    expect(await Bun.file(path).text()).toBe('synthetic damaged SQLite file')
    expect(ledger.checkpoint('local').cursor).toBe('start')
  } finally {
    stop.abort()
    ledger.db.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('the source runtime retains enrollment and records the new center progress across upgrades', async () => {
  const address = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && isPrivateAddress(item.address))
  if (!address) return
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-sender-upgrade-'))
  const source = join(directory, 'source')
  const credentials = join(directory, 'credentials')
  await mkdir(source, { mode: 0o700 })
  await mkdir(credentials, { mode: 0o700 })
  const sourceId = crypto.randomUUID()
  const token = 'b'.repeat(64)
  const digest = createHash('sha256').update(token, 'ascii').digest('hex')
  const ledger = createCenterLedger(':memory:', crypto.randomUUID(), [{ id: sourceId, name: 'Fixture', enabled: true, digest, seenAt: null }])
  const checkpoint = ledger.checkpoint(sourceId)
  const path = join(source, `summary-${ledger.centerId}-${sourceId}.sqlite`)
  const old = createLegacyAggregate(path, 1)
  populateLegacyAggregate(old, checkpoint)
  old.close(true)
  await chmod(path, 0o600)
  let compatible = false
  let probes = 0
  const ingest = createIngest(() => ledger, async () => { throw new Error('unexpected_enrollment') }, async () => new Response(null, { status: 404 }))
  const receiver = Bun.serve({ hostname: address.address, port: 0, fetch(request) {
    if (new URL(request.url).pathname === ingestPaths.checkpoint) probes++
    return compatible ? ingest(request) : Response.json(ledger.checkpoint(sourceId))
  } })
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    expect(searchParams.get('cursor')).toBe('start')
    return Response.json({ rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'upgraded', has_more: false })
  } })
  const enrollmentFile = 'c'.repeat(64) + '.json'
  const centerUrl = receiver.url.href
  const binding = { version: 1, enrollmentFile, centerId: ledger.centerId, sourceId, centerUrl }
  async function runOnce() {
    const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
    const stop = new AbortController()
    const update = diagnostics.update
    diagnostics.update = status => {
      update(status)
      if (status.lastPageAt || status.collectorFailure) stop.abort()
    }
    const timeout = setTimeout(() => stop.abort(), 4000)
    try {
      await startSource(directory, { role: 'source', gateway: gateway.url, timeoutMs: 1_000, enrollmentFile }, diagnostics, async () => {}, stop.signal)
      return diagnostics.getStatus()
    } finally { clearTimeout(timeout) }
  }
  try {
    await writeStateJson(credentials, enrollmentFile, { version: 1, centerId: ledger.centerId, sourceId, centerUrl, token })
    await writeStateJson(source, 'sender.json', { ...binding, revision: checkpoint.revision, cursor: 'old-progress', lastSyncedAt: '2026-11-27T08:00:00Z' })
    const credentialFile = join(credentials, enrollmentFile)
    const previousCredentials = await Bun.file(credentialFile).arrayBuffer()
    const previousSender = await Bun.file(join(source, 'sender.json')).arrayBuffer()
    const previousAggregate = await Bun.file(path).arrayBuffer()
    expect(await runOnce()).toMatchObject({ collectorFailure: { code: 'center_update_required' } })
    expect(await Bun.file(path).arrayBuffer()).toEqual(previousAggregate)
    expect(await Bun.file(join(source, 'sender.json')).arrayBuffer()).toEqual(previousSender)

    compatible = true
    expect(await runOnce()).toMatchObject({ syncPhase: 'sync', collectorFailure: null })
    expect(probes).toBe(2)
    expect(await readStateJson(source, 'sender.json')).toMatchObject({ ...binding, cursor: 'upgraded', revision: ledger.checkpoint(sourceId).revision })
    expect(await Bun.file(credentialFile).arrayBuffer()).toEqual(previousCredentials)

    await Bun.write(path, 'synthetic damaged SQLite file')
    expect(await runOnce()).toMatchObject({ collectorPhase: 'blocked', collectorFailure: { stage: 'state', code: 'aggregate_invalid' } })
    expect(await Bun.file(credentialFile).arrayBuffer()).toEqual(previousCredentials)
  } finally {
    ledger.db.close(true)
    await Promise.all([receiver.stop(true), gateway.stop(true)])
    await rm(directory, { recursive: true, force: true })
  }
})

test('the center runtime upgrades its local calculation file when local collection is resumed', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-center-aggregate-'))
  const state = join(directory, 'push')
  await mkdir(state, { mode: 0o700 })
  const path = join(state, 'local-summary.sqlite')
  const centerPath = join(state, 'center.sqlite')
  const ledger = createCenterLedger(centerPath, crypto.randomUUID(), [], false)
  const old = createLegacyAggregate(path, 1)
  populateLegacyAggregate(old, ledger.checkpoint('local'))
  old.close(true)
  ledger.db.close(true)
  await chmod(path, 0o600)
  const original = await Bun.file(path).arrayBuffer()
  let requests = 0
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const { pathname, searchParams } = new URL(request.url)
    if (pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    requests++
    expect(searchParams.get('cursor')).toBe('start')
    return Response.json({ rows: [nativeRow(1, 'a')], deleted: [], next_cursor: 'upgraded', has_more: false })
  } })
  const diagnostics = createDiagnostics(crypto.randomUUID(), 'center')
  const stop = new AbortController()
  let runtime: Awaited<ReturnType<typeof startCenter>> | undefined
  const managementUrl = 'http://127.0.0.1/api/sources'
  try {
    runtime = await startCenter(directory, { role: 'center', gateway: gateway.url, timeoutMs: 1_000, timeZone: 'Asia/Shanghai',
      ingestHost: '', sourceAllowedCidrs: [] }, diagnostics, async () => {}, stop.signal)
    expect(await Bun.file(path).arrayBuffer()).toEqual(original)
    expect(requests).toBe(0)
    const { revision } = await (await runtime.manage(new Request(managementUrl))).json()
    const result = await runtime.manage(new Request(managementUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'local', enabled: true, revision }) }))
    expect(result.status).toBe(200)
    for (let attempt = 0; attempt < 100 && !diagnostics.getStatus().lastPageAt; attempt++) await Bun.sleep(20)
    expect(diagnostics.getStatus()).toMatchObject({ collectorPhase: 'ready', collectorFailure: null, syncPhase: 'sync' })
    expect(diagnostics.getStatus().lastPageAt).not.toBeNull()
    expect(requests).toBe(1)
    await runtime.close()
    runtime = undefined
    const fresh = new Database(path, { readonly: true })
    try {
      expect(fresh.query('PRAGMA user_version').get()).toEqual({ user_version: aggregateVersion })
      expect(fresh.query('SELECT value FROM secret').get()).toEqual({ value: fixtureSecret })
    } finally { fresh.close(true) }
    const reopened = openCenterLedger(centerPath)
    try { expect(reopened.checkpoint('local')).toMatchObject({ cursor: 'upgraded', phase: 'sync' }) }
    finally { reopened.db.close(true) }
  } finally {
    stop.abort()
    await runtime?.close()
    await gateway.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
})

test('bounds a backlog round and resumes its unpublished backfill from the confirmed page', async () => {
  const ledger = createCenterLedger(':memory:')
  const aggregate = openAggregate(':memory:')
  const sourceId = 'local'
  const cursors: (string | null)[] = []
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
    const url = new URL(request.url)
    if (url.pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    const cursor = url.searchParams.get('cursor')
    cursors.push(cursor)
    const sequence = cursor === 'start' ? 1 : Number(cursor) + 1
    return Response.json({ rows: [nativeRow(sequence, sequence.toString(16))],
      deleted: [], has_more: sequence < 7, next_cursor: String(sequence) })
  } })
  const target = {
    checkpoint: () => ledger.checkpoint(sourceId),
    commit: ledger.commit,
    recover: ledger.recover,
  }
  try {
    const round = () => synchronizeRound({ gateway: gateway.url, timeoutMs: 1_000, sourceId, aggregate }, target, () => {})
    expect(await round()).toMatchObject({ cursor: '5', phase: 'backfill', hasMore: true })
    expect(ledger.getSources()[0]?.activeGeneration).toBeNull()
    expect(cursors).toEqual(['start', '1', '2', '3', '4'])
    expect(await round()).toMatchObject({ cursor: '7', phase: 'sync', hasMore: false })
    expect(cursors).toEqual(['start', '1', '2', '3', '4', '5', '6'])
    expect(ledger.getSources()[0]?.activeGeneration).not.toBeNull()
    expect(ledger.db.query('SELECT count(*) AS count FROM usage_buckets').get()).toEqual({ count: 1 })
  } finally {
    await gateway.stop(true)
    aggregate.close()
    ledger.db.close()
  }
})
