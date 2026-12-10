import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

// SQLite table options (STRICT and WITHOUT ROWID) are maintained in the migration SQL.
export const progress = sqliteTable('progress', {
  id: integer('id').primaryKey(),
  centerId: text('centerId').notNull(),
  generation: integer('generation').notNull(),
  cursor: text('cursor').notNull(),
  timeZone: text('timeZone').notNull(),
  pending: text('pending'),
})

export const secret = sqliteTable('secret', {
  id: integer('id').primaryKey(),
  value: text('value').notNull(),
})

export const contributions = sqliteTable('contributions', {
  rowKey: text('row_key').primaryKey(),
  seq: integer('seq').notNull(),
  bucketKey: text('bucket_key'),
  sessionKey: text('session_key'),
  data: text('data'),
}, table => [
  index('by_bucket').on(table.bucketKey),
  index('by_session').on(table.sessionKey),
])

export const sessionTitles = sqliteTable('session_titles', {
  sessionKey: text('session_key').primaryKey(),
  title: text('title').notNull(),
})
