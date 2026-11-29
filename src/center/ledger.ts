import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync } from 'node:fs'
import type { Checkpoint, CursorFailure, PageReceipt, PageSubmission, RecoveryReport, UsageRow } from '../sync/protocol.ts'

type CursorPhase = Exclude<Checkpoint['phase'], 'paused'>
type SourceRow = {
  id: string
  name: string
  enabled: number
  endpoint: string | null
  gateway_key: string | null
  phase: CursorPhase
  active_generation: number | null
  write_generation: number
  cursor: string
  revision: string
  last_seq: number
  has_more: number
  last_seen_at: string | null
  last_synced_at: string | null
  last_page_at: string | null
  recovery_reason: CursorFailure | null
  missing_rows: number | null
  gap_from: string | null
  gap_to: string | null
}

type Gap = { missingRows: number; from: string | null; to: string | null }
type SyncProgress = { coverage: { from: string; to: string; count: number } | null; stagedRows: number | null }

export type SourceStatus = {
  id: string
  name: string
  enabled: boolean
  isLocal: boolean
  transport: 'local' | 'native'
  activeGeneration: number | null
  phase: Checkpoint['phase']
  hasMore: boolean
  lastSeenAt: string | null
  lastSyncedAt: string | null
  lastPageAt: string | null
  recoveryReason: CursorFailure | null
  rebuildAllowed: boolean
  gap: Gap | null
  endpoint: string | null
  keyConfigured: boolean
}

export type NativeConnection = { endpoint: string; key: string }
export type SourceEdit = { revision: string } & (
  | { action: 'create'; id?: string; name: string; connection: NativeConnection; enabled: boolean }
  | { action: 'update'; id: string; name?: string; enabled?: boolean; connection?: NativeConnection }
  | { action: 'rebuild' | 'retry'; id: string }
)

export class CenterFailure extends Error {
  constructor(readonly httpStatus: number, readonly code: string) {
    super(code)
  }
}

const initialSchema = `
  CREATE TABLE center_meta (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL,
    manage_revision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    revision TEXT NOT NULL,
    phase TEXT NOT NULL DEFAULT 'backfill',
    cursor TEXT NOT NULL DEFAULT 'start',
    last_seq INTEGER NOT NULL DEFAULT 0,
    has_more INTEGER NOT NULL DEFAULT 0,
    active_generation INTEGER,
    write_generation INTEGER NOT NULL DEFAULT 1,
    last_seen_at TEXT,
    last_synced_at TEXT,
    last_page_at TEXT,
    recovery_reason TEXT,
    missing_rows INTEGER,
    gap_from TEXT,
    gap_to TEXT,
    endpoint TEXT,
    gateway_key TEXT
  ) STRICT;
  CREATE TABLE usage_rows (
    source_id TEXT NOT NULL REFERENCES sources(id),
    generation INTEGER NOT NULL,
    row_key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    t TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    via TEXT NOT NULL,
    model TEXT NOT NULL,
    handed_on INTEGER NOT NULL,
    input INTEGER NOT NULL,
    output INTEGER NOT NULL,
    cache_read INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    reasoning INTEGER NOT NULL,
    cache_unknown INTEGER NOT NULL,
    cost REAL,
    status INTEGER,
    duration_ms INTEGER,
    received_at TEXT NOT NULL,
    PRIMARY KEY (source_id, generation, row_key)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX usage_by_time ON usage_rows (source_id, generation, time_ms DESC, row_key DESC);
  CREATE INDEX usage_by_model ON usage_rows (source_id, generation, model, time_ms DESC, row_key DESC);
`

