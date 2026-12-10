import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createIngest } from '../../src/center/ingest.ts'
import { createCenterLedger } from '../../src/center/ledger.ts'
import { createDiagnostics } from '../../src/diagnostics.ts'
import { openReportingTarget } from '../../src/gateway/reporting.ts'
import { AggregateFailure, openAggregate } from '../../src/sync/aggregate.ts'
import { ingestPaths, readReportingProtocolRange, reportingProtocolHeaders, selectReportingProtocol,
  type Checkpoint, type PageSubmission, type RecoveryReport, type ReportingIssue } from '../../src/sync/protocol.ts'
import { runSynchronization, synchronizeRound } from '../../src/sync/runner.ts'

const { min: minHeader, max: maxHeader, selected: selectedHeader } = reportingProtocolHeaders
const range = (min: number, max: number) => ({ [minHeader]: String(min), [maxHeader]: String(max) })
const version = (value: number) => ({ [selectedHeader]: String(value) })
const compatible = { ...range(2, 2), ...version(2) }
const key = 'a'.repeat(64)
const otherKey = 'b'.repeat(64)

function registration(token: string) {
  return { id: crypto.randomUUID(), name: 'Synthetic source', enabled: true,
    digest: createHash('sha256').update(token, 'ascii').digest('hex'), seenAt: null }
}

async function expectFailure(response: Promise<Response>, status: number, code: string) {
  const result = await response
  expect(result.status).toBe(status)
  expect(await result.json()).toEqual({ error: { code } })
  return result
}

function fixtureCheckpoint(): Checkpoint {
  return { sourceId: crypto.randomUUID(), centerId: crypto.randomUUID(), revision: crypto.randomUUID(), receiptRevision: null,
    cursor: 'start', generation: 1, timeZone: 'UTC', phase: 'backfill', hasMore: true, lastSyncedAt: null }
}

function pageAt(checkpoint: Checkpoint): PageSubmission {
  return { sourceId: checkpoint.sourceId, revision: checkpoint.revision, nextCursor: 'next', hasMore: false, upserts: [], removals: [] }
}

test('negotiates the highest common version and classifies disjoint or malformed ranges', () => {
  expect(selectReportingProtocol({ min: 2, max: 5 }, { min: 1, max: 4 })).toBe(4)
  expect(selectReportingProtocol({ min: 2, max: 4 }, { min: 3, max: 6 })).toBe(4)
  expect(() => selectReportingProtocol({ min: 1, max: 2 }, { min: 3, max: 4 })).toThrow('source_update_required')
  expect(() => selectReportingProtocol({ min: 3, max: 4 }, { min: 1, max: 2 })).toThrow('center_update_required')
  expect(readReportingProtocolRange(new Headers())).toEqual({ min: 1, max: 1 })
  for (const invalid of [{ [minHeader]: '2' }, version(2), range(3, 2), range(0, 2), range(2, 2.5),
    { [minHeader]: '1, 2', [maxHeader]: '2' }, { [minHeader]: '2', [maxHeader]: '9007199254740992' }]) {
    expect(() => readReportingProtocolRange(new Headers(invalid))).toThrow('invalid_reporting_protocol')
  }
})

