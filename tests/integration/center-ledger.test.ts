import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { CenterFailure, type CenterLedger, openCenterLedger } from '../../src/center/ledger.ts'
import { createSourceManagement } from '../../src/center/sources.ts'
import type { Checkpoint, PageSubmission, UsageRow } from '../../src/sync/protocol.ts'

const key = 'fixture-key'
const endpoint = 'http://10.99.0.7:3425/'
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

function manageFixture(ledger: CenterLedger) {
  const changed: (string | undefined)[] = []
  const manage = createSourceManagement(ledger, {
    status: () => undefined,
    changed: id => changed.push(id),
    async verify(connection) {
      if (connection.key === 'fixture-rejected') throw new CenterFailure(502, 'unauthorized')
      return { ...connection, endpoint: new URL(connection.endpoint).href }
    },
  })
  const path = 'http://127.0.0.1/api/sources'
  const send = (body?: object) => manage(body === undefined ? new Request(path) : new Request(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }))
  const edit = (body: object) => send({ revision: ledger.managementSnapshot().revision, ...body })
  return { send, edit, changed }
}

function register(ledger: CenterLedger, number: number) {
  const id = crypto.randomUUID()
  ledger.editSource({ revision: ledger.managementSnapshot().revision, action: 'create', id,
    name: `来源 ${number}`, enabled: true, connection: { endpoint: `http://10.99.0.${number}:3425/`, key } })
  return id
}

test('serializes source edits, verifies distinct endpoints and redacts saved keys', async () => {
  const ledger = openCenterLedger(':memory:')
  try {
    const { send, edit, changed } = manageFixture(ledger)
    const id = crypto.randomUUID()
    const draft = { action: 'create', id, name: '合成 Windows', endpoint, key }
    const tested = await send({ action: 'test', endpoint, key })
    expect(await tested.json()).toEqual({ ok: true })
    expect(ledger.getSources()).toHaveLength(1)
    const responses = await Promise.all([edit(draft), edit(draft)])
    expect(responses.map(response => response.status).sort()).toEqual([201, 409])
    const snapshot = await responses.find(response => response.status === 201)!.text()
    expect(snapshot).not.toContain(key)
    expect(snapshot).not.toContain('activeGeneration')
    expect(JSON.parse(snapshot).sources[1]).toMatchObject({ id, endpoint, keyConfigured: true,
      transport: 'native', phase: 'backfill', syncing: false, stagedRows: 0, coverage: null })
    expect(changed).toEqual([id])
    const duplicate = await edit({ ...draft, id: crypto.randomUUID() })
    expect(await duplicate.json()).toEqual({ error: { code: 'source_endpoint_in_use' } })
    ledger.commit(page(ledger.checkpoint(id), 1, [row(1)]))
    const before = ledger.checkpoint(id)
    const denied = await edit({ action: 'update', id, key: 'fixture-rejected' })
    expect(await denied.json()).toEqual({ error: { code: 'unauthorized' } })
    expect(ledger.checkpoint(id)).toEqual(before)
    expect(ledger.getConnection(id).key).toBe(key)
    const updated = await edit({ action: 'update', id, key: 'fixture-new-key' })
    expect((await updated.json()).sources[1]).toMatchObject({ phase: 'rebuilding', coverage: { count: 1 } })
    expect(ledger.checkpoint(id).cursor).toBe('start')
    expect(() => ledger.commit(page(before, 2, [row(2)]))).toThrow('checkpoint_conflict')
    expect(visibleRows(ledger, id)).toHaveLength(1)
  } finally {
    ledger.db.close()
  }
})

test('publishes complete source snapshots and replays late changes without mixing identical IDs', async () => {
  const ledger = openCenterLedger(':memory:')
  try {
    const sourceA = register(ledger, 7)
    const sourceB = register(ledger, 8)
    const { send } = manageFixture(ledger)
    const sources = async () => (await (await send()).json()).sources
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
  const ledger = openCenterLedger(':memory:')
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
    expect(() => ledger.commit(payload)).toThrow('checkpoint_conflict')
    expect(visibleRows(ledger, source)).toHaveLength(1)
  } finally {
    ledger.db.close()
  }
})

