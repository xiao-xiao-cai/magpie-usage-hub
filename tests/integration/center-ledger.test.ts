import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmod, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCenterLedger, type CenterLedger, openCenterLedger } from '../../src/center/ledger.ts'
import { readPageSubmission, type Checkpoint, type PageSubmission } from '../../src/sync/protocol.ts'

import { emptySessionTotals, emptyTotals, summaryId, type BucketKey, type Summary } from '../../src/sync/summary.ts'

const recent = Date.parse('2026-11-27T19:00:00+08:00')
const older = Date.parse('2026-10-04T09:00:00-04:00')
const main: BucketKey = { hour: recent, model: 'gpt-5.2', agent: 'codex' }
const late: BucketKey = { ...main, hour: older }

function row(input = 8, key = main): Summary {
  return { ...key, totals: { ...emptyTotals(), calls: 1, input, output: 12, priced: 1 }, sessionTotals: emptySessionTotals() }
}

function page(checkpoint: Checkpoint, position: number, upserts: Summary[] = [], hasMore = false): PageSubmission {
  return { sourceId: checkpoint.sourceId, revision: checkpoint.revision, nextCursor: `fixture-cursor-${position}`,
    hasMore, upserts, removals: [] }
}

function visibleRows(ledger: CenterLedger, id: string) {
  return ledger.db.query(`SELECT bucket_key, time_ms, json_extract(totals, '$.input') AS input FROM usage_buckets
    JOIN sources ON sources.id = usage_buckets.source_id AND sources.active_generation = usage_buckets.generation
    WHERE id = ? ORDER BY usage_buckets.time_ms`).all(id)
}

function register(ledger: CenterLedger, number: number) {
  const id = crypto.randomUUID()
  ledger.editSource({ revision: ledger.managementSnapshot().revision, action: 'create',
    registration: { id, name: `来源 ${number}`, enabled: true, digest: number.toString(16).padStart(64, '0'), seenAt: null } })
  return id
}

function sourceProgress(ledger: CenterLedger) {
  return ledger.getSources().map(source => ({ ...source, ...ledger.readSyncProgress(source.id) }))
}

test('publishes complete source snapshots and replays late changes without mixing identical IDs', async () => {
  const ledger = createCenterLedger(':memory:')
  try {
    const sourceA = register(ledger, 7)
    const sourceB = register(ledger, 8)
    const sources = () => sourceProgress(ledger)
    expect(await sources()).toMatchObject([{ id: 'local' }, { id: sourceA, stagedRows: 0 }, { id: sourceB, stagedRows: 0 }])
    const staged = ledger.commit(page(ledger.checkpoint(sourceA), 1, [row()], true))
    expect(staged.checkpoint).toMatchObject({ phase: 'backfill', lastSyncedAt: null })
    expect(visibleRows(ledger, sourceA)).toEqual([])
    ledger.commit(page(ledger.checkpoint(sourceB), 1, [row(99)]))
    expect(await sources()).toMatchObject([{ id: 'local' }, { id: sourceA, stagedRows: 1, coverage: null },
      { id: sourceB, stagedRows: null, coverage: { count: 1 } }])
    const published = ledger.commit(page(staged.checkpoint, 2))
    expect(published.checkpoint).toMatchObject({ phase: 'sync', lastSyncedAt: expect.any(String) })
    expect(await sources()).toMatchObject([{ id: 'local' }, { id: sourceA, stagedRows: null, coverage: { count: 1 } },
      { id: sourceB, stagedRows: null, coverage: { count: 1 } }])
    const correction = ledger.commit(page(published.checkpoint, 3, [row(18),
      row(8, late)]))
    expect(correction.upserted).toBe(2)
    expect(visibleRows(ledger, sourceA)).toMatchObject([
      { bucket_key: summaryId(late), time_ms: older, input: 8 }, { bucket_key: summaryId(main), time_ms: recent, input: 18 },
    ])
    expect(ledger.commit({ ...page(correction.checkpoint, 4), removals: [main] }).removed).toBe(1)
    expect(() => ledger.commit({ ...page(ledger.checkpoint(sourceA), 5, [row()]), nextCursor: 'fixture-cursor-4' })).toThrow('invalid_page_progress')
    expect(visibleRows(ledger, sourceB)).toMatchObject([{ bucket_key: summaryId(main), input: 99 }])
    const current = ledger.checkpoint(sourceA)
    ledger.editSource({ revision: ledger.managementSnapshot().revision, action: 'update', id: sourceA, enabled: false })
    expect(() => ledger.commit(page(current, 5))).toThrow('source_paused')
    expect(visibleRows(ledger, sourceA)).toMatchObject([{ bucket_key: summaryId(late) }])
  } finally {
    ledger.db.close()
  }
})

