import { Database } from 'bun:sqlite'
import { closeSync, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { StateError } from './errors.ts'

export async function tryAcquireRoleLock(directory: string): Promise<{ release(): void } | undefined> {
  const path = join(directory, 'role.lock.sqlite')
  let db: Database | undefined
  try {
    try { closeSync(openSync(path, 'wx', 0o600)) }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
      throw new StateError('lock_unavailable')
    }
    db = new Database(path, { create: false })
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;')
    // Keep the transaction open for the lifetime of the owner process.
    const owner = db
    let released = false
    return { release() {
      if (released) return
      released = true
      try { owner.exec('ROLLBACK') } finally { owner.close() }
    } }
  } catch (error) {
    db?.close()
    if (error instanceof Error && 'code' in error && error.code === 'SQLITE_BUSY') return undefined
    throw new StateError('lock_unavailable')
  }
}
