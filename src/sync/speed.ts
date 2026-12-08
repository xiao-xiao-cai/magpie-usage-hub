import type { UsageRow } from './protocol.ts'
import type { Totals } from './summary.ts'

export type Histogram = Record<string, number>
export const histogramKeys = ['speedHistogram', 'floorHistogram', 'rankSpeedHistogram', 'rankTtftHistogram'] as const
const histLog = Math.log(1.02)
const histZero = 400
const maxSpeed = 10_000
const minRankTokens = 100

// Magpie uses logarithmic 2% buckets for request speeds and ranked TTFT.
function bin(value: number): number {
  return Math.max(0, Math.floor(Math.log(value) / histLog) + histZero)
}

export function maxHistogramBin(key: typeof histogramKeys[number]): number {
  return bin(key === 'rankTtftHistogram' ? Number.MAX_SAFE_INTEGER : maxSpeed)
}

function sample(value: number): Histogram {
  return { [bin(value)]: 1 }
}

function median(histogram: Histogram): number | null {
  const entries = Object.entries(histogram).sort(([left], [right]) => Number(left) - Number(right))
  const count = entries.reduce((sum, [, n]) => sum + n, 0)
  if (count === 0) return null
  const low = Math.floor((count - 1) / 2), high = Math.floor(count / 2)
  let seen = 0, sum = 0
  for (const [key, n] of entries) {
    const next = seen + n
    const value = Math.exp((Number(key) - histZero + 0.5) * histLog)
    if (low >= seen && low < next) sum += value
    if (high >= seen && high < next) return (sum + value) / 2
    seen = next
  }
  return null
}

function decodeWindow(output: number, duration: number, first: number): number {
  const window = duration - first
  return output > 0 && first > 0 && window >= 100 && output * 1000 <= maxSpeed * window ? window : 0
}

function decode(row: UsageRow): { tokens: number; window: number } | null {
  const { durationMs: duration, ttftMs: ttft, firstTextMs: text, firstReasoningMs: think, flowMs: flow, reasoning } = row
  if (!duration || !ttft || (row.reasoningHidden && !text && !think)) return null
  let tokens = row.output
  let start = ttft
  const answer = tokens - reasoning
  const from = reasoning > 0 && text ? text : ttft
  if (reasoning > 0 && !think) {
    if (!text) return null
    tokens = answer
    start = text
  } else if (reasoning > tokens) return null
  else if (think && think < start) start = think
  const window = decodeWindow(tokens, duration, start)
  const tail = duration - from
  if (!window || (flow && flow * 4 < tail) || (window < 1000 && start > 4 * window)
    || (reasoning > 0 && text && answer * (text - ttft) > 20 * reasoning * tail)) return null
  if (row.sessionFile && row.agent === 'codex' && (window < 1000 || tokens < minRankTokens)) return null
  return { tokens, window }
}

function floor(row: UsageRow): { tokens: number; window: number } | null {
  const { durationMs: duration, ttftMs: ttft, output, reasoning } = row
  if (!row.sessionFile || !['claude', 'claude-desktop', 'codex'].includes(row.agent) || !duration) return null
  if (row.agent === 'codex' && ttft && reasoning > 0 && output - reasoning >= minRankTokens) {
    const window = decodeWindow(output - reasoning, duration, ttft)
    if (window >= 1000) return { tokens: output - reasoning, window }
  }
  return output >= 1000 && duration >= 1000 && output * 1000 <= maxSpeed * duration
    ? { tokens: output, window: duration } : null
}

export function countSpeed(totals: Totals, row: UsageRow): void {
  if (row.handedOn || row.failed || row.canceled) return
  const measured = decode(row)
  if (measured) {
    totals.decodeN = 1
    totals.decodeOut = measured.tokens
    totals.decodeMs = measured.window
    totals.speedHistogram = sample(measured.tokens * 1000 / measured.window)
  } else {
    const lower = floor(row)
    if (lower) {
      totals.floorN = 1
      totals.floorOut = lower.tokens
      totals.floorMs = lower.window
      totals.floorHistogram = sample(lower.tokens * 1000 / lower.window)
    }
  }
  if (!row.ttftMs || row.output < minRankTokens) return
  totals.rankRequests = 1
  totals.rankTtftHistogram = sample(row.ttftMs)
  if (measured && measured.tokens >= minRankTokens) {
    totals.rankSpeedN = 1
    totals.rankSpeedHistogram = sample(measured.tokens * 1000 / measured.window)
  }
}

export function speedStats(totals: Totals) {
  const rankTtft = median(totals.rankTtftHistogram)
  return {
    tps: totals.decodeN === 1 ? totals.decodeOut * 1000 / totals.decodeMs : median(totals.speedHistogram),
    speedSamples: totals.decodeN,
    floorTps: totals.floorN === 1 ? totals.floorOut * 1000 / totals.floorMs : median(totals.floorHistogram),
    floorSamples: totals.floorN,
    meanTtftMs: totals.ttftSamples === 0 ? null : totals.ttftMs / totals.ttftSamples,
    ttftSamples: totals.ttftSamples,
    rankRequests: totals.rankRequests,
    rankTps: median(totals.rankSpeedHistogram),
    rankSpeedSamples: totals.rankSpeedN,
    rankTtftMs: rankTtft === null ? null : Math.round(rankTtft),
  }
}
