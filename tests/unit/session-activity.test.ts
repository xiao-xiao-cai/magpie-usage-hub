import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { collectSessionActivity, collectSessionTitles, readSessionActivity, type SessionActivitySnapshot } from '../../src/sync/session-activity.ts'
import { ProtocolFailure } from '../../src/sync/protocol.ts'

const to = '2026-12-08'
const bounds = { today: to, '7': '2026-12-02', '30': '2026-11-09', '90': '2026-09-10', all: '2025-01-01' }
const sampledAt = '2026-12-08T06:00:00.000Z'
const valid: SessionActivitySnapshot = { sampledAt, periods: [{ period: 'today', from: to, to, activeSeconds: 0, projectCount: 0 }] }
const permission = 'Agents found later: not read\r\n  on   Fixture Agent (fixture)\r\n  off  Other Agent (other)\r\n'

test('session activity accepts only its date bounds and numeric summary fields', () => {
  expect(readSessionActivity(valid)).toEqual(valid)
  expect(readSessionActivity({ sampledAt, periods: [{ ...valid.periods[0], period: '7d', from: bounds['7'] }] }))
    .toMatchObject({ periods: [{ from: bounds['7'], to }] })
  for (const period of [
    { ...valid.periods[0], period: 'custom' },
    { ...valid.periods[0], from: '2026-02-29', to: '2026-02-29' },
    { ...valid.periods[0], from: '2026-12-09' },
    { ...valid.periods[0], period: '7d' },
    { ...valid.periods[0], to: '2026-12-08T00:00:00Z' },
    { ...valid.periods[0], activeSeconds: -1 },
    { ...valid.periods[0], activeSeconds: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid.periods[0], projectCount: 1.5 },
    { ...valid.periods[0], projectCount: '0' },
    { ...valid.periods[0], projectCount: Infinity },
    { ...valid.periods[0], path: 'synthetic-private-folder' },
  ]) {
    expect(() => readSessionActivity({ sampledAt, periods: [period] })).toThrow(ProtocolFailure)
  }
  for (const value of [null, {}, { ...valid, sampledAt: '2026-13-08T06:00:00Z' }, { ...valid, title: 'private' },
    { sampledAt, periods: [] }, { sampledAt, periods: new Array(1) }, { sampledAt, periods: [valid.periods[0], valid.periods[0]] },
    { sampledAt, periods: [valid.periods[0], { ...valid.periods[0], period: 'all', to: '2026-12-09' }] }]) {
    expect(() => readSessionActivity(value)).toThrow('invalid_session_activity')
  }
})

type CliOptions = Bun.SpawnOptions.SpawnOptions<'ignore', 'pipe', 'pipe'>
type Child = Bun.Subprocess<'ignore', 'pipe', 'pipe'>
const spawn = Bun.spawn
const nativeTimeout = AbortSignal.timeout
const nativeNow = performance.now.bind(performance)
let role: AbortController
let previousExe: string | undefined
let previousProfile: string | undefined
let children: Child[]
let restore: (() => void)[]

beforeEach(() => {
  previousExe = process.env.MAGPIE_EXE
  previousProfile = process.env.XDG_CONFIG_HOME
  process.env.MAGPIE_EXE = process.execPath
  process.env.XDG_CONFIG_HOME = 'fixture-profile-a'
  role = new AbortController()
  children = []
  restore = []
})

