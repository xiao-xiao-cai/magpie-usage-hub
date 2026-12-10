import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { renameSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { migrateAggregate, migrateCenter } from '../../src/state/migrations.ts'
import { replaceSqliteDatabase } from '../../src/state/preview-rebuild.ts'

function tables(db: Database) {
  return db.query(`SELECT name, strict, wr FROM pragma_table_list
    WHERE schema = 'main' AND name NOT LIKE 'sqlite_%' AND name <> '__drizzle_migrations' ORDER BY name`).all()
}

function history(db: Database) {
  return db.query('SELECT hash, created_at FROM __drizzle_migrations ORDER BY created_at').all()
}

function verifyStatementCleanup(db: Database, run: () => void) {
  const prepare = spyOn(db, 'prepare')
  try {
    run()
  } finally {
    const returned = prepare.mock.results.filter(result => result.type === 'return')
    prepare.mockRestore()
    expect(returned.length).toBeGreaterThan(0)
    expect(returned.every(result => result.value.isFinalized)).toBe(true)
  }
}

test('center baseline preserves the ledger tables, constraints and indexes', () => {
  const db = new Database(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    verifyStatementCleanup(db, () => migrateCenter(db))
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 9 })
    expect(tables(db)).toEqual([
      { name: 'center_meta', strict: 1, wr: 0 },
      { name: 'session_summaries', strict: 1, wr: 1 },
      { name: 'session_titles', strict: 1, wr: 1 },
      { name: 'sources', strict: 1, wr: 0 },
      { name: 'usage_buckets', strict: 1, wr: 1 },
    ])
    db.run("INSERT INTO center_meta VALUES (1, 'center', 'revision', 'Asia/Shanghai')")
    expect(() => db.run("INSERT INTO center_meta VALUES (2, 'other', 'revision', 'Asia/Shanghai')")).toThrow()
    db.run("INSERT INTO sources (id, name, enabled, revision, report_digest) VALUES ('local', 'Local', 1, 'rev', 'digest')")
    expect(db.query('SELECT phase, cursor, has_more, active_generation, write_generation FROM sources').get()).toEqual({
      phase: 'backfill', cursor: 'start', has_more: 0, active_generation: null, write_generation: 1,
    })
    expect(() => db.run("UPDATE sources SET enabled = 'invalid'")).toThrow()
    expect(() => db.run("INSERT INTO sources (id, name, enabled, revision, report_digest) VALUES ('remote', 'Remote', 1, 'rev', 'digest')")).toThrow()
    expect(() => db.run("INSERT INTO usage_buckets VALUES ('missing', 1, 'bucket', 0, 'agent', 'model', '{}', '{}')")).toThrow()
    db.run("INSERT INTO usage_buckets VALUES ('local', 1, 'bucket', 0, 'agent', 'model', '{}', '{}')")
    expect(() => db.run("INSERT INTO usage_buckets VALUES ('local', 1, 'bucket', 0, 'agent', 'model', '{}', '{}')")).toThrow()
    expect(() => db.run("INSERT INTO session_summaries VALUES ('missing', 1, 'session', 'agent', 0, 1, '[]', '{}')")).toThrow()
    db.run("INSERT INTO session_summaries VALUES ('local', 1, 'session', 'agent', 0, 1, '[]', '{}')")
    expect(() => db.run("INSERT INTO session_summaries VALUES ('local', 1, 'session', 'agent', 0, 1, '[]', '{}')")).toThrow()
    expect(db.query("SELECT name FROM pragma_index_info('usage_by_time') ORDER BY seqno").all()).toEqual([
      { name: 'source_id' }, { name: 'generation' }, { name: 'time_ms' },
    ])
    expect(db.query('SELECT name, "desc" FROM pragma_index_xinfo(\'session_by_time\') WHERE "key" = 1 ORDER BY seqno').all()).toEqual([
      { name: 'source_id', desc: 0 }, { name: 'generation', desc: 0 }, { name: 'last_hour', desc: 1 },
    ])
    const applied = history(db)
    expect(applied).toHaveLength(2)
    migrateCenter(db)
    expect(history(db)).toEqual(applied)
    expect(db.query('SELECT id FROM center_meta').get()).toEqual({ id: 'center' })
    expect(db.query('SELECT bucket_key FROM usage_buckets').get()).toEqual({ bucket_key: 'bucket' })
  } finally { db.close() }
})

