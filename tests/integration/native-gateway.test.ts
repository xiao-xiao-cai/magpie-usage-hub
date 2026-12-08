import { expect, test } from 'bun:test'
import { sourceAddressAllowed, readSourceAllowedCidrs } from '../../src/gateway/address.ts'
import { readNativeChanges, readRuntimeSnapshot } from '../../src/gateway/client.ts'
import { readPrivateOrigin } from '../../src/options.ts'
import { openAggregate } from '../../src/sync/aggregate.ts'
import { synchronizeRound, type ReportingTarget } from '../../src/sync/runner.ts'
import { publicAgent, publicModel, isPublicAgent, isPublicModel } from '../../src/sync/public-ids.ts'
import { mapNativePage } from '../../src/sync/mapping.ts'

test('the source allowlist uses the socket peer and only private CIDRs', () => {
  const ranges = readSourceAllowedCidrs('192.168.0.0/24, fd01:aaaa::/32 100.64.0.0/10')!
  expect(ranges).toEqual(['192.168.0.0/24', 'fd01:aaaa::/32', '100.64.0.0/10'])
  for (const address of ['192.168.0.100', 'fd01:AAAA:0::1', '100.80.1.2']) expect(sourceAddressAllowed(address, ranges)).toBe(true)
  for (const address of ['192.168.1.100', '127.0.0.1', 'fd01:bbbb::1']) expect(sourceAddressAllowed(address, ranges)).toBe(false)
  for (const range of ['0.0.0.0/0', '192.168.0.0/15', '127.0.0.0/8', '169.254.0.0/16',
    '172.0.0.0/12', '8.8.8.8/32', '::/0', '::ffff:192.168.0.0/120', 'fc00::/6', 'fe80::/10', '192.168.0.0/33']) {
    expect(readSourceAllowedCidrs(range)).toBeNull()
  }
  expect(readPrivateOrigin('https://192.168.0.100:3494')?.href).toBe('https://192.168.0.100:3494/')
  expect(readPrivateOrigin('http://127.0.0.1:3494')).toBeUndefined()
})

test('loopback cursor reads keep the computer filter and position when reducing a bounded page', async () => {
  const limits: string[] = []
  let overLimit = false
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const params = new URL(request.url).searchParams
    expect(params.get('computer')).toBe('this')
    expect(params.get('cursor')).toBe('resume')
    expect(request.headers.get('authorization')).toBeNull()
    const limit = params.get('limit') ?? ''
    limits.push(limit)
    if (!overLimit && limit === '100') return new Response(' '.repeat(1_048_577))
    return Response.json({ rows: Array(overLimit ? 101 : 30).fill({}), deleted: [], has_more: true, next_cursor: 'advanced' })
  } })
  try {
    const source = server.url
    expect(await readNativeChanges(source, 'resume', 1_000)).toMatchObject({ has_more: true, next_cursor: 'advanced' })
    expect(limits).toEqual(['100', '50'])
    overLimit = true
    await expect(readNativeChanges(source, 'resume', 1_000)).rejects.toMatchObject({ code: 'incompatible_response' })
  } finally {
    await server.stop(true)
  }
})

test('recognizes the bundled public IDs and strips only local namespaces', () => {
  for (const model of ['gpt-5.2-codex', 'gpt-5.2', 'claude-sonnet-4-5', 'claude-opus-4-5', 'gemini-2.5-pro',
    'gemini-2.5-flash', 'gpt-6.2-sol', 'gpt-6.2-astra']) {
    expect(publicModel(`private-relay/namespace/${model}`)).toBe(model)
    expect(isPublicModel(model)).toBe(true)
    expect(isPublicModel(`private-relay/${model}`)).toBe(false)
  }
  for (const model of ['gpt-5.2-private', 'my-gpt-5.2', 'private-relay/GPT-5.2', 'private-relay/', '', 'private-model']) {
    expect(publicModel(model)).toBe('other')
  }
  expect(publicAgent('private-namespace/codex')).toBe('codex')
  expect(publicAgent('private-namespace/vibe')).toBe('vibe')
  expect(isPublicAgent('vibe')).toBe(true)
  expect(publicAgent('private-namespace/codex-private')).toBe('other')
  expect(isPublicAgent('private-namespace/codex')).toBe(false)
})

