import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { createCalendar } from '../center/time.ts'
import { StateError } from '../state/errors.ts'
import { migrateAggregate } from '../state/migrations.ts'
import { assertSqliteHealthy, checkSqliteFiles, removeSqliteRebuildTemps, replaceSqliteDatabase } from '../state/preview-rebuild.ts'
import { deriveSessionKey, mapNativePage } from './mapping.ts'
import { pageBodyLimit, readPageSubmission, sessionTitleLimit, type Checkpoint, type PageSubmission, type SessionTitleChange, type UsageRow } from './protocol.ts'
import { addTotals, emptySessionTotals, emptyTotals, sessionMetricKeys, summaryId, usageTotals,
  type BucketKey, type Summary, type SummaryKey, type Totals } from './summary.ts'
import type { RuntimeSnapshot } from './runtime-snapshot.ts'
import type { NativeSessionTitle, SessionActivitySnapshot } from './session-activity.ts'

type Contribution = { bucket: BucketKey; sessionKey: string | null; totals: Totals }
type Saved = { centerId: string; generation: number; cursor: string; timeZone: string; pending: string | null }
type StoredContribution = { seq: number; data: string | null }

export class SummaryPageTooLarge extends Error {}
export const aggregateVersion = 3

export class AggregateFailure extends Error {
  constructor(readonly code: 'aggregate_unprotected' | 'aggregate_version_unsupported' | 'aggregate_invalid' | 'aggregate_rebuild_failed') {
    super(code)
  }
}

// Both 1.0.0 and the preview used this schema, with user_version 0 and 1 respectively.
const legacySchema = [
  'CREATE INDEX by_bucket ON contributions(bucket_key)',
  'CREATE INDEX by_session ON contributions(session_key)',
  `CREATE TABLE contributions (row_key TEXT PRIMARY KEY, seq INTEGER NOT NULL,
    bucket_key TEXT, session_key TEXT, data TEXT) STRICT, WITHOUT ROWID`,
  `CREATE TABLE progress (id INTEGER PRIMARY KEY, centerId TEXT NOT NULL, generation INTEGER NOT NULL,
    cursor TEXT NOT NULL, timeZone TEXT NOT NULL, pending TEXT) STRICT`,
  'CREATE TABLE secret (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT',
]

function normalizedSql(sql: string) {
  return sql.replace(/\s+/gu, '').toLowerCase()
}

function readSecret(db: Database): string | null {
  const secret = db.query<{ value: string }, []>('SELECT value FROM secret WHERE id = 1').get()?.value
  return typeof secret === 'string' && /^[a-f0-9]{64}$/u.test(secret) ? secret : null
}

function readRebuildInput(db: Database) {
  const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version
  if (version !== 0 && version !== 1) return undefined
  const schema = db.query<{ sql: string | null }, []>('SELECT sql FROM sqlite_schema ORDER BY name').all()
  if (version === 0 && schema.length === 0) return { version, empty: true, centerId: null, secret: null }
  if (schema.length !== legacySchema.length || schema.some(({ sql }, index) =>
    sql === null || normalizedSql(sql) !== normalizedSql(legacySchema[index]))) {
    throw new AggregateFailure('aggregate_version_unsupported')
  }
  return { version, empty: false,
    centerId: db.query<{ centerId: string }, []>('SELECT centerId FROM progress WHERE id = 1').get()?.centerId ?? null,
    secret: readSecret(db) }
}

function initializeAggregate(db: Database, secret: string | null = null) {
  migrateAggregate(db)
  db.run('INSERT INTO secret (id, value) VALUES (1, ?)', [secret ?? randomBytes(32).toString('hex')])
}

export function openAggregate(path: string) {
  let db: Database | undefined
  let rebuilding = false
  try {
    if (path === ':memory:') {
      db = new Database(path)
      initializeAggregate(db)
    } else {
      if (checkSqliteFiles(path)) {
        db = new Database(path, { create: false })
        db.exec('PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;')
      }
      const input = db ? readRebuildInput(db) : null
      if (input !== undefined) {
        db?.close(true)
        db = undefined
        rebuilding = true
        replaceSqliteDatabase(path, (next, previous) => {
          const current = previous ? readRebuildInput(previous) : null
          if (JSON.stringify(current) !== JSON.stringify(input)) throw new AggregateFailure('aggregate_invalid')
          initializeAggregate(next, current?.secret)
        })
        rebuilding = false
        db = new Database(path, { create: false })
      } else {
        assertSqliteHealthy(db!)
        migrateAggregate(db!)
      }
    }
    if (!db) throw new AggregateFailure('aggregate_invalid')
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;')
    const secret = readSecret(db)
    if (!secret) throw new AggregateFailure('aggregate_invalid')
    removeSqliteRebuildTemps(path)
    return aggregateStore(db, secret)
  } catch (error) {
    db?.close(true)
    if (error instanceof AggregateFailure) throw error
    if (error instanceof StateError) {
      if (error.code === 'state_invalid') throw new AggregateFailure('aggregate_invalid')
      if (error.code === 'ledger_file_unprotected') throw new AggregateFailure('aggregate_unprotected')
      throw error
    }
    if (error instanceof Error && error.message === 'aggregate_version_unsupported') {
      throw new AggregateFailure('aggregate_version_unsupported')
    }
    throw new AggregateFailure(rebuilding ? 'aggregate_rebuild_failed' : 'aggregate_invalid')
  }
}