afterEach(async () => {
  role.abort()
  await Promise.allSettled(children.map(child => child.exited))
  for (const reset of restore.reverse()) reset()
  if (previousExe === undefined) delete process.env.MAGPIE_EXE
  else process.env.MAGPIE_EXE = previousExe
  if (previousProfile === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = previousProfile
})

function stubCli(script: (args: string[]) => string) {
  const calls: { args: string[]; options: CliOptions }[] = []
  const mock = spyOn(Bun, 'spawn').mockImplementation(((args: string[], options: CliOptions) => {
    calls.push({ args, options })
    const child = spawn([process.execPath, '-e', script(args.slice(1))], options)
    children.push(child)
    return child
  }) as typeof Bun.spawn)
  restore.push(() => mock.mockRestore())
  return calls
}

function reply(stdout: string, stderr = ''): string {
  return `process.stdout.write(${JSON.stringify(stdout)}); process.stderr.write(${JSON.stringify(stderr)});`
}

function rollup(days: keyof typeof bounds, empty = false) {
  return { from: bounds[days], to, active: empty ? 0 : 42, folders: empty ? [] : [
    { name: '/fixture/private-project-a' }, { name: '/fixture/private-project-b' }, { name: '/fixture/private-project-a' }, { name: '' }, { name: ' ' },
  ], models: [{ name: 'private-model' }], title: 'private-title' }
}

function authorized(args: string[]) {
  if (args[1] === 'read') return reply(permission)
  const days = args[2] as keyof typeof bounds
  return reply(JSON.stringify(rollup(days, days === 'today')))
}

async function waitFor(condition: () => boolean) {
  const deadline = performance.now() + 3_000
  while (!condition()) {
    if (performance.now() > deadline) throw new Error('session_activity_test_timeout')
    await Bun.sleep(10)
  }
}

async function waitForResult(): Promise<SessionActivitySnapshot | null> {
  let result = collectSessionActivity(role.signal)
  await waitFor(() => {
    result = collectSessionActivity(role.signal)
    return result !== undefined
  })
  return result ?? null
}

test('the runner polls immediately and receives only five local summaries, including all time', async () => {
  const calls = stubCli(authorized)
  expect(collectSessionActivity(role.signal)).toBeUndefined()
  expect(collectSessionActivity(role.signal)).toBeUndefined()
  const result = await waitForResult()
  expect(result?.periods).toEqual([
    { period: 'today', from: to, to, activeSeconds: 0, projectCount: 0 },
    { period: '7d', from: bounds['7'], to, activeSeconds: 42, projectCount: 2 },
    { period: '30d', from: bounds['30'], to, activeSeconds: 42, projectCount: 2 },
    { period: '90d', from: bounds['90'], to, activeSeconds: 42, projectCount: 2 },
    { period: 'all', from: bounds.all, to, activeSeconds: 42, projectCount: 2 },
  ])
  expect(calls.map(call => call.args)).toEqual([
    [process.execPath, 'sessions', 'read'],
    ...['today', '7', '30', '90', 'all'].map(days => [process.execPath, 'sessions', '--days', days, '--json']),
    [process.execPath, 'sessions', 'read'],
  ])
  for (const { options } of calls) {
    expect(options.stdin).toBe('ignore')
    expect(options.windowsHide).toBe(true)
    expect(options.env?.XDG_CONFIG_HOME).toBe('fixture-profile-a')
  }
  expect(collectSessionActivity(role.signal)).toEqual(result)
  expect(calls).toHaveLength(7)
})

test.each([
  ['unasked', 'Not asked yet: no agent\'s sessions are read.\n  off  Fixture Agent (fixture)\n'],
  ['denied', 'Agents found later: not read\n  off  Fixture Agent (fixture)\n'],
  ['malformed', 'Permission status unavailable\n'],
])('unavailable permission returns explicit null (%s)', async (_label, output) => {
  const calls = stubCli(() => reply(output))
  expect(collectSessionActivity(role.signal)).toBeUndefined()
  expect(await waitForResult()).toBeNull()
  expect(calls).toHaveLength(1)
})

test.each([
  'broken json',
  JSON.stringify({ ...rollup('today'), from: '' }),
  JSON.stringify({ ...rollup('today'), active: null }),
  JSON.stringify({ ...rollup('today'), folders: [{ name: null }] }),
  JSON.stringify({ ...rollup('today'), folders: undefined }),
])('a malformed native rollup is unavailable', async output => {
  const calls = stubCli(args => reply(args[1] === 'read' ? permission : output))
  expect(await waitForResult()).toBeNull()
  expect(calls).toHaveLength(2)
})

test('an authorized empty history has valid zero values when the CLI reports its dates', async () => {
  stubCli(args => {
    if (args[1] === 'read') return reply('Agents found later: read\n')
    const days = args[2] as keyof typeof bounds
    return reply(JSON.stringify({ ...rollup(days, true), from: days === 'all' ? to : bounds[days], models: [], days_used: 0 }))
  })
  const result = await waitForResult()
  expect(result?.periods).toHaveLength(5)
  expect(result?.periods.every(period => period.activeSeconds === 0 && period.projectCount === 0)).toBe(true)
  expect(result?.periods.at(-1)).toEqual({ period: 'all', from: to, to, activeSeconds: 0, projectCount: 0 })
})

test('empty all-time rollup with missing date bounds is unavailable', async () => {
  stubCli(args => args[2] === 'all' ? reply(JSON.stringify({ ...rollup('all', true), from: '' })) : authorized(args))
  expect(await waitForResult()).toBeNull()
})

test('a permission warning during the native scan invalidates its JSON output', async () => {
  const calls = stubCli(args => args[1] === 'read' ? reply(permission) : reply(JSON.stringify(rollup('today')), 'reads unavailable'))
  expect(await waitForResult()).toBeNull()
  expect(calls).toHaveLength(2)
})

test('a permission change during sampling invalidates the collected rollups', async () => {
  let permissionChecks = 0
  const calls = stubCli(args => {
    if (args[1] === 'read' && ++permissionChecks === 2) return reply('Agents found later: not read\n  off  Fixture Agent (fixture)\n')
    return authorized(args)
  })
  expect(await waitForResult()).toBeNull()
  expect(calls).toHaveLength(7)
})

test('same-day consent revocation clears a previously cached sample', async () => {
  let allowed = true
  let elapsed = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => nativeNow() + elapsed)
  restore.push(() => clock.mockRestore())
  const calls = stubCli(args => allowed ? authorized(args) : reply('Agents found later: not read\n  off  Fixture Agent (fixture)\n'))
  const initial = await waitForResult()
  expect(initial).not.toBeNull()
  allowed = false
  elapsed = 5 * 60_000
  expect(collectSessionActivity(role.signal)).toEqual(initial)
  await waitFor(() => collectSessionActivity(role.signal) === null)
  expect(calls).toHaveLength(8)
  expect(collectSessionActivity(role.signal)).toBeNull()
})