function initialize(db: Database): string {
  const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version
  if (version !== 0 && version !== 1 && version !== 2 && version !== 3) throw new CenterFailure(503, 'ledger_version_unsupported')
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')
  return db.transaction(() => {
    if (version === 0) {
      db.exec(initialSchema)
      db.run('INSERT INTO center_meta VALUES (1, ?, ?)', [randomUUID(), randomUUID()])
      db.run('INSERT INTO sources (id, name, enabled, revision) VALUES (?, ?, 1, ?)', ['local', '中心本机', randomUUID()])
    }
    const meta = db.query<{ id: string }, []>('SELECT id FROM center_meta WHERE singleton = 1').get()
    if (!meta || !db.query("SELECT id FROM sources WHERE id = 'local'").get()) throw new CenterFailure(503, 'ledger_invalid')
    if (version === 1 || version === 2) {
      const retired = version === 1 ? "id <> 'local'" : "transport IN ('otlp', 'legacy') AND id <> 'local'"
      if (db.query(`SELECT id FROM sources WHERE id <> 'local' AND NOT (${retired})`).get()) {
        throw new CenterFailure(503, 'ledger_invalid')
      }
      const counts = db.query<{ sources: number; rows: number }, []>(`
        SELECT (SELECT count(*) FROM sources WHERE ${retired}) AS sources,
          (SELECT count(*) FROM usage_rows WHERE source_id IN (SELECT id FROM sources WHERE ${retired})) AS rows
      `).get()
      if (!counts) throw new CenterFailure(503, 'ledger_invalid')
      const rows = db.run(`DELETE FROM usage_rows WHERE source_id IN (SELECT id FROM sources WHERE ${retired})`)
      db.exec('DROP TABLE credentials')
      const sources = db.run(`DELETE FROM sources WHERE ${retired}`)
      if (rows.changes !== counts.rows || sources.changes !== counts.sources) throw new CenterFailure(503, 'ledger_invalid')
      if (version === 2) db.exec('ALTER TABLE sources DROP COLUMN transport')
      db.exec('ALTER TABLE sources ADD COLUMN endpoint TEXT; ALTER TABLE sources ADD COLUMN gateway_key TEXT;')
    }
    if (version !== 3) db.exec('CREATE UNIQUE INDEX source_by_endpoint ON sources (endpoint); PRAGMA user_version = 3;')
    db.run('UPDATE center_meta SET manage_revision = ? WHERE singleton = 1', [randomUUID()])
    db.run('UPDATE sources SET revision = ?', [randomUUID()])
    return meta.id
  }).immediate()
}

function protectFile(path: string): void {
  if (path === ':memory:') return
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (!existing) {
    closeSync(openSync(path, 'wx', 0o600))
    return
  }
  if (!existing.isFile() || (process.platform !== 'win32' && (existing.mode & 0o077) !== 0)) {
    throw new CenterFailure(503, 'ledger_file_unprotected')
  }
}

function describe(source: SourceRow): SourceStatus {
  return {
    id: source.id, name: source.name, enabled: Boolean(source.enabled), isLocal: source.id === 'local',
    transport: source.id === 'local' ? 'local' : 'native', activeGeneration: source.active_generation,
    phase: source.enabled ? source.phase : 'paused', hasMore: Boolean(source.has_more),
    lastSeenAt: source.last_seen_at, lastSyncedAt: source.last_synced_at, lastPageAt: source.last_page_at,
    recoveryReason: source.recovery_reason,
    rebuildAllowed: source.id !== 'local' || source.phase === 'recovery_required',
    gap: source.missing_rows === null ? null : { missingRows: source.missing_rows, from: source.gap_from, to: source.gap_to },
    endpoint: source.endpoint, keyConfigured: source.gateway_key !== null,
  }
}

