import { createHash } from 'node:crypto'
import { isRecord } from '../center/http.ts'
import { ProtocolFailure, isCount, readDigest, type UsageRow } from './protocol.ts'

export const origins = ['gateway', 'session', 'reported'] as const
export type Origin = typeof origins[number]
export const metricKeys = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'cost', 'priced',
  'unpriced', 'cacheUnknownCalls', 'credits', 'credited', 'errors', 'canceled', 'retried', 'fallbacks', 'timed',
  'durationMs', 'ttftSamples', 'ttftMs'] as const
export type Totals = Record<typeof metricKeys[number], number>
export const sessionMetricKeys = ['input', 'output', 'calls', 'cost', 'priced', 'unpriced'] as const
export type SessionTotals = Pick<Totals, typeof sessionMetricKeys[number]>
export type BucketKey = { hour: number; origin: Origin; agent: string; provider: string; model: string }
export type SessionKey = { sessionKey: string }
type Bucket = BucketKey & { totals: Totals; sessionTotals: SessionTotals }
type Session = SessionKey & { agent: string; firstHour: number; lastHour: number; models: string[]; totals: Totals }
export type SummaryKey = BucketKey | SessionKey
export type Summary = Bucket | Session

export function emptyTotals(): Totals {
  return Object.fromEntries(metricKeys.map(key => [key, 0])) as Totals
}

export function addTotals(total: Totals, contribution: Totals): void {
  for (const key of metricKeys) total[key] += contribution[key]
}

export function emptySessionTotals(): SessionTotals {
  return { input: 0, output: 0, calls: 0, cost: 0, priced: 0, unpriced: 0 }
}

export function usageTotals(row: UsageRow): Totals {
  const { input, output, cacheRead, cacheWrite, reasoning, cost, credits, durationMs, ttftMs } = row
  const final = !row.handedOn
  const success = final && !row.canceled && !row.failed
  return {
    input, output, cacheRead, cacheWrite, reasoning, calls: Number(final), cost: cost ?? 0,
    priced: Number(cost !== null), unpriced: Number(cost === null && input + output > 0),
    cacheUnknownCalls: Number(row.cacheUnknown), credits: credits ?? 0, credited: Number(credits !== null),
    errors: Number(final && !row.canceled && row.failed), canceled: Number(final && row.canceled),
    retried: Number(success && row.tries > 1), fallbacks: Number(row.handedOn),
    timed: Number(success && durationMs !== null), durationMs: success ? durationMs ?? 0 : 0,
    ttftSamples: Number(success && ttftMs !== null), ttftMs: success ? ttftMs ?? 0 : 0,
  }
}

export function summaryId(key: SummaryKey): string {
  return createHash('sha256').update(JSON.stringify('sessionKey' in key ? ['session', key.sessionKey]
    : ['hour', key.hour, key.origin, key.agent, key.provider, key.model])).digest('hex')
}

export function readLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value)
}

function exactFields(value: Record<string, unknown>, fields: readonly string[]) {
  return Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

export function readSummaryKey(value: unknown, withTotals = false): SummaryKey {
  if (!isRecord(value)) throw new ProtocolFailure('invalid_page_row')
  if ('sessionKey' in value) {
    if (!exactFields(value, withTotals ? ['sessionKey', 'agent', 'firstHour', 'lastHour', 'models', 'totals'] : ['sessionKey'])
      || !readDigest(value.sessionKey) || value.sessionKey !== readDigest(value.sessionKey)) throw new ProtocolFailure('invalid_page_row')
    return { sessionKey: value.sessionKey as string }
  }
  const { hour, origin, agent, provider, model } = value
  if (!exactFields(value, withTotals ? ['hour', 'origin', 'agent', 'provider', 'model', 'totals', 'sessionTotals'] : ['hour', 'origin', 'agent', 'provider', 'model'])
    || !isCount(hour, 0, 253402300799999) || !origins.some(item => item === origin)
    || !readLabel(agent) || !readLabel(provider) || !readLabel(model)) throw new ProtocolFailure('invalid_page_row')
  return { hour, origin: origin as Origin, agent, provider, model }
}

function readTotals<K extends string>(value: unknown, keys: readonly K[]): Record<K, number> {
  if (!isRecord(value) || !exactFields(value, keys)) throw new ProtocolFailure('invalid_page_row')
  const totals = {} as Record<K, number>
  for (const name of keys) {
    const entry = value[name]
    if (typeof entry !== 'number' || !Number.isFinite(entry) || entry < 0
      || (name !== 'cost' && name !== 'credits' && !isCount(entry))) throw new ProtocolFailure('invalid_page_row')
    totals[name] = entry
  }
  return totals
}

export function readSummary(value: unknown): Summary {
  const key = readSummaryKey(value, true)
  const record = value as Record<string, unknown>
  const totals = readTotals(record.totals, metricKeys)
  if (!('sessionKey' in key)) {
    const sessionTotals = readTotals(record.sessionTotals, sessionMetricKeys)
    if (sessionMetricKeys.some(metric => sessionTotals[metric] > totals[metric])) throw new ProtocolFailure('invalid_page_row')
    return { ...key, totals, sessionTotals }
  }
  const { agent, firstHour, lastHour, models } = record
  if (!readLabel(agent) || !isCount(firstHour, 0, 253402300799999) || !isCount(lastHour, firstHour, 253402300799999)
    || !Array.isArray(models) || models.length > 3 || !models.every(readLabel)) throw new ProtocolFailure('invalid_page_row')
  return { ...key, agent, firstHour, lastHour, models, totals }
}