test('keeps an expired snapshot visible during rebuild and waits for confirmation on a reset', async () => {
  const ledger = openCenterLedger(':memory:')
  try {
    const sourceId = register(ledger, 7)
    const { send, edit } = manageFixture(ledger)
    const current = async () => (await (await send()).json()).sources[1]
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
    const approved = await edit({ action: 'rebuild', id: sourceId })
    expect(approved.status).toBe(200)
    expect(ledger.checkpoint(sourceId)).toMatchObject({ phase: 'rebuilding', cursor: 'start' })
    expect(visibleRows(ledger, sourceId)).toHaveLength(1)
  } finally {
    ledger.db.close()
  }
})

for (const version of [1, 2]) test(`schema ${version} migration clears retired sources atomically and keeps the local cursor`, async () => {
  const root = await realpath(tmpdir())
  const directory = await mkdtemp(join(root, 'mpu-center-ledger-'))
  const path = join(directory, 'center.sqlite')
  let ledger: CenterLedger | undefined
  try {
    ledger = openCenterLedger(path)
    const legacy = register(ledger, 7)
    const oldOtlp = register(ledger, 8)
    for (const id of ['local', legacy, oldOtlp]) ledger.commit(page(ledger.checkpoint(id), 1, [row(1)]))
    const before = ledger.checkpoint('local')
    ledger.db.exec(`DROP INDEX source_by_endpoint;
      ALTER TABLE sources DROP COLUMN endpoint;
      ALTER TABLE sources DROP COLUMN gateway_key;
      CREATE TABLE credentials (digest TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
        slot TEXT NOT NULL CHECK (slot IN ('current', 'pending')), verified INTEGER NOT NULL DEFAULT 0,
        UNIQUE (source_id, slot)) STRICT;
      PRAGMA user_version = ${version};`)
    if (version === 2) {
      ledger.db.exec("ALTER TABLE sources ADD COLUMN transport TEXT NOT NULL DEFAULT 'legacy' CHECK (transport IN ('local', 'legacy', 'otlp'))")
      ledger.db.run("UPDATE sources SET transport = 'local' WHERE id = 'local'")
      ledger.db.run("UPDATE sources SET transport = 'otlp' WHERE id = ?", [oldOtlp])
    }
    ledger.db.run("INSERT INTO credentials (digest, source_id, slot) VALUES (?, ?, 'current')", ['a'.repeat(64), oldOtlp])
    ledger.db.exec(`CREATE TRIGGER fixture_migration_failure BEFORE DELETE ON sources
      BEGIN SELECT RAISE(ABORT, 'fixture migration failure'); END;`)
    ledger.db.close()
    ledger = undefined
    expect(() => openCenterLedger(path)).toThrow('fixture migration failure')
    const raw = new Database(path)
    try {
      expect(raw.query('PRAGMA user_version').get()).toEqual({ user_version: version })
      expect(raw.query('SELECT source_id FROM usage_rows').all()).toHaveLength(3)
      expect(raw.query('SELECT source_id FROM credentials').all()).toEqual([{ source_id: oldOtlp }])
      raw.exec('DROP TRIGGER fixture_migration_failure')
    } finally {
      raw.close()
    }
    ledger = openCenterLedger(path)
    expect(ledger.db.query('PRAGMA user_version').get()).toEqual({ user_version: 3 })
    expect(ledger.db.query('SELECT source_id FROM usage_rows').all()).toEqual([{ source_id: 'local' }])
    expect(ledger.getSources()).toMatchObject([{ id: 'local' }])
    expect(ledger.getSources()).toHaveLength(1)
    expect(ledger.checkpoint('local')).toMatchObject({ centerId: before.centerId, cursor: before.cursor,
      phase: before.phase, lastSyncedAt: before.lastSyncedAt })
    expect(() => ledger!.db.query('SELECT * FROM credentials').all()).toThrow()
    const remote = register(ledger, 7)
    ledger.commit(page(ledger.checkpoint(remote), 1, [row(1)]))
    ledger.db.close()
    ledger = undefined
    ledger = openCenterLedger(path)
    expect(ledger.checkpoint(remote).cursor).toBe('fixture-cursor-1')
    expect(visibleRows(ledger, remote)).toHaveLength(1)
  } finally {
    ledger?.db.close()
    const target = await realpath(directory)
    if (dirname(target) !== root || !basename(target).startsWith('mpu-center-ledger-')) throw new Error('unexpected test directory')
    await rm(target, { recursive: true })
  }
})
