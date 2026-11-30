import { join } from 'node:path'
import { isRecord } from './src/center/http.ts'
import { createDiagnostics, readDiagnosticPort, startDiagnostics } from './src/diagnostics.ts'
import { acquireGatewayLock, reportBlocked } from './src/host.ts'
import { OptionsFailure, readConfigRevision, readOptions } from './src/options.ts'
import { applyLedgerRetention } from './src/state/retention.ts'

export default {
  id: 'magpie-usage-hub',
  server(input: { directory: string }, options: unknown) {
    const saved = isRecord(options) ? options : {}
    const revision = readConfigRevision(saved.configRevision)
    const role = saved.schema === 2 && (saved.role === 'center' || saved.role === 'source') ? saved.role : null
    const diagnostics = createDiagnostics(revision, role)
    const port = readDiagnosticPort(saved.servicePort)
    const state = join(input.directory, 'magpie-usage-hub')
    const diagnosticsOnly = () => startDiagnostics(diagnostics, undefined, undefined, input.directory, port)

    async function start() {
      let owner: Awaited<ReturnType<typeof acquireGatewayLock>> | undefined
      let stop: AbortController | undefined
      try {
        if (options != null && !isRecord(options)) throw new OptionsFailure('invalid_options')
        const settings = readOptions(saved, process.env.MAGPIE_ADDR)
        if (!settings || !revision) {
          diagnostics.update({ phase: 'disabled' })
          diagnosticsOnly()
          return
        }
        owner = await acquireGatewayLock(state, settings.gateway, settings.timeoutMs, diagnostics)
        stop = new AbortController()
        const cancelRetention = await applyLedgerRetention(owner.directory, settings.role, revision, diagnostics, Date.now, true)
        const host = owner
        const controller = stop
        process.once('exit', () => {
          controller.abort()
          host.lock.release()
        })
        if (settings.role === 'center') {
          const { startCenter } = await import('./src/center/runtime.ts')
          const center = await startCenter(host.directory, settings, diagnostics, host.checkCollectionGateway, controller.signal)
          try {
            await cancelRetention?.()
          } catch (error) {
            controller.abort()
            await center.close()
            throw error
          }
          startDiagnostics(diagnostics, center.dashboard, center.manage, input.directory, port)
        } else {
          const { enrollmentFile } = settings
          diagnostics.update({ phase: 'ready', ready: true, appliedRevision: revision, retryAt: null, failure: null,
            collectorPhase: enrollmentFile ? 'starting' : null })
          diagnosticsOnly()
          if (enrollmentFile) {
            const { startSource } = await import('./src/sync/sender.ts')
            void startSource(host.directory, { ...settings, enrollmentFile }, diagnostics, host.checkCollectionGateway, controller.signal)
              .catch(error => reportBlocked(error, diagnostics, 'sender_unavailable'))
          }
        }
      } catch (error) {
        stop?.abort()
        owner?.lock.release()
        if (error instanceof OptionsFailure) diagnostics.update({ phase: 'blocked', failure: { stage: 'options', code: error.code } })
        else reportBlocked(error, diagnostics, 'role_unavailable')
        if (diagnostics.getStatus().failure?.code !== 'center_owner_mismatch') diagnosticsOnly()
      }
    }
    void start()
    return {}
  },
}
