import { isAbsolute } from 'node:path'
import { isRecord } from '../center/http.ts'
import { isCount, ProtocolFailure, readTimestamp } from './protocol.ts'

const ranges = { today: 1, '7d': 7, '30d': 30, '90d': 90, all: 0 } as const
type Period = keyof typeof ranges
type Activity = { period: Period; from: string; to: string; activeSeconds: number; projectCount: number }
export type SessionActivitySnapshot = { sampledAt: string; periods: Activity[] }
export type NativeSessionTitle = { agent: string; id: string; title: string; app?: string }

const invalid = 'invalid_session_activity'
const periodNames = Object.keys(ranges) as Period[]
const dayMs = 86_400_000
const refreshIntervalMs = 5 * 60_000
const collectionTimeoutMs = 60_000
const maxOutputBytes = 4 * 1024 * 1024

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function isDate(value: unknown): value is string {
  return typeof value === 'string' && value.length === 10 && readTimestamp(`${value}T00:00:00Z`) !== null
}

function readPeriod(value: unknown): Activity {
  if (!exact(value, ['period', 'from', 'to', 'activeSeconds', 'projectCount'])) throw new ProtocolFailure(invalid)
  const period = periodNames.find(name => name === value.period)
  const { from, to, activeSeconds, projectCount } = value
  if (!period || !isDate(from) || !isDate(to) || from > to || !isCount(activeSeconds) || !isCount(projectCount)) {
    throw new ProtocolFailure(invalid)
  }
  if (period !== 'all' && Date.parse(to) - Date.parse(from) !== (ranges[period] - 1) * dayMs) {
    throw new ProtocolFailure(invalid)
  }
  return { period, from, to, activeSeconds, projectCount }
}

export function readSessionActivity(value: unknown): SessionActivitySnapshot {
  if (!exact(value, ['sampledAt', 'periods']) || typeof value.sampledAt !== 'string' || readTimestamp(value.sampledAt) === null
    || !Array.isArray(value.periods) || value.periods.length === 0 || value.periods.length > periodNames.length) {
    throw new ProtocolFailure(invalid)
  }
  const periods = Array.from(value.periods, readPeriod)
  if (new Set(periods.map(activity => activity.period)).size !== periods.length
    || periods.some(activity => activity.to !== periods[0].to)) throw new ProtocolFailure(invalid)
  return { sampledAt: value.sampledAt, periods }
}

function sessionReads(output: string) {
  const [header, ...rows] = output.trim().split(/\r?\n/u)
  if (header !== 'Agents found later: read' && header !== 'Agents found later: not read') return null
  const decisions = new Map<string, boolean>()
  for (const row of rows) {
    const match = /^\s*(on|off)\s+.+\s+\(([^()\s]+)\)\s*$/u.exec(row)
    if (!match) return null
    decisions.set(match[2], match[1] === 'on')
  }
  const all = header === 'Agents found later: read'
  return all || [...decisions.values()].some(Boolean) ? { all, decisions } : null
}

async function runCli(executable: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal,
  outputLimit = maxOutputBytes): Promise<string> {
  signal.throwIfAborted()
  const child = Bun.spawn([executable, ...args], { env, signal, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    windowsHide: true, killSignal: 'SIGKILL', maxBuffer: outputLimit })
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    if (signal.aborted || code !== 0 || stderr.trim() || Buffer.byteLength(stdout) > outputLimit) throw new ProtocolFailure(invalid)
    return stdout
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await child.exited
  }
}

