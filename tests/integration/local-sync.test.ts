import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCenterLedger } from '../../src/center/ledger.ts'
import { createDashboard } from '../../src/center/dashboard.ts'
import { openAggregate } from '../../src/sync/aggregate.ts'
import { mapNativePage } from '../../src/sync/mapping.ts'
import { synchronizeRound } from '../../src/sync/runner.ts'
import { makeRuntimeSnapshot } from '../../src/sync/runtime-snapshot.ts'
import { readPageSubmission } from '../../src/sync/protocol.ts'

function nativeRow(seq: number, id: string, origin = 'gateway') {
  return {
    id: `u_${id.repeat(20)}`, seq, origin, t: '2026-11-25T13:59:01.123456789+08:00',
    model: 'fixture-model', in: 13, out: 5, cache_read: 2, cache_write: 1, priced: true, cost: 0,
    status: origin === 'session' ? 0 : 200, ms: 0,
    original_ids: { session_id: 'fixture-private-identifier' }, providerAccount: 'fixture-account',
  }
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
    if (cursor === 'start') return Response.json({ rows: [nativeRow(1, 'a'), nativeRow(2, 'b', 'reported')],
      deleted: [], next_cursor: expire ? 'rebuilt' : 'second', has_more: false })
    expect(cursor).toBe('second')
    return Response.json({ rows: [nativeRow(3, 'c', 'session')], deleted: [{ id: 'u_' + 'a'.repeat(20), seq: 4 }],
      next_cursor: 'third', has_more: false })
  } })
  const target = { checkpoint: () => ledger.checkpoint(sourceId), commit: ledger.commit, recover: ledger.recover }
  try {
    const round = () => synchronizeRound({ gateway: gateway.url, timeoutMs: 1_000, sourceId, aggregate }, target, () => {})
    expect(await round()).toMatchObject({ cursor: 'second', phase: 'sync' })
    expect(ledger.db.query('SELECT origin FROM usage_buckets ORDER BY origin').all()).toEqual([{ origin: 'gateway' }, { origin: 'reported' }])
    expect((await round()).cursor).toBe('third')
    expect(readCursors).toEqual(['start', 'start', 'second'])
    expect(ledger.db.query("SELECT origin, json_extract(totals, '$.calls') AS calls FROM usage_buckets ORDER BY origin").all())
      .toEqual([{ origin: 'reported', calls: 1 }, { origin: 'session', calls: 1 }])
    expire = true
    expect(await round()).toMatchObject({ cursor: 'start', phase: 'rebuilding' })
    expect(ledger.db.query('SELECT origin FROM usage_buckets ORDER BY origin').all()).toEqual([{ origin: 'reported' }, { origin: 'session' }])
    expect(await round()).toMatchObject({ cursor: 'rebuilt', phase: 'sync' })
    expect(ledger.db.query('SELECT origin FROM usage_buckets ORDER BY origin').all()).toEqual([{ origin: 'gateway' }, { origin: 'reported' }])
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
      { seq: 1, origin: 'gateway', handedOn: true, reasoning: 4, cacheUnknown: true, cost: 0 },
      { seq: 2, origin: 'reported', handedOn: false, cost: null },
    ])
    expect(page.removals).toEqual([{ rowKey: createHash('sha256').update('u_' + 'c'.repeat(20)).digest('hex'), seq: 3 }])
    const submission = aggregate.prepare(checkpoint, native)
    const serialized = JSON.stringify(submission)
    for (const field of ['fixture-private-identifier', 'fixture-account', 'rowKey', 'durationMs\":null', 'original_ids']) {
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
      { count: 0, totals: { input: 70, output: 10, calls: 1, cost: 0, priced: 1, unpriced: 0 } },
      { count: 1, totals: { input: 15, output: 5, calls: 1, cost: 0, priced: 0, unpriced: 1 } },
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

test('reopens a pending summary, distinguishes an empty cursor from a receipt, and merges runtime snapshots', async () => {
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
        { provider: 'synthetic', user: 'private-account', balance: '$25', windows: [{ name: '5h', used: 42 }] },
        { provider: 'synthetic', user: 'private-account', balance: '$11', windows: [{ name: '5h', used: 65 }] },
      ],
    }, { data: [{ id: 'demo' }] }, '2026-11-27T08:00:00Z')
    const empty = aggregate.prepare(checkpoint, { rows: [], deleted: [], next_cursor: 'ready', has_more: false }, snapshot)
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
    expect(ledger.getSources()[0]?.runtime).toMatchObject({ capacity: { requests: 4, waiting: 1 }, modelCount: 1,
      quotas: { windows: [{ provider: 'synthetic', name: '5h', used: 65 }], balances: [{ provider: 'synthetic', currency: 'USD', lowest: 11 }] } })
    expect(ledger.db.query("SELECT SUM(json_extract(totals, '$.calls')) AS calls FROM usage_buckets").get()).toEqual({ calls: 1 })
  } finally {
    aggregate.close()
    ledger.db.close()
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
