import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { StateError } from './errors.ts'

export const sqliteSidecars = ['-wal', '-shm', '-journal'] as const

function protectedDirectory(path: string): string {
  const directory = dirname(resolve(path))
  const stat = lstatSync(dirname(path), { throwIfNoEntry: false })
  if (!stat?.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
    || realpathSync(dirname(path)) !== directory) throw new StateError('state_directory_unprotected')
  return directory
}

function protectedFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  if (stat && (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n))) {
    throw new StateError('ledger_file_unprotected')
  }
  return stat
}

function inspectSqliteFiles(path: string) {
  protectedDirectory(path)
  const main = protectedFile(path)
  const sidecars = sqliteSidecars.map(suffix => protectedFile(path + suffix))
  if (!main && sidecars.some(Boolean)) throw new StateError('state_invalid')
  return main
}

export function checkSqliteFiles(path: string): boolean {
  return path !== ':memory:' && inspectSqliteFiles(path) !== undefined
}

function removeFiles(paths: string[]) {
  const existing = paths.filter(path => protectedFile(path))
  for (const path of existing) unlinkSync(path)
}

function sqliteRebuildName(path: string): string {
  const name = basename(path)
  // Keep staging names within the path budget of the fixed database names too.
  if (name === 'center.sqlite') return '.u-c.tmp'
  if (name === 'local-summary.sqlite') return '.u-l.tmp'
  return `.u-${createHash('sha256').update(name).digest('hex').slice(0, 24)}.tmp`
}

function sqliteRebuildTemps(path: string): string[] {
  if (path === ':memory:') return []
  const directory = protectedDirectory(path)
  const temporary = sqliteRebuildName(path)
  const names = [temporary, ...sqliteSidecars.map(suffix => temporary + suffix)]
  const prefix = `.${basename(path)}.`
  return readdirSync(directory).filter(name => names.includes(name) || (name.startsWith(prefix)
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp(?:-wal|-shm|-journal)?$/u.test(name.slice(prefix.length))))
    .map(name => join(directory, name))
}

export function removeSqliteRebuildTemps(path: string): void {
  removeFiles(sqliteRebuildTemps(path))
}

export function assertSqliteHealthy(db: Database): void {
  if (db.query<{ integrity_check: string }, []>('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok'
    || db.query('PRAGMA foreign_key_check').get()) throw new StateError('state_invalid')
}

function consolidate(db: Database): void {
  if (db.inTransaction || db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0
    || db.query<{ journal_mode: string }, []>('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
    throw new StateError('state_write_failed')
  }
}

// The caller holds the role lock and has closed all other connections to this database.
export function replaceSqliteDatabase(path: string, build: (next: Database, previous: Database | undefined) => void): void {
  const original = inspectSqliteFiles(path)
  const temporary = join(dirname(path), sqliteRebuildName(path))
  let previous: Database | undefined
  let next: Database | undefined
  let created = false
  try {
    if (original) {
      previous = new Database(path, { create: false })
      previous.exec('PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;')
      assertSqliteHealthy(previous)
    }
    removeSqliteRebuildTemps(path)
    closeSync(openSync(temporary, 'wx', 0o600))
    created = true
    next = new Database(temporary, { create: false })
    next.exec('PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF;')
    build(next, previous)
    assertSqliteHealthy(next)
    consolidate(next)
    next.close(true)
    next = undefined
    if (previous) {
      consolidate(previous)
      previous.close(true)
      previous = undefined
    }
    const current = inspectSqliteFiles(path)
    if (current?.dev !== original?.dev || current?.ino !== original?.ino || current?.birthtimeNs !== original?.birthtimeNs) {
      throw new StateError('state_write_failed')
    }
    if (!protectedFile(temporary)) throw new StateError('state_write_failed')
    removeFiles(sqliteSidecars.flatMap(suffix => [path + suffix, temporary + suffix]))
    const file = openSync(temporary, 'r+')
    try { fsyncSync(file) } finally { closeSync(file) }
    // A single same-directory replacement keeps the old main file until the new one is ready.
    renameSync(temporary, path)
    created = false
  } finally {
    try { next?.close(true) }
    finally {
      try { previous?.close(true) }
      finally {
        if (created) {
          try { removeFiles([...sqliteSidecars.map(suffix => temporary + suffix), temporary]) }
          catch { /* The next locked open can remove the abandoned temporary files. */ }
        }
      }
    }
  }
}
