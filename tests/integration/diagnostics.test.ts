import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, rmdir, unlink } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiagnostics, serveDiagnostics } from '../../src/diagnostics.ts'
import { requestDirect } from '../../src/gateway/direct.ts'
import { isPrivateAddress } from '../../src/gateway/address.ts'
import { readPageToken } from '../../src/state/management.ts'
import { tryAcquireRoleLock } from '../../src/state/lock.ts'

const revision = 'b02166b2-07f4-4208-aa01-8dfb9acf244e'

test('source page listens while the previous worker holds the role lock', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'muh-source-startup-'))
  const state = join(directory, 'magpie-usage-hub')
  await mkdir(state)
  const lock = await tryAcquireRoleLock(state)
  if (!lock) throw new Error('fixture lock unavailable')
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ name: 'magpie', pid: process.pid }) })
  const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = reservation.port!
  await reservation.stop(true)
  const base = `http://127.0.0.1:${port}/`
  const module = new URL('../../server.ts', import.meta.url).href
  const saved = { schema: 2, enabled: true, role: 'source', configRevision: revision, source: {}, servicePort: port }
  const child = Bun.spawn([process.execPath, '-e', `import plugin from ${JSON.stringify(module)};
    import { join } from 'node:path';
    await plugin.server({ directory: process.argv[1] }, JSON.parse(process.argv[2]));
    await Bun.write(join(process.argv[1], 'entry-returned'), 'ready'); await Bun.sleep(60_000)`, directory, JSON.stringify(saved)], {
    env: { ...process.env, MAGPIE_ADDR: gateway.url.host }, stdout: 'ignore', stderr: 'ignore',
  })
  async function waitForPhase(phase: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const response = await fetch(new URL('api/status', base), { signal: AbortSignal.timeout(200) })
        const status = await response.json()
        if (status.phase === phase) return status
      } catch {}
      await Bun.sleep(100)
    }
    throw new Error(`source status did not reach ${phase}`)
  }
  try {
    for (let attempt = 0; attempt < 50 && !await Bun.file(join(directory, 'entry-returned')).exists(); attempt++) {
      await Bun.sleep(100)
    }
    expect(await Bun.file(join(directory, 'entry-returned')).exists()).toBe(true)
    expect((await fetch(new URL('api/status', base))).status).toBe(200)
    expect(await waitForPhase('waiting_lock')).toMatchObject({ role: 'source', ready: false, appliedRevision: null })
    const markup = await (await fetch(new URL('?view=source-desktop', base))).text()
    expect(markup).toContain('data-source-service data-desktop-service')
    const token = /name="usage-enrollment-token" content="([a-f0-9]{64})"/.exec(markup)?.[1]
    if (!token) throw new Error('fixture page token unavailable')
    const headers = { Origin: 'null', 'X-Magpie-Usage-Enrollment': token, 'Content-Type': 'application/json' }
    const post = () => fetch(new URL('api/source-enrollment', base), { method: 'POST', headers, body: '{"code":"invalid"}' })
    expect((await post()).status).toBe(503)
    expect(await (await fetch(new URL('api/source-status', base), { headers })).json()).toMatchObject({ phase: 'waiting_lock' })
    lock.release()
    expect(await waitForPhase('ready')).toMatchObject({ ready: true, appliedRevision: revision })
    expect((await post()).status).toBe(400)
  } finally {
    child.kill()
    await child.exited
    lock.release()
    await gateway.stop(true)
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)

