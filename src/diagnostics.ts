import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { isRecord, readJsonBody } from './center/http.ts'
import { isPrivateAddress } from './gateway/address.ts'
import { createSourceEnrollment } from './gateway/enrollment.ts'
import { readGatewayUrl, readPrivateOrigin, reportAddress } from './options.ts'
import { readPageToken } from './state/management.ts'
import type { SyncPhase } from './sync/protocol.ts'

export const diagnosticPort = 3493

export function readDiagnosticPort(option: unknown): number {
  const port = typeof option === 'string' && /^[+-]?\d+$/u.test(option.trim()) ? Number(option) : option
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : diagnosticPort
}

type DiagnosticFailure = {
  stage: 'source' | 'center' | 'state' | 'options'
  code: string
  httpStatus?: number
}

type DiagnosticStatus = {
  schema: 'magpie-usage-hub/status-v1'
  loadedRevision: string | null
  appliedRevision: string | null
  phase: 'starting' | 'disabled' | 'waiting_lock' | 'ready' | 'retrying' | 'blocked'
  role: 'center' | 'source' | null
  receiverStatus: 'disabled' | 'listening' | 'unavailable' | null
  cleanupAt: string | null
  cleanupState: 'scheduled' | 'deleted' | 'retrying' | 'identity_changed' | null
  ledgerPresent: boolean
  syncPhase: SyncPhase | null
  ready: boolean
  collectorPhase: 'starting' | 'ready' | 'retrying' | 'blocked' | null
  collectorFailure: DiagnosticFailure | null
  collectorRetryAt: string | null
  hasMore: boolean
  lastPageAt: string | null
  lastSyncedAt: string | null
  lastAttemptAt: string | null
  retryAt: string | null
  failure: DiagnosticFailure | null
}

type DiagnosticUpdate = Partial<Omit<DiagnosticStatus, 'schema' | 'loadedRevision' | 'role'>>

export function createDiagnostics(loadedRevision: string | null, role: DiagnosticStatus['role'] = null) {
  let centerAddress: string | null = null
  let receiverOrigin: string | undefined
  let status: DiagnosticStatus = {
    schema: 'magpie-usage-hub/status-v1',
    loadedRevision,
    appliedRevision: null,
    phase: 'starting',
    role,
    receiverStatus: role === 'center' ? 'disabled' : null,
    cleanupAt: null,
    cleanupState: null,
    ledgerPresent: false,
    syncPhase: null,
    ready: false,
    collectorPhase: null,
    collectorFailure: null,
    collectorRetryAt: null,
    hasMore: false,
    lastPageAt: null,
    lastSyncedAt: null,
    lastAttemptAt: null,
    retryAt: null,
    failure: null,
  }
  return {
    getStatus: () => status,
    setReceiver(origin?: URL, unavailable = false) {
      receiverOrigin = origin?.origin
      status = { ...status, receiverStatus: role !== 'center' ? null : origin ? 'listening' : unavailable ? 'unavailable' : 'disabled' }
    },
    usesReceiver(origin: URL) { return receiverOrigin === origin.origin },
    useSourceTarget(origin: URL, lastSyncedAt: string | null = null) {
      centerAddress = reportAddress(origin)
      status = { ...status, syncPhase: null, hasMore: false, collectorPhase: 'starting', collectorFailure: null,
        collectorRetryAt: null, lastPageAt: null, lastSyncedAt }
    },
    getSourceStatus() {
      const { appliedRevision, phase } = status
      if (role !== 'source') return { role, loadedRevision, appliedRevision, phase }
      return { role, loadedRevision, appliedRevision, phase, centerAddress, syncPhase: status.syncPhase,
        collectorPhase: status.collectorPhase, failure: status.collectorFailure ?? status.failure, hasMore: status.hasMore,
        lastAttemptAt: centerAddress ? status.lastAttemptAt : null, lastSyncedAt: status.lastSyncedAt,
        cleanupAt: status.cleanupAt, cleanupState: status.cleanupState }
    },
    update(update: DiagnosticUpdate) {
      status = { ...status, ...update }
    },
  }
}

export type Diagnostics = ReturnType<typeof createDiagnostics>

