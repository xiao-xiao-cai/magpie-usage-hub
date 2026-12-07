import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from '../center/http.ts'
import { StateError } from './errors.ts'

const windowsRenameRetryDelaysMs = [10, 25, 50, 100] as const

export async function readStateJson(directory: string, name: string): Promise<unknown> {
  const path = join(directory, name)
  const limit = 1024 * 1024
  const windows = process.platform === 'win32'
  try {
    const entry = await lstat(path)
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit || (!windows && (entry.mode & 0o077) !== 0)) {
      throw new StateError('state_invalid')
    }
    const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const file = await open(path, flags)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size !== entry.size
        || stat.nlink !== 1 || (!windows && (stat.mode & 0o077) !== 0)) throw new StateError('state_invalid')
      const buffer = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < buffer.length) {
        const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== stat.size) throw new StateError('state_invalid')
      try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, offset))) as unknown }
      catch { throw new StateError('state_invalid') }
    } finally { await file.close() }
  } catch (error) {
    if (error instanceof StateError) throw error
    if (isRecord(error) && error.code === 'ENOENT') return undefined
    throw new StateError('state_read_failed')
  }
}

export async function writeStateJson(directory: string, name: string, value: object): Promise<void> {
  const temporary = join(directory, `.${name}.${randomUUID()}.tmp`)
  let created = false
  try {
    const file = await open(temporary, 'wx', 0o600)
    created = true
    try {
      await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    const target = join(directory, name)
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, target)
        break
      } catch (error) {
        const delayMs = windowsRenameRetryDelaysMs[attempt]
        const code = isRecord(error) ? error.code : undefined
        if (process.platform !== 'win32' || delayMs === undefined
          || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
        await Bun.sleep(delayMs)
      }
    }
  } catch {
    if (created) await unlink(temporary).catch(() => {})
    throw new StateError('state_write_failed')
  }
}