test('a profile change discards the old sample and queries the new profile', async () => {
  const calls = stubCli(authorized)
  expect(await waitForResult()).not.toBeNull()
  process.env.XDG_CONFIG_HOME = 'fixture-profile-b'
  expect(collectSessionActivity(role.signal)).toBeNull()
  await waitFor(() => collectSessionActivity(role.signal) !== null)
  expect(calls[7].options.env?.XDG_CONFIG_HOME).toBe('fixture-profile-b')
  const otherRole = new AbortController()
  expect(collectSessionActivity(otherRole.signal)).toBeUndefined()
  otherRole.abort()
  await children.at(-1)?.exited
})

test('a missing executable is unavailable and collection skipped by the runner stays undefined', () => {
  const calls = stubCli(authorized)
  delete process.env.MAGPIE_EXE
  expect(collectSessionActivity()).toBeUndefined()
  expect(collectSessionActivity(role.signal)).toBeNull()
  process.env.MAGPIE_EXE = 'magpie'
  expect(collectSessionActivity(role.signal)).toBeNull()
  expect(calls).toHaveLength(0)
})

test('the collection deadline kills a stalled native command', async () => {
  const timeout = spyOn(AbortSignal, 'timeout').mockImplementation(() => nativeTimeout(100))
  restore.push(() => timeout.mockRestore())
  const calls = stubCli(() => 'await Bun.sleep(60_000)')
  expect(await waitForResult()).toBeNull()
  expect(calls).toHaveLength(1)
  expect(await children[0].exited).not.toBe(0)
})

test('role stop aborts the child and discards its result', async () => {
  const calls = stubCli(() => 'await Bun.sleep(60_000)')
  expect(collectSessionActivity(role.signal)).toBeUndefined()
  role.abort()
  expect(await children[0].exited).not.toBe(0)
  expect(collectSessionActivity(role.signal)).toBeUndefined()
  expect(calls).toHaveLength(1)
})

test('oversized native CLI output is rejected by the process cap', async () => {
  const calls = stubCli(() => 'process.stdout.write("x".repeat(8 * 1024 * 1024)); await Bun.sleep(60_000)')
  expect(await waitForResult()).toBeNull()
  expect(calls).toHaveLength(1)
  expect(await children[0].exited).not.toBe(0)
})

test('native conversation titles follow per-agent consent and refresh after revocation', async () => {
  let allowed = true
  let elapsed = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => nativeNow() + elapsed)
  restore.push(() => clock.mockRestore())
  const calls = stubCli(args => {
    if (args[1] === 'read') return reply(allowed
      ? 'Agents found later: not read\n  on   Codex (codex)\n  off  Claude Code (claude)'
      : 'Agents found later: not read\n  off  Codex (codex)\n  off  Claude Code (claude)')
    return reply(JSON.stringify([
      { agent: 'codex', app: 'orca', id: 'synthetic-id', title: '  Plan\nnext step ', cwd: 'fixture-path', resume: 'fixture-command',
        subagents: [{ id: 'synthetic-child', title: 'Review' }] },
      { agent: 'codex', id: 'synthetic-long', title: '测'.repeat(200) },
      { agent: 'claude', id: 'synthetic-denied', title: 'Denied title' },
      { agent: 'codex', id: 'synthetic-empty', title: '' },
    ]))
  })
  expect(collectSessionTitles(role.signal)).toBeUndefined()
  await waitFor(() => collectSessionTitles(role.signal) !== undefined)
  expect(collectSessionTitles(role.signal)).toEqual([
    { agent: 'codex', app: 'orca', id: 'synthetic-id', title: 'Plan next step' },
    { agent: 'codex', app: 'orca', id: 'synthetic-child', title: 'Review' },
    { agent: 'codex', id: 'synthetic-long', title: '测'.repeat(160) + '…' },
  ])
  expect(calls.map(call => call.args.slice(1))).toEqual([
    ['sessions', 'read'], ['sessions', '--limit', '2147483647', '--json'], ['sessions', 'read'],
  ])
  allowed = false
  elapsed = 5 * 60_000
  await waitFor(() => collectSessionTitles(role.signal) === null)
  expect(calls).toHaveLength(4)
})

test('a permission change during title sampling discards the native titles', async () => {
  let checks = 0
  stubCli(args => args[1] === 'read'
    ? reply(++checks === 1 ? 'Agents found later: read' : 'Agents found later: not read')
    : reply(JSON.stringify([{ agent: 'codex', id: 'synthetic-id', title: 'Synthetic title' }])))
  expect(collectSessionTitles(role.signal)).toBeUndefined()
  await waitFor(() => collectSessionTitles(role.signal) !== undefined)
  expect(collectSessionTitles(role.signal)).toBeNull()
})