function centerStore(db: Database, centerId: string) {
  const getSource = db.query<SourceRow, [string]>('SELECT * FROM sources WHERE id = ?')
  const cachedProgress = new Map<string, { revision: string; value: SyncProgress }>()
  const allSources = db.query<SourceRow, []>(`
    SELECT * FROM sources ORDER BY id <> 'local', name COLLATE NOCASE, id
  `)
  const upsert = db.query(`
    INSERT INTO usage_rows (source_id, generation, row_key, seq, t, time_ms, via, model, handed_on,
      input, output, cache_read, cache_write, reasoning, cache_unknown, cost, status, duration_ms, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_id, generation, row_key) DO UPDATE SET
      seq = excluded.seq, t = excluded.t, time_ms = excluded.time_ms, via = excluded.via, model = excluded.model,
      handed_on = excluded.handed_on, input = excluded.input, output = excluded.output,
      cache_read = excluded.cache_read, cache_write = excluded.cache_write, reasoning = excluded.reasoning,
      cache_unknown = excluded.cache_unknown, cost = excluded.cost, status = excluded.status,
      duration_ms = excluded.duration_ms, received_at = excluded.received_at
    WHERE excluded.seq > usage_rows.seq
  `)
  const remove = db.query('DELETE FROM usage_rows WHERE source_id = ? AND generation = ? AND row_key = ? AND seq < ?')

  function source(id: string): SourceRow {
    const record = getSource.get(id)
    if (!record) throw new CenterFailure(404, 'source_not_found')
    return record
  }

  function checkpoint(sourceId: string): Checkpoint {
    const record = source(sourceId)
    return { centerId, sourceId, revision: record.revision, cursor: record.cursor,
      phase: record.enabled ? record.phase : 'paused', hasMore: Boolean(record.has_more), lastSyncedAt: record.last_synced_at }
  }

  function storeUsage(sourceId: string, generation: number, row: UsageRow, now: string) {
    return upsert.run(sourceId, generation, row.rowKey, row.seq, row.t, Date.parse(row.t), row.via, row.model,
      Number(row.handedOn), row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning,
      Number(row.cacheUnknown), row.cost, row.status, row.durationMs, now).changes
  }

  function writableSource(sourceId: string, revision: string): SourceRow {
    const record = source(sourceId)
    if (!record.enabled) throw new CenterFailure(403, 'source_paused')
    if (record.revision !== revision) throw new CenterFailure(409, 'checkpoint_conflict')
    if (record.phase === 'recovery_required') throw new CenterFailure(409, 'source_recovery_required')
    return record
  }

  function beginRebuild(record: SourceRow, reason: CursorFailure | null): void {
    if (record.write_generation !== record.active_generation) {
      db.run('DELETE FROM usage_rows WHERE source_id = ? AND generation = ?', [record.id, record.write_generation])
    }
    db.run(`UPDATE sources SET revision = ?, cursor = 'start', last_seq = 0, has_more = 1,
      phase = 'rebuilding', recovery_reason = ?, write_generation = ? WHERE id = ?`,
    [randomUUID(), reason, (record.active_generation ?? 0) + 1, record.id])
  }

  function compareGenerations(sourceId: string, oldGeneration: number | null, newGeneration: number): Gap {
    if (oldGeneration === null) return { missingRows: 0, from: null, to: null }
    const missing = db.query<{ count: number; min_ms: number | null; max_ms: number | null }, [string, number, number]>(`
      SELECT count(*) AS count, min(old.time_ms) AS min_ms, max(old.time_ms) AS max_ms FROM usage_rows AS old
      WHERE old.source_id = ? AND old.generation = ? AND NOT EXISTS (
        SELECT 1 FROM usage_rows AS fresh WHERE fresh.source_id = old.source_id
          AND fresh.generation = ? AND fresh.row_key = old.row_key
      )
    `).get(sourceId, oldGeneration, newGeneration)
    if (!missing) throw new CenterFailure(503, 'ledger_invalid')
    return { missingRows: missing.count, from: missing.min_ms === null ? null : new Date(missing.min_ms).toISOString(),
      to: missing.max_ms === null ? null : new Date(missing.max_ms + 1).toISOString() }
  }

  const commit = db.transaction((page: PageSubmission): PageReceipt => {
    const { sourceId, revision, nextCursor, hasMore, upserts, removals } = page
    const record = writableSource(sourceId, revision)
    const changes = [...upserts, ...removals]
    if (nextCursor === record.cursor && (hasMore || changes.length > 0)) {
      throw new CenterFailure(400, 'invalid_page_progress')
    }
    if (changes.some(change => change.seq <= record.last_seq)) throw new CenterFailure(400, 'invalid_page_progress')
    const lastSeq = Math.max(record.last_seq, ...changes.map(change => change.seq))
    const generation = record.write_generation
    const now = new Date().toISOString()
    let upserted = 0
    let removed = 0
    for (const row of upserts) upserted += storeUsage(sourceId, generation, row, now)
    for (const row of removals) removed += remove.run(sourceId, generation, row.rowKey, row.seq).changes
    const publish = !hasMore && record.phase !== 'sync'
    const gap = publish && record.phase === 'rebuilding'
      ? compareGenerations(sourceId, record.active_generation, generation)
      : { missingRows: record.missing_rows, from: record.gap_from, to: record.gap_to }
    db.run(`UPDATE sources SET revision = ?, cursor = ?, last_seq = ?, has_more = ?, last_page_at = ?, last_seen_at = ?,
      last_synced_at = ?, phase = ?, active_generation = ?, recovery_reason = ?,
      missing_rows = ?, gap_from = ?, gap_to = ? WHERE id = ?`,
    [randomUUID(), nextCursor, lastSeq, Number(hasMore), now, now, hasMore ? record.last_synced_at : now,
      publish ? 'sync' : record.phase, publish ? generation : record.active_generation,
      publish ? null : record.recovery_reason, gap.missingRows, gap.from, gap.to, sourceId])
    if (publish) db.run('DELETE FROM usage_rows WHERE source_id = ? AND generation <> ?', [sourceId, generation])
    return { checkpoint: checkpoint(sourceId), upserted, removed }
  })

  const recover = db.transaction((report: RecoveryReport): Checkpoint => {
    const record = writableSource(report.sourceId, report.revision)
    if (report.reason === 'cursor_expired') {
      beginRebuild(record, report.reason)
    } else {
      db.run('UPDATE sources SET phase = ?, recovery_reason = ?, revision = ? WHERE id = ?',
        ['recovery_required', report.reason, randomUUID(), report.sourceId])
    }
    db.run('UPDATE sources SET last_seen_at = ? WHERE id = ?', [new Date().toISOString(), report.sourceId])
    return checkpoint(report.sourceId)
  })

  function getSources(): readonly SourceStatus[] {
    return allSources.all().map(describe)
  }

  function getConnection(sourceId: string): NativeConnection {
    const { endpoint, gateway_key: key } = source(sourceId)
    if (!endpoint || !key) throw new CenterFailure(400, 'invalid_source')
    return { endpoint, key }
  }

  function readCoverage(sourceId: string, generation: number | null): SyncProgress['coverage'] {
    if (generation === null) return null
    const bounds = db.query<{ first: number | null; last: number | null; count: number }, [string, number]>(`
      SELECT min(time_ms) AS first, max(time_ms) AS last, count(*) AS count
      FROM usage_rows WHERE source_id = ? AND generation = ?
    `).get(sourceId, generation)
    return bounds?.first != null && bounds.last != null ? {
      from: new Date(bounds.first).toISOString(), to: new Date(bounds.last).toISOString(), count: bounds.count,
    } : null
  }

  function readSyncProgress(sourceId: string): SyncProgress {
    const record = source(sourceId)
    const cached = cachedProgress.get(sourceId)
    if (cached?.revision === record.revision) return cached.value
    const staged = record.write_generation === record.active_generation ? null : db.query<{ count: number }, [string, number]>(`
      SELECT count(*) AS count FROM usage_rows WHERE source_id = ? AND generation = ?
    `).get(sourceId, record.write_generation)
    const value = { coverage: readCoverage(sourceId, record.active_generation), stagedRows: staged?.count ?? null }
    cachedProgress.set(sourceId, { revision: record.revision, value })
    return value
  }

  function managementRevision(): string {
    const meta = db.query<{ manage_revision: string }, []>('SELECT manage_revision FROM center_meta WHERE singleton = 1').get()
    if (!meta) throw new CenterFailure(503, 'ledger_invalid')
    return meta.manage_revision
  }

  function managementSnapshot() {
    return { revision: managementRevision(), sources: getSources() }
  }

  function assertRevision(revision: string): void {
    if (revision !== managementRevision()) throw new CenterFailure(409, 'source_revision_conflict')
  }

  function checkEndpoint(endpoint: string, sourceId: string): void {
    if (db.query('SELECT id FROM sources WHERE endpoint = ? AND id <> ?').get(endpoint, sourceId)) {
      throw new CenterFailure(409, 'source_endpoint_in_use')
    }
  }

  const editSource = db.transaction((edit: SourceEdit) => {
    assertRevision(edit.revision)
    if (edit.action === 'create') {
      const id = edit.id ?? randomUUID()
      if (getSource.get(id)) throw new CenterFailure(409, 'source_id_in_use')
      checkEndpoint(edit.connection.endpoint, id)
      db.run('INSERT INTO sources (id, name, enabled, revision, endpoint, gateway_key) VALUES (?, ?, ?, ?, ?, ?)',
        [id, edit.name, Number(edit.enabled), randomUUID(), edit.connection.endpoint, edit.connection.key])
    } else {
      const record = source(edit.id)
      if (edit.id === 'local' && edit.action !== 'rebuild') throw new CenterFailure(400, 'invalid_source')
      switch (edit.action) {
        case 'update': {
          const { connection } = edit
          if (connection) checkEndpoint(connection.endpoint, edit.id)
          db.run('UPDATE sources SET name = ?, enabled = ?, revision = ?, endpoint = ?, gateway_key = ? WHERE id = ?',
            [edit.name ?? record.name, Number(edit.enabled ?? record.enabled), randomUUID(),
              connection?.endpoint ?? record.endpoint, connection?.key ?? record.gateway_key, edit.id])
          if (connection && (connection.endpoint !== record.endpoint || connection.key !== record.gateway_key)) {
            beginRebuild(record, null)
          }
          break
        }
        case 'rebuild':
          if (record.id === 'local' && record.phase !== 'recovery_required') {
            throw new CenterFailure(409, 'source_rebuild_not_required')
          }
          beginRebuild(record, record.recovery_reason)
          break
        case 'retry':
          if (!record.enabled) throw new CenterFailure(409, 'source_paused')
          break
      }
    }
    db.run('UPDATE center_meta SET manage_revision = ? WHERE singleton = 1', [randomUUID()])
    return managementSnapshot()
  })

  return {
    db, checkpoint, commit, recover, getSources, getConnection, readSyncProgress, managementSnapshot, editSource, assertRevision,
  }
}

export function openCenterLedger(path: string) {
  protectFile(path)
  const db = new Database(path)
  try {
    return centerStore(db, initialize(db))
  } catch (error) {
    db.close()
    throw error
  }
}

export type CenterLedger = ReturnType<typeof openCenterLedger>