test('center setup checks the current draft on the host with an admin page token', async () => {
  const diagnostics = createDiagnostics(revision, 'source')
  const server = serveDiagnostics(diagnostics, 0)
  try {
    const setup = await (await fetch(new URL('?view=center-setup', server.url))).text()
    expect(setup).toContain('data-center-setup-service')
    expect(setup).toContain('src="host.js"')
    expect(setup).toContain('data-t="Test port"')
    expect(setup).toContain('192.168.0.100')
    expect((await fetch(new URL('configuration.js', server.url))).status).toBe(200)
    const token = /name="usage-admin-token" content="([a-f0-9]{64})"/.exec(setup)?.[1]
    if (!token) throw new Error('center setup did not provide the fixture page token')
    const url = new URL('api/center-listener/test', server.url)
    const headers = { Origin: 'null', 'Content-Type': 'application/json', 'X-Magpie-Usage-Admin': token }
    const check = (ingestHost: string, ingestPort?: number, requestHeaders: HeadersInit = headers) =>
      fetch(url, { method: 'POST', headers: requestHeaders, body: JSON.stringify({ ingestHost, ingestPort }) })
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'null' } })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Magpie-Usage-Admin')
    expect((await check('192.168.0.100', 3494, { 'Content-Type': 'application/json' })).status).toBe(403)
    expect((await check('192.168.0.100', 3494, { ...headers, Origin: 'https://unrelated.example' })).status).toBe(403)
    expect((await check('127.0.0.1', 3494)).status).toBe(400)
    expect((await check('192.168.0.100', 0)).status).toBe(400)
    const local = Object.values(networkInterfaces()).flat().find(item => item?.family === 'IPv4' && isPrivateAddress(item.address))
    if (!local) return
    const existing = Bun.serve({ hostname: local.address, port: 0, development: false, fetch: () => new Response() })
    const port = existing.port!
    const previousHost = process.env.MAGPIE_ADDR
    try {
      expect(await (await check(local.address, port)).json()).toEqual({ status: 'occupied' })
      process.env.MAGPIE_ADDR = `127.0.0.1:${port - 1}`
      const automatic = await (await check(local.address)).json() as { status: string; port: number }
      expect(automatic.status).toBe('available')
      expect(automatic.port).toBeGreaterThan(port)
      expect(automatic.port).toBeLessThanOrEqual(port + 99)
      expect(await (await check(local.address, automatic.port)).json()).toEqual({ status: 'available' })
      diagnostics.setReceiver(existing.url)
      expect(await (await check(local.address, port)).json()).toEqual({ status: 'active' })
      expect(await (await check(local.address)).json()).toEqual({ status: 'active', port })
      process.env.MAGPIE_ADDR = '127.0.0.1:65535'
      expect(await (await check(local.address)).json()).toEqual({ status: 'no_available_port' })
    } finally {
      if (previousHost === undefined) delete process.env.MAGPIE_ADDR
      else process.env.MAGPIE_ADDR = previousHost
      diagnostics.setReceiver()
      await existing.stop(true)
    }
    expect(await (await check(local.address, port)).json()).toEqual({ status: 'available' })
    expect(await (await check(local.address, port)).json()).toEqual({ status: 'available' })
  } finally {
    await server.stop(true)
  }
})