test('the authenticated center gates checkpoint, page and recovery by protocol before writing', async () => {
  const source = registration(key)
  const other = registration(otherKey)
  const ledger = createCenterLedger(':memory:', crypto.randomUUID(), [source, other])
  const issues = new Map<string, ReportingIssue>()
  const ingest = createIngest(() => ledger, async () => { throw new Error('unexpected_pending') },
    async () => new Response(null, { status: 404 }), (sourceId, issue) => {
      if (issue) issues.set(sourceId, issue)
      else issues.delete(sourceId)
    })
  const request = (path: string, token: string | null, protocol: Record<string, string> = {}, body?: string) => {
    const headers = new Headers({ ...protocol, 'Content-Type': 'application/json' })
    if (token) headers.set('Authorization', `Bearer ${token}`)
    return ingest(new Request(`http://127.0.0.1${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body }))
  }
  const { checkpoint, pages, recovery } = ingestPaths
  const initial = ledger.checkpoint(source.id)
  try {
    await expectFailure(request(checkpoint, null, range(1, 1)), 401, 'report_key_invalid')
    await expectFailure(request(checkpoint, 'c'.repeat(64), range(3, 5)), 401, 'report_key_invalid')
    expect(issues.size).toBe(0)

    const legacy = await expectFailure(request(checkpoint, key), 409, 'source_update_required')
    expect(legacy.headers.get(minHeader)).toBe('2')
    expect(legacy.headers.get(maxHeader)).toBe('3')
    expect(legacy.headers.get(selectedHeader)).toBeNull()
    await expectFailure(request(checkpoint, otherKey, range(4, 5)), 409, 'center_update_required')
    expect(issues).toEqual(new Map([[source.id, 'source_update_required'], [other.id, 'center_update_required']]))
    await expectFailure(request(checkpoint, key, { [minHeader]: '2' }), 400, 'invalid_reporting_protocol')

    for (const path of [pages, recovery]) {
      await expectFailure(request(path, null, version(1), '{'), 401, 'report_key_invalid')
      await expectFailure(request(path, key, {}, '{'), 409, 'source_update_required')
      await expectFailure(request(path, otherKey, version(4), '{'), 409, 'center_update_required')
      await expectFailure(request(path, key, { [selectedHeader]: '2, 2' }, '{'), 400, 'invalid_reporting_protocol')
    }
    expect(ledger.checkpoint(source.id)).toEqual(initial)
    expect(ledger.getSources().filter(item => item.id !== 'local').map(item => item.lastSeenAt)).toEqual([null, null])
    expect(ledger.db.query('SELECT count(*) AS count FROM usage_buckets').get()).toEqual({ count: 0 })

    const current = await request(checkpoint, key, range(1, 3))
    expect(current.status).toBe(200)
    expect(current.headers.get(selectedHeader)).toBe('3')
    expect(await current.json()).toEqual(initial)
    expect(issues).toEqual(new Map([[other.id, 'center_update_required']]))
    expect(ledger.getSources().find(item => item.id === source.id)?.lastSeenAt).not.toBeNull()
    for (const path of [pages, recovery]) {
      const invalid = await expectFailure(request(path, key, version(2), '{'), 400, 'invalid_source')
      expect(invalid.headers.get(selectedHeader)).toBe('2')
    }
    const named = { ...pageAt(initial), sessionTitles: [{ sessionKey: 'd'.repeat(64), title: 'Fixture' }] }
    await expectFailure(request(pages, key, version(2), JSON.stringify(named)), 400, 'invalid_page')
    const committed = await request(pages, key, version(2), JSON.stringify(pageAt(initial)))
    expect(committed.status).toBe(200)
    expect(committed.headers.get(selectedHeader)).toBe('2')
    const receipt = await committed.json() as { checkpoint: Checkpoint }
    expect(receipt.checkpoint.cursor).toBe('next')
    const report: RecoveryReport = { sourceId: source.id, revision: receipt.checkpoint.revision, reason: 'cursor_expired' }
    const recovered = await request(recovery, key, version(2), JSON.stringify(report))
    expect(recovered.status).toBe(200)
    expect(recovered.headers.get(selectedHeader)).toBe('2')
    expect(await recovered.json()).toMatchObject({ cursor: 'start', phase: 'rebuilding' })

    ledger.editSource({ action: 'update', id: source.id, enabled: false, revision: ledger.managementSnapshot().revision })
    await expectFailure(request(checkpoint, key), 403, 'source_paused')
    for (const path of [pages, recovery]) await expectFailure(request(path, key, {}, '{'), 403, 'source_paused')
    const paused = await request(checkpoint, key, range(2, 2))
    expect(paused.status).toBe(200)
    expect(paused.headers.get(selectedHeader)).toBe('2')
    expect(await paused.json()).toMatchObject({ phase: 'paused' })
    expect(issues.has(source.id)).toBe(false)
  } finally { ledger.db.close(true) }
})

test('the source confirms the checkpoint shape, protocol and identity before opening the aggregate or reading native data', async () => {
  const checkpoint = fixtureCheckpoint()
  const aggregate = openAggregate(':memory:')
  let aggregateOpens = 0
  let nativeReads = 0
  let posts = 0
  let respond = () => Response.json(checkpoint)
  const center = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (request.method === 'POST') posts += 1
    expect(request.headers.get('authorization')).toBe(`Bearer ${key}`)
    expect(request.headers.get(minHeader)).toBe('2')
    expect(request.headers.get(maxHeader)).toBe('3')
    return respond()
  } })
  const native = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() {
    nativeReads += 1
    return new Response(null, { status: 500 })
  } })
  const target = openReportingTarget(center.url, key, 250)
  const cycle = () => synchronizeRound({ gateway: native.url, timeoutMs: 1_000, sourceId: checkpoint.sourceId, centerId: checkpoint.centerId,
    aggregate: async () => { aggregateOpens += 1; return aggregate } }, target, () => {})
  try {
    await expect(cycle()).rejects.toMatchObject({ code: 'center_update_required' })
    await expect(target.commit(pageAt(checkpoint))).rejects.toMatchObject({ code: 'invalid_reporting_protocol' })
    respond = () => new Response('<html>Fixture proxy</html>', { headers: { 'Content-Type': 'text/html' } })
    await expect(cycle()).rejects.toMatchObject({ code: 'invalid_center_response' })
    respond = () => Response.json({ cursor: checkpoint.cursor })
    await expect(cycle()).rejects.toMatchObject({ code: 'invalid_checkpoint' })
    respond = () => Response.json(checkpoint, { headers: { ...range(4, 5), ...version(4) } })
    await expect(cycle()).rejects.toMatchObject({ code: 'source_update_required' })
    respond = () => Response.json(checkpoint, { headers: { ...compatible, [selectedHeader]: 'bogus' } })
    await expect(cycle()).rejects.toMatchObject({ code: 'invalid_reporting_protocol' })
    respond = () => Response.json(checkpoint, { headers: { ...range(1, 3), ...version(2) } })
    await expect(cycle()).rejects.toMatchObject({ code: 'invalid_reporting_protocol' })
    respond = () => Response.json(checkpoint, { headers: range(2, 2) })
    await expect(cycle()).rejects.toMatchObject({ code: 'invalid_reporting_protocol' })
    respond = () => Response.json(checkpoint, { headers: version(2) })
    await expect(cycle()).rejects.toMatchObject({ code: 'invalid_reporting_protocol' })
    respond = () => Response.json({ error: { code: 'source_update_required' } }, { status: 409 })
    await expect(cycle()).rejects.toMatchObject({ code: 'source_update_required', httpStatus: 409 })
    respond = () => Response.json({ error: { code: 'center_update_required' } }, { status: 409 })
    await expect(cycle()).rejects.toMatchObject({ code: 'center_update_required', httpStatus: 409 })
    respond = () => Response.json({ error: { code: 'source_pending_approval' } }, { status: 409, headers: compatible })
    await expect(cycle()).rejects.toMatchObject({ code: 'source_pending_approval' })
    respond = () => Response.json({ error: { code: 'source_pending_approval' } }, { status: 409 })
    await expect(cycle()).rejects.toMatchObject({ code: 'center_update_required' })
    respond = () => Response.json({ error: { code: 'report_key_invalid' } }, { status: 401 })
    await expect(cycle()).rejects.toMatchObject({ code: 'report_key_invalid', httpStatus: 401 })
    respond = () => Response.json({ error: { code: 'source_paused' } }, { status: 403 })
    await expect(cycle()).rejects.toMatchObject({ code: 'source_paused', httpStatus: 403 })
    respond = () => Response.json({ ...checkpoint, phase: 'paused' })
    expect(await cycle()).toMatchObject({ phase: 'paused' })
    respond = () => Response.json({ ...checkpoint, phase: 'recovery_required' }, { headers: compatible })
    expect(await cycle()).toMatchObject({ phase: 'recovery_required' })
    respond = () => Response.json({ ...checkpoint, centerId: crypto.randomUUID() }, { headers: compatible })
    await expect(cycle()).rejects.toMatchObject({ code: 'source_binding_mismatch' })
    respond = () => Response.json({ ...checkpoint, sourceId: crypto.randomUUID() }, { headers: compatible })
    await expect(cycle()).rejects.toMatchObject({ code: 'source_binding_mismatch' })
    respond = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')) } }))
    await expect(cycle()).rejects.toMatchObject({ code: 'timeout' })
    expect(aggregateOpens).toBe(0)
    expect(nativeReads).toBe(0)
    expect(posts).toBe(0)
  } finally {
    aggregate.close()
    await Promise.all([native.stop(true), center.stop(true)])
  }
})

test('a page receipt or recovery response must echo the selected version', async () => {
  const checkpoint = fixtureCheckpoint()
  const page = pageAt(checkpoint)
  const report: RecoveryReport = { sourceId: checkpoint.sourceId, revision: checkpoint.revision, reason: 'cursor_expired' }
  let responseVersion: Record<string, string> = {}
  const center = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    if (path === ingestPaths.checkpoint) return Response.json(checkpoint, { headers: compatible })
    expect(request.headers.get(selectedHeader)).toBe('2')
    if (path === ingestPaths.pages) {
      return Response.json({ checkpoint: { ...checkpoint, cursor: page.nextCursor, revision: crypto.randomUUID(),
        receiptRevision: page.revision, hasMore: false, phase: 'sync' }, upserted: 0, removed: 0 }, { headers: responseVersion })
    }
    return Response.json({ ...checkpoint, revision: crypto.randomUUID(), generation: 2, phase: 'rebuilding' }, { headers: responseVersion })
  } })
  try {
    const target = openReportingTarget(center.url, key, 1_000)
    expect(await target.checkpoint()).toEqual(checkpoint)
    expect(target.supportsSessionTitles).toBe(false)
    await expect(target.commit({ ...page, sessionTitles: [] })).rejects.toMatchObject({ code: 'center_update_required' })
    await expect(target.commit(page)).rejects.toMatchObject({ code: 'center_update_required' })
    await expect(target.recover(report)).rejects.toMatchObject({ code: 'invalid_reporting_protocol' })
    expect(await target.checkpoint()).toEqual(checkpoint)
    responseVersion = version(4)
    await expect(target.recover(report)).rejects.toMatchObject({ code: 'source_update_required' })
    responseVersion = version(2)
    expect(await target.checkpoint()).toEqual(checkpoint)
    expect(await target.commit(page)).toMatchObject({ checkpoint: { cursor: 'next' } })
    expect(await target.recover(report)).toMatchObject({ phase: 'rebuilding' })
  } finally { await center.stop(true) }
})

test('a blocked collector probes protocol on a five-minute interval and resumes the existing source automatically', async () => {
  const source = registration(key)
  const ledger = createCenterLedger(':memory:', crypto.randomUUID(), [source])
  const aggregate = openAggregate(':memory:')
  const signal = new AbortController()
  const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
  let upgraded = false
  let opens = 0
  let reads = 0
  const delays: number[] = []
  const ingest = createIngest(() => ledger, async () => { throw new Error('unexpected_pending') }, async () => new Response(null, { status: 404 }))
  const center = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    return upgraded ? ingest(request) : Response.json(ledger.checkpoint(source.id))
  } })
  const native = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    if (new URL(request.url).pathname !== '/v1/magpie/usage/requests') return new Response(null, { status: 404 })
    reads += 1
    return Response.json({ rows: [], deleted: [], next_cursor: reads === 1 ? 'part-2' : 'live', has_more: reads === 1 })
  } })
  const originalUpdate = diagnostics.update
  diagnostics.update = update => {
    originalUpdate(update)
    if (update.lastPageAt && update.hasMore === false) signal.abort()
  }
  const nativeTimeout = setTimeout
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
    if (delay !== 300_000) return nativeTimeout(callback, delay)
    delays.push(delay)
    expect(diagnostics.getStatus()).toMatchObject({ collectorPhase: 'blocked', collectorFailure: { stage: 'center', code: 'center_update_required' } })
    expect(reads).toBe(0)
    expect(opens).toBe(0)
    upgraded = true
    return nativeTimeout(callback, 1)
  }) as typeof setTimeout)
  try {
    const target = openReportingTarget(center.url, key, 1_000, signal.signal)
    await runSynchronization({ gateway: native.url, timeoutMs: 1_000, centerId: ledger.centerId, sourceId: source.id, signal: signal.signal,
      aggregate: () => { opens += 1; return aggregate } }, async () => target, diagnostics)
    expect(delays).toEqual([300_000])
    expect(opens).toBe(1)
    expect(reads).toBe(2)
    expect(ledger.checkpoint(source.id)).toMatchObject({ cursor: 'live', phase: 'sync' })
    expect(diagnostics.getStatus()).toMatchObject({ collectorPhase: 'ready', collectorFailure: null, collectorRetryAt: null })
  } finally {
    timer.mockRestore()
    signal.abort()
    aggregate.close()
    ledger.db.close(true)
    await Promise.all([native.stop(true), center.stop(true)])
  }
})

test('aggregate factory failures keep their state-specific diagnostic category', async () => {
  const checkpoint = fixtureCheckpoint()
  const diagnostics = createDiagnostics(crypto.randomUUID(), 'source')
  const signal = new AbortController()
  const update = diagnostics.update
  diagnostics.update = patch => {
    update(patch)
    if (patch.collectorFailure) signal.abort()
  }
  await runSynchronization({ gateway: new URL('http://127.0.0.1:1'), timeoutMs: 1_000, sourceId: checkpoint.sourceId, signal: signal.signal,
    aggregate: () => { throw new AggregateFailure('aggregate_invalid') } }, async () => ({
    checkpoint: () => checkpoint,
    commit() { throw new Error('unexpected_commit') },
    recover() { throw new Error('unexpected_recovery') },
  }), diagnostics)
  expect(diagnostics.getStatus()).toMatchObject({ collectorPhase: 'blocked', collectorFailure: { stage: 'state', code: 'aggregate_invalid' } })
})
