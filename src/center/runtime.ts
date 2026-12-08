import type { Diagnostics } from '../diagnostics.ts'
import { sourceAddressAllowed } from '../gateway/address.ts'
import { logRuntime } from '../host.ts'
import type { CenterOptions } from '../options.ts'
import { protectedSubdirectory } from '../state/retention.ts'
import { ReportingFailure, pageBodyLimit } from '../sync/protocol.ts'
import { runSynchronization } from '../sync/runner.ts'
import { createDashboard } from './dashboard.ts'
import { failure } from './http.ts'
import { createIngest } from './ingest.ts'
import { CenterFailure, type CenterLedger } from './ledger.ts'
import { centerIngestOrigin, openCenterManagement } from './sources.ts'
import { join } from 'node:path'
import { openAggregate, type AggregateStore } from '../sync/aggregate.ts'

function localReporting<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof CenterFailure) throw new ReportingFailure(error.code, error.httpStatus)
    throw new ReportingFailure('ledger_write_failed')
  }
}

export async function startCenter(directory: string, options: CenterOptions, diagnostics: Diagnostics,
  checkGateway: () => Promise<void>, signal: AbortSignal) {
  const state = (await protectedSubdirectory(directory, 'push'))!
  const origin = centerIngestOrigin(options.ingestHost, options.ingestPort)
  let collector: AbortController | undefined
  let collectorTask: Promise<void> | undefined
  let closed = false

  function updateLocal(ledger: CenterLedger) {
    diagnostics.update({ ledgerPresent: true, failure: null })
    const sourceId = 'local'
    if (ledger.checkpoint(sourceId).phase === 'paused' || signal.aborted || closed) {
      collector?.abort()
      diagnostics.update({ collectorPhase: null, collectorFailure: null, syncPhase: null })
      return
    }
    if (collectorTask) return
    let aggregate: AggregateStore | undefined
    collector = new AbortController()
    const ownSignal = AbortSignal.any([signal, collector.signal])
    diagnostics.update({ collectorPhase: 'starting' })
    collectorTask = runSynchronization({ ...options, sourceId, signal: ownSignal,
      aggregate: () => aggregate ??= openAggregate(join(state, 'local-summary.sqlite')) }, async () => {
      await checkGateway()
      return {
        checkpoint: () => localReporting(() => ledger.checkpoint(sourceId)),
        commit: page => localReporting(() => ledger.commit(page)),
        recover: report => localReporting(() => ledger.recover(report)),
      }
    }, diagnostics).finally(() => {
      aggregate?.close()
      collector = undefined
      collectorTask = undefined
      if (ownSignal.aborted && !signal.aborted && !closed) updateLocal(ledger)
    })
  }

  const management = await openCenterManagement(state, null, updateLocal, Date.now, options.timeZone)
  const dashboard = createDashboard(management.currentLedger, options.timeZone, Date.now, management.getReportingIssue)
  const ingest = createIngest(management.currentLedger, management.notePending, management.redeemInvitation,
    management.setReportingIssue)
  let receiver: ReturnType<typeof Bun.serve> | undefined
  let receiverRetry: ReturnType<typeof setTimeout> | undefined
  let receiverFailed = false

  function startReceiver() {
    const port = options.ingestPort
    if (!origin || port === undefined || closed || signal.aborted) return
    try {
      receiver = Bun.serve({
        hostname: options.ingestHost,
        port,
        development: false,
        maxRequestBodySize: pageBodyLimit,
        fetch(request, server) {
          const client = server.requestIP(request)?.address
          if (!client || !sourceAddressAllowed(client, options.sourceAllowedCidrs)) {
            return failure(403, 'source_address_forbidden')
          }
          return ingest(request)
        },
      })
      receiver.unref()
      diagnostics.setReceiver(origin)
      management.setReceiver(options.reportUrl ?? origin)
      if (receiverFailed) logRuntime({ status: 'receiver_ready' })
      receiverFailed = false
    } catch {
      diagnostics.setReceiver(undefined, true)
      management.setReceiver(null, true)
      if (!receiverFailed) logRuntime({ status: 'retrying', stage: 'center', code: 'receiver_unavailable' })
      receiverFailed = true
      if (!closed && !signal.aborted) receiverRetry = setTimeout(startReceiver, 10_000).unref()
    }
  }

  try {
    const ledger = management.currentLedger()
    if (ledger) updateLocal(ledger)
    const issue = management.ledgerIssue()
    diagnostics.setReceiver()
    startReceiver()
    diagnostics.update({ phase: 'ready', ready: true, appliedRevision: diagnostics.getStatus().loadedRevision,
      failure: issue ? { stage: 'state', code: issue } : null, retryAt: null, ledgerPresent: ledger !== undefined })
    logRuntime({ status: 'center_ready', receiving: receiver !== undefined })
  } catch (error) {
    closed = true
    clearTimeout(receiverRetry)
    if (receiver) await receiver.stop(true)
    collector?.abort()
    await collectorTask
    management.currentLedger()?.db.close()
    throw error
  }
  return {
    dashboard, manage: management.manage,
    async close() {
      closed = true
      clearTimeout(receiverRetry)
      diagnostics.setReceiver()
      management.setReceiver(null)
      if (receiver) await receiver.stop(true)
      collector?.abort()
      await collectorTask
      management.currentLedger()?.db.close()
    },
  }
}
