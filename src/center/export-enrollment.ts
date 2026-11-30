import { lstat, open, realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isRecord } from './http.ts'
import { readEnrollmentFile, readPrivateOrigin } from '../options.ts'
import { readDigest, readRevision } from '../sync/protocol.ts'
import { protectedSubdirectory } from '../state/retention.ts'
import { readStateJson } from '../state/store.ts'

export async function exportEnrollment(hostDirectory: string, sourceId: string, destination: string) {
  if (!readRevision(sourceId) || !readEnrollmentFile(basename(destination))) throw new Error('invalid_export_arguments')
  const root = await realpath(hostDirectory)
  const state = await protectedSubdirectory(root, 'magpie-usage-hub', false)
  const center = state && await protectedSubdirectory(state, 'push', false)
  const exports = center && await protectedSubdirectory(center, 'enrollments', false)
  if (!exports) throw new Error('enrollment_unavailable')
  const payload = await readStateJson(exports, `${sourceId}.json`)
  if (!isRecord(payload) || payload.version !== 1 || payload.sourceId !== sourceId || !readRevision(payload.centerId)
    || !readPrivateOrigin(payload.centerUrl) || !readDigest(payload.token)) throw new Error('enrollment_invalid')

  const folder = await realpath(dirname(resolve(destination)))
  const permissions = await lstat(folder)
  if (!permissions.isDirectory() || (process.platform !== 'win32' && (permissions.mode & 0o077) !== 0)) {
    throw new Error('export_directory_unprotected')
  }
  const file = await open(join(folder, basename(destination)), 'wx', 0o600)
  try {
    await file.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    await file.sync()
  } finally { await file.close() }
}

if (import.meta.main) {
  try {
    const [hostDirectory, sourceId, destination, ...extra] = Bun.argv.slice(2)
    if (!hostDirectory || !sourceId || !destination || extra.length) throw new Error('invalid_export_arguments')
    await exportEnrollment(hostDirectory, sourceId, destination)
    console.info('接入文件已导出。')
  } catch {
    console.error('无法导出接入文件。请核对 Magpie 配置目录、来源 ID 和受保护的输出目录。输出文件名必须是尚未存在的 JSON 文件。')
    process.exitCode = 1
  }
}