test('aggregate baseline preserves the progress, secret and contribution schema', () => {
  const db = new Database(':memory:')
  try {
    verifyStatementCleanup(db, () => migrateAggregate(db))
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 3 })
    expect(tables(db)).toEqual([
      { name: 'contributions', strict: 1, wr: 1 },
      { name: 'progress', strict: 1, wr: 0 },
      { name: 'secret', strict: 1, wr: 0 },
      { name: 'session_titles', strict: 1, wr: 1 },
    ])
    db.run("INSERT INTO progress VALUES (1, 'center', 1, 'cursor', 'Asia/Shanghai', NULL)")
    db.run("INSERT INTO secret VALUES (1, 'synthetic')")
    db.run("INSERT INTO contributions VALUES ('row', 1, NULL, NULL, NULL)")
    expect(() => db.run("INSERT INTO contributions VALUES ('row', 2, NULL, NULL, NULL)")).toThrow()
    expect(() => db.run("UPDATE contributions SET seq = 'invalid'")).toThrow()
    expect(db.query("SELECT name FROM pragma_index_info('by_bucket')").all()).toEqual([{ name: 'bucket_key' }])
    expect(db.query("SELECT name FROM pragma_index_info('by_session')").all()).toEqual([{ name: 'session_key' }])
    const applied = history(db)
    expect(applied).toHaveLength(2)
    migrateAggregate(db)
    expect(history(db)).toEqual(applied)
    expect(db.query('SELECT value FROM secret').get()).toEqual({ value: 'synthetic' })
    expect(db.query('SELECT cursor FROM progress').get()).toEqual({ cursor: 'cursor' })
    expect(db.query('SELECT row_key FROM contributions').get()).toEqual({ row_key: 'row' })
  } finally { db.close() }
})

