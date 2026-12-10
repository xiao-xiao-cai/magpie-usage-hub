import { join } from 'node:path'
import { isRecord } from './src/center/http.ts'
import { createDiagnostics, readDiagnosticPort, startDiagnostics } from './src/diagnostics.ts'
import { acquireGatewayLock, reportBlocked } from './src/host.ts'
import { OptionsFailure, readConfigRevision, readOptions } from './src/options.ts'
import { applyLedgerRetention } from './src/state/retention.ts'

export default {
  id: 'magpie-usage-hub',
  async server(input: { directory: string }, options: unknown) {
    const saved = isRecord(options) ? options : {}
    const revision = readConfigRevision(saved.configRevision)
    const role = saved.schema === 2 && (saved.role === 'center' || saved.role === 'source') ? saved.role : null
    const diagnostics = createDiagnostics(revision, role)
    const port = readDiagnosticPort(saved.servicePort)
    const state = join(input.directory, 'magpie-usage-hub')
    const pageListening = Promise.withResolvers<void>()
    let pageService: ReturnType<typeof startDiagnostics> | undefined
    const diagnosticsOnly = (waitForSourceReady = false) => {
      if (pageService) return
      pageService = startDiagnostics(diagnostics, undefined, undefined, input.directory, port, waitForSourceReady)
      void pageService.listening.then(pageListening.resolve)
    }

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
        owner = await acquireGatewayLock(state, settings.gateway, settings.timeoutMs, diagnostics,
          settings.role === 'source' ? () => diagnosticsOnly(true) : undefined)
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
          pageService = startDiagnostics(diagnostics, center.dashboard, center.manage, input.directory, port)
          void pageService.listening.then(pageListening.resolve)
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
        diagnostics.update({ ready: false, appliedRevision: null })
        owner?.lock.release()
        if (error instanceof OptionsFailure) diagnostics.update({ phase: 'blocked', failure: { stage: 'options', code: error.code } })
        else reportBlocked(error, diagnostics, 'role_unavailable')
        if (diagnostics.getStatus().failure?.code === 'center_owner_mismatch') {
          pageService?.stop()
          pageListening.resolve()
        } else diagnosticsOnly()
      }
    }
    void start()
    // Magpie waits for the server hook while opening a hosted plugin page.
    // Keep this wait bounded so delayed gateway startup cannot block the host.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([pageListening.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, 3_000) })])
    } finally { clearTimeout(timer) }
    return {}
  },
}
