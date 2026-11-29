import { expect, test } from 'bun:test'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readRemoteGatewayAddress } from '../../src/gateway/address.ts'

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (await check()) return
    await Bun.sleep(30)
  }
  throw new Error('fixture observation timed out')
}

test('the center preserves native history across lock handoff and leaves the former listener port free', async () => {
  const scratchRoot = await realpath(tmpdir())
  const directory = await mkdtemp(join(scratchRoot, 'mpu-center-runtime-'))
  const state = join(directory, 'state')
  const oldLedger = join(state, 'center', 'usage.sqlite')
  let owningPid = process.pid + 1
  let enableLocalFeed = false
  const gateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
    const url = new URL(request.url)
    if (url.pathname === '/') return Response.json({ name: 'magpie', pid: owningPid })
    if (!enableLocalFeed) return new Response(null, { status: 503 })
    if (url.searchParams.get('cursor') === 'fixture-local') {
      return Response.json({ rows: [], deleted: [], next_cursor: 'fixture-local', has_more: false })
    }
    return Response.json({ rows: [{ id: 'u_' + 'c'.repeat(20), seq: 1, origin: 'gateway',
      t: '2026-11-27T08:15:00+08:00', model: 'local-fixture', in: 3, out: 4, cache_read: 0, cache_write: 0, priced: false }],
      deleted: [], next_cursor: 'fixture-local', has_more: false })
  } })
  let foreignFeedReads = 0
  const foreignGateway = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => {
    if (new URL(request.url).pathname === '/') return Response.json({ name: 'magpie', pid: owningPid + 1 })
    foreignFeedReads += 1
    return new Response(null, { status: 503 })
  } })
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const ingestPort = probe.port!
  await probe.stop(true)
  const hosts: Bun.Subprocess<'ignore', 'ignore', 'ignore'>[] = []

  const configRevision = crypto.randomUUID()
  const center = { enabled: true, collectionMode: 'otlp', role: 'center', centerGatewayUrl: gateway.url.href,
    requestTimeoutSec: 1, ingestHost: '127.0.0.1', ingestPort, configRevision }
  function startHost(marker: string, settings: Record<string, unknown>, stateDirectory = state) {
    const markerPath = join(directory, marker)
    const host = Bun.spawn([process.execPath, '-e', `
      import { rename } from 'node:fs/promises'
      import { runCenter } from './src/center/runtime.ts'
      import { createDiagnostics, serveDiagnostics } from './src/diagnostics.ts'
      import { readOptions } from './src/options.ts'
      const savedSettings = JSON.parse(process.env.MPU_FIXTURE_OPTIONS)
      const diagnostics = createDiagnostics(savedSettings.configRevision ?? null, 'center')
      const services = await runCenter(process.env.MPU_FIXTURE_STATE, readOptions(savedSettings, process.env.MAGPIE_ADDR), diagnostics)
      const api = 'http://127.0.0.1/api/sources'
      const saved = services ? await (await services.manage(new Request(api))).json() : null
      let history = null
      let status = diagnostics.getStatus()
      const until = performance.now() + 3000
      if (services) do {
        history = await (await services.dashboard(new URL('http://127.0.0.1/api/usage?from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z'),
          AbortSignal.timeout(1000))).json()
        status = diagnostics.getStatus()
        if (status.collectorFailure || status.collectorPhase === 'ready' && history.sources[0].totals.calls > 0) break
        await Bun.sleep(20)
      } while (performance.now() < until)
      if (services) {
        const listener = serveDiagnostics(diagnostics, 0, services.dashboard, services.manage)
        status = await (await fetch(new URL('api/status', listener.url))).json()
        await listener.stop(true)
      }
      const marker = process.env.MPU_FIXTURE_MARKER
      await Bun.write(marker + '.tmp', JSON.stringify({ ...status, saved, history }))
      await rename(marker + '.tmp', marker)
      if (services) await Bun.sleep(60_000)
    `], {
      cwd: join(import.meta.dir, '../..'), stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
      env: { ...process.env, MAGPIE_ADDR: gateway.url.host, MPU_FIXTURE_STATE: stateDirectory,
        MPU_FIXTURE_OPTIONS: JSON.stringify(settings),
        MPU_FIXTURE_MARKER: markerPath },
    })
    hosts.push(host)
    return {
      host,
      hasMarker: () => access(markerPath).then(() => true, () => false),
      observation: async (): Promise<unknown> => JSON.parse(await readFile(markerPath, 'utf8')),
    }
  }

  async function stopHost(host: (typeof hosts)[number]): Promise<void> {
    if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL')
    await host.exited
  }

  try {
    await mkdir(dirname(oldLedger), { recursive: true, mode: 0o700 })
    await writeFile(oldLedger, 'fixture legacy ledger', { mode: 0o600 })
    const wrongOwner = startHost('blocked.json', center)
    await waitFor(wrongOwner.hasMarker)
    expect(await wrongOwner.host.exited).toBe(0)
    expect(await wrongOwner.observation()).toMatchObject({ phase: 'blocked', collectorPhase: null,
      failure: { code: 'center_owner_mismatch' }, saved: null, history: null })
    expect(await Bun.file(join(state, 'push', 'center.sqlite')).exists()).toBe(false)

    owningPid = process.pid
    enableLocalFeed = true
    const first = startHost('first.json', center)
    await waitFor(first.hasMarker)
    const configuration = await first.observation()
    expect(configuration).toMatchObject({ phase: 'ready', appliedRevision: configRevision,
      failure: null, collectorPhase: 'ready', lastSyncedAt: expect.any(String),
      saved: { sources: [{ id: 'local' }] }, history: { sources: [{ id: 'local', totals: { calls: 1, input: 3 } }] } })
    const freePort = Bun.serve({ hostname: '127.0.0.1', port: ingestPort, fetch: () => new Response() })
    await freePort.stop(true)

    const successor = startHost('successor.json', { ...center, centerGatewayUrl: foreignGateway.url.href })
    await Bun.sleep(1_200)
    expect(successor.host.exitCode).toBeNull()
    expect(await successor.hasMarker()).toBe(false)
    await stopHost(first.host)
    await waitFor(successor.hasMarker)
    const next = await successor.observation()
    expect(next).toMatchObject({ phase: 'ready', collectorPhase: 'blocked', collectorFailure: { code: 'center_owner_mismatch' },
      saved: { sources: [{ id: 'local' }] }, history: { sources: [
        { id: 'local', hasPublishedData: true, totals: { calls: 1, input: 3, output: 4 } },
      ] } })
    expect(next).not.toEqual(configuration)
    expect(foreignFeedReads).toBe(0)

    await stopHost(successor.host)
    const restarted = startHost('restarted.json', { ...center, receiverEnabled: true, ingestPort: foreignGateway.port })
    await waitFor(restarted.hasMarker)
    expect(await restarted.observation()).toMatchObject({ phase: 'ready', ready: true,
      loadedRevision: configRevision, appliedRevision: configRevision, collectorPhase: 'ready',
      saved: { sources: [{ id: 'local' }] }, history: { sources: [{ id: 'local', totals: { calls: 1, input: 3 } }] } })
    expect(await readFile(oldLedger, 'utf8')).toBe('fixture legacy ledger')

    await stopHost(restarted.host)
    const fresh = startHost('fresh.json', {}, join(directory, 'fresh-state'))
    await waitFor(fresh.hasMarker)
    expect(await fresh.observation()).toMatchObject({ phase: 'ready', ready: true, loadedRevision: null,
      collectorPhase: 'ready', collectorFailure: null, lastPageAt: expect.any(String), lastSyncedAt: expect.any(String),
      saved: { sources: [{ id: 'local' }] }, history: { sources: [{ id: 'local', totals: { calls: 1, input: 3 } }] } })
  } finally {
    await Promise.all(hosts.map(stopHost))
    await gateway.stop(true)
    await foreignGateway.stop(true)
    const target = await realpath(directory)
    if (dirname(target) !== scratchRoot) throw new Error('unexpected test directory')
    await rm(target, { recursive: true })
  }
}, 15_000)

