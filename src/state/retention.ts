import { lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Diagnostics } from '../diagnostics.ts'
import { isRecord } from '../center/http.ts'
import { StateError } from './errors.ts'
import { readStateJson, writeStateJson } from './store.ts'
import { readRevision } from '../sync/protocol.ts'
import { isInitializedCenterLedger } from '../center/ledger.ts'
import { readCenterState } from '../center/sources.ts'
import { removeSqliteRebuildTemps, sqliteSidecars } from './preview-rebuild.ts'

const cleanupFile = 'center-cleanup.json'
const retentionMs = 7 * 24 * 60 * 60 * 1_000
const databaseNames = ['center.sqlite', 'local-summary.sqlite']
const ledgerFiles = databaseNames.flatMap(file => ['', ...sqliteSidecars].map(suffix => `${file}${suffix}`))
type Cleanup = { revision: string; due: number; identity: string; armed: boolean; done: boolean }

export async function protectedSubdirectory(parent: string, name: string, create = true): Promise<string | undefined> {
  const path = join(parent, name)
  if (create) await mkdir(path, { recursive: true, mode: 0o700 })
  const stat = await lstat(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
    || await realpath(path) !== path) throw new StateError('state_directory_unprotected')
  return path
}

async function identity(path: string): Promise<string | null> {
  const stat = await lstat(path, { throwIfNoEntry: false, bigint: true })
  if (!stat) return null
  if (!stat.isFile() || stat.nlink !== 1n || (process.platform !== 'win32' && (stat.mode & 0o077n) !== 0n)) {
    throw new StateError('ledger_file_unprotected')
  }
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`
}

export async function applyLedgerRetention(
  directory: string, role: 'center' | 'source', revision: string, diagnostics: Diagnostics, now = Date.now,
  deferCancellation = false,
): Promise<(() => Promise<void>) | undefined> {
  const saved = await readStateJson(directory, cleanupFile)
  let task: Cleanup | undefined
  if (saved !== undefined) {
    if (!isRecord(saved) || !readRevision(saved.revision) || typeof saved.due !== 'number' || !Number.isSafeInteger(saved.due)
      || typeof saved.identity !== 'string' || !/^\d+:\d+:\d+$/u.test(saved.identity)
      || typeof saved.armed !== 'boolean' || typeof saved.done !== 'boolean') throw new StateError('center_cleanup_invalid')
    task = saved as Cleanup
  }
  const path = await protectedSubdirectory(directory, 'push', false)
  const main = path ? join(path, ledgerFiles[0]) : undefined
  const current = main ? await identity(main) : null
  if (role === 'center' && task && (task.done || !task.armed && now() < task.due)) {
    const cancel = () => unlink(join(directory, cleanupFile))
    if (deferCancellation) return cancel
    await cancel()
    return
  }
  if (role === 'source' && !task && current && main && path) {
    let expected: Awaited<ReturnType<typeof readCenterState>>
    try { expected = await readCenterState(path) } catch { return }
    if (!isInitializedCenterLedger(main, expected)) return
    task = { revision, due: now() + retentionMs, identity: current, armed: false, done: false }
    await writeStateJson(directory, cleanupFile, task)
  }
  if (!task) return
  diagnostics.update({ cleanupAt: new Date(task.due).toISOString(), cleanupState: task.done ? 'deleted' : 'scheduled' })
  if (task.done) return

  async function removeDue() {
    if (!task || task.done) return
    if (now() < task.due && !task.armed) {
      setTimeout(() => void removeDue(), Math.min(task.due - now(), retentionMs)).unref()
      return
    }
    try {
      const found = main ? await identity(main) : null
      if (found !== task.identity && !(found === null && task.armed)) {
        diagnostics.update({ cleanupState: 'identity_changed' })
        if (role === 'center') await unlink(join(directory, cleanupFile))
        return
      }
      if (!task.armed) {
        const armed = { ...task, armed: true }
        await writeStateJson(directory, cleanupFile, armed)
        task = armed
      }
      if (path) {
        for (const name of databaseNames) removeSqliteRebuildTemps(join(path, name))
        for (const name of [...ledgerFiles.slice(1), ...await readdir(path).then(names => names.filter(name =>
          /^\.center-state\.json\.[0-9a-f-]{36}\.tmp$/u.test(name))), ledgerFiles[0], 'center-state.json']) {
          const target = join(path, name)
          const fileIdentity = await identity(target)
          if (name === ledgerFiles[0] && fileIdentity && fileIdentity !== task.identity) {
            throw new StateError('center_cleanup_failed')
          }
          if (fileIdentity) await unlink(target)
          if (await lstat(target, { throwIfNoEntry: false })) throw new StateError('center_cleanup_failed')
        }
      }
      const done = { ...task, done: true }
      await writeStateJson(directory, cleanupFile, done)
      task = done
      diagnostics.update({ cleanupState: 'deleted' })
      if (role === 'center') await unlink(join(directory, cleanupFile))
    } catch {
      diagnostics.update({ cleanupState: 'retrying' })
      if (role === 'center') throw new StateError('center_cleanup_failed')
      setTimeout(() => void removeDue(), 60_000).unref()
    }
  }
  await removeDue()
}
