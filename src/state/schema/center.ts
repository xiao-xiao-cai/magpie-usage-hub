import { sql } from 'drizzle-orm'
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// SQLite table options (STRICT and WITHOUT ROWID) are maintained in the migration SQL.
export const centerMeta = sqliteTable('center_meta', {
  singleton: integer('singleton').primaryKey(),
  id: text('id').notNull(),
  manageRevision: text('manage_revision').notNull(),
  timeZone: text('time_zone').notNull(),
}, table => [check('center_meta_singleton_check', sql`${table.singleton} = 1`)])

export const sources = sqliteTable('sources', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  enabled: integer('enabled').notNull(),
  revision: text('revision').notNull(),
  phase: text('phase').notNull().default('backfill'),
  cursor: text('cursor').notNull().default('start'),
  hasMore: integer('has_more').notNull().default(0),
  activeGeneration: integer('active_generation'),
  writeGeneration: integer('write_generation').notNull().default(1),
  lastSeenAt: text('last_seen_at'),
  lastSyncedAt: text('last_synced_at'),
  lastPageAt: text('last_page_at'),
  recoveryReason: text('recovery_reason'),
  missingRows: integer('missing_rows'),
  gapFrom: text('gap_from'),
  gapTo: text('gap_to'),
  reportDigest: text('report_digest').unique(),
  receiptRevision: text('receipt_revision'),
  receipt: text('receipt'),
  runtimeSnapshot: text('runtime_snapshot'),
  activitySnapshot: text('activity_snapshot'),
})

export const usageBuckets = sqliteTable('usage_buckets', {
  sourceId: text('source_id').notNull().references(() => sources.id),
  generation: integer('generation').notNull(),
  bucketKey: text('bucket_key').notNull(),
  timeMs: integer('time_ms').notNull(),
  agent: text('agent').notNull(),
  model: text('model').notNull(),
  totals: text('totals').notNull(),
  sessionTotals: text('session_totals').notNull(),
}, table => [
  primaryKey({ columns: [table.sourceId, table.generation, table.bucketKey] }),
  index('usage_by_time').on(table.sourceId, table.generation, table.timeMs),
])

export const sessionSummaries = sqliteTable('session_summaries', {
  sourceId: text('source_id').notNull().references(() => sources.id),
  generation: integer('generation').notNull(),
  sessionKey: text('session_key').notNull(),
  agent: text('agent').notNull(),
  firstHour: integer('first_hour').notNull(),
  lastHour: integer('last_hour').notNull(),
  models: text('models').notNull(),
  totals: text('totals').notNull(),
}, table => [
  primaryKey({ columns: [table.sourceId, table.generation, table.sessionKey] }),
  index('session_by_time').on(table.sourceId, table.generation, sql`${table.lastHour} DESC`),
])

export const sessionTitles = sqliteTable('session_titles', {
  sourceId: text('source_id').notNull().references(() => sources.id),
  generation: integer('generation').notNull(),
  sessionKey: text('session_key').notNull(),
  title: text('title').notNull(),
}, table => [primaryKey({ columns: [table.sourceId, table.generation, table.sessionKey] })])
