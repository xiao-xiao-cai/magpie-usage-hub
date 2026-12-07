import { expect, test } from 'bun:test'
import { sourceAddressAllowed, readSourceAllowedCidrs } from '../../src/gateway/address.ts'
import { readNativeChanges } from '../../src/gateway/client.ts'
import { readPrivateOrigin } from '../../src/options.ts'
import { openAggregate } from '../../src/sync/aggregate.ts'
import { synchronizeRound, type ReportingTarget } from '../../src/sync/runner.ts'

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
