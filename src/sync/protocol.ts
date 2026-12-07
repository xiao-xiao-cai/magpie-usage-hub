import { isRecord } from '../center/http.ts'
import { readTimeZone } from '../center/time.ts'
import { readSummary, readSummaryKey, summaryId, type Origin, type Summary, type SummaryKey } from './summary.ts'
import { readRuntimeSnapshot, type RuntimeSnapshot } from './runtime-snapshot.ts'

export const pageLimit = 500
const summaryLimit = pageLimit * 2
export const pageBodyLimit = 1024 * 1024
export const ingestPaths = {
  enrollment: '/v1/usage-hub/enroll',
  checkpoint: '/v1/usage-hub/checkpoint',
  pages: '/v1/usage-hub/pages',
  recovery: '/v1/usage-hub/recovery',
} as const

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const timestampPattern = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u
const cursorFailures = ['cursor_expired', 'cursor_reset', 'cursor_filter_changed', 'cursor_invalid'] as const
const phases = ['backfill', 'sync', 'rebuilding', 'recovery_required', 'paused'] as const

export type CursorFailure = typeof cursorFailures[number]
export type RecoveryReason = CursorFailure | 'source_state_lost'
export type SyncPhase = typeof phases[number]
export type Checkpoint = {
  centerId: string
  sourceId: string
  revision: string
  receiptRevision: string | null
  cursor: string
  generation: number
  timeZone: string
  phase: SyncPhase
  hasMore: boolean
  lastSyncedAt: string | null
}
export type RowChange = { rowKey: string; seq: number }
export type UsageRow = RowChange & {
  t: string
  origin: Origin
  agent: string
  provider: string
  sessionKey: string | null
  model: string
  handedOn: boolean
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  cacheUnknown: boolean
  cost: number | null
  status: number | null
  durationMs: number | null
  ttftMs: number | null
  credits: number | null
  tries: number
  canceled: boolean
  failed: boolean
}
export type NativePage = { nextCursor: string; hasMore: boolean; upserts: UsageRow[]; removals: RowChange[] }
export type PageSubmission = {
  sourceId: string
  revision: string
  nextCursor: string
  hasMore: boolean
  upserts: Summary[]
  removals: SummaryKey[]
  runtime?: RuntimeSnapshot
}
export type PageReceipt = { checkpoint: Checkpoint; upserted: number; removed: number }
export type RecoveryReport = { sourceId: string; revision: string; reason: RecoveryReason }

export class ProtocolFailure extends Error {
  constructor(readonly code: string) { super(code) }
}

export class ReportingFailure extends Error {
  constructor(readonly code: string, readonly httpStatus?: number) { super(code) }
}

export function readRevision(value: unknown): string | null {
  return typeof value === 'string' && value.length === 36 && uuidPattern.test(value) ? value : null
}

export function readSourceId(value: unknown): string | null {
  return value === 'local' ? value : readRevision(value)
}

export function readDigest(value: unknown): string | null {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/iu.test(value) ? value.toLowerCase() : null
}

export function readTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !timestampPattern.test(value)) return null
  const date = value.slice(0, 10)
  const midnight = new Date(`${date}T00:00:00Z`)
  const time = Date.parse(value)
  if (!Number.isFinite(time) || !Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return null
  return time
}

export function readCursor(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 1024 && /^[\x21-\x7e]+$/u.test(value) && value !== 'now' ? value : null
}

export function readCursorFailure(value: unknown): CursorFailure | null {
  return cursorFailures.find(code => code === value) ?? null
}

export function isCount(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum
}

function onlyFields(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.keys(value).every(key => fields.includes(key))
}

export function readPageSubmission(value: unknown): PageSubmission {
  if (!isRecord(value) || !onlyFields(value, ['sourceId', 'revision', 'nextCursor', 'hasMore', 'upserts', 'removals', 'runtime'])) {
    throw new ProtocolFailure('invalid_page')
  }
  const sourceId = readSourceId(value.sourceId)
  const revision = readRevision(value.revision)
  const nextCursor = readCursor(value.nextCursor)
  if (!sourceId || !revision || !nextCursor || nextCursor === 'start' || typeof value.hasMore !== 'boolean'
    || !Array.isArray(value.upserts) || !Array.isArray(value.removals)
    || value.upserts.length + value.removals.length > summaryLimit) throw new ProtocolFailure('invalid_page')
  const upserts = value.upserts.map(readSummary)
  const removals = value.removals.map(change => readSummaryKey(change))
  const changes = [...upserts, ...removals]
  const keys = new Set(changes.map(summaryId))
  if (keys.size !== changes.length) throw new ProtocolFailure('duplicate_page_change')
  const runtime = value.runtime === undefined ? undefined : readRuntimeSnapshot(value.runtime)
  return { sourceId, revision, nextCursor, hasMore: value.hasMore, upserts, removals, ...(runtime ? { runtime } : {}) }
}

export function readRecoveryReport(value: unknown): RecoveryReport {
  if (!isRecord(value) || !onlyFields(value, ['sourceId', 'revision', 'reason'])) throw new ProtocolFailure('invalid_recovery')
  const sourceId = readSourceId(value.sourceId)
  const revision = readRevision(value.revision)
  const reason = value.reason === 'source_state_lost' ? value.reason : readCursorFailure(value.reason)
  if (!sourceId || !revision || !reason) throw new ProtocolFailure('invalid_recovery')
  return { sourceId, revision, reason }
}

export function readCheckpoint(value: unknown): Checkpoint {
  if (!isRecord(value)) throw new ProtocolFailure('invalid_checkpoint')
  const centerId = readRevision(value.centerId)
  const sourceId = readSourceId(value.sourceId)
  const revision = readRevision(value.revision)
  const receiptRevision = value.receiptRevision === null ? null : readRevision(value.receiptRevision)
  const cursor = readCursor(value.cursor)
  const phase = phases.find(name => name === value.phase)
  const { hasMore, lastSyncedAt, generation, timeZone } = value
  if (!centerId || !sourceId || !revision || !(value.receiptRevision === null || receiptRevision) || !cursor || !phase || typeof hasMore !== 'boolean'
    || !isCount(generation, 1) || typeof timeZone !== 'string' || readTimeZone(timeZone) === null
    || (lastSyncedAt !== null && (typeof lastSyncedAt !== 'string' || readTimestamp(lastSyncedAt) === null))) {
    throw new ProtocolFailure('invalid_checkpoint')
  }
  return { centerId, sourceId, revision, receiptRevision, cursor, phase, hasMore, lastSyncedAt, generation, timeZone }
}

export function readPageReceipt(value: unknown, page: PageSubmission): PageReceipt {
  if (!isRecord(value) || !isCount(value.upserted, 0, page.upserts.length)
    || !isCount(value.removed, 0, page.removals.length)) throw new ProtocolFailure('invalid_page_receipt')
  const checkpoint = readCheckpoint(value.checkpoint)
  if (checkpoint.revision === page.revision || checkpoint.receiptRevision !== page.revision || checkpoint.sourceId !== page.sourceId
    || checkpoint.cursor !== page.nextCursor || checkpoint.hasMore !== page.hasMore
    || (checkpoint.phase !== 'sync' && checkpoint.phase !== 'backfill' && checkpoint.phase !== 'rebuilding')) {
    throw new ProtocolFailure('invalid_page_receipt')
  }
  return { checkpoint, upserted: value.upserted, removed: value.removed }
}