test('loopback status reports the unconfigured state and rejects foreign origins', async () => {
  const diagnostics = createDiagnostics(revision)
  diagnostics.update({ phase: 'disabled' })
  const server = serveDiagnostics(diagnostics, 0)
  try {
    const url = new URL('api/status', server.url)
    const response = await fetch(url, { headers: { Origin: 'null' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('null')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      schema: 'magpie-usage-hub/status-v1', loadedRevision: revision, appliedRevision: null,
      phase: 'disabled', role: null, receiverStatus: null, cleanupAt: null, cleanupState: null, ledgerPresent: false, syncPhase: null, ready: false, hasMore: false,
      collectorPhase: null, collectorFailure: null, collectorRetryAt: null,
      failure: null, lastAttemptAt: null, retryAt: null, lastPageAt: null, lastSyncedAt: null,
    })
    const write = await fetch(url, { method: 'POST' })
    expect(write.status).toBe(405)
    expect(write.headers.get('allow')).toBe('GET')
    expect((await fetch(url, { headers: { Origin: 'https://fixture-unrelated.example' } })).status).toBe(403)
    const root = await fetch(server.url)
    expect(await root.text()).toContain('<meta name="center-available" content="no">')
    const options = await fetch(new URL('options.js', server.url), { headers: { Origin: 'null' } })
    expect(options.status).toBe(200)
    expect(options.headers.get('content-type')).toContain('text/javascript')
    expect(await options.text()).toBe(await Bun.file(new URL('../../page/options.js', import.meta.url)).text())
    const styles = await fetch(new URL('shared.css', server.url))
    expect(styles.status).toBe(200)
    expect(styles.headers.get('content-type')).toContain('text/css')
    expect(await styles.text()).toBe(await Bun.file(new URL('../../page/shared.css', import.meta.url)).text())
    for (const path of ['dashboard/', 'api/usage', 'api/usage/sessions', 'api/usage/hours', 'api/usage/heatmap', 'api/usage-display', 'api/sources', 'push/center.sqlite']) {
      expect((await fetch(new URL(path, server.url))).status).toBe(404)
    }
  } finally {
    await server.stop(true)
  }
})

test('the center dashboard serves relative assets and read-only usage on loopback', async () => {
  const queried: string[] = []
  const hostDirectory = await mkdtemp(join(tmpdir(), 'usage-hub-display-'))
  const settingsPath = join(hostDirectory, 'settings.json')
  const server = serveDiagnostics(createDiagnostics(revision, 'center'), 0, async url => {
    const period = url.searchParams.get('period')
    queried.push(`${url.pathname}:${period}`)
    if (period === 'fail') throw new Error('fixture private error')
    return Response.json({ period })
  }, undefined, hostDirectory)
  function read(path: URL, init: Partial<Parameters<typeof requestDirect>[1]> = {}) {
    return requestDirect(path, { method: 'GET', ...init }, AbortSignal.timeout(1_000))
  }
  try {
    expect(server.url.hostname).toBe('127.0.0.1')
    for (const path of ['', 'dashboard/', 'configuration/', '?view=center-setup']) {
      const response = await fetch(new URL(path, server.url))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
      expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    }
    expect(await (await fetch(server.url)).text()).toContain('<meta name="center-available" content="yes">')
    const dashboard = new URL('dashboard/', server.url)
    const page = await read(dashboard)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    const csp = page.headers.get('content-security-policy')
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'self'")
    expect(csp).toContain("img-src 'self'")
    const html = await page.text()
    expect(html).toContain('<html lang="en" hidden data-locale-pending>')
    const assets = [...html.matchAll(/<(?:link|script)\b[^>]*\b(?:src|href)="([^"]+)"/gu)].map(match => match[1])
    expect(assets).toEqual(['../theme.css', '../shared.css', 'dashboard.css', '../options.js', '../messages.js', '../i18n.js', '../host.js',
      'format.js', 'controls.js', 'charts.js', 'overview.js', 'requests.js', 'sessions.js', 'context.js', 'dashboard.js', '../segmented.js'])
    for (const asset of assets) {
      const response = await read(new URL(asset, dashboard))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain(asset.endsWith('.css') ? 'text/css' : 'text/javascript')
      expect(await response.text()).not.toBeEmpty()
    }
    for (const [file, mime] of [['workbuddy-color.svg', 'image/svg+xml'], ['orca.png', 'image/png'], ['cursor.svg', 'image/svg+xml']]) {
      const response = await read(new URL(`icons/${file}`, dashboard))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe(mime)
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
    }
    expect((await read(new URL('icons/unknown.svg', dashboard))).status).toBe(404)

    const token = /name="usage-query-token" content="([a-f0-9]{64})"/.exec(html)?.[1]
    if (!token) throw new Error('dashboard did not provide a fixture token')
    expect(page.headers.get('access-control-allow-origin')).toBeNull()
    const authorized = { Origin: 'null', 'X-Magpie-Usage-Query': token }
    const api = new URL('../api/usage?period=7d', dashboard)
    const details = new URL('../api/usage/sessions?period=7d', dashboard)
    const hours = new URL('../api/usage/hours?period=7d', dashboard)
    const heatmap = new URL('../api/usage/heatmap', dashboard)
    const display = new URL('../api/usage-display', dashboard)
    for (const endpoint of [api, details, hours, heatmap, display]) {
      const preflight = await fetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'null' } })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-headers')).toBe('X-Magpie-Usage-Query')
      expect((await read(endpoint, { headers: { Origin: 'null' } })).status).toBe(403)
      expect((await read(endpoint, { headers: { 'X-Magpie-Usage-Admin': token } })).status).toBe(403)
      expect((await read(endpoint, { headers: { 'X-Magpie-Usage-Query': '0'.repeat(64) } })).status).toBe(403)
      const forbiddenMethod = await read(endpoint, { method: 'POST', headers: authorized })
      expect(forbiddenMethod.status).toBe(405)
    }
    const response = await read(api, { headers: authorized })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ period: '7d' })
    expect((await read(details, { headers: authorized })).status).toBe(200)
    expect(await (await read(hours, { headers: authorized })).json()).toEqual({ period: '7d' })
    expect(await (await read(heatmap, { headers: authorized })).json()).toEqual({ period: null })
    expect(await (await read(display, { headers: authorized })).json()).toEqual({ chineseUnits: false })
    await Bun.write(settingsPath, JSON.stringify({ chineseUnits: true, unrelated: 'fixture private setting' }))
    expect(await (await read(display, { headers: authorized })).json()).toEqual({ chineseUnits: true })
    await Bun.write(settingsPath, JSON.stringify({ chineseUnits: false }))
    expect(await (await read(display, { headers: authorized })).json()).toEqual({ chineseUnits: false })
    await Bun.write(settingsPath, '{"chineseUnits":"true"}')
    expect(await (await read(display, { headers: authorized })).json()).toEqual({ chineseUnits: null })
    const post = await read(api, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET')
    const foreign = await read(api, { headers: { Origin: 'https://fixture-unrelated.example' } })
    expect(foreign.status).toBe(403)
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()
    expect((await read(api, { headers: { Host: 'fixture-unrelated.example' } })).status).toBe(403)
    const unavailable = await read(new URL('../api/usage?period=fail', dashboard), { headers: authorized })
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toEqual({ error: { code: 'dashboard_unavailable' } })
    expect(queried).toEqual(['/api/usage:7d', '/api/usage/sessions:7d', '/api/usage/hours:7d', '/api/usage/heatmap:null', '/api/usage:fail'])
  } finally {
    await server.stop(true)
    await unlink(settingsPath).catch(() => {})
    await rmdir(hostDirectory)
  }
})

