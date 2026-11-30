import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCenterLedger, type CenterLedger, openCenterLedger } from '../../src/center/ledger.ts'
import type { Checkpoint, PageSubmission, UsageRow } from '../../src/sync/protocol.ts'

const rowKey = 'd'.repeat(64)
const olderKey = 'e'.repeat(64)
const recent = '2026-11-27T19:00:00+08:00'
const older = '2026-10-04T09:10:11-04:00'

function row(seq: number, patch: Partial<UsageRow> = {}): UsageRow {
  return { rowKey, t: recent, via: 'through', model: 'synthetic-model', handedOn: false,
    input: 8, output: 12, cacheRead: 0, cacheWrite: 0, reasoning: 0, cacheUnknown: false,
    cost: 0, status: 200, durationMs: 100, seq, ...patch }
}

function page(checkpoint: Checkpoint, position: number, upserts: UsageRow[] = [], hasMore = false): PageSubmission {
  return { sourceId: checkpoint.sourceId, revision: checkpoint.revision, nextCursor: `fixture-cursor-${position}`,
    hasMore, upserts, removals: [] }
}

function visibleRows(ledger: CenterLedger, id: string) {
  return ledger.db.query(`SELECT row_key, seq, t, input FROM usage_rows
    JOIN sources ON sources.id = usage_rows.source_id AND sources.active_generation = usage_rows.generation
    WHERE id = ? ORDER BY usage_rows.time_ms`).all(id)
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
    const staged = ledger.commit(page(ledger.checkpoint(sourceA), 1, [row(1)], true))
    expect(staged.checkpoint).toMatchObject({ phase: 'backfill', lastSyncedAt: null })
    expect(visibleRows(ledger, sourceA)).toEqual([])
    ledger.commit(page(ledger.checkpoint(sourceB), 1, [row(1, { input: 99 })]))
    expect(await sources()).toMatchObject([{ id: 'local' }, { id: sourceA, stagedRows: 1, coverage: null },
      { id: sourceB, stagedRows: null, coverage: { count: 1 } }])
    const published = ledger.commit(page(staged.checkpoint, 2))
    expect(published.checkpoint).toMatchObject({ phase: 'sync', lastSyncedAt: expect.any(String) })
    expect(await sources()).toMatchObject([{ id: 'local' }, { id: sourceA, stagedRows: null, coverage: { count: 1 } },
      { id: sourceB, stagedRows: null, coverage: { count: 1 } }])
    const correction = ledger.commit(page(published.checkpoint, 3, [row(3, { input: 18 }),
      row(2, { rowKey: olderKey, t: older, via: 'direct' })]))
    expect(correction.upserted).toBe(2)
    expect(visibleRows(ledger, sourceA)).toMatchObject([
      { row_key: olderKey, seq: 2, t: older, input: 8 }, { row_key: rowKey, seq: 3, t: recent, input: 18 },
    ])
    expect(ledger.commit({ ...page(correction.checkpoint, 4), removals: [{ rowKey, seq: 4 }] }).removed).toBe(1)
    expect(() => ledger.commit(page(ledger.checkpoint(sourceA), 5, [row(3)]))).toThrow('invalid_page_progress')
    expect(visibleRows(ledger, sourceB)).toMatchObject([{ row_key: rowKey, input: 99 }])
    const current = ledger.checkpoint(sourceA)
    ledger.editSource({ revision: ledger.managementSnapshot().revision, action: 'update', id: sourceA, enabled: false })
    expect(() => ledger.commit(page(current, 5))).toThrow('source_paused')
    expect(visibleRows(ledger, sourceA)).toMatchObject([{ row_key: olderKey }])
  } finally {
    ledger.db.close()
  }
})

test('rolls back rows if the checkpoint fails and confirms the retry once', () => {
  const ledger = createCenterLedger(':memory:')
  try {
    const source = register(ledger, 7)
    const checkpoint = ledger.checkpoint(source)
    const payload = page(checkpoint, 1, [row(1)])
    ledger.db.exec(`CREATE TEMP TRIGGER fixture_write_failure BEFORE UPDATE OF cursor ON sources
      BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;`)
    expect(() => ledger.commit(payload)).toThrow('fixture write failure')
    expect(ledger.db.query('SELECT row_key FROM usage_rows').all()).toEqual([])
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

test('keeps an expired snapshot visible during rebuild and waits for confirmation on a reset', async () => {
  const ledger = createCenterLedger(':memory:')
  try {
    const sourceId = register(ledger, 7)
    const current = () => sourceProgress(ledger)[1]
    const first = ledger.commit(page(ledger.checkpoint(sourceId), 2, [row(1, { rowKey: olderKey, t: older }), row(2)]))
    const rebuilding = ledger.recover({ sourceId, revision: first.checkpoint.revision, reason: 'cursor_expired' })
    expect(rebuilding).toMatchObject({ phase: 'rebuilding', cursor: 'start' })
    const staged = ledger.commit(page(rebuilding, 1, [row(1, { input: 20 })], true))
    expect(await current()).toMatchObject({ id: sourceId, stagedRows: 1, coverage: { count: 2 } })
    expect(visibleRows(ledger, sourceId)).toMatchObject([{ row_key: olderKey }, { row_key: rowKey, input: 8 }])
    const completed = ledger.commit(page(staged.checkpoint, 2))
    expect(await current()).toMatchObject({ id: sourceId, stagedRows: null, coverage: { count: 1 } })
    expect(visibleRows(ledger, sourceId)).toMatchObject([{ row_key: rowKey, input: 20 }])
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

test('opens only an existing current ledger and leaves a development-era file unchanged', async () => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'mpu-center-ledger-'))
  const path = join(directory, 'center.sqlite')
  try {
    expect(() => openCenterLedger(path)).toThrow('ledger_missing')
    expect(await Bun.file(path).exists()).toBe(false)
    const old = new Database(path, { create: true })
    old.exec(`PRAGMA user_version = 3; CREATE TABLE old_data (value TEXT); INSERT INTO old_data VALUES ('keep');`)
    old.close()
    const before = await Bun.file(path).arrayBuffer()
    expect(() => openCenterLedger(path)).toThrow('ledger_version_unsupported')
    expect(await Bun.file(path).arrayBuffer()).toEqual(before)
    const freshPath = join(directory, 'fresh.sqlite')
    const fresh = createCenterLedger(freshPath)
    const id = fresh.centerId
    fresh.db.close()
    const reopened = openCenterLedger(freshPath)
    try { expect(reopened.centerId).toBe(id) } finally { reopened.db.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
