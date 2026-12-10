import { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { StateError } from '../state/errors.ts'
import { migrateCenter } from '../state/migrations.ts'
import { assertSqliteHealthy, checkSqliteFiles, removeSqliteRebuildTemps, replaceSqliteDatabase } from '../state/preview-rebuild.ts'
import { readDigest, readRevision, readPageSubmission, type Checkpoint, type RecoveryReason, type PageReceipt, type PageSubmission, type RecoveryReport } from '../sync/protocol.ts'
import { summaryId, type Summary } from '../sync/summary.ts'
import { createCalendar, readTimeZone } from './time.ts'
import type { RuntimeSnapshot } from '../sync/runtime-snapshot.ts'
import type { SessionActivitySnapshot } from '../sync/session-activity.ts'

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
  has_more: number
  last_seen_at: string | null
  last_synced_at: string | null
  last_page_at: string | null
  recovery_reason: RecoveryReason | null
  missing_rows: number | null
  gap_from: string | null
  gap_to: string | null
  runtime_snapshot: string | null
  activity_snapshot: string | null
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
  recoveryReason: RecoveryReason | null
  rebuildAllowed: boolean
  gap: Gap | null
  credentialConfigured: boolean
  runtime: RuntimeSnapshot | null
  activity: SessionActivitySnapshot | null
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

type SourceSeed = Omit<Registration, 'digest'> & { digest: string | null; generation?: number }

function insertSource(db: Database, registration: SourceSeed) {
  const { id, name, enabled, digest, seenAt } = registration
  db.run(`INSERT INTO sources (id, name, enabled, revision, report_digest, last_seen_at, write_generation)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, [id, name, Number(enabled), randomUUID(), digest, seenAt, registration.generation ?? 1])
}

export function readSourceName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.trim()
  return name && [...name].length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(name) ? name : null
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
    runtime: source.runtime_snapshot ? JSON.parse(source.runtime_snapshot) as RuntimeSnapshot : null,
    activity: source.activity_snapshot ? JSON.parse(source.activity_snapshot) as SessionActivitySnapshot : null,
  }
}

function centerStore(db: Database, centerId: string, timeZone: string) {
  const calendar = createCalendar(timeZone)
  const getSource = db.query<SourceRow, [string]>('SELECT * FROM sources WHERE id = ?')
  const cachedProgress = new Map<string, { revision: string; value: SyncProgress }>()
  const allSources = db.query<SourceRow, []>(`
    SELECT * FROM sources ORDER BY id <> 'local', name COLLATE NOCASE, id
  `)
  const upsertBucket = db.query(`INSERT INTO usage_buckets VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_id, generation, bucket_key) DO UPDATE SET totals = excluded.totals, session_totals = excluded.session_totals`)
  const upsertSession = db.query(`INSERT INTO session_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_id, generation, session_key) DO UPDATE SET agent = excluded.agent,
      first_hour = excluded.first_hour, last_hour = excluded.last_hour, models = excluded.models, totals = excluded.totals`)
  const removeBucket = db.query('DELETE FROM usage_buckets WHERE source_id = ? AND generation = ? AND bucket_key = ?')
  const removeSession = db.query('DELETE FROM session_summaries WHERE source_id = ? AND generation = ? AND session_key = ?')
  const upsertTitle = db.query(`INSERT INTO session_titles SELECT ?1, ?2, ?3, ?4
    WHERE EXISTS (SELECT 1 FROM session_summaries WHERE source_id = ?1 AND generation = ?2 AND session_key = ?3)
    ON CONFLICT (source_id, generation, session_key) DO UPDATE SET title = excluded.title`)
  const removeTitle = db.query('DELETE FROM session_titles WHERE source_id = ? AND generation = ? AND session_key = ?')

  function source(id: string): SourceRow {
    const record = getSource.get(id)
    if (!record) throw new CenterFailure(404, 'source_not_found')
    return record
  }

  function checkpoint(sourceId: string): Checkpoint {
    const record = source(sourceId)
    return { centerId, sourceId, revision: record.revision, cursor: record.cursor,
      generation: record.write_generation, timeZone, receiptRevision: record.receipt_revision,
      phase: record.enabled ? record.phase : 'paused', hasMore: Boolean(record.has_more), lastSyncedAt: record.last_synced_at }
  }

  function storeUsage(sourceId: string, generation: number, row: Summary) {
    const totals = JSON.stringify(row.totals)
    if ('sessionKey' in row) {
      if ([row.firstHour, row.lastHour].some(hour => calendar.hourStart(hour) !== hour)) throw new CenterFailure(400, 'invalid_page_row')
      return upsertSession.run(sourceId, generation, row.sessionKey, row.agent, row.firstHour, row.lastHour,
        JSON.stringify(row.models), totals).changes
    }
    if (calendar.hourStart(row.hour) !== row.hour) throw new CenterFailure(400, 'invalid_page_row')
    return upsertBucket.run(sourceId, generation, summaryId(row), row.hour, row.agent, row.model,
      totals, JSON.stringify(row.sessionTotals)).changes
  }

  function clearGenerations(sourceId: string, generation: number, publish: boolean) {
    const predicate = publish ? '<>' : '='
    db.run(`DELETE FROM usage_buckets WHERE source_id = ? AND generation ${predicate} ?`, [sourceId, generation])
    db.run(`DELETE FROM session_summaries WHERE source_id = ? AND generation ${predicate} ?`, [sourceId, generation])
    db.run(`DELETE FROM session_titles WHERE source_id = ? AND generation ${predicate} ?`, [sourceId, generation])
  }

  function writableSource(sourceId: string, revision: string): SourceRow {
    const record = source(sourceId)
    if (!record.enabled) throw new CenterFailure(403, 'source_paused')
    if (record.revision !== revision) throw new CenterFailure(409, 'checkpoint_conflict')
    if (record.phase === 'recovery_required') throw new CenterFailure(409, 'source_recovery_required')
    return record
  }

  function beginRebuild(record: SourceRow, reason: RecoveryReason | null): void {
    if (record.write_generation !== record.active_generation) {
      clearGenerations(record.id, record.write_generation, false)
    }
    db.run(`UPDATE sources SET revision = ?, cursor = 'start', has_more = 1,
      phase = 'rebuilding', recovery_reason = ?, write_generation = ? WHERE id = ?`,
    [randomUUID(), reason, record.write_generation + 1, record.id])
  }

  function compareGenerations(sourceId: string, oldGeneration: number | null, newGeneration: number): Gap {
    if (oldGeneration === null) return { missingRows: 0, from: null, to: null }
    const missing = db.query<{ count: number; min_ms: number | null; max_ms: number | null }, [string, number, number]>(`
      SELECT count(*) AS count, min(old.time_ms) AS min_ms, max(old.time_ms) AS max_ms FROM usage_buckets AS old
      WHERE old.source_id = ? AND old.generation = ? AND NOT EXISTS (
        SELECT 1 FROM usage_buckets AS fresh WHERE fresh.source_id = old.source_id
          AND fresh.generation = ? AND fresh.bucket_key = old.bucket_key
      )
    `).get(sourceId, oldGeneration, newGeneration)
    if (!missing) throw new CenterFailure(503, 'ledger_invalid')
    return { missingRows: missing.count, from: missing.min_ms === null ? null : new Date(missing.min_ms).toISOString(),
      to: missing.max_ms === null ? null : new Date(calendar.weekHour(missing.max_ms).end).toISOString() }
  }

  const commit = db.transaction((submission: PageSubmission, digest?: string): PageReceipt => {
    const page = readPageSubmission(submission)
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
    const generation = record.write_generation
    const now = new Date().toISOString()
    let upserted = 0
    let removed = 0
    for (const row of upserts) upserted += storeUsage(sourceId, generation, row)
    for (const row of removals) {
      if ('sessionKey' in row) removed += removeSession.run(sourceId, generation, row.sessionKey).changes
      else {
        if (calendar.hourStart(row.hour) !== row.hour) throw new CenterFailure(400, 'invalid_page_row')
        removed += removeBucket.run(sourceId, generation, summaryId(row)).changes
      }
    }
    if (page.sessionTitles === null) {
      db.run('DELETE FROM session_titles WHERE source_id = ?', [sourceId])
    } else {
      for (const { sessionKey, title } of page.sessionTitles ?? []) {
        if (title === null) removeTitle.run(sourceId, generation, sessionKey)
        else upsertTitle.run(sourceId, generation, sessionKey, title)
      }
    }
    const publish = !hasMore && record.phase !== 'sync'
    const gap = publish && record.phase === 'rebuilding'
      ? compareGenerations(sourceId, record.active_generation, generation)
      : { missingRows: record.missing_rows, from: record.gap_from, to: record.gap_to }
    db.run(`UPDATE sources SET revision = ?, cursor = ?, has_more = ?, last_page_at = ?, last_seen_at = ?,
      last_synced_at = ?, phase = ?, active_generation = ?, recovery_reason = ?,
      missing_rows = ?, gap_from = ?, gap_to = ? WHERE id = ?`,
    [randomUUID(), nextCursor, Number(hasMore), now, now, hasMore ? record.last_synced_at : now,
      publish ? 'sync' : record.phase, publish ? generation : record.active_generation,
      publish ? null : record.recovery_reason, gap.missingRows, gap.from, gap.to, sourceId])
    if (publish) clearGenerations(sourceId, generation, true)
    db.run(`UPDATE sources SET receipt_revision = ?, runtime_snapshot = COALESCE(?, runtime_snapshot),
      activity_snapshot = CASE WHEN ? THEN ? ELSE activity_snapshot END WHERE id = ?`,
    [revision, page.runtime ? JSON.stringify(page.runtime) : null, Number(page.activity !== undefined),
      page.activity ? JSON.stringify(page.activity) : null, sourceId])
    const receipt = { checkpoint: checkpoint(sourceId), upserted, removed }
    db.run('UPDATE sources SET receipt = ? WHERE id = ?', [JSON.stringify({ pageHash: hashPage(page), receipt }), sourceId])
    return receipt
  })

  const recover = db.transaction((report: RecoveryReport, digest?: string): Checkpoint => {
    if (digest !== undefined && authenticate(digest) !== report.sourceId) throw new CenterFailure(403, 'source_mismatch')
    const record = writableSource(report.sourceId, report.revision)
    if (report.reason === 'cursor_expired' || report.reason === 'source_state_lost') {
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
      FROM usage_buckets WHERE source_id = ? AND generation = ?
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
      SELECT count(*) AS count FROM usage_buckets WHERE source_id = ? AND generation = ?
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
      insertSource(db, edit.registration)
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

export const ledgerVersion = 9

// Fingerprints of the released v6 and preview v7 schema SQL, normalized for whitespace and case.
const legacySchemas = new Map([
  [6, '7b4f0b35172c37c04e2179f7494d400e3a75f3ff0bdd3c5a759176767e91aa30'],
  [7, 'd205d5178fbed66bf1852d896de731c3ff22efc19ef877f805d1fcc2a8c032d0'],
])

type ExpectedCenter = { id: string; registrations: readonly Registration[] }
type CenterIdentity = { id: string; timeZone: string; sources: (SourceSeed & { generation: number })[] }

function databaseVersion(db: Database) {
  return db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0
}

function readCenterIdentity(db: Database, timeZone?: string, expected?: ExpectedCenter): CenterIdentity {
  const invalid = () => new CenterFailure(503, 'ledger_invalid')
  const version = databaseVersion(db)
  if (version < 8 || version > ledgerVersion) {
    const schema = db.query<{ sql: string }, []>(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL
      AND substr(name, 1, 7) <> 'sqlite_' ORDER BY name`).all().map(({ sql }) => sql.replace(/\s+/gu, '').toLowerCase())
    if (legacySchemas.get(version) !== createHash('sha256').update(JSON.stringify(schema)).digest('hex')) {
      throw new CenterFailure(503, version ? 'ledger_version_unsupported' : 'ledger_initialization_incomplete')
    }
  }
  const metadata = db.query<{ singleton: number; id: string; manage_revision: string; time_zone: string }, []>(
    'SELECT singleton, id, manage_revision, time_zone FROM center_meta').all()
  const meta = metadata[0]
  if (metadata.length !== 1 || !meta || meta.singleton !== 1 || !readRevision(meta.id)
    || !readRevision(meta.manage_revision) || !readTimeZone(meta.time_zone)) throw invalid()
  if (expected && expected.id !== meta.id) throw new CenterFailure(503, 'ledger_identity_mismatch')
  if (timeZone !== undefined && timeZone !== meta.time_zone) throw new CenterFailure(503, 'ledger_timezone_mismatch')
  const sources = db.query<Pick<SourceRow, 'id' | 'name' | 'enabled' | 'report_digest' | 'revision' | 'write_generation'>, []>(
    'SELECT id, name, enabled, report_digest, revision, write_generation FROM sources').all()
  const ids = new Set<string>()
  const digests = new Set<string>()
  const seeds: CenterIdentity['sources'] = []
  for (const row of sources) {
    if ((row.id !== 'local' && !readRevision(row.id)) || ids.has(row.id) || !readSourceName(row.name)
      || (row.enabled !== 0 && row.enabled !== 1) || !readRevision(row.revision)
      || !Number.isSafeInteger(row.write_generation) || row.write_generation < 1) throw invalid()
    const digest = row.report_digest
    if (row.id === 'local' ? digest !== null : !digest || readDigest(digest) !== digest || digests.has(digest)) throw invalid()
    ids.add(row.id)
    if (digest) digests.add(digest)
    seeds.push({ id: row.id, name: row.name, enabled: row.enabled === 1, digest, seenAt: null, generation: row.write_generation })
  }
  if (!ids.has('local')) throw invalid()
  if (expected?.registrations.length) {
    const registered = new Map(seeds.filter(row => row.id !== 'local').map(row => [row.id, row.digest]))
    if (registered.size !== expected.registrations.length
      || expected.registrations.some(row => registered.get(row.id) !== row.digest)) {
      throw new CenterFailure(503, 'ledger_identity_mismatch')
    }
  }
  return { id: meta.id, timeZone: meta.time_zone, sources: seeds }
}

