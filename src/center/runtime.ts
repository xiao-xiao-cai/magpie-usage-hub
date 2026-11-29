import { join } from 'node:path'
import type { Diagnostics } from '../diagnostics.ts'
import { readRemoteGatewayAddress } from '../gateway/address.ts'
import { GatewayFailure, readNativeBackfillTotal, verifyNativeSource, verifyNativeSourceScope, type GatewayConnection } from '../gateway/client.ts'
import { acquireGatewayLock, logRuntime, prepareLedgerDirectory, reportBlocked } from '../host.ts'
import type { CenterOptions } from '../options.ts'
import { ProtocolFailure } from '../sync/protocol.ts'
import { ReportingFailure, runSynchronization, synchronizeRound, type ReportingTarget } from '../sync/runner.ts'
import { createDashboard } from './dashboard.ts'
import { CenterFailure, openCenterLedger, type CenterLedger, type NativeConnection } from './ledger.ts'
import { createSourceManagement, type SyncStatus } from './sources.ts'

function localReporting<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof CenterFailure) throw new ReportingFailure(error.code, error.httpStatus)
    throw new ReportingFailure('ledger_write_failed')
  }
}

type BackfillTotal = { pending: AbortController | null; value: number | null }

function createRemoteSync(ledger: CenterLedger, options: CenterOptions, diagnostics: Diagnostics) {
  const inFlight = new Map<string, AbortController>()
  const states = new Map<string, Omit<SyncStatus, 'syncing' | 'totalRows'> & { due: number; failures: number }>()
  const totals = new Map<string, BackfillTotal>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  function gatewayFor(connection: NativeConnection) {
    const endpoint = readRemoteGatewayAddress(connection.endpoint, options.sourceAllowedCidrs)
    if (!endpoint) throw new CenterFailure(400, 'source_endpoint_invalid')
    return { url: new URL(endpoint), key: connection.key }
  }

  async function verify(connection: NativeConnection, signal: AbortSignal): Promise<NativeConnection> {
    const gateway = gatewayFor(connection)
    try {
      await verifyNativeSource(gateway, options.timeoutMs, signal)
    } catch (error) {
      if (error instanceof GatewayFailure) throw new CenterFailure(502, error.code)
      throw error
    }
    return { endpoint: gateway.url.href, key: connection.key }
  }

  function wanted() {
    return ledger.getSources().filter(source => !source.isLocal && source.enabled
      && source.phase !== 'recovery_required' && !inFlight.has(source.id))
      .map(({ id }) => ({ id, due: states.get(id)?.due ?? 0 }))
      .sort((left, right) => left.due - right.due)
  }

  function arm() {
    clearTimeout(timer)
    if (stopped || inFlight.size >= 4) return
    const next = wanted()[0]
    if (next) timer = setTimeout(startDue, Math.max(0, next.due - Date.now())).unref()
  }

  function startDue() {
    const now = Date.now()
    const sources = wanted().filter(source => source.due <= now).slice(0, 4 - inFlight.size)
    for (const { id } of sources) {
      const controller = new AbortController()
      inFlight.set(id, controller)
      void run(id, controller.signal).finally(() => { inFlight.delete(id); arm() })
    }
    arm()
  }

  function populateTotal(id: string, gateway: GatewayConnection) {
    if (totals.has(id)) return
    const controller = new AbortController()
    const total: BackfillTotal = { pending: controller, value: null }
    totals.set(id, total)
    void readNativeBackfillTotal(gateway, options.timeoutMs, controller.signal).catch(() => null).then(value => {
      if (controller.signal.aborted) return
      total.pending = null
      total.value = value
    })
  }

  function clearTotal(id: string) {
    totals.get(id)?.pending?.abort()
    totals.delete(id)
  }

  async function run(id: string, signal: AbortSignal) {
    const lastAttemptAt = new Date().toISOString()
    const previous = states.get(id)
    states.set(id, { due: 0, failures: previous?.failures ?? 0, lastAttemptAt, nextAttemptAt: null,
      syncError: previous?.syncError ?? null })
    let delay = 60_000
    let failures = 0
    let syncError: string | null = null
    try {
      const initial = localReporting(() => ledger.checkpoint(id))
      const gateway = gatewayFor(localReporting(() => ledger.getConnection(id)))
      await verifyNativeSourceScope(gateway, options.timeoutMs, signal)
      if (signal.aborted) return
      if (initial.phase === 'backfill' || initial.phase === 'rebuilding') populateTotal(id, gateway)
      const current = await synchronizeRound({ ...options, gateway, sourceId: id, signal }, {
        checkpoint: () => {
          const checkpoint = localReporting(() => ledger.checkpoint(id))
          if (checkpoint.revision !== initial.revision) throw new ReportingFailure('checkpoint_conflict')
          return checkpoint
        },
        commit: page => localReporting(() => ledger.commit(page)),
        recover: report => {
          const checkpoint = localReporting(() => ledger.recover(report))
          if (checkpoint.phase === 'rebuilding') clearTotal(id)
          return checkpoint
        },
      }, () => {})
      if (current.phase === 'sync') clearTotal(id)
      if (current.phase === 'recovery_required') syncError = 'source_recovery_required'
      else if (current.hasMore) delay = 250
    } catch (error) {
      if (signal.aborted) return
      syncError = error instanceof GatewayFailure || error instanceof CenterFailure ? error.code
        : error instanceof ProtocolFailure ? 'incompatible_response'
          : error instanceof ReportingFailure && error.code === 'checkpoint_conflict' ? error.code : 'ledger_write_failed'
      failures = (previous?.failures ?? 0) + 1
      if (syncError === 'checkpoint_conflict') delay = 1_000
      else if (['timeout', 'unavailable', 'rate_limited', 'source_error', 'network_unreachable', 'connection_refused', 'ledger_write_failed'].includes(syncError)) {
        const backoff = 10_000 * 2 ** Math.min(failures - 1, 5)
        delay = Math.min(300_000, backoff + Math.floor(backoff * 0.25 * Math.random()))
      }
      if (previous?.syncError !== syncError) logRuntime({ status: 'retrying', sourceId: id, code: syncError })
    }
    if (signal.aborted) return
    const due = Date.now() + delay
    states.set(id, { due, failures, syncError, lastAttemptAt,
      nextAttemptAt: syncError === 'source_recovery_required' ? null : new Date(due).toISOString() })
  }

  return {
    verify, arm,
    status(id: string): SyncStatus | undefined {
      if (id === 'local') {
        const status = diagnostics.getStatus()
        return { syncing: false, totalRows: null, syncError: status.collectorFailure?.code ?? null, nextAttemptAt: status.collectorRetryAt,
          lastAttemptAt: status.lastAttemptAt }
      }
      const state = states.get(id)
      return { syncing: inFlight.get(id)?.signal.aborted === false, totalRows: totals.get(id)?.value ?? null,
        syncError: state?.syncError ?? null,
        nextAttemptAt: state?.nextAttemptAt ?? null, lastAttemptAt: state?.lastAttemptAt ?? null }
    },
    changed(id?: string, restartBackfill = false) {
      if (id) {
        inFlight.get(id)?.abort()
        states.delete(id)
        if (restartBackfill || totals.get(id)?.pending && ledger.checkpoint(id).phase === 'paused') clearTotal(id)
      }
      arm()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      for (const controller of inFlight.values()) controller.abort()
      for (const total of totals.values()) total.pending?.abort()
    },
  }
}