for (const { store, migrate, version, versionError, table } of [
  { store: 'center', migrate: migrateCenter, version: 9, versionError: 'ledger_version_unsupported', table: 'center_meta' },
  { store: 'aggregate', migrate: migrateAggregate, version: 3, versionError: 'aggregate_version_unsupported', table: 'secret' },
] as const) {
  test(`${store} rejects a pre-baseline database without changing it`, () => {
    const db = new Database(':memory:')
    try {
      db.exec(`CREATE TABLE legacy (value TEXT); INSERT INTO legacy VALUES ('preserved'); PRAGMA user_version = ${version - 1};`)
      const before = db.serialize()
      expect(() => migrate(db)).toThrow(versionError)
      expect(db.serialize()).toEqual(before)
      db.exec('PRAGMA user_version = 0')
      const unversioned = db.serialize()
      expect(() => migrate(db)).toThrow(versionError)
      expect(db.serialize()).toEqual(unversioned)
    } finally { db.close() }
  })

  test(`${store} rejects a mismatched schema version or applied migration`, () => {
    const db = new Database(':memory:')
    try {
      migrate(db)
      db.exec(`PRAGMA user_version = ${version + 1}`)
      const newer = db.serialize()
      expect(() => migrate(db)).toThrow(versionError)
      expect(db.serialize()).toEqual(newer)
      db.exec(`PRAGMA user_version = ${version}; UPDATE __drizzle_migrations SET hash = 'mismatch';`)
      const mismatched = db.serialize()
      expect(() => migrate(db)).toThrow(versionError)
      expect(db.serialize()).toEqual(mismatched)
    } finally { db.close() }
  })

  test(`${store} releases file-backed migrations on ordinary close and atomic replacement`, async () => {
    const root = await realpath(tmpdir())
    const directory = await mkdtemp(join(root, 'mpu-migrate-close-'))
    try {
      const path = join(directory, `${store}.sqlite`)
      const moved = `${path}.moved`
      for (let index = 0; index < 4; index++) {
        replaceSqliteDatabase(path, next => {
          migrate(next)
          if (store === 'center') next.run("INSERT INTO center_meta VALUES (1, 'center', 'revision', 'Asia/Shanghai')")
          else next.run('INSERT INTO secret VALUES (1, ?)', ['a'.repeat(64)])
        })
        const db = new Database(path)
        try {
          using callerStatement = db.prepare('SELECT 1 AS value')
          verifyStatementCleanup(db, () => migrate(db))
          expect(callerStatement.get()).toEqual({ value: 1 })
          expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: version })
          expect(db.query(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 1 })
        } finally { db.close() }
        renameSync(path, moved)
        renameSync(moved, path)
      }
      const before = await readFile(path)
      expect(() => replaceSqliteDatabase(path, next => {
        migrate(next)
        throw new Error('fixture_build_failed')
      })).toThrow('fixture_build_failed')
      expect(await readFile(path)).toEqual(before)
      expect(await readdir(directory)).toEqual([`${store}.sqlite`])
    } finally {
      expect(dirname(await realpath(directory))).toBe(root)
      await rm(directory, { recursive: true, force: true })
    }
  })

  test(`${store} detects missing resources, rolls back a failed increment and resumes with a complete journal`, async () => {
    const stateSource = fileURLToPath(new URL('../../src/state/', import.meta.url))
    const cache = fileURLToPath(new URL('../../.cache/', import.meta.url))
    await mkdir(cache, { recursive: true })
    const root = await realpath(cache)
    const directory = await mkdtemp(join(root, 'migration-test-'))
    const path = join(directory, `${store}.sqlite`)
    let db = new Database(path)
    try {
      const helper = join(directory, 'migrations.ts')
      await copyFile(join(stateSource, 'migrations.ts'), helper)
      const copied: typeof import('../../src/state/migrations.ts') = await import(pathToFileURL(helper).href)
      const migrateCopy = store === 'center' ? copied.migrateCenter : copied.migrateAggregate
      expect(() => migrateCopy(db)).toThrow('migration_files_invalid')
      expect(db.query('SELECT name FROM sqlite_schema').all()).toEqual([])

      await cp(join(stateSource, 'migrations'), join(directory, 'migrations'), { recursive: true })
      const migrationFolder = join(directory, 'migrations', store)
      const journalPath = join(migrationFolder, 'meta', '_journal.json')
      const journal = JSON.parse(await readFile(journalPath, 'utf8'))
      await writeFile(journalPath, JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }))
      migrateCopy(db)
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: version - 1 })
      if (store === 'center') db.run("INSERT INTO center_meta VALUES (1, 'preserved', 'revision', 'Asia/Shanghai')")
      else db.run("INSERT INTO secret VALUES (1, 'preserved')")
      await writeFile(journalPath, JSON.stringify(journal))
      migrateCopy(db)
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: version })
      expect(history(db)).toHaveLength(2)
      expect(db.query(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 1 })
      const previous = journal.entries.at(-1)
      const tag = '0002_increment'
      journal.entries.push({ ...previous, idx: previous.idx + 1, when: previous.when + 1, tag })
      await writeFile(journalPath, JSON.stringify(journal))
      const before = db.serialize()
      expect(() => migrateCopy(db)).toThrow('migration_files_invalid')
      expect(db.serialize()).toEqual(before)

      const sqlPath = join(migrationFolder, `${tag}.sql`)
      const alter = `ALTER TABLE ${table} ADD COLUMN note TEXT NOT NULL DEFAULT 'added';\n--> statement-breakpoint\n`
      const increment = `${alter}PRAGMA user_version = ${version + 1};\n`
      await writeFile(sqlPath, `${increment}--> statement-breakpoint\nCREATE TABLE conflict (id INTEGER PRIMARY KEY);\n--> statement-breakpoint\nINSERT INTO conflict VALUES (1), (1);`)
      verifyStatementCleanup(db, () => expect(() => migrateCopy(db)).toThrow('migration_failed'))
      expect(db.serialize()).toEqual(before)
      db.close()
      const moved = `${path}.moved`
      renameSync(path, moved)
      db = new Database(moved)
      await writeFile(sqlPath, increment)
      migrateCopy(db)
      expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: version + 1 })
      expect(db.query(`SELECT note FROM ${table}`).get()).toEqual({ note: 'added' })
      expect(history(db)).toHaveLength(3)
      if (store === 'center') expect(db.query('SELECT id FROM center_meta').get()).toEqual({ id: 'preserved' })
      else expect(db.query('SELECT value FROM secret').get()).toEqual({ value: 'preserved' })
      const upgraded = db.serialize()
      migrateCopy(db)
      expect(db.serialize()).toEqual(upgraded)
      expect(() => migrate(db)).toThrow(versionError)
      expect(db.serialize()).toEqual(upgraded)
      db.close()
      renameSync(moved, path)
    } finally {
      db.close()
      expect(dirname(await realpath(directory))).toBe(root)
      await rm(directory, { recursive: true, force: true })
    }
  })
}