function initializeCenter(db: Database, centerId: string, timeZone: string, sources: SourceSeed[]) {
  migrateCenter(db)
  if (databaseVersion(db) !== ledgerVersion) throw new CenterFailure(503, 'ledger_initialization_incomplete')
  db.transaction(() => {
    db.run('INSERT INTO center_meta (singleton, id, manage_revision, time_zone) VALUES (1, ?, ?, ?)',
      [centerId, randomUUID(), timeZone])
    for (const source of sources) insertSource(db, source)
  }).immediate()
}

function openDatabase(path: string): Database {
  if (!checkSqliteFiles(path)) throw new CenterFailure(503, 'ledger_missing')
  const db = new Database(path, { create: false })
  try { db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;') }
  catch (error) { db.close(true); throw error }
  return db
}

function ledgerFailure(error: unknown): CenterFailure {
  if (error instanceof CenterFailure) return error
  if (error instanceof Error && error.message === 'ledger_version_unsupported') return new CenterFailure(503, error.message)
  if (error instanceof StateError && (error.code === 'ledger_file_unprotected' || error.code === 'state_directory_unprotected')) {
    return new CenterFailure(503, error.code)
  }
  return new CenterFailure(503, 'ledger_invalid')
}

export function isInitializedCenterLedger(path: string, expected?: ExpectedCenter): boolean {
  let db: Database | undefined
  try {
    db = openDatabase(path)
    if (!legacySchemas.has(databaseVersion(db))) {
      // Retention verifies the migration journal in query-only mode.
      db.exec('PRAGMA query_only = ON')
      migrateCenter(db, true)
    }
    readCenterIdentity(db, undefined, expected)
    assertSqliteHealthy(db)
    return true
  } catch { return false }
  finally { db?.close(true) }
}

// Production opens and rebuilds occur under the state directory role lock.
export function openCenterLedger(path: string, timeZone = 'Asia/Shanghai', expected?: ExpectedCenter) {
  let db: Database | undefined
  try {
    db = openDatabase(path)
    if (legacySchemas.has(databaseVersion(db))) {
      db.close(true)
      db = undefined
      replaceSqliteDatabase(path, (next, previous) => {
        if (!previous || !legacySchemas.has(databaseVersion(previous))) throw new CenterFailure(503, 'ledger_version_unsupported')
        const identity = readCenterIdentity(previous, timeZone, expected)
        // A new generation invalidates any pending contribution page from the old ledger.
        for (const source of identity.sources) {
          const generation = source.generation + 1
          if (!Number.isSafeInteger(generation)) throw new CenterFailure(503, 'ledger_invalid')
          source.generation = generation
        }
        initializeCenter(next, identity.id, identity.timeZone, identity.sources)
        readCenterIdentity(next, timeZone, expected)
      })
      db = openDatabase(path)
    }
    if (databaseVersion(db) === 0) throw new CenterFailure(503, 'ledger_initialization_incomplete')
    assertSqliteHealthy(db)
    migrateCenter(db)
    if (databaseVersion(db) !== ledgerVersion) throw new CenterFailure(503, 'ledger_version_unsupported')
    const identity = readCenterIdentity(db, timeZone, expected)
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
    removeSqliteRebuildTemps(path)
    return centerStore(db, identity.id, identity.timeZone)
  } catch (error) {
    db?.close(true)
    throw ledgerFailure(error)
  }
}

export function createCenterLedger(path: string, centerId: string = randomUUID(), registrations: Registration[] = [], local = true,
  timeZone = 'Asia/Shanghai') {
  const sources = [{ id: 'local', name: '中心本机', enabled: local, digest: null, seenAt: null }, ...registrations]
  if (path !== ':memory:') {
    try {
      if (checkSqliteFiles(path)) throw new CenterFailure(409, 'ledger_already_exists')
      replaceSqliteDatabase(path, (next, previous) => {
        if (previous) throw new CenterFailure(409, 'ledger_already_exists')
        initializeCenter(next, centerId, timeZone, sources)
        readCenterIdentity(next, timeZone, { id: centerId, registrations })
      })
      return openCenterLedger(path, timeZone, { id: centerId, registrations })
    } catch (error) { throw ledgerFailure(error) }
  }
  const db = new Database(path)
  try {
    db.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;')
    initializeCenter(db, centerId, timeZone, sources)
    return centerStore(db, centerId, timeZone)
  } catch (error) {
    db.close(true)
    throw error
  }
}

function hashPage(page: PageSubmission): string {
  return createHash('sha256').update(JSON.stringify(page)).digest('hex')
}

export type CenterLedger = ReturnType<typeof openCenterLedger>