test('source management requires its management page token', async () => {
  const invoked: string[] = []
  const server = serveDiagnostics(createDiagnostics(revision), 0, async () => Response.json({ sources: [] }), request => {
    invoked.push(new URL(request.url).pathname)
    return Response.json({ saved: true }, { status: 201 })
  })
  const call = (path: string, headers: Record<string, string>, method = 'POST') => fetch(new URL(path, server.url), {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    ...(method === 'POST' ? { body: '{"name":"fixture"}' } : {}),
  })
  try {
    const page = await fetch(new URL('configuration/', server.url))
    expect(page.status).toBe(200)
    expect(page.headers.get('access-control-allow-origin')).toBeNull()
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    const token = /name="usage-admin-token" content="([a-f0-9]{64})"/.exec(await page.text())?.[1]
    if (!token) throw new Error('management page did not provide a fixture token')
    const allowed = { Origin: 'null', 'X-Magpie-Usage-Admin': token }
    const html = await (await fetch(new URL('dashboard/', server.url))).text()
    const queryToken = /name="usage-query-token" content="([a-f0-9]{64})"/.exec(html)?.[1]
    if (!queryToken) throw new Error('dashboard did not provide a fixture token')
    expect(queryToken).not.toBe(token)
    expect((await call('api/sources', { Origin: 'null', 'X-Magpie-Usage-Admin': queryToken })).status).toBe(403)
    expect((await call('api/usage', { Origin: 'null', 'X-Magpie-Usage-Query': token }, 'GET')).status).toBe(403)
    const deviceAuth = { Origin: 'null', Authorization: `Bearer ${'a'.repeat(64)}` }
    expect((await call('api/sources', deviceAuth)).status).toBe(403)
    expect((await call('api/usage', deviceAuth, 'GET')).status).toBe(403)

    for (const path of ['api/sources']) {
      const preflight = await call(path, { Origin: 'null', 'Access-Control-Request-Method': 'POST' }, 'OPTIONS')
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Magpie-Usage-Admin')
      expect((await call(path, { Origin: 'null' })).status).toBe(403)
      expect((await call(path, { ...allowed, Origin: 'https://fixture-unrelated.example' })).status).toBe(403)
    }
    expect(invoked).toEqual([])
    const saved = await call('api/sources', allowed)
    expect(saved.status).toBe(201)
    expect(saved.headers.get('cache-control')).toBe('no-store')
    expect((await call('api/sources/pairing', allowed)).status).toBe(405)
    expect(invoked).toEqual(['/api/sources'])
  } finally {
    await server.stop(true)
  }
})

