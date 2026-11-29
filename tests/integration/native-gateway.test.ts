import { expect, test } from 'bun:test'
import { readRemoteGatewayAddress, readSourceAllowedCidrs } from '../../src/gateway/address.ts'
import { readNativeBackfillTotal, readNativeChanges, verifyNativeSource } from '../../src/gateway/client.ts'
import { synchronizeRound, type ReportingTarget } from '../../src/sync/runner.ts'

test('the remote gateway address is an IP literal within an allowed private network', () => {
  const ranges = readSourceAllowedCidrs('10.99.0.0/24, fd01:aaaa::/32 100.64.0.0/10')!
  expect(ranges).toEqual(['10.99.0.0/24', 'fd01:aaaa::/32', '100.64.0.0/10'])
  expect(readRemoteGatewayAddress('http://10.99.0.2:3425/', ranges)).toBe('http://10.99.0.2:3425')
  expect(readRemoteGatewayAddress('https://[fd01:AAAA:0::1]:443', ranges)).toBe('https://[fd01:aaaa::1]')
  expect(readRemoteGatewayAddress('http://100.80.1.2', ranges)).toBe('http://100.80.1.2')
  expect(readRemoteGatewayAddress('http://10.99.0.2', [])).toBeNull()
  for (const range of ['0.0.0.0/0', '10.99.0.0/7', '127.0.0.0/8', '169.254.0.0/16',
    '172.0.0.0/12', '8.8.8.8/32', '::/0', '::ffff:10.99.0.0/120', 'fc00::/6', 'fe80::/10', '10.99.0.0/33']) {
    expect(readSourceAllowedCidrs(range)).toBeNull()
  }
  for (const url of ['https://10.98.0.2', 'http://10.99.0.2:65536', 'http://[fd01:bbbb::1]', 'http://[::ffff:10.99.0.2]',
    'http://[::1]', 'http://127.0.0.1', 'http://2130706433', 'http://0x0a.99.0.2', 'http://10.99.0.02', 'http://10.99.2',
    'http://lan.example', 'http://user@10.99.0.2', 'http://10.99.0.2\n', 'http://10.99.0.2/.', 'http://10.99.0.2/?',
    'http://10.99.0.2/#', 'http://10.99.0.2\\', 'ftp://10.99.0.2']) {
    expect(readRemoteGatewayAddress(url, ranges)).toBeNull()
  }
})

test('the native source probe verifies key scope, summary permission and an empty live cursor', async () => {
  const queries: string[] = []
  let failure: 'held' | 'anonymous' | 'full' | 'summary' | 'offset' | 'redirect' | 'server' | null = null
  const page = { rows: [], deleted: [], has_more: false, next_cursor: 'opaque-cursor' }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const url = new URL(request.url)
    queries.push(url.pathname + url.search)
    expect(request.method).toBe('GET')
    expect(request.headers.get('authorization')).toBe('Bearer fixture-readonly')
    if (url.pathname === '/v1/magpie/limit') {
      if (failure === 'server') return new Response(null, { status: 503 })
      return Response.json({ key: failure === 'anonymous' ? '' : 'Fixture', limited: false,
        ...(failure === 'held' ? { heldTo: ['models'] } : failure === 'full' ? { full: true } : {}),
      })
    }
    if (url.pathname === '/v1/magpie/usage') {
      if (failure === 'redirect') return Response.redirect(new URL('/do-not-forward', url))
      if (failure === 'summary') return Response.json({ error: { code: 'gateway_key_held', message: 'private-raw' } }, { status: 403 })
      return Response.json({ period: url.searchParams.get('period'), calls: 0 })
    }
    return Response.json(failure === 'offset' ? { rows: [], total: 0 } : page)
  } })
  try {
    const source = { url: server.url, key: 'fixture-readonly' }
    await verifyNativeSource(source, 1_000)
    expect(queries).toEqual([
      '/v1/magpie/limit', '/v1/magpie/usage?period=1970-01-01..1970-01-01',
      '/v1/magpie/usage/requests?computer=this&cursor=now&limit=500',
    ])
    for (const [scenario, code] of [
      ['held', 'scope_limited'], ['anonymous', 'unauthorized'], ['full', 'key_not_read_only'], ['summary', 'scope_limited'],
      ['offset', 'incompatible_response'], ['redirect', 'redirect'], ['server', 'source_error'],
    ] as const) {
      failure = scenario
      await expect(verifyNativeSource(source, 1_000)).rejects.toMatchObject({ code, message: code })
    }
    expect(queries).not.toContain('/do-not-forward')
  } finally {
    await server.stop(true)
  }
})