test('rolls back rows if the checkpoint fails and confirms the retry once', () => {
  const ledger = createCenterLedger(':memory:')
  try {
    const source = register(ledger, 7)
    const checkpoint = ledger.checkpoint(source)
    const payload = page(checkpoint, 1, [row()])
    ledger.db.exec(`CREATE TEMP TRIGGER fixture_write_failure BEFORE UPDATE OF cursor ON sources
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`)
    expect(() => ledger.commit(payload)).toThrow('fixture write failure')
    expect(ledger.db.query('SELECT bucket_key FROM usage_buckets').all()).toEqual([])
    expect(ledger.checkpoint(source)).toEqual(checkpoint)
    ledger.db.exec('DROP TRIGGER fixture_write_failure')
    expect(ledger.commit(payload).upserted).toBe(1)
    expect(ledger.commit(payload).upserted).toBe(1)
    expect(() => ledger.commit({ ...payload, nextCursor: 'conflict' })).toThrow('checkpoint_conflict')
    expect(visibleRows(ledger, source)).toHaveLength(1)
  } finally {
    ledger.db.close()
  }
})

test('rejects invalid summary dimensions, removals, envelopes, runtime and histogram counts before committing', () => {
  const ledger = createCenterLedger(':memory:')
  try {
    const checkpoint = ledger.checkpoint('local')
    const payload = page(checkpoint, 1, [row()])
    const summary = row()
    const invalidPages = [
      { ...payload, provider: 'private' },
      { ...payload, upserts: [{ ...summary, origin: 'gateway' }] },
      { ...payload, upserts: [{ ...summary, model: 'private/gpt-5.2' }] },
      { ...payload, upserts: [{ ...summary, agent: 'private-agent' }] },
      { ...payload, upserts: [{ ...summary, totals: { ...summary.totals, credits: 1 } }] },
      { ...payload, upserts: [{ ...summary, totals: { ...summary.totals, speedHistogram: { '700': 1 } } }] },
      { ...payload, upserts: [{ ...summary, totals: { ...summary.totals, rankTtftHistogram: { 'private': 1 } } }] },
      { ...payload, upserts: [{ ...summary, totals: { ...summary.totals, cacheUnknownInput: 999 } }] },
      { ...payload, upserts: [], removals: [{ ...main, provider: 'private' }] },
      { ...payload, upserts: [], removals: [{ ...main, agent: 'private-agent' }] },
      { ...payload, upserts: [], removals: [{ sessionKey: 'A'.repeat(64) }] },
      { ...payload, upserts: [{ sessionKey: 'a'.repeat(64), agent: 'codex', firstHour: recent, lastHour: recent,
        models: ['private-label'], totals: emptyTotals() }] },
      { ...payload, runtime: { sampledAt: '2026-11-27T08:00:00Z', capacity: null, modelCount: 1, providerCount: 2 } },
      { ...payload, runtime: { sampledAt: '2026-11-27T08:00:00Z', capacity: null, modelCount: 1, providerCount: 1, quotas: {} } },
      { ...payload, runtime: { sampledAt: '2026-11-27T08:00:00Z', capacity: { requests: 1, waiting: 0, active: [] }, modelCount: null, providerCount: null } },
      { ...payload, activity: { sampledAt: '2026-11-27T08:00:00Z', periods: [], title: 'private' } },
      { ...payload, hasMore: true, activity: null },
    ]
    for (const invalid of invalidPages) {
      expect(() => readPageSubmission(invalid)).toThrow()
      expect(() => ledger.commit(invalid as PageSubmission)).toThrow()
    }
    expect(() => ledger.commit({ ...payload, upserts: [], removals: [{ ...main, hour: recent + 1 }] })).toThrow('invalid_page_row')
    expect(ledger.checkpoint('local')).toEqual(checkpoint)
    expect(visibleRows(ledger, 'local')).toEqual([])
    expect(ledger.commit(payload).upserted).toBe(1)
  } finally {
    ledger.db.close()
  }
})

