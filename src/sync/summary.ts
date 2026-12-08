import { createHash } from 'node:crypto'
import { isRecord } from '../center/http.ts'
import { ProtocolFailure, isCount, readDigest, type UsageRow } from './protocol.ts'
import { isPublicAgent, isPublicModel } from './public-ids.ts'
import { countSpeed, histogramKeys, maxHistogramBin, type Histogram } from './speed.ts'

export { histogramKeys, speedStats } from './speed.ts'
export const metricKeys = ['calls', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'cost', 'priced',
  'unpriced', 'cacheUnknownCalls', 'cacheUnknownInput', 'errors', 'canceled', 'retried', 'fallbacks', 'timed',
  'durationMs', 'ttftSamples', 'ttftMs', 'upBytes', 'downBytes', 'imageFilesSaved', 'compactions', 'compactionSamples',
  'decodeN', 'decodeOut', 'decodeMs', 'floorN', 'floorOut', 'floorMs', 'rankRequests', 'rankSpeedN'] as const
export type Totals = Record<typeof metricKeys[number], number> & Record<typeof histogramKeys[number], Histogram>
export const sessionMetricKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'calls', 'cost', 'priced', 'unpriced'] as const
export type SessionTotals = Pick<Totals, typeof sessionMetricKeys[number]>
export type BucketKey = { hour: number; agent: string; model: string }
export type SessionKey = { sessionKey: string }
type Bucket = BucketKey & { totals: Totals; sessionTotals: SessionTotals }
type Session = SessionKey & { agent: string; firstHour: number; lastHour: number; models: string[]; totals: Totals }
export type SummaryKey = BucketKey | SessionKey
export type Summary = Bucket | Session

export function emptyTotals(): Totals {
  return { ...Object.fromEntries(metricKeys.map(key => [key, 0])) as Record<typeof metricKeys[number], number>,
    speedHistogram: {}, floorHistogram: {}, rankSpeedHistogram: {}, rankTtftHistogram: {} }
}

export function addTotals(total: Totals, contribution: Totals): void {
  for (const key of metricKeys) total[key] += contribution[key]
  for (const key of histogramKeys) {
    const entries = Object.entries(contribution[key])
    if (entries.length === 0) continue
    const merged = { ...total[key] }
    for (const [bin, count] of entries) merged[bin] = (merged[bin] ?? 0) + count
    total[key] = merged
  }
}

export function emptySessionTotals(): SessionTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, cost: 0, priced: 0, unpriced: 0 }
}

export function usageTotals(row: UsageRow): Totals {
  const { input, output, cacheRead, cacheWrite, reasoning, cost, durationMs, ttftMs, upBytes, downBytes, imageFilesSaved } = row
  const final = !row.handedOn
  const success = final && !row.canceled && !row.failed
  const cacheUnknownInput = row.cacheUnknown ? input + cacheRead + cacheWrite : 0
  const totals: Totals = {
    ...emptyTotals(),
    input, output, cacheRead, cacheWrite, reasoning, calls: Number(final), cost: cost ?? 0,
    priced: Number(cost !== null), unpriced: Number(cost === null && input + output > 0),
    cacheUnknownCalls: Number(cacheUnknownInput > 0), cacheUnknownInput,
    errors: Number(final && !row.canceled && row.failed), canceled: Number(final && row.canceled),
    retried: Number(success && row.tries > 1), fallbacks: Number(row.handedOn),
    timed: Number(success && durationMs !== null), durationMs: success ? durationMs ?? 0 : 0,
    ttftSamples: Number(success && ttftMs !== null), ttftMs: success ? ttftMs ?? 0 : 0,
    upBytes, downBytes, imageFilesSaved, compactions: Number(final && row.compaction === true),
    compactionSamples: Number(final && row.compaction !== null),
  }
  countSpeed(totals, row)
  return totals
}

export function summaryId(key: SummaryKey): string {
  return createHash('sha256').update(JSON.stringify('sessionKey' in key ? ['session', key.sessionKey]
    : ['hour', key.hour, key.agent, key.model])).digest('hex')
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
  const { hour, agent, model } = value
  if (!exactFields(value, withTotals ? ['hour', 'agent', 'model', 'totals', 'sessionTotals'] : ['hour', 'agent', 'model'])
    || !isCount(hour, 0, 253402300799999) || !isPublicAgent(agent) || !isPublicModel(model)) throw new ProtocolFailure('invalid_page_row')
  return { hour, agent, model }
}

