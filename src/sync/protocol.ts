import { isRecord } from '../center/http.ts'
import { readTimeZone } from '../center/time.ts'
import { readSummary, readSummaryKey, summaryId, type Summary, type SummaryKey } from './summary.ts'
import { readRuntimeSnapshot, type RuntimeSnapshot } from './runtime-snapshot.ts'
import { readSessionActivity, type SessionActivitySnapshot } from './session-activity.ts'

export const pageLimit = 500
const summaryLimit = pageLimit * 2
export const pageBodyLimit = 1024 * 1024
export const ingestPaths = {
  enrollment: '/v1/usage-hub/enroll',
  checkpoint: '/v1/usage-hub/checkpoint',
  pages: '/v1/usage-hub/pages',
  recovery: '/v1/usage-hub/recovery',
} as const

export const reportingProtocol = { min: 2, max: 3 } as const
export const sessionTitleProtocol = 3
export const sessionTitleLimit = 500
export type SessionTitleChange = { sessionKey: string; title: string | null }
export const reportingProtocolHeaders = {
  min: 'X-Magpie-Usage-Protocol-Min',
  max: 'X-Magpie-Usage-Protocol-Max',
  selected: 'X-Magpie-Usage-Protocol',
} as const
export type ReportingIssue = 'source_update_required' | 'center_update_required'
type ReportingProtocolRange = { min: number; max: number }
const legacyProtocol = 1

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
  agent: string
  sessionKey: string | null
  model: string
  sessionFile: boolean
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
  firstTextMs: number | null
  firstReasoningMs: number | null
  flowMs: number | null
  reasoningHidden: boolean
  upBytes: number
  downBytes: number
  imageFilesSaved: number
  compaction: boolean | null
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
  activity?: SessionActivitySnapshot | null
  sessionTitles?: SessionTitleChange[] | null
}
export type PageReceipt = { checkpoint: Checkpoint; upserted: number; removed: number }
export type RecoveryReport = { sourceId: string; revision: string; reason: RecoveryReason }

export class ProtocolFailure extends Error {
  constructor(readonly code: string) { super(code) }
}

export class ReportingFailure extends Error {
  constructor(readonly code: string, readonly httpStatus?: number) { super(code) }
}

export function isReportingIssue(value: unknown): value is ReportingIssue {
  return value === 'source_update_required' || value === 'center_update_required'
}

function readProtocolVersion(value: string | null): number {
  const version = Number(value)
  if (value === null || !/^[1-9][0-9]*$/u.test(value) || !isCount(version, 1)) {
    throw new ProtocolFailure('invalid_reporting_protocol')
  }
  return version
}

export function readReportingProtocolRange(headers: Headers): ReportingProtocolRange {
  const minHeader = headers.get(reportingProtocolHeaders.min)
  const maxHeader = headers.get(reportingProtocolHeaders.max)
  if (minHeader === null && maxHeader === null && !headers.has(reportingProtocolHeaders.selected)) {
    return { min: legacyProtocol, max: legacyProtocol }
  }
  const min = readProtocolVersion(minHeader)
  const max = readProtocolVersion(maxHeader)
  if (min > max) throw new ProtocolFailure('invalid_reporting_protocol')
  return { min, max }
}

export function readSelectedReportingProtocol(headers: Headers): number {
  const value = headers.get(reportingProtocolHeaders.selected)
  return value === null ? legacyProtocol : readProtocolVersion(value)
}

export function selectReportingProtocol(source: ReportingProtocolRange, center: ReportingProtocolRange): number {
  if (source.max < center.min) throw new ProtocolFailure('source_update_required')
  if (center.max < source.min) throw new ProtocolFailure('center_update_required')
  return Math.min(source.max, center.max)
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
  if (!isRecord(value) || !onlyFields(value, ['sourceId', 'revision', 'nextCursor', 'hasMore', 'upserts', 'removals', 'runtime', 'activity', 'sessionTitles'])) {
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
  if (value.hasMore && value.activity !== undefined) throw new ProtocolFailure('invalid_page')
  const activity = value.activity === undefined || value.activity === null ? value.activity : readSessionActivity(value.activity)
  let sessionTitles: SessionTitleChange[] | null | undefined
  if (value.sessionTitles !== undefined) {
    if (value.hasMore) throw new ProtocolFailure('invalid_page')
    if (value.sessionTitles === null) sessionTitles = null
    else {
      if (!Array.isArray(value.sessionTitles) || value.sessionTitles.length > sessionTitleLimit) throw new ProtocolFailure('invalid_page_row')
      const seen = new Set<string>()
      sessionTitles = value.sessionTitles.map(entry => {
        if (!isRecord(entry) || Object.keys(entry).length !== 2 || !onlyFields(entry, ['sessionKey', 'title'])
          || typeof entry.sessionKey !== 'string' || readDigest(entry.sessionKey) !== entry.sessionKey || seen.has(entry.sessionKey)
          || (entry.title !== null && (typeof entry.title !== 'string' || !entry.title.trim() || entry.title !== entry.title.trim()
            || [...entry.title].length > 161 || /\p{Cc}/u.test(entry.title)))) throw new ProtocolFailure('invalid_page_row')
        seen.add(entry.sessionKey)
        return { sessionKey: entry.sessionKey, title: entry.title }
      })
    }
  }
  return { sourceId, revision, nextCursor, hasMore: value.hasMore, upserts, removals,
    ...(runtime ? { runtime } : {}), ...(activity === undefined ? {} : { activity }),
    ...(sessionTitles === undefined ? {} : { sessionTitles }) }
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
  if (!isRecord(value) || !onlyFields(value, ['centerId', 'sourceId', 'revision', 'receiptRevision', 'cursor', 'generation',
    'timeZone', 'phase', 'hasMore', 'lastSyncedAt'])) throw new ProtocolFailure('invalid_checkpoint')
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
  if (!isRecord(value) || !onlyFields(value, ['checkpoint', 'upserted', 'removed']) || !isCount(value.upserted, 0, page.upserts.length)
    || !isCount(value.removed, 0, page.removals.length)) throw new ProtocolFailure('invalid_page_receipt')
  const checkpoint = readCheckpoint(value.checkpoint)
  if (checkpoint.revision === page.revision || checkpoint.receiptRevision !== page.revision || checkpoint.sourceId !== page.sourceId
    || checkpoint.cursor !== page.nextCursor || checkpoint.hasMore !== page.hasMore
    || (checkpoint.phase !== 'sync' && checkpoint.phase !== 'backfill' && checkpoint.phase !== 'rebuilding')) {
    throw new ProtocolFailure('invalid_page_receipt')
  }
  return { checkpoint, upserted: value.upserted, removed: value.removed }
}