test('remote cursor reads keep the computer filter and position when reducing a bounded page', async () => {
  const limits: string[] = []
  let overLimit = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const params = new URL(request.url).searchParams
    expect(params.get('computer')).toBe('this')
    expect(params.get('cursor')).toBe('resume')
    expect(request.headers.get('authorization')).toBe('Bearer fixture-readonly')
    const limit = params.get('limit') ?? ''
    limits.push(limit)
    if (!overLimit && limit === '500') return new Response(' '.repeat(1_048_577))
    return Response.json({ rows: Array(overLimit ? 501 : 150).fill({}), deleted: [], has_more: true, next_cursor: 'advanced' })
  } })
  try {
    const source = { url: server.url, key: 'fixture-readonly' }
    expect(await readNativeChanges(source, 'resume', 1_000)).toMatchObject({ has_more: true, next_cursor: 'advanced' })
    expect(limits).toEqual(['500', '250'])
    overLimit = true
    await expect(readNativeChanges(source, 'resume', 1_000)).rejects.toMatchObject({ code: 'incompatible_response' })
  } finally {
    await server.stop(true)
  }
})

test('estimates the backfill size from both device-local native totals', async () => {
  const views: string[] = []
  let mismatched = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const url = new URL(request.url)
    const via = url.searchParams.get('via') ?? ''
    views.push(via)
    expect(url.pathname).toBe('/v1/magpie/usage/requests')
    expect(url.searchParams.get('computer')).toBe('this')
    expect(url.searchParams.get('period')).toBe('all')
    expect(url.searchParams.get('limit')).toBe('1')
    expect(url.searchParams.has('cursor')).toBe(false)
    expect(request.headers.get('Authorization')).toBe('Bearer fixture-readonly')
    return Response.json({ period: mismatched && via === 'direct' ? 'month' : 'all', total: via === 'through' ? 7 : 13 })
  } })
  try {
    const gateway = { url: server.url, key: 'fixture-readonly' }
    expect(await readNativeBackfillTotal(gateway, 1_000)).toBe(20)
    expect(views.sort()).toEqual(['direct', 'through'])
    mismatched = true
    expect(await readNativeBackfillTotal(gateway, 1_000)).toBeNull()
  } finally {
    await server.stop(true)
  }
})

test('an expired remote cursor preserves the published generation when key scope changes', async () => {
  const checkpoint = { centerId: 'fixture', sourceId: 'fixture-source', revision: 'fixture-revision', cursor: 'old-cursor',
    phase: 'sync', hasMore: false, lastSyncedAt: null } as const
  const target: ReportingTarget = {
    checkpoint: () => checkpoint,
    commit() { throw new Error('unexpected_commit') },
    recover() { throw new Error('unexpected_recovery') },
  }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/v1/magpie/limit') return Response.json({ key: 'Fixture', limited: true })
    expect(url.searchParams.get('cursor')).toBe('old-cursor')
    return Response.json({ error: { code: 'cursor_expired' } }, { status: 410 })
  } })
  try {
    const gateway = { url: server.url, key: 'fixture-readonly' }
    await expect(synchronizeRound({ gateway, timeoutMs: 1_000, sourceId: checkpoint.sourceId }, target, () => {}))
      .rejects.toMatchObject({ code: 'scope_limited' })
  } finally {
    await server.stop(true)
  }
})

test('aborting an in-flight page prevents both commit and cursor recovery', async () => {
  const checkpoint = { centerId: 'fixture', sourceId: 'fixture-source', revision: 'fixture-revision', cursor: 'old-cursor',
    phase: 'sync', hasMore: false, lastSyncedAt: null } as const
  const target: ReportingTarget = {
    checkpoint: () => checkpoint,
    commit() { throw new Error('unexpected_commit') },
    recover() { throw new Error('unexpected_recovery') },
  }
  const controller = new AbortController()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    controller.abort()
    return Response.json({ error: { code: 'cursor_expired' } }, { status: 410 })
  } })
  try {
    const gateway = { url: server.url, key: 'fixture-readonly' }
    await expect(synchronizeRound({ gateway, timeoutMs: 1_000, sourceId: checkpoint.sourceId, signal: controller.signal },
      target, () => {})).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    await server.stop(true)
  }
})
