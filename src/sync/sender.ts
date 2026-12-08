import { readPrivateOrigin, type SourceOptions } from '../options.ts'
import { readStateJson, writeStateJson } from '../state/store.ts'
import { protectedSubdirectory } from '../state/retention.ts'
import { openReportingTarget } from '../gateway/reporting.ts'
import { isRecord } from '../center/http.ts'
import { StateError } from '../state/errors.ts'
import { ReportingFailure, readDigest, readRevision, readTimestamp } from './protocol.ts'
import { runSynchronization } from './runner.ts'
import type { Diagnostics } from '../diagnostics.ts'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AggregateFailure, openAggregate, type AggregateStore } from './aggregate.ts'

export function startSource(directory: string, options: SourceOptions & { enrollmentFile: string }, diagnostics: Diagnostics,
  checkGateway: () => Promise<void>, signal: AbortSignal) {
  let savedBinding = ''
  let target: Awaited<ReturnType<typeof openReportingTarget>> | undefined
  let runningIdentity = ''

  async function readEnrollment() {
    const credentials = await protectedSubdirectory(directory, 'credentials')
    const payload = await readStateJson(credentials!, options.enrollmentFile)
    if (!isRecord(payload) || payload.version !== 1 || !readRevision(payload.centerId) || !readRevision(payload.sourceId)
      || !readDigest(payload.token) || payload.token !== readDigest(payload.token)) throw new ReportingFailure('enrollment_invalid')
    const origin = readPrivateOrigin(payload.centerUrl)
    if (!origin) throw new ReportingFailure('enrollment_invalid')
    return { origin, centerId: payload.centerId as string, sourceId: payload.sourceId as string, token: payload.token as string }
  }

  async function start() {
    while (!signal.aborted) {
      try {
        const { centerId, sourceId } = await readEnrollment()
        const progress = (await protectedSubdirectory(directory, 'source'))!
        const saved = await readStateJson(progress, 'sender.json')
        if (isRecord(saved) && saved.enrollmentFile === options.enrollmentFile
          && (saved.centerId !== centerId || saved.sourceId !== sourceId)) {
          throw new ReportingFailure('source_binding_mismatch')
        }
        const previous = isRecord(saved) && saved.version === 1 && saved.enrollmentFile === options.enrollmentFile ? saved : null
        const previousSync = previous && typeof previous.lastSyncedAt === 'string' && readTimestamp(previous.lastSyncedAt) !== null
          ? previous.lastSyncedAt : null
        const path = join(progress, `summary-${centerId}-${sourceId}.sqlite`)
        let aggregate: AggregateStore | undefined
        await runSynchronization({ ...options, centerId, sourceId, signal,
          aggregate: () => aggregate ??= openAggregate(path) }, async () => {
          const current = await readEnrollment()
          if (current.centerId !== centerId || current.sourceId !== sourceId) throw new ReportingFailure('source_binding_mismatch')
          const identity = JSON.stringify([current.origin.href, current.token])
          if (!target || identity !== runningIdentity) {
            const lastSyncedAt = !target && previous?.centerUrl === current.origin.href ? previousSync : null
            target = openReportingTarget(current.origin, current.token, options.timeoutMs, signal)
            runningIdentity = identity
            savedBinding = ''
            diagnostics.useSourceTarget(current.origin, lastSyncedAt)
          }
          await checkGateway()
          return {
            ...target,
            async commit(page) {
              const receipt = await target!.commit(page)
              const key = `${centerId}:${sourceId}:${receipt.checkpoint.revision}`
              if (key !== savedBinding) {
                const { revision, cursor, lastSyncedAt } = receipt.checkpoint
                await writeStateJson(progress, 'sender.json', { version: 1, enrollmentFile: options.enrollmentFile,
                  centerId, sourceId, centerUrl: current.origin.href, revision, cursor, lastSyncedAt })
                savedBinding = key
              }
              return receipt
            },
          }
        }, diagnostics).finally(() => aggregate?.close())
      } catch (error) {
        if (signal.aborted) return
        const failure = error instanceof ReportingFailure ? { stage: 'source' as const, code: error.code }
          : { stage: 'state' as const, code: error instanceof StateError || error instanceof AggregateFailure ? error.code : 'state_read_failed' }
        diagnostics.update({ collectorPhase: 'blocked', collectorFailure: failure })
        const delay = failure.code === 'source_binding_mismatch' ? 10_000 : 5_000
        await sleep(delay, undefined, { signal, ref: false }).catch(() => {})
      }
    }
  }
  return start()
}