async function sampleActivity(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<SessionActivitySnapshot | null> {
  const permissionArgs = ['sessions', 'read']
  const permission = (await runCli(executable, permissionArgs, env, signal)).trim()
  if (!sessionReads(permission)) return null
  const periods: Activity[] = []
  for (const period of periodNames) {
    const days = period === 'today' || period === 'all' ? period : String(ranges[period])
    const value: unknown = JSON.parse(await runCli(executable, ['sessions', '--days', days, '--json'], env, signal))
    if (!isRecord(value) || !Array.isArray(value.folders)) throw new ProtocolFailure(invalid)
    const names = new Set<string>()
    for (const folder of value.folders) {
      if (!isRecord(folder) || typeof folder.name !== 'string') throw new ProtocolFailure(invalid)
      if (folder.name.trim()) names.add(folder.name)
    }
    periods.push(readPeriod({ period, from: value.from, to: value.to, activeSeconds: value.active, projectCount: names.size }))
  }
  if ((await runCli(executable, permissionArgs, env, signal)).trim() !== permission) return null
  return readSessionActivity({ sampledAt: new Date().toISOString(), periods })
}

async function sampleTitles(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<NativeSessionTitle[] | null> {
  const permissionArgs = ['sessions', 'read']
  const permission = (await runCli(executable, permissionArgs, env, signal)).trim()
  const reads = sessionReads(permission)
  if (!reads) return null
  // --limit also applies to JSON; request the complete native conversation list.
  const value: unknown = JSON.parse(await runCli(executable, ['sessions', '--limit', '2147483647', '--json'], env, signal, 32 * 1024 * 1024))
  if (!Array.isArray(value)) throw new ProtocolFailure(invalid)
  const titles: NativeSessionTitle[] = []
  for (const row of value) {
    if (!isRecord(row) || typeof row.agent !== 'string' || !row.agent || row.agent.length > 1024
      || !(reads.decisions.get(row.agent) ?? reads.all)) continue
    const app = typeof row.app === 'string' && row.app.length > 0 && row.app.length <= 1024 ? row.app : undefined
    const sessions = [row, ...(Array.isArray(row.subagents) ? row.subagents : [])]
    for (const session of sessions) {
      if (!isRecord(session) || typeof session.id !== 'string' || !session.id || session.id.length > 1024
        || typeof session.title !== 'string') continue
      const title = session.title.replace(/[\s\p{Cc}]+/gu, ' ').trim()
      if (!title) continue
      const chars = [...title]
      titles.push({ agent: row.agent, id: session.id, title: chars.length > 161 ? `${chars.slice(0, 160).join('')}…` : title,
        ...(app ? { app } : {}) })
    }
  }
  if ((await runCli(executable, permissionArgs, env, signal)).trim() !== permission) return null
  return titles
}

type Cache<T> = { profile: string; snapshot: T | null | undefined; nextRefreshAt: number; pending: AbortController | null }
const activityCaches = new WeakMap<AbortSignal, Cache<SessionActivitySnapshot>>()
const titleCaches = new WeakMap<AbortSignal, Cache<NativeSessionTitle[]>>()

function localProfile(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([env.MAGPIE_EXE, env.MAGPIE_ADDR, env.HOME, env.USERPROFILE, env.XDG_CONFIG_HOME,
    env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.APPDATA, env.LOCALAPPDATA])
}

// The runner polls the role's cached sample while the CLI refresh runs independently.
function collectSnapshot<T>(caches: WeakMap<AbortSignal, Cache<T>>,
  sample: (executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal) => Promise<T | null>,
  signal?: AbortSignal, intervalMs = refreshIntervalMs): T | null | undefined {
  if (!signal || signal.aborted) return undefined
  const { MAGPIE_EXE: executable } = process.env
  const profile = localProfile(process.env)
  let entry = caches.get(signal)
  if (entry?.profile !== profile) {
    if (entry?.pending) {
      entry.snapshot = null
      entry.pending.abort()
      return null
    }
    entry = { profile, snapshot: entry ? null : undefined, nextRefreshAt: 0, pending: null }
    caches.set(signal, entry)
  }
  if (!executable || !isAbsolute(executable)) return null
  if (entry.pending || performance.now() < entry.nextRefreshAt) return entry.snapshot

  const pending = new AbortController()
  entry.pending = pending
  entry.nextRefreshAt = performance.now() + intervalMs
  const stop = AbortSignal.any([signal, pending.signal, AbortSignal.timeout(collectionTimeoutMs)])
  const cache = entry
  void sample(executable, { ...process.env }, stop).then(snapshot => {
    cache.snapshot = stop.aborted ? null : snapshot
  }).catch(() => {
    cache.snapshot = null
  }).finally(() => {
    cache.pending = null
  })
  return entry.snapshot
}

export function collectSessionActivity(signal?: AbortSignal, intervalMs = refreshIntervalMs) {
  return collectSnapshot(activityCaches, sampleActivity, signal, intervalMs)
}

export function collectSessionTitles(signal?: AbortSignal, intervalMs = refreshIntervalMs) {
  return collectSnapshot(titleCaches, sampleTitles, signal, intervalMs)
}
