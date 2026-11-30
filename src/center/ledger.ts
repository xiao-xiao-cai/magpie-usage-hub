import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync } from 'node:fs'
import type { Checkpoint, CursorFailure, PageReceipt, PageSubmission, RecoveryReport, UsageRow } from '../sync/protocol.ts'

type CursorPhase = Exclude<Checkpoint['phase'], 'paused'>
type SourceRow = {
  id: string
  name: string
  enabled: number
  report_digest: string | null
  receipt_revision: string | null
  receipt: string | null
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
  transport: 'local' | 'push'
  activeGeneration: number | null
  phase: Checkpoint['phase']
  hasMore: boolean
  lastSeenAt: string | null
  lastSyncedAt: string | null
  lastPageAt: string | null
  recoveryReason: CursorFailure | null
  rebuildAllowed: boolean
  gap: Gap | null
  credentialConfigured: boolean
}

export type Registration = { id: string; name: string; enabled: boolean; digest: string; seenAt: string | null }
export type SourceEdit = { revision: string } & (
  | { action: 'create'; registration: Registration }
  | { action: 'update'; id: string; name?: string; enabled?: boolean; digest?: string }
  | { action: 'rebuild'; id: string }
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
    report_digest TEXT UNIQUE,
    receipt_revision TEXT,
    receipt TEXT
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

function insertRegistration(db: Database, registration: Registration) {
  const { id, name, enabled, digest, seenAt } = registration
  db.run(`INSERT INTO sources (id, name, enabled, revision, report_digest, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)`, [id, name, Number(enabled), randomUUID(), digest, seenAt])
}

function protectFile(path: string, creating: boolean): void {
  if (path === ':memory:') return
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (!existing) {
    if (!creating) throw new CenterFailure(503, 'ledger_missing')
    closeSync(openSync(path, 'wx', 0o600))
    return
  }
  if (!existing.isFile() || existing.nlink !== 1 || (process.platform !== 'win32' && (existing.mode & 0o077) !== 0)) {
    throw new CenterFailure(503, 'ledger_file_unprotected')
  }
  if (creating) throw new CenterFailure(409, 'ledger_already_exists')
}

function describe(source: SourceRow): SourceStatus {
  return {
    id: source.id, name: source.name, enabled: Boolean(source.enabled), isLocal: source.id === 'local',
    transport: source.id === 'local' ? 'local' : 'push', activeGeneration: source.active_generation,
    phase: source.enabled ? source.phase : 'paused', hasMore: Boolean(source.has_more),
    lastSeenAt: source.last_seen_at, lastSyncedAt: source.last_synced_at, lastPageAt: source.last_page_at,
    recoveryReason: source.recovery_reason,
    rebuildAllowed: source.id !== 'local' || source.phase === 'recovery_required',
    gap: source.missing_rows === null ? null : { missingRows: source.missing_rows, from: source.gap_from, to: source.gap_to },
    credentialConfigured: source.report_digest !== null,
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

  const commit = db.transaction((page: PageSubmission, digest?: string): PageReceipt => {
    if (digest !== undefined && authenticate(digest) !== page.sourceId) throw new CenterFailure(403, 'source_mismatch')
    const current = source(page.sourceId)
    if (current.enabled && current.receipt_revision === page.revision && current.receipt) {
      const saved = JSON.parse(current.receipt) as { pageHash: string; receipt: PageReceipt }
      if (saved.receipt.checkpoint.revision === current.revision && saved.pageHash === hashPage(page)) return saved.receipt
    }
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
    const receipt = { checkpoint: checkpoint(sourceId), upserted, removed }
    db.run('UPDATE sources SET receipt_revision = ?, receipt = ? WHERE id = ?',
      [revision, JSON.stringify({ pageHash: hashPage(page), receipt }), sourceId])
    return receipt
  })

  const recover = db.transaction((report: RecoveryReport, digest?: string): Checkpoint => {
    if (digest !== undefined && authenticate(digest) !== report.sourceId) throw new CenterFailure(403, 'source_mismatch')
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

  function authenticate(digest: string): string {
    const record = db.query<{ id: string }, [string]>('SELECT id FROM sources WHERE report_digest = ?').get(digest)
    if (!record || record.id === 'local') throw new CenterFailure(401, 'report_key_invalid')
    return record.id
  }

  function enrollmentState(id: string) {
    const record = getSource.get(id)
    return record && { enabled: Boolean(record.enabled), digest: record.report_digest }
  }

  function nodeCheckpoint(digest: string): Checkpoint {
    const id = authenticate(digest)
    db.run('UPDATE sources SET last_seen_at = ? WHERE id = ?', [new Date().toISOString(), id])
    return checkpoint(id)
  }

  const localEnabled = db.transaction((enabled: boolean) => {
    if (Boolean(source('local').enabled) === enabled) return
    db.run('UPDATE sources SET enabled = ?, revision = ? WHERE id = ?', [Number(enabled), randomUUID(), 'local'])
    db.run('UPDATE center_meta SET manage_revision = ? WHERE singleton = 1', [randomUUID()])
  })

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

  const editSource = db.transaction((edit: SourceEdit) => {
    assertRevision(edit.revision)
    if (edit.action === 'create') {
      if (getSource.get(edit.registration.id)) throw new CenterFailure(409, 'source_id_in_use')
      insertRegistration(db, edit.registration)
    } else {
      const record = source(edit.id)
      if (edit.action === 'update') {
        if (edit.id === 'local') throw new CenterFailure(400, 'invalid_source')
        db.run('UPDATE sources SET name = ?, enabled = ?, revision = ?, report_digest = ? WHERE id = ?',
          [edit.name ?? record.name, Number(edit.enabled ?? record.enabled), randomUUID(),
            edit.digest ?? record.report_digest, edit.id])
      } else {
        if (record.id === 'local' && record.phase !== 'recovery_required') {
          throw new CenterFailure(409, 'source_rebuild_not_required')
        }
        beginRebuild(record, record.recovery_reason)
      }
    }
    db.run('UPDATE center_meta SET manage_revision = ? WHERE singleton = 1', [randomUUID()])
    return managementSnapshot()
  })

  return {
    db, centerId, checkpoint, commit, recover, getSources, authenticate, nodeCheckpoint, localEnabled,
    readSyncProgress, managementSnapshot, editSource, assertRevision, enrollmentState,
  }
}

const ledgerVersion = 4

export function openCenterLedger(path: string) {
  protectFile(path, false)
  const db = new Database(path, { create: false })
  try {
    const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version
    if (version !== ledgerVersion) throw new CenterFailure(503, version ? 'ledger_version_unsupported' : 'ledger_initialization_incomplete')
    const meta = db.query<{ id: string }, []>('SELECT id FROM center_meta WHERE singleton = 1').get()
    if (!meta || !db.query("SELECT id FROM sources WHERE id = 'local'").get()) throw new CenterFailure(503, 'ledger_invalid')
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')
    return centerStore(db, meta.id)
  } catch (error) {
    db.close()
    throw error
  }
}

export function createCenterLedger(path: string, centerId: string = randomUUID(), registrations: Registration[] = [], local = true) {
  protectFile(path, true)
  const db = new Database(path, { create: path === ':memory:' })
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')
    db.transaction(() => {
      db.exec(initialSchema)
      db.run('INSERT INTO center_meta VALUES (1, ?, ?)', [centerId, randomUUID()])
      db.run('INSERT INTO sources (id, name, enabled, revision) VALUES (?, ?, ?, ?)',
        ['local', '中心本机', Number(local), randomUUID()])
      for (const registration of registrations) insertRegistration(db, registration)
      db.exec(`PRAGMA user_version = ${ledgerVersion}`)
    }).immediate()
    return centerStore(db, centerId)
  } catch (error) {
    db.close()
    throw error
  }
}

function hashPage(page: PageSubmission): string {
  return createHash('sha256').update(JSON.stringify(page)).digest('hex')
}

export type CenterLedger = ReturnType<typeof openCenterLedger>