function readMetrics<K extends string>(value: Record<string, unknown>, keys: readonly K[]): Record<K, number> {
  const totals = {} as Record<K, number>
  for (const name of keys) {
    const entry = value[name]
    if (typeof entry !== 'number' || !Number.isFinite(entry)
      || (name === 'cost' ? entry < 0 : name === 'imageFilesSaved' ? !Number.isSafeInteger(entry) : !isCount(entry))) {
      throw new ProtocolFailure('invalid_page_row')
    }
    totals[name] = entry
  }
  return totals
}

function readHistogram(value: unknown, key: typeof histogramKeys[number], samples: number): Histogram {
  if (!isRecord(value)) throw new ProtocolFailure('invalid_page_row')
  const bins: Histogram = {}
  const maxBin = maxHistogramBin(key)
  let count = 0
  for (const [bin, n] of Object.entries(value)) {
    if (!/^(?:0|[1-9]\d*)$/u.test(bin) || !isCount(Number(bin), key === 'rankTtftHistogram' ? 400 : 0, maxBin)
      || !isCount(n, 1)) throw new ProtocolFailure('invalid_page_row')
    bins[bin] = n
    count += n
  }
  if (!isCount(count) || count !== samples) throw new ProtocolFailure('invalid_page_row')
  return bins
}

function readTotals(value: unknown): Totals {
  if (!isRecord(value) || !exactFields(value, [...metricKeys, ...histogramKeys])) throw new ProtocolFailure('invalid_page_row')
  const metrics = readMetrics(value, metricKeys)
  const totals = { ...metrics,
    speedHistogram: readHistogram(value.speedHistogram, 'speedHistogram', metrics.decodeN),
    floorHistogram: readHistogram(value.floorHistogram, 'floorHistogram', metrics.floorN),
    rankSpeedHistogram: readHistogram(value.rankSpeedHistogram, 'rankSpeedHistogram', metrics.rankSpeedN),
    rankTtftHistogram: readHistogram(value.rankTtftHistogram, 'rankTtftHistogram', metrics.rankRequests),
  }
  if (totals.cacheUnknownInput > totals.input + totals.cacheRead + totals.cacheWrite
    || totals.compactions > totals.compactionSamples || totals.compactionSamples > totals.calls
    || totals.errors + totals.canceled + totals.retried > totals.calls
    || totals.timed > totals.calls || totals.ttftSamples > totals.calls
    || totals.decodeN > totals.ttftSamples || totals.decodeN + totals.floorN > totals.calls
    || totals.rankRequests > totals.ttftSamples || totals.rankSpeedN > totals.rankRequests || totals.rankSpeedN > totals.decodeN
    || [[totals.timed, totals.durationMs], [totals.ttftSamples, totals.ttftMs], [totals.decodeN, totals.decodeMs],
      [totals.decodeN, totals.decodeOut], [totals.floorN, totals.floorMs], [totals.floorN, totals.floorOut]]
      .some(([samples, sum]) => samples === 0 ? sum !== 0 : sum < samples)
    || Object.entries(totals.rankSpeedHistogram).some(([bin, count]) => count > (totals.speedHistogram[bin] ?? 0))) {
    throw new ProtocolFailure('invalid_page_row')
  }
  return totals
}

export function readSummary(value: unknown): Summary {
  const key = readSummaryKey(value, true)
  const record = value as Record<string, unknown>
  const totals = readTotals(record.totals)
  if (!('sessionKey' in key)) {
    if (!isRecord(record.sessionTotals) || !exactFields(record.sessionTotals, sessionMetricKeys)) throw new ProtocolFailure('invalid_page_row')
    const sessionTotals = readMetrics(record.sessionTotals, sessionMetricKeys)
    if (sessionMetricKeys.some(metric => sessionTotals[metric] > totals[metric])) throw new ProtocolFailure('invalid_page_row')
    return { ...key, totals, sessionTotals }
  }
  const { agent, firstHour, lastHour, models } = record
  if (!isPublicAgent(agent) || !isCount(firstHour, 0, 253402300799999) || !isCount(lastHour, firstHour, 253402300799999)
    || !Array.isArray(models) || models.length > 3 || !models.every(isPublicModel)
    || new Set(models).size !== models.length) throw new ProtocolFailure('invalid_page_row')
  return { ...key, agent, firstHour, lastHour, models: [...models], totals }
}
