import { isRecord } from '../center/http.ts'
import { isCount, ProtocolFailure, readTimestamp } from './protocol.ts'
import { readLabel } from './summary.ts'

type Window = { provider: string; name: string; used: number; resetsAt: string | null }
type Balance = { provider: string; currency: string; lowest: number }
type Capacity = { requests: number; waiting: number }
export type RuntimeSnapshot = { sampledAt: string; capacity: Capacity | null; modelCount: number | null;
  quotas: { windows: Window[]; balances: Balance[] } | null }

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function windowName(value: unknown): value is string {
  return readLabel(value) && value.length <= 40 && /^[\p{L}\p{N} _-]+$/u.test(value)
}

function providerName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d][a-z\d_.-]{0,79}$/iu.test(value)
}

function ratio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
}

function readWindow(value: unknown): Window {
  if (!exact(value, ['provider', 'name', 'used', 'resetsAt']) || !providerName(value.provider) || !windowName(value.name)
    || !ratio(value.used) || (value.resetsAt !== null && (typeof value.resetsAt !== 'string' || readTimestamp(value.resetsAt) === null))) {
    throw new ProtocolFailure('invalid_runtime_snapshot')
  }
  return { provider: value.provider, name: value.name, used: value.used, resetsAt: value.resetsAt }
}

function readBalance(value: unknown): Balance {
  if (!exact(value, ['provider', 'currency', 'lowest']) || !providerName(value.provider)
    || typeof value.currency !== 'string' || !/^[A-Z]{3}$/u.test(value.currency)
    || typeof value.lowest !== 'number' || !Number.isFinite(value.lowest)) throw new ProtocolFailure('invalid_runtime_snapshot')
  return { provider: value.provider, currency: value.currency, lowest: value.lowest }
}

export function readRuntimeSnapshot(value: unknown): RuntimeSnapshot {
  const code = 'invalid_runtime_snapshot'
  if (!exact(value, ['sampledAt', 'capacity', 'modelCount', 'quotas']) || typeof value.sampledAt !== 'string'
    || readTimestamp(value.sampledAt) === null || (value.modelCount !== null && !isCount(value.modelCount))) throw new ProtocolFailure(code)
  const { sampledAt, modelCount } = value
  let capacity: Capacity | null = null
  if (value.capacity !== null) {
    if (!exact(value.capacity, ['requests', 'waiting']) || !isCount(value.capacity.requests)
      || !isCount(value.capacity.waiting)) throw new ProtocolFailure(code)
    capacity = { requests: value.capacity.requests, waiting: value.capacity.waiting }
  }
  if (value.quotas === null) return { sampledAt, capacity, modelCount, quotas: null }
  if (!exact(value.quotas, ['windows', 'balances']) || !Array.isArray(value.quotas.windows) || value.quotas.windows.length > 64
    || !Array.isArray(value.quotas.balances) || value.quotas.balances.length > 64) throw new ProtocolFailure(code)
  return { sampledAt, capacity, modelCount, quotas: { windows: value.quotas.windows.map(readWindow), balances: value.quotas.balances.map(readBalance) } }
}

export function makeRuntimeSnapshot(concurrency: unknown, quotas: unknown, models: unknown, sampledAt: string): RuntimeSnapshot | null {
  const capacity = isRecord(concurrency) && isCount(concurrency.requests) && isCount(concurrency.waiting)
    ? { requests: concurrency.requests, waiting: concurrency.waiting } : null
  const modelCount = isRecord(models) && Array.isArray(models.data) ? models.data.length : null
  const cards = isRecord(quotas) && Array.isArray(quotas.data) ? quotas.data : null
  if (capacity === null && modelCount === null && cards === null) return null
  const windows = new Map<string, Window>()
  const balances = new Map<string, Balance>()
  for (const card of cards ?? []) {
    if (!isRecord(card) || !providerName(card.provider) || card.from || card.error) continue
    const provider = card.provider
    const balance = typeof card.balance === 'string' ? /^([A-Z]{3}|\$|¥|€)\s*(-?\d+(?:\.\d+)?)$/u.exec(card.balance.trim()) : null
    if (balance) {
      const currency = ({ '$': 'USD', '€': 'EUR' } as Record<string, string>)[balance[1]] ?? balance[1]
      const lowest = Number(balance[2])
      const key = `${provider}:${currency}`
      if (/^[A-Z]{3}$/u.test(currency) && Number.isFinite(lowest) && lowest < (balances.get(key)?.lowest ?? Infinity)) {
        balances.set(key, { provider, currency, lowest })
      }
    }
    for (const span of Array.isArray(card.windows) ? card.windows : []) {
      if (!isRecord(span) || span.text || span.unlimited || !windowName(span.name) || !ratio(span.used)) continue
      const key = `${provider}:${span.name}`
      const resetsAt = typeof span.resetsAt === 'string' && readTimestamp(span.resetsAt) !== null ? span.resetsAt : null
      if (span.used > (windows.get(key)?.used ?? -1)) windows.set(key, { provider, name: span.name, used: span.used, resetsAt })
    }
  }
  return { sampledAt, capacity, modelCount, quotas: cards === null ? null : {
    windows: [...windows.values()].sort((left, right) => right.used - left.used).slice(0, 64),
    balances: [...balances.values()].slice(0, 64),
  } }
}