test('source enrollment accepts a POST only from a page holding its enrollment token', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'muh-enrollment-http-'))
  const diagnostics = createDiagnostics(revision, 'source')
  const server = serveDiagnostics(diagnostics, 0, undefined, undefined, directory)
  try {
    for (const path of ['dashboard/', 'dashboard/dashboard.js', 'dashboard/format.js', 'dashboard/controls.js', 'dashboard/charts.js',
      'dashboard/overview.js', 'dashboard/requests.js', 'dashboard/sessions.js', 'dashboard/context.js', 'dashboard/dashboard.css',
      'api/usage', 'api/usage/sessions', 'api/usage/hours', 'api/usage/heatmap', 'api/usage-display']) {
      expect((await fetch(new URL(path, server.url))).status).toBe(404)
    }
    for (const path of ['', '?view=source', '?view=source-desktop', '?view=center-setup', '?view=center-setup-desktop', `?revision=${revision}`]) {
      const response = await fetch(new URL(path, server.url))
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toContain('text/html')
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
    }
    const page = await fetch(new URL('?view=source', server.url))
    const markup = await page.text()
    expect(markup).toContain('<html lang="en" hidden data-locale-pending>')
    const root = await fetch(server.url)
    expect(root.status).toBe(200)
    expect(await root.text()).toBe(markup)
    expect(await (await fetch(new URL(`?revision=${revision}`, server.url))).text()).toContain('<meta name="center-available" content="no">')
    expect(markup.indexOf('src="i18n.js"')).toBeGreaterThan(markup.indexOf('src="messages.js"'))
    expect(markup.indexOf('src="host.js"')).toBeGreaterThan(markup.indexOf('src="i18n.js"'))
    for (const asset of ['messages.js', 'i18n.js']) {
      expect((await fetch(new URL(asset, server.url))).status).toBe(200)
    }
    const token = /name="usage-enrollment-token" content="([a-f0-9]{64})"/.exec(markup)?.[1]
    if (!token) throw new Error('missing fixture enrollment token')
    const desktop = await fetch(new URL('?view=source-desktop', server.url))
    const desktopMarkup = await desktop.text()
    expect(desktopMarkup).toContain('data-source-service data-desktop-service')
    expect(desktopMarkup).toContain(`name="usage-enrollment-token" content="${token}"`)
    expect(desktopMarkup.indexOf('src="host.js"')).toBeGreaterThan(desktopMarkup.indexOf('src="options.js"'))
    const policy = desktop.headers.get('Content-Security-Policy')
    expect(policy).toContain(`connect-src http://127.0.0.1:${server.port}`)
    expect(policy).toContain('sandbox allow-scripts')
    expect(policy).toContain('frame-ancestors http://wails.localhost wails://localhost')
    const desktopCenter = await fetch(new URL('?view=center-setup-desktop', server.url))
    const desktopCenterMarkup = await desktopCenter.text()
    expect(desktopCenterMarkup).toContain('data-center-setup-service data-desktop-service')
    expect(desktopCenterMarkup).toContain('src="host.js"')
    expect(desktopCenterMarkup).toContain('id="desktop-center-hint"')
    expect(desktopCenter.headers.get('content-security-policy')).toBe(policy)
    expect(page.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'self'")
    const url = new URL('api/source-enrollment', server.url)
    const allowed = { Origin: 'null', 'X-Magpie-Usage-Enrollment': token, 'Content-Type': 'application/json' }
    const post = (headers: HeadersInit) => fetch(url, { method: 'POST', headers, body: '{"code":"invalid"}' })
    expect((await fetch(url, { headers: allowed })).status).toBe(405)
    expect((await post({ Origin: 'null' })).status).toBe(403)
    expect((await post({ ...allowed, Origin: 'https://unrelated.example' })).status).toBe(403)
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'null' } })
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Magpie-Usage-Enrollment')
    const invalid = await post(allowed)
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toEqual({ error: { code: 'enrollment_invalid' } })

    const preview = new URL('api/source-enrollment/preview', server.url)
    const invitation = 'f'.repeat(64)
    const code = (centerUrl: string) => `muh1.${Buffer.from(JSON.stringify({ centerUrl, sourceId: revision, centerId: revision, invitation })).toString('base64url')}`
    const readPreview = (centerUrl: string, headers: HeadersInit = allowed) => fetch(preview, {
      method: 'POST', headers, body: JSON.stringify({ code: code(centerUrl) }),
    })
    expect((await readPreview('https://[fd00::a]/', { 'Content-Type': 'application/json' })).status).toBe(403)
    expect(await (await readPreview('https://[fd00::a]/')).json()).toEqual({ centerAddress: 'https://[fd00::a]:443' })
    expect((await readPreview('https://operator@192.168.0.100/')).status).toBe(400)
    expect((await readPreview('https://example.org/')).status).toBe(400)

    const status = new URL('api/source-status', server.url)
    const checkedAt = '2026-11-30T05:00:00.000Z'
    diagnostics.useSourceTarget(new URL('http://192.168.0.100:3494/'))
    diagnostics.update({ appliedRevision: revision, lastAttemptAt: checkedAt, lastSyncedAt: checkedAt, syncPhase: 'sync', collectorPhase: 'ready' })
    expect((await fetch(status, { headers: { Origin: 'null' } })).status).toBe(403)
    expect((await fetch(status, { headers: { ...allowed, Origin: 'https://unrelated.example' } })).status).toBe(403)
    const response = await fetch(status, { headers: allowed })
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ role: 'source', loadedRevision: revision, appliedRevision: revision,
      phase: 'starting', centerAddress: 'http://192.168.0.100:3494', syncPhase: 'sync', collectorPhase: 'ready',
      failure: null, hasMore: false, lastAttemptAt: checkedAt, lastSyncedAt: checkedAt, cleanupAt: null, cleanupState: null })
    diagnostics.useSourceTarget(new URL('http://192.168.0.100:3495/'))
    expect(await (await fetch(status, { headers: allowed })).json()).toMatchObject({ centerAddress: 'http://192.168.0.100:3495',
      collectorPhase: 'starting', lastSyncedAt: null, syncPhase: null })
    const publicStatus = await (await fetch(new URL('api/status', server.url))).text()
    expect(publicStatus).not.toContain('192.168.0.100')
    expect(publicStatus).not.toContain(token)
  } finally {
    await server.stop(true)
    await rmdir(directory)
  }
})