function aggregateStore(db: Database, secret: string) {
  const progress = db.query<Saved, []>('SELECT centerId, generation, cursor, timeZone, pending FROM progress WHERE id = 1')
  const previous = db.query<StoredContribution, [string]>('SELECT seq, data FROM contributions WHERE row_key = ?')
  const write = db.query(`INSERT INTO contributions (row_key, seq, bucket_key, session_key, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(row_key) DO UPDATE SET seq = excluded.seq, bucket_key = excluded.bucket_key,
      session_key = excluded.session_key, data = excluded.data`)
  const bucketRows = db.query<{ data: string }, [string]>('SELECT data FROM contributions WHERE bucket_key = ?')
  const sessionRows = db.query<{ data: string }, [string]>('SELECT data FROM contributions WHERE session_key = ?')
  const knownSession = db.query('SELECT 1 FROM contributions WHERE session_key = ? LIMIT 1')
  const savedTitles = db.query<{ sessionKey: string; title: string }, []>('SELECT session_key AS sessionKey, title FROM session_titles')
  const storeTitle = db.query(`INSERT INTO session_titles VALUES (?, ?) ON CONFLICT(session_key) DO UPDATE SET title = excluded.title`)
  const removeTitle = db.query('DELETE FROM session_titles WHERE session_key = ?')

  function prepareTitles(snapshot: NativeSessionTitle[] | null): SessionTitleChange[] | null | undefined {
    const previous = new Map(savedTitles.all().map(({ sessionKey, title }) => [sessionKey, title]))
    if (snapshot === null) {
      if (!previous.size) return undefined
      db.run('DELETE FROM session_titles')
      return null
    }
    const desired = new Map<string, string | null>()
    for (const { agent, app, id, title } of snapshot) {
      for (const name of new Set([agent, app ?? agent])) {
        const key = deriveSessionKey(secret, name, id)
        if (knownSession.get(key)) desired.set(key, desired.has(key) && desired.get(key) !== title ? null : title)
      }
    }
    const changes: SessionTitleChange[] = []
    // Clear titles that disappeared or are no longer authorized before adding new ones.
    for (const [sessionKey] of previous) {
      if (changes.length === sessionTitleLimit) break
      if (!desired.get(sessionKey)) {
        removeTitle.run(sessionKey)
        changes.push({ sessionKey, title: null })
      }
    }
    for (const [sessionKey, title] of desired) {
      if (changes.length === sessionTitleLimit) break
      if (title && previous.get(sessionKey) !== title) {
        storeTitle.run(sessionKey, title)
        changes.push({ sessionKey, title })
      }
    }
    return changes.length ? changes : undefined
  }

  function summarize(key: SummaryKey): Summary | null {
    const session = 'sessionKey' in key
    const rows = session ? sessionRows.iterate(key.sessionKey) : bucketRows.iterate(summaryId(key))
    const totals = emptyTotals()
    const sessionTotals = emptySessionTotals()
    const models = new Map<string, number>()
    let firstHour = Infinity
    let lastHour = -Infinity
    let agent = 'other'
    for (const { data } of rows) {
      const contribution = JSON.parse(data) as Contribution
      addTotals(totals, contribution.totals)
      const bucket = contribution.bucket
      firstHour = Math.min(firstHour, bucket.hour)
      lastHour = Math.max(lastHour, bucket.hour)
      if (session) {
        agent = bucket.agent
        const { input, output, cacheRead, cacheWrite } = contribution.totals
        models.set(bucket.model, (models.get(bucket.model) ?? 0) + input + output + cacheRead + cacheWrite)
      } else if (contribution.sessionKey !== null) {
        for (const metric of sessionMetricKeys) sessionTotals[metric] += contribution.totals[metric]
      }
    }
    if (!Number.isFinite(firstHour)) return null
    if (!session) return { ...key, totals, sessionTotals }
    const mainModels = [...models].sort(([left, leftTokens], [right, rightTokens]) => rightTokens - leftTokens || left.localeCompare(right))
    return { ...key, agent, firstHour, lastHour, models: mainModels.slice(0, 3).map(([model]) => model), totals }
  }

  const reconcile = db.transaction((checkpoint: Checkpoint) => {
    const saved = progress.get()
    if (!saved || saved.centerId !== checkpoint.centerId || saved.generation !== checkpoint.generation) {
      if (checkpoint.cursor !== 'start') return { needsRebuild: true } as const
      db.exec('DELETE FROM contributions; DELETE FROM session_titles; DELETE FROM progress;')
      db.run('INSERT INTO progress VALUES (1, ?, ?, ?, ?, NULL)', [checkpoint.centerId, checkpoint.generation, checkpoint.cursor, checkpoint.timeZone])
      return {}
    }
    if (checkpoint.timeZone !== saved.timeZone) return { needsRebuild: true } as const
    if (saved.pending) {
      const pending = readPageSubmission(JSON.parse(saved.pending))
      if (checkpoint.cursor === pending.nextCursor && checkpoint.receiptRevision === pending.revision) {
        acknowledge(pending)
        return {}
      }
      if (checkpoint.cursor === saved.cursor) {
        if (pending.revision !== checkpoint.revision) {
          const revised = { ...pending, revision: checkpoint.revision }
          db.run('UPDATE progress SET pending = ? WHERE id = 1', [JSON.stringify(revised)])
          return { pending: revised } as const
        }
        return { pending } as const
      }
      return { needsRebuild: true } as const
    }
    return checkpoint.cursor === saved.cursor ? {} : { needsRebuild: true } as const
  })

  function acknowledge(page: PageSubmission) {
    if (progress.get()?.pending !== JSON.stringify(page)) throw new Error('aggregate_pending_mismatch')
    db.run('UPDATE progress SET cursor = ?, pending = NULL WHERE id = 1', [page.nextCursor])
  }

  const prepare = db.transaction((checkpoint: Checkpoint, payload: unknown, runtime: RuntimeSnapshot | null = null,
    activity?: SessionActivitySnapshot | null, titles?: NativeSessionTitle[] | null) => {
    const saved = progress.get()
    if (!saved || saved.pending !== null || saved.centerId !== checkpoint.centerId || saved.generation !== checkpoint.generation
      || saved.cursor !== checkpoint.cursor || saved.timeZone !== checkpoint.timeZone) throw new Error('aggregate_checkpoint_mismatch')
    const native = mapNativePage(payload, checkpoint.cursor, secret)
    const calendar = createCalendar(checkpoint.timeZone)
    const changed = new Map<string, SummaryKey>()
    function mark(contribution: Contribution) {
      changed.set(summaryId(contribution.bucket), contribution.bucket)
      if (contribution.sessionKey !== null) {
        const key = { sessionKey: contribution.sessionKey }
        changed.set(summaryId(key), key)
      }
    }
    function apply(rowKey: string, seq: number, row?: UsageRow) {
      const old = previous.get(rowKey)
      if (old && old.seq >= seq) return
      if (old?.data) mark(JSON.parse(old.data) as Contribution)
      if (row) {
        const bucket = { hour: calendar.hourStart(Date.parse(row.t)), agent: row.agent, model: row.model }
        const contribution = { bucket, sessionKey: row.sessionKey, totals: usageTotals(row) }
        write.run(rowKey, seq, summaryId(bucket), row.sessionKey, JSON.stringify(contribution))
        mark(contribution)
      } else {
        write.run(rowKey, seq, null, null, null)
      }
    }
    for (const row of native.upserts) apply(row.rowKey, row.seq, row)
    for (const row of native.removals) apply(row.rowKey, row.seq)
    const page: PageSubmission = { sourceId: checkpoint.sourceId, revision: checkpoint.revision,
      nextCursor: native.nextCursor, hasMore: native.hasMore, upserts: [], removals: [],
      ...(runtime ? { runtime } : {}), ...(activity === undefined ? {} : { activity }) }
    for (const key of changed.values()) {
      const summary = summarize(key)
      if (summary) page.upserts.push(summary)
      else page.removals.push(key)
    }
    if (!native.hasMore && titles !== undefined) {
      const changes = prepareTitles(titles)
      if (changes !== undefined) page.sessionTitles = changes
    }
    const submission = readPageSubmission(page)
    const encoded = JSON.stringify(submission)
    if (Buffer.byteLength(encoded) > pageBodyLimit) throw new SummaryPageTooLarge()
    db.run('UPDATE progress SET pending = ? WHERE id = 1', [encoded])
    return submission
  })

  return { reconcile, acknowledge, prepare, close: () => db.close(true) }
}

export type AggregateStore = ReturnType<typeof openAggregate>