test('keeps an expired snapshot visible during rebuild and waits for confirmation on a reset', async () => {
  const ledger = createCenterLedger(':memory:')
  try {
    const sourceId = register(ledger, 7)
    const current = () => sourceProgress(ledger)[1]
    const first = ledger.commit(page(ledger.checkpoint(sourceId), 2, [row(8, late), row()]))
    const rebuilding = ledger.recover({ sourceId, revision: first.checkpoint.revision, reason: 'cursor_expired' })
    expect(rebuilding).toMatchObject({ phase: 'rebuilding', cursor: 'start' })
    const staged = ledger.commit(page(rebuilding, 1, [row(20)], true))
    expect(await current()).toMatchObject({ id: sourceId, stagedRows: 1, coverage: { count: 2 } })
    expect(visibleRows(ledger, sourceId)).toMatchObject([{ bucket_key: summaryId(late) }, { bucket_key: summaryId(main), input: 8 }])
    const completed = ledger.commit(page(staged.checkpoint, 2))
    expect(await current()).toMatchObject({ id: sourceId, stagedRows: null, coverage: { count: 1 } })
    expect(visibleRows(ledger, sourceId)).toMatchObject([{ bucket_key: summaryId(main), input: 20 }])
    expect(ledger.getSources().find(source => source.id === sourceId)?.gap).toMatchObject({ missingRows: 1 })
    const reset = ledger.recover({ sourceId, revision: completed.checkpoint.revision, reason: 'cursor_reset' })
    expect(reset).toMatchObject({ phase: 'recovery_required', cursor: completed.checkpoint.cursor })
    expect(() => ledger.commit(page(reset, 3))).toThrow('source_recovery_required')
    ledger.editSource({ revision: ledger.managementSnapshot().revision, action: 'rebuild', id: sourceId })
    expect(ledger.checkpoint(sourceId)).toMatchObject({ phase: 'rebuilding', cursor: 'start' })
    expect(visibleRows(ledger, sourceId)).toHaveLength(1)
  } finally {
    ledger.db.close()
  }
})

test('rejects an unrecognized legacy schema and reopens a migrated ledger', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-center-ledger-'))
  const path = join(directory, 'center.sqlite')
  try {
    expect(() => openCenterLedger(path)).toThrow('ledger_missing')
    expect(await Bun.file(path).exists()).toBe(false)
    const old = new Database(path, { create: true })
    old.exec(`PRAGMA user_version = 6; CREATE TABLE old_data (value TEXT); INSERT INTO old_data VALUES ('keep');`)
    old.close()
    await chmod(path, 0o600)
    const before = await Bun.file(path).arrayBuffer()
    expect(() => openCenterLedger(path)).toThrow('ledger_version_unsupported')
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
    const freshPath = join(directory, 'fresh.sqlite')
    const fresh = createCenterLedger(freshPath)
    const id = fresh.centerId
    fresh.db.close(true)
    const reopened = openCenterLedger(freshPath)
    try {
      expect(reopened.centerId).toBe(id)
      expect(reopened.db.query('PRAGMA user_version').get()).toEqual({ user_version: 9 })
      expect(reopened.db.query<{ name: string }, []>('PRAGMA table_info(usage_buckets)').all().map(column => column.name))
        .toEqual(['source_id', 'generation', 'bucket_key', 'time_ms', 'agent', 'model', 'totals', 'session_totals'])
    } finally { reopened.db.close(true) }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