const assets = new Map([
  ['/entry.js', ['entry.js', 'text/javascript; charset=utf-8']],
  ['/source-entry.js', ['../page/entry.js', 'text/javascript; charset=utf-8']],
  ['/options.js', ['../page/options.js', 'text/javascript; charset=utf-8']],
  ['/theme.css', ['../page/theme.css', 'text/css; charset=utf-8']],
  ['/shared.css', ['../page/shared.css', 'text/css; charset=utf-8']],
  ['/segmented.js', ['segmented.js', 'text/javascript; charset=utf-8']],
  ['/host.js', ['host.js', 'text/javascript; charset=utf-8']],
  ['/i18n.js', ['../page/i18n.js', 'text/javascript; charset=utf-8']],
  ['/messages.js', ['../page/messages.js', 'text/javascript; charset=utf-8']],
  ['/configuration-navigation.js', ['configuration-navigation.js', 'text/javascript; charset=utf-8']],
  ['/configuration.js', ['../page/configuration.js', 'text/javascript; charset=utf-8']],
  ['/configuration.css', ['../page/configuration.css', 'text/css; charset=utf-8']],
  ['/status/status.js', ['status.js', 'text/javascript; charset=utf-8']],
  ['/status/status.css', ['status.css', 'text/css; charset=utf-8']],
  ['/sources/onboarding.js', ['sources/onboarding.js', 'text/javascript; charset=utf-8']],
  ['/sources/sources.js', ['sources/sources.js', 'text/javascript; charset=utf-8']],
  ['/sources/sources.css', ['sources/sources.css', 'text/css; charset=utf-8']],
])
const dashboardAssets = new Map([
  ['/dashboard/format.js', ['dashboard/format.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/controls.js', ['dashboard/controls.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/charts.js', ['dashboard/charts.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/overview.js', ['dashboard/overview.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/requests.js', ['dashboard/requests.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/sessions.js', ['dashboard/sessions.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/context.js', ['dashboard/context.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/dashboard.js', ['dashboard/dashboard.js', 'text/javascript; charset=utf-8']],
  ['/dashboard/dashboard.css', ['dashboard/dashboard.css', 'text/css; charset=utf-8']],
])
for (const entry of readdirSync(new URL('../ui/dashboard/icons/', import.meta.url), { withFileTypes: true })) {
  if (entry.isFile() && /\.(svg|png)$/.test(entry.name)) {
    const file = `dashboard/icons/${entry.name}`
    dashboardAssets.set(`/${file}`, [file, entry.name.endsWith('.png') ? 'image/png' : 'image/svg+xml'])
  }
}
const sourceAssets = new Map([
  ...['/entry.js', '/source-entry.js', '/options.js', '/host.js', '/i18n.js', '/messages.js', '/theme.css', '/shared.css', '/configuration.css', '/configuration.js']
    .map(path => [path, assets.get(path)!] as const),
])
const displayPath = '/api/usage-display'
const queryPaths = new Set(['/api/usage', '/api/usage/sessions', '/api/usage/hours', '/api/usage/heatmap', displayPath])
const entryParameters = new Set(['back', 'revision', 'role', 'view'])
const adminHeader = 'X-Magpie-Usage-Admin'
const enrollmentHeader = 'X-Magpie-Usage-Enrollment'
const queryHeader = 'X-Magpie-Usage-Query'
type DashboardQuery = (url: URL, signal: AbortSignal) => Promise<Response>
type ManageSources = (request: Request) => Response | Promise<Response>

function admits(request: Request, header: string, token: string) {
  const actual = Buffer.from(request.headers.get(header) ?? '', 'utf8')
  return actual.length === token.length && timingSafeEqual(actual, Buffer.from(token))
}

function preflight(headers: Headers, header: string, methods: string) {
  headers.set('Access-Control-Allow-Headers', header)
  headers.set('Access-Control-Allow-Methods', methods)
  return new Response(null, { status: 204, headers })
}

async function probeListener(host: string, port: number, diagnostics: Diagnostics) {
  const address = host.includes(':') ? `[${host}]` : host
  const origin = readPrivateOrigin(`http://${address}:${port}`)!
  if (diagnostics.usesReceiver(origin)) return 'active'

  const listener = createServer(socket => socket.destroy())
  return new Promise<string>(resolve => {
    listener.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve('occupied')
      else if (error.code === 'EADDRNOTAVAIL') resolve('address_unavailable')
      else if (error.code === 'EACCES') resolve('permission_denied')
      else resolve('unavailable')
    })
    listener.listen({ host, port, exclusive: true }, () => listener.close(error => resolve(error ? 'unavailable' : 'available')))
  })
}

async function testListener(request: Request, diagnostics: Diagnostics, headers: Headers) {
  const body = await readJsonBody(request, 512)
  if (body instanceof Response) return new Response(body.body, { status: body.status, headers })
  const value = body.value
  if (!isRecord(value) || typeof value.ingestHost !== 'string' || !isPrivateAddress(value.ingestHost)) {
    return Response.json({ error: { code: 'invalid_listener' } }, { status: 400, headers })
  }
  const { ingestHost: host, ingestPort: port } = value
  if (port !== undefined) {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      return Response.json({ error: { code: 'invalid_listener' } }, { status: 400, headers })
    }
    return Response.json({ status: await probeListener(host, port, diagnostics) }, { headers })
  }
  const gateway = readGatewayUrl(`http://${process.env.MAGPIE_ADDR ?? ''}`)
  const base = gateway ? Number(gateway.port || 80) : 3425
  for (let candidate = base + 1; candidate <= Math.min(base + 100, 65535); candidate++) {
    if (request.signal.aborted) break
    const status = await probeListener(host, candidate, diagnostics)
    if (status === 'available' || status === 'active') return Response.json({ status, port: candidate }, { headers })
    if (status !== 'occupied' && status !== 'permission_denied') return Response.json({ status }, { headers })
  }
  return Response.json({ status: 'no_available_port' }, { headers })
}

async function readChineseUnits(hostDirectory: string | undefined): Promise<boolean | null> {
  if (!hostDirectory) return null
  try {
    const settings: unknown = await Bun.file(join(hostDirectory, 'settings.json')).json()
    if (!isRecord(settings)) return null
    if (settings.chineseUnits === undefined) return false
    return typeof settings.chineseUnits === 'boolean' ? settings.chineseUnits : null
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? false : null
  }
}

async function configurationPage(token: string): Promise<string> {
  const read = (path: string) => Bun.file(new URL(path, import.meta.url)).text()
  const [template, settings, sources, status] = await Promise.all([
    read('../ui/configuration.html'), read('../page/settings.html'), read('../ui/sources/index.html'), read('../ui/index.html'),
  ])
  const start = settings.indexOf('<section class="settings-content"')
  const end = settings.indexOf('</main>', start)
  if (start < 0 || end < 0) throw new Error('settings_markup_unavailable')
  const parts: Record<string, string> = {
    USAGE_ADMIN_TOKEN: token,
    SETTINGS: settings.slice(start, end), SOURCES: sources, STATUS: status,
  }
  return template.replace(/__(USAGE_ADMIN_TOKEN|SETTINGS|SOURCES|STATUS)__/gu, (_, key: string) => parts[key]!)
}

function useServiceBridge(template: string): string {
  return template.replace('  <script defer src="_magpie/bridge.js"></script>\n', '')
    .replace('<script defer src="options.js"></script>', '<script defer src="options.js"></script>\n  <script defer src="host.js"></script>')
}

export function serveDiagnostics(
  diagnostics: Diagnostics, port = diagnosticPort, dashboard?: DashboardQuery, manage?: ManageSources, hostDirectory?: string,
  adminToken = randomBytes(32).toString('hex'),
  sourcePageToken = randomBytes(32).toString('hex'),
  queryToken = dashboard ? randomBytes(32).toString('hex') : '',
  waitForSourceReady = false,
) {
  const enrollment = hostDirectory ? createSourceEnrollment(hostDirectory) : undefined
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    maxRequestBodySize: 16 * 1024,
    development: false,
    async fetch(request, server) {
      const headers = new Headers({
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      })
      const origin = request.headers.get('origin')
      if (request.headers.get('host') !== `127.0.0.1:${server.port}` || (origin !== null && origin !== 'null')) {
        return new Response(null, { status: 403, headers })
      }
      headers.set('Access-Control-Allow-Origin', 'null')
      const url = new URL(request.url)
      const path = url.pathname
      const preview = path === '/api/source-enrollment/preview'
      const sourceStatus = path === '/api/source-status'
      if (path === '/api/center-listener/test' && !url.search) {
        if (request.method === 'OPTIONS' && origin === 'null') return preflight(headers, `Content-Type, ${adminHeader}`, 'POST')
        if (request.method !== 'POST') return new Response(null, { status: 405, headers })
        if (!admits(request, adminHeader, adminToken)) {
          return Response.json({ error: { code: 'admin_token_invalid' } }, { status: 403, headers })
        }
        if (waitForSourceReady && !diagnostics.getStatus().ready) {
          return Response.json({ error: { code: 'source_starting' } }, { status: 503, headers })
        }
        headers.set('Content-Type', 'application/json; charset=utf-8')
        return testListener(request, diagnostics, headers)
      }
      if (enrollment && (path === '/api/source-enrollment' || preview || sourceStatus) && !url.search) {
        const method = sourceStatus ? 'GET' : 'POST'
        if (request.method === 'OPTIONS' && origin === 'null') {
          return preflight(headers, `Content-Type, ${enrollmentHeader}`, method)
        }
        if (request.method !== method) return new Response(null, { status: 405, headers })
        if (!admits(request, enrollmentHeader, sourcePageToken)) {
          return Response.json({ error: { code: 'enrollment_session_expired' } }, { status: 403, headers })
        }
        if (sourceStatus) return Response.json(diagnostics.getSourceStatus(), { headers })
        if (waitForSourceReady && !diagnostics.getStatus().ready) {
          return Response.json({ error: { code: 'source_starting' } }, { status: 503, headers })
        }
        const result = await enrollment(request, preview)
        headers.set('Content-Type', 'application/json; charset=utf-8')
        return new Response(result.body, { status: result.status, headers })
      }
      if (manage && path === '/api/sources') {
        if (request.method === 'OPTIONS' && origin === 'null') {
          return preflight(headers, `Content-Type, ${adminHeader}`, 'GET, POST')
        }
        if (!admits(request, adminHeader, adminToken)) {
          return Response.json({ error: { code: 'admin_token_invalid' } }, { status: 403, headers })
        }
        if (request.method === 'POST') server.timeout(request, 125)
        try {
          const result = await manage(request)
          headers.set('Content-Type', 'application/json; charset=utf-8')
          const allow = result.headers.get('Allow')
          if (allow) headers.set('Allow', allow)
          return new Response(result.body, { status: result.status, headers })
        } catch {
          return Response.json({ error: { code: 'source_management_unavailable' } }, { status: 503, headers })
        }
      }
      if (dashboard && queryPaths.has(path) && request.method === 'OPTIONS' && origin === 'null') {
        return preflight(headers, queryHeader, 'GET')
      }
      if (request.method !== 'GET') {
        headers.set('Allow', 'GET')
        return new Response(null, { status: 405, headers })
      }

      const source = diagnostics.getStatus().role === 'source'
      if (path === '/' && [...url.searchParams.keys()].some(key => !entryParameters.has(key))) {
        return new Response(null, { status: 404, headers })
      }
      // A pending center revision still uses the overview entry while the worker changes roles.
      const entryView = url.searchParams.get('view') ?? (source && !url.search ? 'source' : null)
      const desktop = path === '/' && (entryView === 'source-desktop' || entryView === 'center-setup-desktop')
      const pageDocument = path === '/' || (!source && path === '/configuration/') || (dashboard && path === '/dashboard/')
      if (pageDocument) {
        headers.delete('Access-Control-Allow-Origin')
        headers.set('Content-Type', 'text/html; charset=utf-8')
        headers.set('Content-Security-Policy', `${headers.get('Content-Security-Policy')}; frame-ancestors 'self'`)
      }
      if (desktop) {
        const local = `http://127.0.0.1:${server.port}`
        headers.set('Content-Security-Policy', `sandbox allow-scripts; default-src 'none'; script-src ${local}; style-src ${local}; connect-src ${local}; base-uri 'none'; form-action 'none'; frame-ancestors http://wails.localhost wails://localhost`)
      }
      if (path === '/' && (entryView === 'center-setup' || entryView === 'center-setup-desktop')) {
        const template = await Bun.file(new URL('../page/settings.html', import.meta.url)).text()
        return new Response(useServiceBridge(template).replace('<body>', desktop ? '<body data-center-setup-service data-desktop-service>' : '<body data-center-setup-service>')
          .replace('</head>', `<meta name="usage-admin-token" content="${adminToken}">\n</head>`), { headers })
      }
      if (path === '/' && (entryView === 'source' || entryView === 'source-desktop')) {
        const template = await Bun.file(new URL('../page/index.html', import.meta.url)).text()
        return new Response(useServiceBridge(template).replace('<body>', desktop ? '<body data-source-service data-desktop-service>' : '<body data-source-service>')
          .replace('</head>', `<meta name="usage-enrollment-token" content="${enrollment ? sourcePageToken : ''}">\n</head>`)
          .replace('src="entry.js"', 'src="source-entry.js"'), { headers })
      }
      if (source && path !== '/' && path !== '/api/status' && !sourceAssets.has(path)) return new Response(null, { status: 404, headers })
      if (path === '/configuration/') {
        return new Response(await configurationPage(adminToken), { headers })
      }

      if (path === '/' && entryView === null) {
        const template = await Bun.file(new URL('../ui/entry.html', import.meta.url)).text()
        return new Response(template.replace('__CENTER_AVAILABLE__', dashboard ? 'yes' : 'no'), { headers })
      }

      if (dashboard && path === '/dashboard/') {
        headers.set('Content-Security-Policy', `${headers.get('Content-Security-Policy')}; img-src 'self'`)
        const template = await Bun.file(new URL('../ui/dashboard/index.html', import.meta.url)).text()
        return new Response(template.replace('__USAGE_QUERY_TOKEN__', queryToken), { headers })
      }
      if (path === '/api/status') return Response.json(diagnostics.getStatus(), { headers })
      if (dashboard && queryPaths.has(path)) {
        if (!admits(request, queryHeader, queryToken)) {
          return Response.json({ error: { code: 'query_token_invalid' } }, { status: 403, headers })
        }
        if (path === displayPath) return Response.json({ chineseUnits: await readChineseUnits(hostDirectory) }, { headers })
        try {
          const result = await dashboard(url, request.signal)
          headers.set('Content-Type', 'application/json; charset=utf-8')
          return new Response(result.body, { status: result.status, headers })
        } catch {
          return Response.json({ error: { code: 'dashboard_unavailable' } }, { status: 503, headers })
        }
      }
      const asset = source ? sourceAssets.get(path) : assets.get(path) ?? (dashboard ? dashboardAssets.get(path) : undefined)
      if (asset === undefined) return new Response(null, { status: 404, headers })
      const [file, mimeType] = asset
      headers.set('Content-Type', mimeType)
      return new Response(Bun.file(new URL(`../ui/${file}`, import.meta.url)), { headers })
    },
  })
}

export function startDiagnostics(
  diagnostics: Diagnostics, dashboard?: DashboardQuery, manage?: ManageSources, hostDirectory?: string, port = diagnosticPort,
  waitForSourceReady = false,
) {
  const sourceToken = hostDirectory ? readPageToken(hostDirectory, 'source-page').catch(() => {
    console.warn('[magpie-usage-hub]', '{"status":"source_page_session_not_persistent"}')
    return undefined
  }) : Promise.resolve(undefined)
  const adminToken = hostDirectory ? readPageToken(hostDirectory, 'management').catch(() => {
    console.warn('[magpie-usage-hub]', '{"status":"management_session_not_persistent"}')
    return undefined
  }) : Promise.resolve(undefined)
  const queryToken = hostDirectory && dashboard ? readPageToken(hostDirectory, 'query').catch(() => {
    console.warn('[magpie-usage-hub]', '{"status":"query_session_not_persistent"}')
    return undefined
  }) : Promise.resolve(undefined)
  let reported = false
  let stopped = false
  let listener: ReturnType<typeof serveDiagnostics> | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  const listening = Promise.withResolvers<void>()
  async function listen() {
    try {
      const [admin, source, query] = await Promise.all([adminToken, sourceToken, queryToken])
      if (stopped) return
      listener = serveDiagnostics(diagnostics, port, dashboard, manage, hostDirectory, admin, source, query, waitForSourceReady)
      listener.unref()
      listening.resolve()
      if (reported) console.info('[magpie-usage-hub]', '{"status":"diagnostic_ready"}')
    } catch (error) {
      if (!reported) {
        const code = error instanceof Error && 'code' in error && error.code === 'EADDRINUSE'
          ? 'diagnostic_port_in_use' : 'diagnostic_listener_unavailable'
        console.warn('[magpie-usage-hub]', JSON.stringify({ status: 'diagnostic_unavailable', code, port }))
        reported = true
      }
      if (!stopped) retry = setTimeout(listen, 1_000).unref()
    }
  }
  void listen()
  return {
    listening: listening.promise,
    stop() {
      stopped = true
      clearTimeout(retry)
      void listener?.stop(true)
    },
  }
}