test('serves the configuration document at one path and resolves its shared assets', async () => {
  const server = serveDiagnostics(createDiagnostics(revision), 0)
  try {
    const url = new URL('configuration/?back=%3Fperiod%3D30d', server.url)
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'self'")
    const body = await response.text()
    expect(body).toContain('id="configuration-workspace"')
    expect(body).toMatch(/<form id="settings-form"[\s\S]+id="timeZone"[\s\S]+<\/form>/)
    for (const view of ['sources', 'settings', 'status']) {
      expect(body).toContain(`href="#view=${view}" data-config-view="${view}"`)
    }
    const assets = [...body.matchAll(/<(?:link|script)\b[^>]*\b(?:src|href)="([^"]+)"/gu)]
    expect(assets).toHaveLength(15)
    for (const [, path] of assets) {
      expect((await fetch(new URL(path, url))).status).toBe(200)
    }
    for (const path of ['sources/', 'status/', '?to=sources', '?to=settings', '?to=status', '?to=dashboard']) {
      expect((await fetch(new URL(path, server.url))).status).toBe(404)
    }
  } finally {
    await server.stop(true)
  }
})

test('page keys survive Bun replacement under the same Magpie host and are scoped by owner and purpose', async () => {
  const hostDirectory = await mkdtemp(join(tmpdir(), 'usage-hub-management-'))
  try {
    const [first, concurrent, sourcePage, query] = await Promise.all([
      readPageToken(hostDirectory, 'management', 41001), readPageToken(hostDirectory, 'management', 41001),
      readPageToken(hostDirectory, 'source-page', 41001), readPageToken(hostDirectory, 'query', 41001),
    ])
    const afterWorkerRestart = await readPageToken(hostDirectory, 'source-page', 41001)
    const otherHost = await readPageToken(hostDirectory, 'management', 41002)
    expect(first).toMatch(/^[a-f0-9]{64}$/u)
    expect(concurrent).toBe(first)
    expect(sourcePage).not.toBe(first)
    expect(afterWorkerRestart).toBe(sourcePage)
    expect(otherHost).not.toBe(first)
    expect(query).not.toBe(first)
    expect(query).not.toBe(sourcePage)
    const otherQuery = await readPageToken(hostDirectory, 'query', 41002)
    expect(otherQuery).not.toBe(query)
    const dashboard = async () => Response.json({ sources: [] })
    const start = async (pid: number) => serveDiagnostics(createDiagnostics(revision, 'center'), 0, dashboard,
      undefined, hostDirectory, first, sourcePage, await readPageToken(hostDirectory, 'query', pid))
    for (const pid of [41001, 41001, 41002]) {
      const service = await start(pid)
      try {
        const page = await (await fetch(new URL('dashboard/', service.url))).text()
        expect(page).toContain(`name="usage-query-token" content="${pid === 41001 ? query : otherQuery}"`)
        for (const path of ['api/usage', 'api/usage/sessions', 'api/usage/hours', 'api/usage/heatmap', 'api/usage-display']) {
          const call = (token: string) => fetch(new URL(path, service.url), { headers: { 'X-Magpie-Usage-Query': token } })
          expect((await call(query)).status).toBe(pid === 41001 ? 200 : 403)
          expect((await call(first)).status).toBe(403)
          expect((await call(sourcePage)).status).toBe(403)
        }
      } finally {
        await service.stop(true)
      }
    }
  } finally {
    const pluginDirectory = join(hostDirectory, 'magpie-usage-hub')
    const keyDirectory = join(pluginDirectory, 'management')
    await unlink(join(keyDirectory, 'key'))
    await rmdir(keyDirectory)
    await rmdir(pluginDirectory)
    await rmdir(hostDirectory)
  }
})
