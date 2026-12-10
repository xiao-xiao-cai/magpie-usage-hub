import type { Diagnostics } from '../diagnostics.ts'
import { GatewayFailure, readNativeChanges, readRuntimeSnapshot } from '../gateway/client.ts'
import { isRecord } from '../center/http.ts'
import { logRuntime } from '../host.ts'
import { StateError } from '../state/errors.ts'
import { AggregateFailure, SummaryPageTooLarge, type AggregateStore } from './aggregate.ts'
import { isReportingIssue, ReportingFailure, readCursorFailure, type Checkpoint, type PageReceipt, type PageSubmission, type RecoveryReason, type RecoveryReport } from './protocol.ts'
import { collectSessionActivity, collectSessionTitles, readSessionActivity, type SessionActivitySnapshot } from './session-activity.ts'

export type ReportingTarget = {
  readonly supportsSessionTitles?: boolean
  checkpoint(): Checkpoint | Promise<Checkpoint>
  commit(page: PageSubmission): PageReceipt | Promise<PageReceipt>
  recover(report: RecoveryReport): Checkpoint | Promise<Checkpoint>
}

type SyncOptions = { gateway: URL; timeoutMs: number; sourceId: string; centerId?: string; signal?: AbortSignal;
  aggregate: AggregateStore | (() => AggregateStore | Promise<AggregateStore>) }
type Observe = (checkpoint: Checkpoint, committed: boolean) => void

function verifySource(checkpoint: Checkpoint, sourceId: string, centerId?: string) {
  if (checkpoint.sourceId !== sourceId || (centerId !== undefined && checkpoint.centerId !== centerId)) {
    throw new ReportingFailure('source_binding_mismatch')
  }
}

export async function synchronizeRound(
  options: SyncOptions, target: ReportingTarget, observe: Observe,
): Promise<Checkpoint> {
  const until = performance.now() + 30_000
  const { gateway, timeoutMs, signal } = options
  signal?.throwIfAborted()
  let checkpoint = await target.checkpoint()
  verifySource(checkpoint, options.sourceId, options.centerId)
  observe(checkpoint, false)
  if (checkpoint.phase === 'paused' || checkpoint.phase === 'recovery_required') return checkpoint
  signal?.throwIfAborted()
  const aggregate = typeof options.aggregate === 'function' ? await options.aggregate() : options.aggregate
  signal?.throwIfAborted()
  const { centerId } = checkpoint

  async function recover(reason: RecoveryReason) {
    const recovered = await target.recover({ sourceId: options.sourceId, revision: checkpoint.revision, reason })
    verifySource(recovered, options.sourceId, centerId)
    if (recovered.revision === checkpoint.revision || (recovered.phase !== 'rebuilding' && recovered.phase !== 'recovery_required')) {
      throw new ReportingFailure('invalid_checkpoint')
    }
    observe(recovered, false)
    return recovered
  }

  for (let index = 0; index < 5; index += 1) {
    const saved = aggregate.reconcile(checkpoint)
    if (saved.needsRebuild) return recover('source_state_lost')
    let page = saved.pending
    try {
      for (let limit = 100; !page; limit = Math.max(1, Math.floor(limit / 2))) {
        const payload = await readNativeChanges(gateway, checkpoint.cursor, timeoutMs, signal, limit)
        signal?.throwIfAborted()
        try {
          const complete = isRecord(payload) && payload.has_more === false
          const runtime = complete ? await readRuntimeSnapshot(gateway, timeoutMs, signal) : null
          let activity: SessionActivitySnapshot | null | undefined
          if (complete) {
            try {
              const sample = collectSessionActivity(signal)
              activity = sample === null || sample === undefined ? sample : readSessionActivity(sample)
            } catch { activity = null }
          }
          signal?.throwIfAborted()
          const titles = complete && target.supportsSessionTitles !== false ? collectSessionTitles(signal) : undefined
          page = aggregate.prepare(checkpoint, payload, runtime, activity, titles)
        } catch (error) {
          if (!(error instanceof SummaryPageTooLarge) || limit === 1) throw error
        }
      }
    } catch (error) {
      signal?.throwIfAborted()
      const reason = error instanceof GatewayFailure ? readCursorFailure(error.code) : null
      if (!reason) throw error
      return recover(reason)
    }
    signal?.throwIfAborted()
    const receipt = await target.commit(page)
    checkpoint = receipt.checkpoint
    verifySource(checkpoint, options.sourceId, centerId)
    aggregate.acknowledge(page)
    observe(checkpoint, true)
    if (!checkpoint.hasMore || performance.now() >= until) break
  }
  return checkpoint
}

const transient = new Set(['timeout', 'unavailable', 'rate_limited'])
const steadyIntervalMs = 60_000
const protocolRetryIntervalMs = 300_000

export async function runSynchronization(
  options: SyncOptions, openTarget: () => Promise<ReportingTarget>, diagnostics: Diagnostics,
) {
  let consecutiveFailures = 0
  let previousIssue: string | null = null
  while (!options.signal?.aborted) {
    diagnostics.update({ lastAttemptAt: new Date().toISOString() })
    let delay = steadyIntervalMs
    try {
      const current = await synchronizeRound(options, await openTarget(), (checkpoint, committed) => {
        const recoveryRequired = checkpoint.phase === 'recovery_required'
        diagnostics.update({ syncPhase: checkpoint.phase, hasMore: checkpoint.hasMore, lastSyncedAt: checkpoint.lastSyncedAt,
          ...(committed ? { lastPageAt: new Date().toISOString() } : {}),
          collectorPhase: recoveryRequired ? 'blocked' : 'ready', collectorRetryAt: null,
          collectorFailure: recoveryRequired ? { stage: 'source', code: 'source_recovery_required' } : null,
        })
      })
      consecutiveFailures = 0
      previousIssue = null
      if (current.phase !== 'paused' && current.phase !== 'recovery_required' && current.hasMore) delay = 250
    } catch (error) {
      if (options.signal?.aborted) return
      const failure = error instanceof GatewayFailure
        ? { stage: 'source' as const, code: error.code, httpStatus: error.httpStatus }
        : error instanceof ReportingFailure ? { stage: 'center' as const, code: error.code, httpStatus: error.httpStatus }
          : { stage: 'state' as const, code: error instanceof StateError || error instanceof AggregateFailure ? error.code : 'sync_failed' }
      let phase: 'retrying' | 'blocked' = 'blocked'
      if (transient.has(failure.code)) {
        const backoff = 10_000 * 2 ** Math.min(consecutiveFailures, 5)
        delay = Math.min(300_000, backoff + Math.floor(backoff * 0.25 * Math.random()))
        consecutiveFailures += 1
        phase = 'retrying'
      } else if (failure.code === 'checkpoint_conflict') {
        phase = 'retrying'
        delay = 1_000
      } else if (failure.code === 'source_pending_approval') {
        phase = 'retrying'
        delay = 10_000
      } else if (failure.code === 'source_paused') {
        diagnostics.update({ syncPhase: 'paused' })
        phase = 'retrying'
      } else if (isReportingIssue(failure.code)) {
        delay = protocolRetryIntervalMs
      }
      diagnostics.update({ collectorPhase: phase, collectorFailure: failure,
        collectorRetryAt: new Date(Date.now() + delay).toISOString() })
      const issue = `${failure.stage}/${failure.code}`
      if (issue !== previousIssue) logRuntime({ status: phase, ...failure })
      previousIssue = issue
    }
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, delay).unref()
      options.signal?.addEventListener('abort', finish, { once: true })
      if (options.signal?.aborted) finish()
    })
  }
}