export async function runCenter(stateDirectory: string, options: CenterOptions, diagnostics: Diagnostics) {
  let owner: Awaited<ReturnType<typeof acquireGatewayLock>>
  try {
    owner = await acquireGatewayLock(stateDirectory, options.gateway, options.timeoutMs, diagnostics)
  } catch (error) {
    reportBlocked(error, diagnostics, 'center_owner_unavailable')
    return
  }

  let close: (() => void) | undefined
  try {
    const directory = await prepareLedgerDirectory(owner.directory)
    const ledger = openCenterLedger(join(directory, 'center.sqlite'))
    close = () => ledger.db.close()
    const remote = createRemoteSync(ledger, options, diagnostics)
    close = () => { remote.stop(); ledger.db.close() }
    const sourceId = 'local'
    const local: ReportingTarget = {
      checkpoint: () => localReporting(() => ledger.checkpoint(sourceId)),
      commit: page => localReporting(() => ledger.commit(page)),
      recover: report => localReporting(() => ledger.recover(report)),
    }
    const services = {
      dashboard: createDashboard(ledger, options.timeZone),
      manage: createSourceManagement(ledger, remote),
    }
    process.once('exit', () => {
      try { close?.() } catch {}
      try { owner.lock.release() } catch {}
    })
    diagnostics.update({ phase: 'ready', appliedRevision: diagnostics.getStatus().loadedRevision,
      ready: true, failure: null, retryAt: null, collectorPhase: 'starting',
    })
    logRuntime({ status: 'center_ready' })
    remote.arm()
    void runSynchronization({ ...options, sourceId }, async () => {
      await owner.checkCollectionGateway()
      return local
    }, diagnostics)
    return services
  } catch (error) {
    try { close?.() } catch {}
    try { owner.lock.release() } catch {}
    reportBlocked(error, diagnostics, 'center_unavailable')
  }
}