const privateAddress = Object.values(networkInterfaces()).flat().find(address => address?.family === 'IPv4'
  && readRemoteGatewayAddress(`http://${address.address}:3425`, [`${address.address}/32`]))?.address

test.skipIf(!privateAddress)('independently retries native sources, aborts a paused pull and resumes persisted cursors', async () => {
  const hostname = privateAddress!
  const root = await realpath(tmpdir())
  const directory = await mkdtemp(join(root, 'mpu-native-runtime-'))
  const key = 'fixture-read-only-key'
  const wrongKey = 'fixture-wrong-key'
  const adminToken = 'a'.repeat(64)
  const headers = { 'X-Magpie-Usage-Admin': adminToken, 'Content-Type': 'application/json' }
  const origin = 'http://127.0.0.1'
  const usageRow = (seq: number) => ({ id: `u_${String(seq).repeat(20)}`, seq, origin: seq === 1 ? 'gateway' : 'session',
    t: seq === 1 ? '2026-11-27T08:15:00+08:00' : '2026-10-01T08:15:00+08:00', model: 'source-fixture',
    in: 3, out: 2, cache_read: 5, cache_write: 0, priced: false })
  const local = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    return new URL(request.url).pathname === '/' ? Response.json({ name: 'magpie', pid: process.pid })
      : Response.json({ rows: [], deleted: [], next_cursor: 'native-local', has_more: false })
  } })
  function source() {
    const state = { offline: false, late: false, cursorReads: [] as string[], held: false, holdBackfill: false,
      totalQueries: [] as string[],
      stalled: null as null | ((response: Response) => void) }
    const server = Bun.serve({ hostname, port: 0, async fetch(request) {
      if (request.headers.get('Authorization') !== `Bearer ${key}`) return new Response(null, { status: 401 })
      if (state.offline) return new Response(null, { status: 503 })
      const url = new URL(request.url)
      if (url.pathname === '/v1/magpie/limit') return Response.json({ key: 'fixture-read-only', limited: false,
        ...(state.held ? { heldTo: ['models'] } : {}) })
      if (url.pathname === '/v1/magpie/usage') return Response.json({ period: url.searchParams.get('period'), calls: 0 })
      if (url.searchParams.get('computer') !== 'this') return new Response(null, { status: 400 })
      const cursor = url.searchParams.get('cursor') ?? ''
      if (cursor === 'now') return Response.json({ rows: [], deleted: [], next_cursor: 'fixture-probe', has_more: false })
      if (!cursor && url.searchParams.get('period') === 'all') {
        const via = url.searchParams.get('via') ?? ''
        state.totalQueries.push(via)
        return Response.json({ period: 'all', rows: [], total: via === 'through' ? 8 : 1 })
      }
      state.cursorReads.push(cursor)
      if (cursor === 'start') return Response.json({ rows: [usageRow(1)], deleted: [], next_cursor: 'fixture-one', has_more: state.holdBackfill })
      if ((state.late || state.holdBackfill) && cursor === 'fixture-one') {
        return await new Promise<Response>(resolve => { state.stalled = resolve })
      }
      return Response.json({ rows: [], deleted: [], next_cursor: cursor, has_more: false })
    } })
    return { state, server, endpoint: `http://${hostname}:${server.port}` }
  }
  const first = source()
  const second = source()
  const hosts: Bun.Subprocess<'ignore', 'ignore', 'inherit'>[] = []
  async function center(generation: number) {
    const marker = join(directory, `port-${generation}`)
    const host = Bun.spawn([process.execPath, '-e', `
      import { runCenter } from './src/center/runtime.ts'
      import { createDiagnostics, serveDiagnostics } from './src/diagnostics.ts'
      import { readOptions } from './src/options.ts'
      const diagnostics = createDiagnostics(null, 'center')
      const services = await runCenter(process.env.MPU_STATE, readOptions(JSON.parse(process.env.MPU_OPTIONS)), diagnostics)
      if (!services) process.exit(1)
      const server = serveDiagnostics(diagnostics, 0, services.dashboard, services.manage, undefined, process.env.MPU_ADMIN)
      await Bun.write(process.env.MPU_MARKER, String(server.port))
    `], { cwd: join(import.meta.dir, '../..'), stdout: 'ignore', stderr: 'inherit', stdin: 'ignore', env: {
      ...process.env, MAGPIE_ADDR: local.url.host, MPU_STATE: join(directory, 'state'), MPU_MARKER: marker,
      MPU_ADMIN: adminToken, MPU_OPTIONS: JSON.stringify({ enabled: true, collectionMode: 'native', role: 'center',
        centerGatewayUrl: local.url.href, sourceAllowedCidrs: `${hostname}/32`, requestTimeoutSec: 3 }),
    } })
    hosts.push(host)
    await waitFor(async () => (await Bun.file(marker).exists()) && Boolean(await Bun.file(marker).text()))
    const rootUrl = `${origin}:${await Bun.file(marker).text()}`
    const path = new URL('/api/sources', rootUrl)
    const snapshot = async () => (await fetch(path, { headers })).json()
    const status = async (id: string) => (await snapshot()).sources.find((entry: { id: string }) => entry.id === id)
    const edit = async (draft: object) => fetch(path, { method: 'POST', headers,
      body: JSON.stringify({ revision: (await snapshot()).revision, ...draft }) })
    return { host, path, snapshot, status, edit }
  }

  try {
    const hub = await center(1)
    expect((await fetch(hub.path)).status).toBe(403)
    const firstId = crypto.randomUUID()
    const secondId = crypto.randomUUID()
    const rejected = await hub.edit({ action: 'test', endpoint: first.endpoint, key: wrongKey })
    expect(await rejected.json()).toEqual({ error: { code: 'unauthorized' } })
    first.state.held = true
    expect(await (await hub.edit({ action: 'test', endpoint: first.endpoint, key })).json())
      .toEqual({ error: { code: 'scope_limited' } })
    first.state.held = false
    second.state.holdBackfill = true
    expect((await hub.edit({ action: 'create', id: firstId, name: 'A', endpoint: first.endpoint, key, enabled: false })).status).toBe(201)
    expect((await hub.edit({ action: 'create', id: secondId, name: 'B', endpoint: second.endpoint, key })).status).toBe(201)
    first.state.offline = true
    expect((await hub.edit({ action: 'update', id: firstId, enabled: true })).status).toBe(200)
    await waitFor(async () => (await hub.status(firstId)).syncError === 'source_error' && Boolean(second.state.stalled)
      && (await hub.status(secondId)).totalRows === 9)
    expect(await hub.status(firstId)).toMatchObject({ phase: 'backfill', syncing: false, stagedRows: 0,
      coverage: null, nextAttemptAt: expect.any(String) })
    expect(await hub.status(secondId)).toMatchObject({ phase: 'backfill', syncing: true, stagedRows: 1, totalRows: 9, coverage: null })
    expect(second.state.totalQueries.slice().sort()).toEqual(['direct', 'through'])
    second.state.holdBackfill = false
    second.state.stalled!(Response.json({ rows: [], deleted: [], next_cursor: 'fixture-one', has_more: false }))
    await waitFor(async () => (await hub.status(secondId)).phase === 'sync')
    expect(await hub.status(secondId)).toMatchObject({ syncing: false, stagedRows: null, totalRows: null, coverage: { count: 1 } })
    first.state.offline = false
    expect((await hub.edit({ action: 'retry', id: firstId })).status).toBe(200)
    await waitFor(async () => (await hub.status(firstId)).phase === 'sync')
    first.state.late = true
    expect((await hub.edit({ action: 'retry', id: firstId })).status).toBe(200)
    await waitFor(async () => Boolean(first.state.stalled))
    expect(await hub.status(firstId)).toMatchObject({ phase: 'sync', syncing: true, stagedRows: null, coverage: { count: 1 } })
    expect((await hub.edit({ action: 'update', id: firstId, enabled: false })).status).toBe(200)
    const latePage = () => Response.json({ rows: [usageRow(2)], deleted: [], next_cursor: 'fixture-two', has_more: false })
    first.state.stalled!(latePage())
    first.state.stalled = null
    expect(await hub.status(firstId)).toMatchObject({ phase: 'paused', syncing: false, coverage: { count: 1 } })
    hub.host.kill('SIGKILL')
    await hub.host.exited

    const resumed = await center(2)
    expect(await resumed.status(firstId)).toMatchObject({ phase: 'paused', coverage: { count: 1 } })
    expect((await resumed.edit({ action: 'update', id: firstId, enabled: true })).status).toBe(200)
    await waitFor(async () => Boolean(first.state.stalled))
    first.state.stalled!(latePage())
    await waitFor(async () => (await resumed.status(firstId)).coverage?.count === 2)
    expect(await resumed.status(firstId)).toMatchObject({ phase: 'sync', syncing: false, stagedRows: null,
      coverage: { from: '2026-10-01T00:15:00.000Z', count: 2 } })
    expect(first.state.cursorReads).toEqual(['start', 'fixture-one', 'fixture-one'])
    expect(await resumed.status(secondId)).toMatchObject({ phase: 'sync', coverage: { count: 1 } })
    expect(JSON.stringify(await resumed.snapshot())).not.toContain(key)
  } finally {
    for (const host of hosts) if (host.exitCode === null && host.signalCode === null) host.kill('SIGKILL')
    await Promise.all(hosts.map(host => host.exited))
    first.state.stalled?.(new Response(null, { status: 503 }))
    second.state.stalled?.(new Response(null, { status: 503 }))
    await Promise.all([local, first.server, second.server].map(server => server.stop(true)))
    const target = await realpath(directory)
    if (dirname(target) !== root) throw new Error('unexpected test directory')
    await rm(target, { recursive: true })
  }
}, 15_000)