test('runtime sampling exposes only capacity and model catalog counts', async () => {
  const paths: string[] = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    paths.push(path)
    if (path === '/v1/magpie/concurrency') return Response.json({ requests: 2, waiting: 1, active: ['private-session'] })
    if (path === '/v1/models') return Response.json({ data: [{ id: 'private-model-a', owned_by: 'private-owner' },
      { id: 'private-model-b', owned_by: 'private-owner' }, { id: 'private-model-c', owned_by: 'private-other-owner' }] })
    return new Response(null, { status: 404 })
  } })
  try {
    const runtime = await readRuntimeSnapshot(server.url, 1000)
    expect(paths.sort()).toEqual(['/v1/magpie/concurrency', '/v1/models'])
    expect(runtime).toEqual({ sampledAt: expect.any(String), capacity: { requests: 2, waiting: 1 }, modelCount: 3, providerCount: 2 })
    expect(JSON.stringify(runtime)).not.toContain('private-')
  } finally { await server.stop(true) }
})

test('rejects malformed native envelope, deletion and consumed metric types', () => {
  const row = { id: 'u_' + 'a'.repeat(20), seq: 1, origin: 'gateway', agent: 'codex', provider: 'fixture', model: 'gpt-5.2',
    t: '2026-11-27T08:00:00Z', in: 1, out: 1, cache_read: 0, cache_write: 0, priced: false, status: 200, ms: 10 }
  const page = { rows: [row], deleted: [], next_cursor: 'next', has_more: false }
  for (const malformed of [{ ...page, private: 'fixture' },
    { ...page, deleted: [{ id: 'u_' + 'b'.repeat(20), seq: 2, private: 'fixture' }] },
    { ...page, rows: [{ ...row, ttft_ms: '10' }] }, { ...page, rows: [{ ...row, compaction: 'false' }] },
    { ...page, rows: [{ ...row, up_bytes: -1 }] }, { ...page, rows: [{ ...row, image_files_saved: 2.5 }] }]) {
    expect(() => mapNativePage(malformed, 'start', 'fixture')).toThrow('incompatible_response')
  }
})

test('uses original client identities for separate sessions after native reclassification', () => {
  const row = { id: 'u_' + 'a'.repeat(20), seq: 1, origin: 'gateway', agent: 'private-group', provider: 'fixture', model: 'gpt-5.2',
    t: '2026-11-27T08:00:00Z', in: 1, out: 1, cache_read: 0, cache_write: 0, priced: false, status: 200, ms: 0,
    original_ids: { native_session_id: 'same-native-session' } }
  const page = mapNativePage({ rows: [{ ...row, client: 'private-client-a' },
    { ...row, id: 'u_' + 'b'.repeat(20), seq: 2, client: 'private-client-b' }], deleted: [], next_cursor: 'next', has_more: false },
  'start', 'fixture')
  expect(page.upserts.map(row => row.agent)).toEqual(['other', 'other'])
  expect(new Set(page.upserts.map(row => row.sessionKey)).size).toBe(2)
})

test('aborting an in-flight page prevents both commit and cursor recovery', async () => {
  const checkpoint = { centerId: 'fixture', sourceId: 'fixture-source', revision: 'fixture-revision', cursor: 'start', generation: 1, timeZone: 'UTC', receiptRevision: null,
    phase: 'sync', hasMore: false, lastSyncedAt: null } as const
  const target: ReportingTarget = {
    checkpoint: () => checkpoint,
    commit() { throw new Error('unexpected_commit') },
    recover() { throw new Error('unexpected_recovery') },
  }
  const aggregate = openAggregate(':memory:')
  const controller = new AbortController()
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    controller.abort()
    return Response.json({ error: { code: 'cursor_expired' } }, { status: 410 })
  } })
  try {
    const gateway = server.url
    await expect(synchronizeRound({ gateway, timeoutMs: 1_000, sourceId: checkpoint.sourceId, signal: controller.signal, aggregate },
      target, () => {})).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    aggregate.close()
    await server.stop(true)
  }
})
