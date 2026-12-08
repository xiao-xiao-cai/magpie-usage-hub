import { isRecord } from '../center/http.ts'
import { isCount, ProtocolFailure, readTimestamp } from './protocol.ts'
type Capacity = { requests: number; waiting: number }
export type RuntimeSnapshot = { sampledAt: string; capacity: Capacity | null; modelCount: number | null; providerCount: number | null }

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function readRuntimeSnapshot(value: unknown): RuntimeSnapshot {
  const code = 'invalid_runtime_snapshot'
  if (!exact(value, ['sampledAt', 'capacity', 'modelCount', 'providerCount']) || typeof value.sampledAt !== 'string'
    || readTimestamp(value.sampledAt) === null || (value.modelCount !== null && !isCount(value.modelCount))
    || (value.providerCount !== null && (value.modelCount === null || !isCount(value.providerCount, 0, value.modelCount)))) {
    throw new ProtocolFailure(code)
  }
  const { sampledAt, modelCount, providerCount } = value
  let capacity: Capacity | null = null
  if (value.capacity !== null) {
    if (!exact(value.capacity, ['requests', 'waiting']) || !isCount(value.capacity.requests)
      || !isCount(value.capacity.waiting)) throw new ProtocolFailure(code)
    capacity = { requests: value.capacity.requests, waiting: value.capacity.waiting }
  }
  return { sampledAt, capacity, modelCount, providerCount }
}

export function makeRuntimeSnapshot(concurrency: unknown, models: unknown, sampledAt: string): RuntimeSnapshot | null {
  const capacity = isRecord(concurrency) && isCount(concurrency.requests) && isCount(concurrency.waiting)
    ? { requests: concurrency.requests, waiting: concurrency.waiting } : null
  let modelCount: number | null = null
  let providerCount: number | null = null
  if (isRecord(models) && Array.isArray(models.data) && models.data.every(model => isRecord(model) && typeof model.id === 'string' && model.id.length > 0)) {
    modelCount = models.data.length
    const owners = models.data.map(model => model.owned_by)
    if (owners.every(owner => typeof owner === 'string' && owner.length > 0)) providerCount = new Set(owners).size
  }
  if (capacity === null && modelCount === null) return null
  return { sampledAt, capacity, modelCount, providerCount }
}
