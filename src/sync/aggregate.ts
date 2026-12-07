import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { closeSync, lstatSync, openSync } from 'node:fs'
import { createCalendar } from '../center/time.ts'
import { mapNativePage } from './mapping.ts'
import { pageBodyLimit, readPageSubmission, type Checkpoint, type PageSubmission, type UsageRow } from './protocol.ts'
import { addTotals, emptySessionTotals, emptyTotals, sessionMetricKeys, summaryId, usageTotals,
  type BucketKey, type Summary, type SummaryKey, type Totals } from './summary.ts'
import type { RuntimeSnapshot } from './runtime-snapshot.ts'

type Contribution = { bucket: BucketKey; sessionKey: string | null; totals: Totals }
type Saved = { centerId: string; generation: number; cursor: string; timeZone: string; pending: string | null }
type StoredContribution = { seq: number; data: string | null }

export class SummaryPageTooLarge extends Error {}

export function openAggregate(path: string) {
  if (path !== ':memory:') {
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (!existing) closeSync(openSync(path, 'wx', 0o600))
    else if (!existing.isFile() || existing.nlink !== 1 || (process.platform !== 'win32' && (existing.mode & 0o077) !== 0)) {
      throw new Error('aggregate_unprotected')
    }
  }
  const db = new Database(path)
  try {
    db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS progress (id INTEGER PRIMARY KEY, centerId TEXT NOT NULL, generation INTEGER NOT NULL,
        cursor TEXT NOT NULL, timeZone TEXT NOT NULL, pending TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS secret (id INTEGER PRIMARY KEY, value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS contributions (row_key TEXT PRIMARY KEY, seq INTEGER NOT NULL,
        bucket_key TEXT, session_key TEXT, data TEXT) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_bucket ON contributions(bucket_key);
      CREATE INDEX IF NOT EXISTS by_session ON contributions(session_key);`)
    db.run('INSERT OR IGNORE INTO secret (id, value) VALUES (1, ?)', [randomBytes(32).toString('hex')])
    return aggregateStore(db, db.query<{ value: string }, []>('SELECT value FROM secret WHERE id = 1').get()!.value)
  } catch (error) {
    db.close()
    throw error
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

  function summarize(key: SummaryKey): Summary | null {
    const session = 'sessionKey' in key
    const rows = session ? sessionRows.iterate(key.sessionKey) : bucketRows.iterate(summaryId(key))
    const totals = emptyTotals()
    const sessionTotals = emptySessionTotals()
    const models = new Map<string, number>()
    let firstHour = Infinity
    let lastHour = -Infinity
    let agent = ''
    for (const { data } of rows) {
      const contribution = JSON.parse(data) as Contribution
      addTotals(totals, contribution.totals)
      const bucket = contribution.bucket
      firstHour = Math.min(firstHour, bucket.hour)
      lastHour = Math.max(lastHour, bucket.hour)
      if (session) {
        agent = bucket.agent
        if (bucket.model) models.set(bucket.model, (models.get(bucket.model) ?? 0) + contribution.totals.input + contribution.totals.output)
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
      db.exec('DELETE FROM contributions; DELETE FROM progress;')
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
          pending.revision = checkpoint.revision
          db.run('UPDATE progress SET pending = ? WHERE id = 1', [JSON.stringify(pending)])
        }
        return { pending } as const
      }
      return { needsRebuild: true } as const
    }
    return checkpoint.cursor === saved.cursor ? {} : { needsRebuild: true } as const
  })

  function acknowledge(page: PageSubmission) {
    db.run('UPDATE progress SET cursor = ?, pending = NULL WHERE id = 1', [page.nextCursor])
  }

  const prepare = db.transaction((checkpoint: Checkpoint, payload: unknown, runtime: RuntimeSnapshot | null = null) => {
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
        const bucket = { hour: calendar.hourStart(Date.parse(row.t)), origin: row.origin,
          agent: row.agent, provider: row.provider, model: row.model }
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
      nextCursor: native.nextCursor, hasMore: native.hasMore, upserts: [], removals: [], ...(runtime ? { runtime } : {}) }
    for (const key of changed.values()) {
      const summary = summarize(key)
      if (summary) page.upserts.push(summary)
      else page.removals.push(key)
    }
    const submission = readPageSubmission(page)
    const encoded = JSON.stringify(submission)
    if (Buffer.byteLength(encoded) > pageBodyLimit) throw new SummaryPageTooLarge()
    db.run('UPDATE progress SET pending = ? WHERE id = 1', [encoded])
    return submission
  })

  return { reconcile, acknowledge, prepare, close: () => db.close() }
}

export type AggregateStore = ReturnType<typeof openAggregate>
