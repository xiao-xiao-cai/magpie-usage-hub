import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const format = readFileSync(new URL('../../ui/dashboard/format.js', import.meta.url), 'utf8')
const dashboard = readFileSync(new URL('../../ui/dashboard/dashboard.js', import.meta.url), 'utf8')
const host = readFileSync(new URL('../../ui/host.js', import.meta.url), 'utf8')
const diagnostics = readFileSync(new URL('../../ui/status.js', import.meta.url), 'utf8')
const options = readFileSync(new URL('../../page/options.js', import.meta.url), 'utf8')
const queryToken = 'e'.repeat(64)
const observedAt = '2026-11-27T10:00:00.000Z'
const range = { from: '2026-11-27T00:00:00.000Z', to: '2026-11-27T02:00:00.000Z', timeZone: 'Asia/Shanghai' }
const totals = { calls: 2, input: 11, output: 12, cacheRead: 4, cacheWrite: 3, reasoning: 2, cost: 0.001, priced: 1, unpriced: 1, cacheUnknownCalls: 1 }
const empty = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, priced: 0, unpriced: 0, cacheUnknownCalls: 0 }
const middle = '2026-11-27T01:00:00.000Z'
const buckets = [{ from: range.from, to: middle, totals }, { from: middle, to: range.to, totals }]
const local = { id: 'local', name: '中心本机', transport: 'local', freshness: 'current', lastSyncedAt: observedAt, hasPublishedData: true,
  coverage: { from: range.from, to: range.to }, totals, buckets, models: [{ model: '', totals }], gap: null }
const windows = { ...local, id: '01ed2b80-c848-48f1-b7a2-5852505416d5', name: 'Windows 合成来源', transport: 'push',
  lastPageAt: observedAt }
const waiting = { ...windows, freshness: 'new', hasPublishedData: false, totals: empty, buckets: [], models: [] }
const row = { sourceId: windows.id, model: '', t: '2026-11-27T08:00:00+08:00', via: 'direct', handedOn: false,
  input: 1, output: 0, cacheRead: 11, cacheWrite: 0, reasoning: 0, cacheUnknown: true, cost: null, status: null, durationMs: 0 }

class Control extends EventTarget {
  id = ''
  hidden = false
  disabled = false
  value = ''
  textContent = ''
  href = ''
  dateTime = ''
  tabIndex = -1
  children: Control[] = []
  attributes = new Map<string, string>()
  classList = { add() {}, remove() {} }
  style = { left: '', top: '', width: '', height: '', minWidth: '', maxWidth: '', maxHeight: '' }
  onFocus?: (control: Control) => void
  get firstElementChild() { return this.children[0] ?? null }
  append(...children: Control[]) { this.children.push(...children) }
  replaceChildren(...children: Control[]) { this.children = children }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  getAttribute(name: string) { return this.attributes.get(name) ?? null }
  removeAttribute(name: string) { this.attributes.delete(name) }
  toggleAttribute(name: string, enabled: boolean) {
    if (enabled) this.setAttribute(name, '')
    else this.removeAttribute(name)
  }
  focus() { this.onFocus?.(this) }
  contains(target: Control) { return target === this || this.children.includes(target) }
  getBoundingClientRect() { return { left: 8, top: 8, bottom: 32, width: 300, height: 24 } }
  getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()] }
  scrollIntoView() {}
}

function documentHarness() {
  const controls = new Map<string, Control>()
  const document = Object.assign(new EventTarget(), { activeElement: undefined as Control | undefined,
    documentElement: { dataset: {}, clientWidth: 390, clientHeight: 900, style: { setProperty() {}, removeProperty() {} } },
    getElementById: control, querySelector: () => ({ content: queryToken }),
    createElement: createControl, createElementNS: createControl })
  function createControl() {
    return Object.assign(new Control(), { onFocus(node: Control) { document.activeElement = node } })
  }
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, Object.assign(createControl(), { id }))
    return controls.get(id)!
  }
  return { control, document }
}

function dashboardHarness(search = '', embedded = false) {
  const { control, document } = documentHarness()
  const requests: { path: string; init: RequestInit; pending: PromiseWithResolvers<Response> }[] = []
  const displayReads: typeof requests = []
  const origin = 'https://fixture.example'
  const location = { href: `${origin}/dashboard/${search}`, pathname: '/dashboard/', search, reloads: 0, reload() { this.reloads++ } }
  const messages: { id: number; method: string; params?: unknown }[] = []
  const window = Object.assign(new EventTarget(), { parent: { postMessage(message: typeof messages[number]) { messages.push(message) } } })
  if (!embedded) Object.defineProperty(window, 'parent', { value: window })
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  let currentTime = Date.parse(observedAt)
  class Clock extends Date {
    constructor(value?: string | number) { super(value ?? currentTime) }
    static now() { return currentTime }
  }
  runInNewContext(`${options}\n;${host}\n;${format}\n;${dashboard}`, { window, document, AbortController, AbortSignal, URL, URLSearchParams, Event, Date: Clock, Intl, location,
    history: { replaceState(_state: unknown, _title: string, search: string) { location.search = search } },
    setTimeout(fn: () => void) { timers.set(++nextTimer, fn); return nextTimer }, clearTimeout(id: number) { timers.delete(id) },
    fetch(path: string, init: RequestInit) {
      const pending = Promise.withResolvers<Response>()
      const queue = path === '../api/usage-display' ? displayReads : requests
      queue.push({ path, init, pending })
      return pending.promise
    },
  })
  return { control, document, requests, displayReads, location, timers, messages,
    bridge(message: object, sender = window.parent, senderOrigin = origin) {
      window.dispatchEvent(Object.assign(new Event('message'), { origin: senderOrigin, source: sender, data: { magpie: 1, ...message } }))
    },
    sourceCards: () => control('summary-rows').children.map(item => item.children[0]),
    setClock(value: string) { currentTime = Date.parse(value) },
    click(id: string) { control(id).dispatchEvent(new Event('click')) },
    press(id: string, key: string) { control(id).dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key })) },
    change(id: string, value: string) { control(id).value = value; control(id).dispatchEvent(new Event('change')) },
    params(index: number) { return Object.fromEntries(new URL(requests[index].path, 'https://fixture.example/dashboard/').searchParams) },
    async reply(index: number, data: unknown, status = 200) { requests[index].pending.resolve(Response.json(data, { status })); await Bun.sleep(0) },
    async replyDisplay(index: number, chineseUnits: boolean | null) {
      displayReads[index].pending.resolve(Response.json({ chineseUnits }))
      await Bun.sleep(0)
    },
  }
}

describe('dashboard page', () => {
  test('reports the history start and keeps native zero cache counts and prices visible', async () => {
    const ui = dashboardHarness()
    const nativeTotals = { ...totals, cacheUnknownCalls: 0 }
    const remoteTotals = { ...nativeTotals, cacheRead: 0, cacheWrite: 0 }
    const remote = { ...windows, coverage: { from: middle, to: range.to }, totals: remoteTotals,
      models: [{ model: '', totals: remoteTotals }, { model: 'remote-only', totals: remoteTotals }] }
    await ui.reply(0, { range, sources: [{ ...local, totals: nativeTotals, models: [{ model: '', totals: nativeTotals }] }, remote] })
    const cacheFields = () => ui.control('model-rows').children.map(model => model.children[5].children[2].children[1].textContent)
    const [centerCard, remoteCard] = ui.sourceCards()
    expect(centerCard.children).toHaveLength(5)
    expect(remoteCard.children[5].textContent).toBe('中心最早记录 11月27日 09:00:00')
    expect(remoteCard.getAttribute('aria-describedby')).toContain(`source-coverage-${windows.id}`)
    expect(cacheFields()).toEqual(['0', '0'])
    expect(ui.control('cache-note').textContent).toBe('缓存写入 3')
    ui.change('source', 'local')
    expect(cacheFields()).toEqual(['0'])
    expect(ui.control('cache-note').textContent).toBe('缓存写入 3')
    ui.change('source', windows.id)
    expect(cacheFields()).toEqual(['0', '0'])
    ui.click('view-details')
    await ui.reply(1, { rows: [
      { ...row, cacheUnknown: false, cacheRead: 0, cost: 0 },
      { ...row, cacheUnknown: false, cacheRead: 11, cost: 0 },
    ], nextPage: null })
    const [zeroCache, reportedCache] = ui.control('detail-rows').children
    expect(zeroCache.children[5].children.map(child => child.textContent)).toEqual(['0 / 0'])
    expect(reportedCache.children[5].children.map(child => child.textContent)).toEqual(['11 / 0'])
    expect(zeroCache.children[7].textContent).toBe('$0.000')
    ui.click('refresh')
    await ui.reply(2, { range, sources: [{ ...remote, coverage: { from: range.from, to: range.to } }] })
    expect(ui.sourceCards()[0].children).toHaveLength(5)
  })

  test('draws the weekly heatmap, switches units and scopes existing data without refetching', async () => {
    const ui = dashboardHarness()
    const localUsage = { ...local, heatmap: [{ slot: 15, tokens: 900, calls: 1 }, { slot: 16, tokens: 100, calls: 10 }] }
    const remoteUsage = { ...windows, heatmap: [{ slot: 15, tokens: 300, calls: 2 }] }
    await ui.reply(0, { range, sources: [localUsage, remoteUsage] })
    const rows = ui.control('heatmap-rows').children
    expect(rows).toHaveLength(7)
    expect(rows.map(row => row.children.length)).toEqual(Array(7).fill(25))
    const monday = rows[0].children.slice(1).map(cell => cell.firstElementChild!)
    expect(ui.control('heatmap-zone').textContent).toBe('Asia/Shanghai')
    expect(ui.control('heatmap-body').hidden).toBe(false)
    expect(ui.control('heatmap-point').textContent).toBe('峰值：周一 15:00 · 1,200 Token')
    expect(monday[15].tabIndex).toBe(0)
    expect(monday[15].getAttribute('data-level')).toBe('4')
    expect(monday[16].getAttribute('data-level')).toBe('1')
    expect(monday[0].getAttribute('data-level')).toBe('0')
    ui.click('heatmap-calls')
    expect(ui.control('heatmap-calls').getAttribute('aria-pressed')).toBe('true')
    expect(ui.control('heatmap-point').textContent).toBe('峰值：周一 16:00 · 10 次')
    expect(monday[15].tabIndex).toBe(-1)
    expect(monday[16].tabIndex).toBe(0)
    monday[16].dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'ArrowLeft' }))
    expect(ui.document.activeElement).toBe(monday[15])
    monday[15].dispatchEvent(new Event('focus'))
    expect(ui.control('heatmap-point').textContent).toBe('周一 15:00 · 3 次')
    ui.change('source', windows.id)
    expect(monday[15].getAttribute('aria-label')).toBe('周一 15:00 · 2 次')
    expect(monday[16].getAttribute('data-level')).toBe('0')
    ui.click('metric-cost')
    expect(ui.control('heatmap-calls').getAttribute('aria-pressed')).toBe('true')
    expect(ui.requests).toHaveLength(1)
    ui.change('via', 'conversation')
    await ui.reply(1, { range, sources: [{ ...remoteUsage, heatmap: [] }] })
    expect(ui.control('heatmap-body').hidden).toBe(true)
    expect(ui.control('heatmap-empty').textContent).toBe('此时段暂无用量。')
  })

  test('defaults invalid chart selections to bars and keeps the inspected bucket when switching shapes', async () => {
    const ui = dashboardHarness('?chart=invalid&bucket=hour')
    expect(ui.control('chart-bars').getAttribute('aria-pressed')).toBe('true')
    expect(new URLSearchParams(ui.location.search).has('chart')).toBe(false)
    await ui.reply(0, { range, sources: [local] })
    expect(ui.control('trend-svg').getAttribute('hidden')).toBe('')
    const first = ui.control('trend-bars').children[0].children[0]
    expect(first.children.map(segment => Number.parseFloat(segment.style.height)).reduce((sum, height) => sum + height, 0)).toBeCloseTo(100)
    ui.press('plot', 'Home')
    const inspected = ui.control('plot').getAttribute('aria-valuetext')
    ui.click('chart-line')
    expect(ui.control('trend-svg').getAttribute('hidden')).toBeNull()
    expect(ui.control('trend-area').getAttribute('d')).toMatch(/^M.+Z$/u)
    expect(ui.control('plot').getAttribute('aria-valuetext')).toBe(inspected)
    expect(ui.requests).toHaveLength(1)
    ui.click('chart-bars')
    expect(ui.control('trend-svg').getAttribute('hidden')).toBe('')
    ui.click('chart-line')
    ui.press('plot', 'Enter')
    expect(ui.params(1)).toEqual({ via: 'through', from: range.from, to: middle })
    expect(new URLSearchParams(ui.location.search).get('chart')).toBe('line')
  })

  test('keeps dense and single buckets reachable and distinguishes zero use from missing prices', async () => {
    const ui = dashboardHarness('?chart=line&metric=cost&bucket=hour')
    const dense = Array.from({ length: 96 }, (_, index) => ({
      from: new Date(Date.parse(range.from) + index * 3_600_000).toISOString(),
      to: new Date(Date.parse(range.from) + (index + 1) * 3_600_000).toISOString(), totals: empty,
    }))
    await ui.reply(0, { range: { ...range, to: dense.at(-1)!.to }, sources: [{ ...local, buckets: dense, totals: empty }] })
    expect(ui.control('chart-line').getAttribute('aria-pressed')).toBe('true')
    expect(ui.control('trend-empty').hidden).toBe(true)
    ui.click('chart-bars')
    expect(ui.control('trend-bars').children).toHaveLength(96)
    expect(ui.control('chart-peak').textContent).toBe('峰值 $0.000')
    ui.press('plot', 'Home')
    expect(ui.control('plot').getAttribute('aria-valuenow')).toBe('1')
    ui.press('plot', 'End')
    expect(ui.control('plot').getAttribute('aria-valuenow')).toBe('96')
    ui.click('refresh')
    const unpriced = { ...empty, calls: 2, unpriced: 2 }
    await ui.reply(1, { range, sources: [{ ...local, buckets: [{ ...range, totals: unpriced }], totals: unpriced,
      models: [{ model: '', totals: unpriced }] }] })
    expect(ui.control('plot').getAttribute('aria-valuemax')).toBe('1')
    expect(ui.control('chart-peak').textContent).toBe('暂无已计价费用')
    expect(ui.control('point-value').textContent).toContain('缺价 2 条')
    expect(ui.control('billed').textContent).toBe('—')
    expect(ui.sourceCards()[0].children[1].textContent).toBe('—')
    expect(ui.control('model-rows').children[0].children[3].textContent).toBe('—')
    ui.click('chart-line')
    expect(ui.control('chart-peak').textContent).toBe('暂无已计价费用')
    expect(ui.control('point-guide').style.left).toBe('50%')
    expect(ui.control('trend-line').getAttribute('d')).toMatch(/^M500/u)
    ui.click('refresh')
    const mixed = { ...unpriced, priced: 1 }
    await ui.reply(2, { range, sources: [{ ...local, buckets: [{ ...range, totals: mixed }], totals: mixed,
      models: [{ model: '', totals: mixed }] }] })
    expect(ui.control('point-value').textContent).toContain('$0.000 已计价 · 缺价 2 条')
    expect(ui.control('chart-peak').textContent).toBe('峰值 $0.000')
    expect(ui.control('billed').textContent).toBe('$0.000')
    expect(ui.sourceCards()[0].children[1].textContent).toBe('$0.000')
    expect(ui.control('model-rows').children[0].children[3].textContent).toBe('$0.000+')
    expect(ui.requests).toHaveLength(3)
  })

  test('opens the shared picker, navigates options and restores focus on selection and Escape', async () => {
    const ui = dashboardHarness()
    ui.press('via', 'ArrowDown')
    const picker = ui.control('filter-options')
    expect(picker.hidden).toBe(false)
    expect(ui.document.activeElement).toBe(picker)
    expect(picker.getAttribute('aria-activedescendant')).toBe('filter-option-0')
    ui.press('filter-options', 'End')
    expect(picker.getAttribute('aria-activedescendant')).toBe('filter-option-2')
    ui.press('filter-options', 'ArrowUp')
    ui.press('filter-options', ' ')
    expect(ui.control('via-value').textContent).toBe('会话')
    expect(ui.document.activeElement).toBe(ui.control('via'))
    expect(ui.params(1).via).toBe('conversation')
    ui.click('via')
    ui.press('filter-options', 'Home')
    ui.press('filter-options', 'Escape')
    expect(ui.control('via').getAttribute('aria-expanded')).toBe('false')
    expect(ui.document.activeElement).toBe(ui.control('via'))
    expect(ui.requests).toHaveLength(2)
  })

  test('loads one gateway summary, aggregates exact amounts and exposes accessible trend points', async () => {
    const ui = dashboardHarness()
    expect(ui.params(0)).toEqual({ via: 'through', period: '7d', bucket: 'day' })
    expect(ui.requests[0].init).toMatchObject({ headers: { 'X-Magpie-Usage-Query': queryToken }, credentials: 'omit', redirect: 'error' })
    await ui.reply(0, { range, sources: [windows, local] })
    expect(ui.requests).toHaveLength(1)
    expect(ui.control('results').hidden).toBe(false)
    expect(ui.control('kpi-tokens').textContent).toBe('46')
    expect(ui.control('token-note').textContent).toBe('输入 22 · 输出 24')
    expect(ui.control('kpi-cache').textContent).toBe('8')
    expect(ui.control('cache-note').textContent).toContain('2 条缓存未知')
    expect(ui.control('kpi-reasoning').textContent).toBe('4')
    expect(ui.control('kpi-calls').textContent).toBe('4')
    expect(ui.control('billed').textContent).toBe('$0.002')
    expect(ui.control('unpriced').textContent).toBe('缺价 2 条')
    expect(ui.control('model-rows').children).toHaveLength(1)
    const [center, remote] = ui.sourceCards()
    expect(center.children[0].textContent).toBe(local.name)
    expect(center.children[1].textContent).toBe('23 Token')
    expect(remote.children[2].textContent).toBe('2 次 · $0.001 已计价 · 缺价 1 条')
    expect(remote.children[4].children[1].textContent).toBe('50%')
    const sparkline = remote.children[3].children[0].children[0]
    expect(sparkline.attributes.get('d')).toMatch(/^M/u)
    ui.click('metric-cost')
    expect(ui.control('plot').attributes.get('aria-valuetext')).toContain('$0.002 已计价 · 缺价 2 条')
    expect(ui.sourceCards()[1].children[1].textContent).toBe('$0.001')
    expect(ui.sourceCards()[1].children[2].textContent).toBe('23 Token · 2 次 · 缺价 1 条')
    ui.control('plot').dispatchEvent(Object.assign(new Event('keydown'), { key: 'Home' }))
    expect(ui.control('plot').attributes.get('aria-valuenow')).toBe('1')
    ui.control('plot').dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowRight' }))
    expect(ui.control('plot').attributes.get('aria-valuenow')).toBe('2')
    expect(ui.requests).toHaveLength(1)
  })

  test('shows all registered sources with consumption values and exposes exact compact indicators to the keyboard', async () => {
    const ui = dashboardHarness()
    const active = { ...local, totals: { ...totals, input: 1200, output: 34 } }
    const archived = { ...local, id: '3f0ba490-10ed-4286-8e7a-4b8133ac7544', name: '离线来源', transport: 'push', freshness: 'offline' }
    const paused = { ...windows, id: '82a264b4-a051-4dde-9fdf-1ffe9f022ebc', name: '另一设备', freshness: 'paused' }
    await ui.reply(0, { range, sources: [archived, waiting, active, paused] })
    const cards = ui.sourceCards()
    expect(cards).toHaveLength(4)
    expect(cards[0].children[0].textContent).toBe(local.name)
    expect(cards[0].children[4].children[1].textContent).toBe('96%')
    expect(cards.find(item => item.children[0].textContent === waiting.name)?.children[1].textContent).toBe('—')
    const indicator = ui.control('kpi-tokens')
    expect(indicator).toMatchObject({ textContent: '1.3K', tabIndex: 0 })
    expect(indicator.attributes.get('role')).toBe('group')
    expect(indicator.attributes.get('aria-label')).toBe('Token 1,280')
    expect(indicator.attributes.get('data-exact')).toBe('Token 1,280')
    indicator.getBoundingClientRect = () => ({ left: 8, top: 870, bottom: 894, width: 60, height: 24 })
    const focus = new Event('focusin')
    Object.defineProperty(focus, 'target', { value: { closest: () => indicator } })
    ui.document.dispatchEvent(focus)
    expect(ui.control('exact-tooltip')).toMatchObject({ hidden: false, textContent: 'Token 1,280',
      style: { maxHeight: '', top: '842px' } })
    cards[0].dispatchEvent(new Event('click'))
    expect(ui.control('source').value).toBe('local')
    expect(ui.control('kpi-tokens').attributes.get('data-exact')).toBe('Token 1,234')
    expect(ui.sourceCards()[0].attributes.get('aria-pressed')).toBe('true')
    expect(ui.sourceCards()[0].children[4].children[1].textContent).toBe('96%')
    ui.sourceCards()[0].dispatchEvent(new Event('click'))
    expect(ui.control('source').value).toBe('')
    expect(ui.sourceCards()[0].attributes.get('aria-pressed')).toBe('false')
  })

  test('keeps the complete registration list when a source is selected and restores the scoped configuration return', async () => {
    const ui = dashboardHarness('?period=30d&via=conversation&layout=cards&secret=ignored')
    expect(ui.params(0)).toEqual({ period: '30d', via: 'conversation', bucket: 'day' })
    await ui.reply(0, { range, sources: [local, waiting] })
    ui.sourceCards()[0].dispatchEvent(new Event('click'))
    expect(ui.control('source').value).toBe('local')
    expect(ui.control('kpi-tokens').textContent).toBe('23')
    expect(ui.control('summary-rows').children).toHaveLength(2)
    ui.click('metric-calls')
    ui.click('chart-line')
    ui.control('model-rows').children[0].children[0].dispatchEvent(new Event('click'))
    const settings = new URL(ui.control('settings').href, 'https://fixture.example/dashboard/')
    const register = new URL(ui.control('register').href, settings)
    expect(settings).toMatchObject({ pathname: '/configuration/', hash: '#view=sources' })
    expect(register).toMatchObject({ pathname: settings.pathname, hash: '#view=sources&add=' })
    const back = settings.searchParams.get('back')!
    expect(register.searchParams.get('back')).toBe(back)
    expect(Object.fromEntries(new URLSearchParams(back))).toEqual({ view: 'details', period: '30d', via: 'conversation',
      sourceId: 'local', model: '', metric: 'calls', chart: 'line' })
    expect(back).not.toContain('secret')
    expect(back).not.toContain(queryToken)
    const restored = dashboardHarness(back)
    await restored.reply(0, { range, sources: [local, waiting] })
    expect(restored.control('rows-section').hidden).toBe(false)
    expect(restored.control('model').value).toBe('model:')
    expect(restored.params(1)).toEqual({ from: range.from, to: range.to, sourceId: 'local', via: 'conversation', model: '' })
    restored.click('view-overview')
    expect(restored.control('source').value).toBe('local')
    expect(restored.control('summary-rows').children).toHaveLength(2)
    expect(restored.control('metric-calls').attributes.get('aria-pressed')).toBe('true')
    expect(restored.control('chart-line').attributes.get('aria-pressed')).toBe('true')
    restored.click('view-details')
    expect(restored.params(2)).toEqual(restored.params(1))
  })

  test('separates preparation, an empty published interval, and registration', async () => {
    const ui = dashboardHarness()
    expect(ui.control('loading').hidden).toBe(false)
    expect(ui.control('results').hidden).toBe(true)
    await ui.reply(0, { range, sources: [{ ...local, hasPublishedData: false, totals: empty, buckets: [], models: [] }] })
    expect(ui.control('usage-empty-title').textContent).toBe('尚无用量')
    expect(ui.control('usage-empty-hint').textContent).toBe('在「来源分布」添加设备。')
    expect(ui.control('kpi-tokens').textContent).toBe('—')
    expect(ui.control('billed').textContent).toBe('—')
    ui.click('refresh')
    await ui.reply(1, { range, sources: [{ ...local, totals: empty, models: [], buckets: [{ ...range, totals: empty }] }, waiting] })
    expect(ui.control('usage-empty-title').textContent).toBe('此时段暂无用量')
    expect(ui.control('kpi-tokens').textContent).toBe('0')
    expect(ui.control('billed').textContent).toBe('$0.000')
    expect(ui.control('summary-rows').children).toHaveLength(2)
    expect(ui.sourceCards()[0].children[4].children[1].textContent).toBe('—')
    ui.click('metric-cost')
    expect(ui.sourceCards()[0].children[1].textContent).toBe('$0.000')
    expect(ui.sourceCards()[0].children[4].children[1].textContent).toBe('—')
    ui.click('view-details')
    await ui.reply(2, { rows: [], nextPage: null })
    expect(ui.control('rows-notice').textContent).toBe('此时段暂无用量')
  })

  test('matches the model estimate and its unpriced count to filtered details', async () => {
    const ui = dashboardHarness('?via=conversation')
    const priced = { ...empty, calls: 1, input: 80, output: 10, cost: 0.25, priced: 1 }
    const nonpriced = { ...empty, calls: 2, input: 40, cacheRead: 11, unpriced: 1 }
    const other = { ...empty, calls: 2, input: 5, cost: 0.5, priced: 1, unpriced: 1 }
    await ui.reply(0, { range, sources: [
      { ...local, totals: { ...priced, calls: 3, input: 85, cost: 0.75, priced: 2, unpriced: 1 }, models: [{ model: 'target', totals: priced }, { model: 'other', totals: other }] },
      { ...windows, totals: nonpriced, models: [{ model: 'target', totals: nonpriced }] },
    ] })
    expect(ui.control('billed').textContent).toBe('$0.750')
    expect(ui.control('unpriced').textContent).toBe('缺价 2 条')
    const [first] = ui.control('model-rows').children
    expect(first.children[0].textContent).toBe('target')
    expect(first.children[1].children[0].style.width).toBe('100%')
    expect(first.children[2].textContent).toBe('130')
    expect(first.children[3].textContent).toBe('$0.250+')
    expect(first.children[3].getAttribute('aria-label')).toBe('$0.250 已计价 · 缺价 1 条')
    first.children[4].dispatchEvent(new Event('click'))
    expect(first.children[5].hidden).toBe(false)
    expect(first.children[5].children[0].children[1].textContent).toBe('120 / 10')
    ui.click('metric-cost')
    const [target, otherModel] = ui.control('model-rows').children
    expect(target.children[0].textContent).toBe('target')
    expect(otherModel.children[0].textContent).toBe('other')
    expect(otherModel.children[3].textContent).toBe('$0.500+')
    expect(target.children[5].hidden).toBe(false)
    target.children[0].dispatchEvent(new Event('click'))
    expect(ui.control('model').value).toBe('model:target')
    expect(ui.params(1)).toEqual({ from: range.from, to: range.to, via: 'conversation', model: 'target' })
    expect(ui.control('billed').textContent).toBe('$0.250')
    expect(ui.control('unpriced').textContent).toBe('缺价 1 条')
    await ui.reply(1, { rows: [
      { ...row, model: 'target', sourceId: 'local', via: 'direct', input: 80, output: 10, cacheRead: 0, cost: 0.25 },
      { ...row, model: 'target', cost: 0 },
      { ...row, model: 'target', input: 40, cacheRead: 0 },
    ], nextPage: null })
    expect(ui.control('detail-rows').children.map(detail => detail.children[7].textContent)).toEqual(['$0.250', '$0.000', '—'])
    ui.click('view-overview')
    expect(ui.control('billed').textContent).toBe('$0.750')
    ui.click('view-details')
    expect(ui.control('billed').textContent).toBe('$0.250')
    expect(ui.requests).toHaveLength(2)
    ui.change('model', '')
    expect(ui.control('billed').textContent).toBe('$0.750')
    expect(ui.params(2)).not.toHaveProperty('model')
  })

  test('limits the Token-ranked model card to six until expanded and keeps every model available for drilldown', async () => {
    const ui = dashboardHarness('?sourceId=local&metric=calls')
    const models = [0, 1, 100, 200, 300, 400, 500, 600].map(input => ({
      model: `model-${input}`, totals: { ...empty, input, calls: 2, priced: input === 0 ? 0 : 1, unpriced: input === 0 ? 2 : 1 },
    }))
    await ui.reply(0, { range, sources: [{ ...local, models }, { ...windows, models: [{ ...models[0], totals: { ...empty, input: 1000 } }] }] })
    const list = ui.control('model-rows')
    const more = ui.control('models-more')
    expect(list.children.map(model => model.children[0].textContent)).toEqual(['model-600', 'model-500', 'model-400', 'model-300', 'model-200', 'model-100'])
    expect(list.children[2].children[1].children[0].style.width).toBe(`${100 * 400 / 600}%`)
    expect(more.textContent).toBe('还有 2 个')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    more.focus()
    ui.click('models-more')
    const [, zero] = list.children.slice(6)
    expect(list.children).toHaveLength(8)
    expect(ui.document.activeElement).toBe(list.children[6].firstElementChild)
    expect(list.children[6].children[1].children[0].style.width).toBe('1.5%')
    expect(list.children[6].children[3].textContent).toBe('$0.000+')
    expect(zero.children[1].children[0].style.width).toBe('0%')
    expect(zero.children[3].textContent).toBe('—')
    expect(zero.children[3].getAttribute('aria-label')).toBe('暂无已计价费用 · 缺价 2 条')
    expect(more.getAttribute('aria-expanded')).toBe('true')
    more.focus()
    ui.click('models-more')
    expect(list.children).toHaveLength(6)
    expect(ui.document.activeElement).toBe(more)
    ui.click('view-details')
    ui.click('model')
    expect(ui.control('filter-options').children).toHaveLength(9)
    ui.press('filter-options', 'Escape')
    ui.click('view-overview')
    ui.click('models-more')
    list.children[7].children[0].dispatchEvent(new Event('click'))
    expect(ui.params(2)).toMatchObject({ from: range.from, to: range.to, sourceId: 'local', model: 'model-0' })
  })

  test('drills down to the unlabelled model and pins paging to the same source, scope and instant range', async () => {
    const ui = dashboardHarness()
    await ui.reply(0, { range, sources: [local, windows] })
    ui.change('source', windows.id)
    ui.control('model-rows').children[0].children[0].dispatchEvent(new Event('click'))
    expect(ui.requests[1].path.startsWith('../api/usage/rows?')).toBe(true)
    expect(ui.control('rows-section').hidden).toBe(false)
    const filters = { from: range.from, to: range.to, sourceId: windows.id, via: 'through', model: '' }
    expect(ui.params(1)).toEqual(filters)
    await ui.reply(1, { rows: [row], nextPage: 'fixture-next-page' })
    const detail = ui.control('detail-rows').children[0]
    expect(detail.children[0].children[0]).toMatchObject({ dateTime: row.t, textContent: '08:00:00', title: '2026/11/27 08:00:00' })
    expect(detail.children[1].textContent).toBe(windows.name)
    expect(detail.children[3].textContent).toBe('本机会话')
    expect(detail.children[5].children[0].textContent).toBe('缓存计数未知')
    expect(detail.children[5].textContent).toBe('— / —')
    expect(detail.children[7]).toMatchObject({ textContent: '—', title: '缺价' })
    expect(detail.children[9].textContent).toBe('—')
    ui.click('next-rows')
    expect(ui.params(2)).toEqual({ ...filters, page: 'fixture-next-page' })
    await ui.reply(2, { error: { code: 'invalid_page' } }, 400)
    expect(ui.params(3)).toEqual(filters)
    await ui.reply(3, { rows: [row], nextPage: 'new-page' })
    ui.click('next-rows')
    await ui.reply(4, { rows: [row], nextPage: null })
    expect(ui.control('current-page').textContent).toBe('第 2 页')
    ui.click('previous-rows')
    expect(ui.params(5)).toEqual(filters)
    ui.change('source', 'local')
    expect(ui.requests[5].init.signal?.aborted).toBe(true)
    await ui.reply(6, { rows: [{ ...row, sourceId: local.id, via: 'through', handedOn: true, cost: 0.125 }], nextPage: null })
    await ui.reply(5, { rows: [row], nextPage: null })
    const native = ui.control('detail-rows').children[0]
    expect(native.children[3].children[0].textContent).toBe('中间尝试')
    expect(native.children[7].textContent).toBe('$0.125')
  })

  test('pins a grain change to the visible range, falls back to days and preserves bucket drilldown', async () => {
    const ui = dashboardHarness('?period=30d&via=conversation&sourceId=local')
    const summary = { range: { ...range, timeZone: 'America/Los_Angeles' }, sources: [local, windows] }
    await ui.reply(0, summary)
    expect(ui.control('range-label').textContent).toBe('11月26日 16:00 – 18:00')
    expect(ui.control('read-at')).toMatchObject({ dateTime: observedAt, textContent: '02:00:00', title: '2026/11/27 02:00:00' })
    expect(ui.control('x-axis').children[0].textContent).toBe('11月26日')
    const pinned = { from: range.from, to: range.to, via: 'conversation' }
    ui.change('bucket', 'hour')
    expect(ui.params(1)).toEqual({ ...pinned, bucket: 'hour' })
    await ui.reply(1, { error: { code: 'bucket_range_too_large' } }, 400)
    expect(ui.params(2)).toEqual({ ...pinned, bucket: 'day' })
    await ui.reply(2, summary)
    expect(ui.control('grain').textContent).toContain('按日')
    ui.control('plot').dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Home' }))
    const pointTime = '11月26日 16:00 – 17:00'
    expect(ui.control('point-time').textContent).toBe(pointTime)
    expect(ui.control('plot').attributes.get('aria-valuetext')).toStartWith(pointTime)
    ui.control('plot').dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter' }))
    const detail = { ...pinned, to: middle, sourceId: 'local' }
    expect(ui.params(3)).toEqual(detail)
    expect(ui.control('detail-range').hidden).toBe(false)
    expect(ui.control('detail-range').textContent).toBe(pointTime)
    await ui.reply(3, { rows: [row], nextPage: 'pending' })
    expect(ui.control('detail-rows').children[0].children[0].children[0]).toMatchObject({
      dateTime: row.t, textContent: '11月26日 16:00:00', title: '2026/11/26 16:00:00',
    })
    ui.click('next-rows')
    expect(ui.params(4)).toEqual({ ...detail, page: 'pending' })
    const back = new URL(ui.control('settings').href, 'https://fixture.example/dashboard/').searchParams.get('back')!
    const restored = dashboardHarness(back)
    await restored.reply(0, { range, sources: [local, windows] })
    expect(restored.params(1)).toEqual(detail)
    ui.click('back-overview')
    expect(ui.requests[4].init.signal?.aborted).toBe(true)
    expect(ui.control('overview').hidden).toBe(false)
    expect(ui.control('bucket').value).toBe('hour')
    expect(new URLSearchParams(ui.location.search).has('detailFrom')).toBe(false)
  })

  test('keeps precise custom links and uses the full summary when the trend range exceeds its limit', async () => {
    const custom = { from: '2024-01-01T08:00:00+08:00', to: '2026-11-27T02:00:23.000Z', timeZone: range.timeZone }
    const ui = dashboardHarness(`?${new URLSearchParams({ period: 'custom', from: custom.from, to: custom.to })}`)
    expect(ui.params(0)).toEqual({ from: custom.from, to: custom.to, bucket: 'day', via: 'through' })
    await ui.reply(0, { error: { code: 'bucket_range_too_large' } }, 400)
    expect(ui.params(1)).not.toHaveProperty('bucket')
    await ui.reply(1, { range: custom, sources: [{ ...local, buckets: [] }] })
    expect(ui.control('range-label').textContent).toBe('2024年1月1日 08:00 – 11月27日 10:00:23')
    expect(ui.control('trend-empty-title').textContent).toContain('上限')
    expect(ui.control('kpi-tokens').textContent).toBe('23')
    ui.click('period-custom')
    ui.press('range-to-time', 'Enter')
    expect(Date.parse(ui.params(2).from)).toBe(Date.parse(custom.from))
    expect(ui.params(2).to).toBe(custom.to)
  })

  test('uses the dashboard zone for date selections, validates skipped clock times and accepts recent hours', async () => {
    const ui = dashboardHarness()
    ui.setClock('2026-03-09T03:30:00.000Z')
    await ui.reply(0, { range: { ...range, timeZone: 'America/New_York' }, sources: [] })
    ui.click('period-custom')
    const day = (date: string) => ui.control('range-days').children.find(button => button.getAttribute('data-day') === String(Date.parse(date)))!
    const selectDay = (date: string) => day(date).dispatchEvent(new Event('click'))
    expect(day('2026-03-08').getAttribute('aria-current')).toBe('date')
    expect(day('2026-03-09').disabled).toBe(true)
    ui.control('range-from-time').value = '02:30'
    selectDay('2026-03-08')
    expect(ui.control('range-hint').textContent).toBe('再选最后一天')
    selectDay('2026-03-08')
    expect(ui.control('range-from-time').getAttribute('aria-invalid')).toBe('true')
    expect(ui.requests).toHaveLength(1)
    ui.control('range-from-time').value = '01:30'
    ui.press('range-from-time', 'Enter')
    expect(ui.params(1)).toEqual({ from: '2026-03-08T06:30:00.000Z', to: '2026-03-09T04:00:00.000Z', bucket: 'hour', via: 'through' })
    expect(ui.document.activeElement).toBe(ui.control('period-custom'))
    ui.click('period-custom')
    ui.click('range-this-month')
    expect(ui.params(2)).toEqual({ from: '2026-03-01T05:00:00.000Z', to: '2026-03-09T04:00:00.000Z', bucket: 'day', via: 'through' })
    ui.click('period-custom')
    ui.control('recent-hours').value = '721'
    ui.press('recent-hours', 'Enter')
    expect(ui.control('recent-hours').getAttribute('aria-invalid')).toBe('true')
    expect(ui.requests).toHaveLength(3)
    ui.control('recent-hours').value = '6'
    ui.press('recent-hours', 'Enter')
    expect(ui.params(3)).toEqual({ from: '2026-03-08T21:30:00.000Z', to: '2026-03-09T03:30:00.000Z', bucket: 'hour', via: 'through' })
    expect(ui.control('custom-period-label').textContent).toBe('近 6 小时')
  })

  test('keeps only the latest summary and rejects late rows from a changed scope', async () => {
    const ui = dashboardHarness()
    ui.click('period-30d')
    ui.click('period-today')
    expect(ui.requests[0].init.signal?.aborted).toBe(true)
    ui.requests[0].pending.reject(new Error('synthetic late failure'))
    await Bun.sleep(0)
    expect(ui.control('results').attributes.get('aria-busy')).toBe('true')
    expect(ui.params(2)).toEqual({ via: 'through', period: 'today', bucket: 'hour' })
    await ui.reply(2, { range, sources: [{ ...local, name: '今日结果' }] })
    await ui.reply(1, { range, sources: [{ ...local, name: '迟到结果' }] })
    expect(ui.sourceCards()[0].children[0].textContent).toBe('今日结果')
    expect(ui.control('results').attributes.get('aria-busy')).toBe('false')
    expect(ui.control('x-axis').children.map(label => label.textContent)).toEqual(['08', '09'])
    ui.click('view-details')
    expect(ui.params(3)).toEqual({ from: range.from, to: range.to, via: 'through' })
    ui.change('via', 'all')
    expect(ui.params(4)).not.toHaveProperty('via')
    expect(ui.requests[3].init.signal?.aborted).toBe(true)
    await ui.reply(3, { rows: [row], nextPage: null })
    expect(ui.control('detail-rows').children).toHaveLength(0)
    await ui.reply(4, {}, 503)
    expect(ui.control('results').hidden).toBe(true)
    expect(ui.control('billing').hidden).toBe(true)
    expect(ui.control('retry').hidden).toBe(false)
    ui.click('retry')
    const newRange = { ...range, to: '2026-11-27T02:30:00.000Z' }
    await ui.reply(5, { range: newRange, sources: [local] })
    expect(ui.params(6)).toEqual({ from: newRange.from, to: newRange.to })
    await ui.reply(6, { rows: [{ ...row, sourceId: local.id }], nextPage: 'next' })
    ui.click('next-rows')
    ui.click('view-overview')
    ui.click('view-details')
    await ui.reply(7, { rows: [], nextPage: null })
    expect(ui.control('rows-notice').textContent).toBe('')
    expect(ui.control('detail-rows').children).toHaveLength(1)
    expect(ui.control('current-page').textContent).toBe('第 1 页')
  })

  test('retains the successful read time separately from yesterday’s interval on refresh failure', async () => {
    const yesterday = { ...range, from: '2026-11-26T00:00:00.000Z', to: '2026-11-26T02:00:00.000Z' }
    const ui = dashboardHarness(`?${new URLSearchParams({ period: 'custom', from: yesterday.from, to: yesterday.to })}`)
    await ui.reply(0, { range: yesterday, sources: [{ ...local, buckets: [] }] })
    expect(ui.control('read-at').dateTime).toBe(observedAt)
    const originalRange = ui.control('range-label').textContent
    expect(originalRange).toBe('11月26日 08:00 – 10:00')
    expect(ui.control('read-at').textContent).toBe('18:00:00')
    const later = '2026-11-27T11:00:00.000Z'
    ui.setClock(later)
    ui.click('refresh')
    await ui.reply(1, {}, 503)
    expect(ui.control('results').hidden).toBe(false)
    expect(ui.control('notice').textContent).toContain('上次成功读取')
    expect(ui.control('kpi-tokens').textContent).toBe('23')
    expect(ui.control('range-label').textContent).toBe(originalRange)
    expect(ui.control('read-at').dateTime).toBe(observedAt)
    ui.click('retry')
    await ui.reply(2, { range: yesterday, sources: [{ ...local, buckets: [] }] })
    expect(ui.control('notice').textContent).toBe('')
    expect(ui.control('read-at').dateTime).toBe(later)
    expect(ui.control('range-label').textContent).toBe(originalRange)
  })

  test('reads host units and total currency independently while keeping source, trend selection and cursor page', async () => {
    const ui = dashboardHarness('?sourceId=local', true)
    const values = { ...totals, input: 123_456, output: 0, calls: 1000, cost: 0.00012, unpriced: 1 }
    const source = { ...local, totals: values, models: [{ model: '', totals: values }], buckets: buckets.map(bucket => ({ ...bucket, totals: values })) }
    const visible = { event: 'visibility', data: { visible: true } }
    ui.bridge(visible, { postMessage() {} })
    ui.bridge(visible, undefined, 'https://other.example')
    expect(ui.messages.map(item => item.method)).toEqual(['hello'])
    await ui.reply(0, { range, sources: [source] })
    expect(ui.control('kpi-tokens').textContent).toBe('123K')
    expect(ui.control('kpi-calls').textContent).toBe('1000')
    expect(ui.control('billed').textContent).toBe('$0.00012')
    ui.control('plot').dispatchEvent(Object.assign(new Event('keydown'), { key: 'Home' }))
    ui.control('model-rows').children[0].children[4].dispatchEvent(new Event('click'))
    ui.click('bucket-details')
    const sample = { ...row, sourceId: 'local', input: 123_456, cost: 0.00012, durationMs: 1500 }
    await ui.reply(1, { rows: [sample], nextPage: 'cursor' })
    ui.click('next-rows')
    await ui.reply(2, { rows: [sample], nextPage: null })
    expect(ui.params(2)).toMatchObject({ from: range.from, to: middle, sourceId: 'local', page: 'cursor' })
    expect(ui.control('detail-rows').children[0].children[4].children[0].attributes.get('data-exact')).toBe('输入 / 输出 123,456 / 0')

    ui.bridge({ id: ui.messages[0].id, result: { dark: false, lang: 'zh', visible: true } })
    await Bun.sleep(0)
    expect(ui.messages[1]).toMatchObject({ method: 'read', params: { name: 'usage:day' } })
    expect(ui.displayReads[0].init.headers).toEqual({ 'X-Magpie-Usage-Query': queryToken })
    await ui.replyDisplay(0, true)
    ui.bridge({ id: ui.messages[1].id, result: { currency: 'cny', rate: 0 } })
    await Bun.sleep(0)
    expect(ui.control('kpi-tokens').textContent).toBe('12.3 万')
    expect(ui.control('detail-rows').children[0].children[7].textContent).toBe('$0.00012')
    ui.bridge(visible)
    ui.bridge(visible)
    await ui.replyDisplay(2, true)
    await ui.replyDisplay(1, false)
    ui.bridge({ id: ui.messages[3].id, result: { currency: 'cny', rate: 7 } })
    ui.bridge({ id: ui.messages[2].id, result: { currency: 'usd', rate: 7 } })
    await Bun.sleep(0)
    expect(ui.control('kpi-tokens').textContent).toBe('12.3 万')
    expect(ui.control('billed').textContent).toBe('¥0.00084')
    expect(ui.control('detail-rows').children[0].children[4].children[0].textContent).toBe('12.3 万 / 0')
    expect(ui.control('detail-rows').children[0].children[7].textContent).toBe('¥0.00084')
    expect(ui.control('detail-rows').children[0].children[9]).toMatchObject({ textContent: '1.5 秒', title: '1,500 毫秒' })
    expect(ui.control('current-page').textContent).toBe('第 2 页')
    expect(ui.control('plot').attributes.get('aria-valuenow')).toBe('1')
    expect(ui.control('model-rows').children[0].children[5].hidden).toBe(false)
    expect(ui.control('source').value).toBe('local')
    expect(ui.requests).toHaveLength(3)
    ui.click('metric-cost')
    expect(ui.control('y-axis').children[0].textContent).toBe('¥0.00')
    ui.bridge(visible)
    await ui.replyDisplay(3, null)
    ui.bridge({ id: ui.messages[4].id, result: { currency: 'usd', rate: 7 } })
    await Bun.sleep(0)
    expect(ui.control('kpi-tokens').textContent).toBe('12.3 万')
    expect(ui.control('billed').textContent).toBe('$0.00012')
    expect(ui.control('detail-rows').children[0].children[7].textContent).toBe('$0.00012')
    ui.bridge(visible)
    await ui.replyDisplay(4, false)
    ui.bridge({ id: ui.messages[5].id, result: { currency: 'cny', rate: 7 } })
    await Bun.sleep(0)
    expect(ui.control('kpi-tokens').textContent).toBe('123K')
    expect(ui.control('billed').textContent).toBe('¥0.00084')
  })

  test('applies native Chinese count thresholds and keeps the native yuan symbol at large amounts', async () => {
    const ui = dashboardHarness('?view=details', true)
    ui.bridge({ id: ui.messages[0].id, result: { dark: false, lang: 'zh-TW', visible: true } })
    await Bun.sleep(0)
    await ui.replyDisplay(0, true)
    ui.bridge({ id: ui.messages[1].id, result: { currency: 'cny', rate: 2 } })
    await Bun.sleep(0)
    const values = { ...totals, input: 123_456_789, output: 0, cost: 55_000_500, unpriced: 1 }
    await ui.reply(0, { range, sources: [{ ...local, totals: values, models: [{ model: 'fixture', totals: values }], buckets: [{ ...buckets[0], totals: values }] }] })
    const sizes = [9999, 10_000, 100_000_000, 0]
    const prices = [4999.995, 5000, 50_000_000, null]
    await ui.reply(1, { rows: sizes.map((input, index) => ({ ...row, input, cost: prices[index] })), nextPage: null })
    const rendered = ui.control('detail-rows').children
    const cells = rendered.map(item => item.children[7])
    expect(rendered.slice(0, 3).map(item => item.children[4].children[0].textContent)).toEqual(['9999 / 0', '1 萬 / 0', '1 億 / 0'])
    expect(cells.map(item => item.textContent)).toEqual(['¥9999.99', '¥10000.00', '¥100000000.00', '—'])
    expect(ui.control('kpi-tokens').textContent).toBe('1.23 億')
    expect(ui.control('billed').textContent).toBe('¥110001000.00')
    ui.click('metric-cost')
    expect(ui.sourceCards()[0].children[1].textContent).toBe('¥110001000.00')
    expect(ui.control('model-rows').children[0].children[3].textContent).toBe('¥110001000.00+')
    expect(ui.control('y-axis').children[0].textContent).toBe('¥110001000')
    expect(ui.control('plot').attributes.get('aria-valuetext')).toContain('¥110001000.00 已计价')
    ui.bridge({ event: 'theme', data: { dark: false, lang: 'en' } })
    expect(ui.control('kpi-tokens').textContent).toBe('123M')
  })

  test('matches native count, price and duration boundaries in compact cells', async () => {
    const ui = dashboardHarness('?view=details')
    const sizes = [999, 1000, 100_000, 1_000_000, 10_000_000, 1_200_000_000, 9999, 10_000, 100_000_000]
    const prices = [0, 0.125, 0.00012, 12.3, null, Number.MIN_VALUE, 1, 0.001, 0.25]
    const durations = [999, 1000, 9999, 10_000, 12_123, 0, null, 850, 1500]
    await ui.reply(0, { range, sources: [local, windows] })
    await ui.reply(1, { rows: sizes.map((input, index) => ({ ...row, input, cost: prices[index], durationMs: durations[index] })), nextPage: null })
    const rendered = ui.control('detail-rows').children
    expect(rendered.map(item => item.children[4].children[0].textContent)).toEqual(
      ['999', '1.0K', '100K', '1.0M', '10M', '1.20B', '10.0K', '10.0K', '100M'].map(label => `${label} / 0`))
    expect(rendered.map(item => item.children[7].textContent)).toEqual(['$0.000', '$0.125', '$0.00012', '$12.30', '—', '$4.9e-324', '$1.00', '$0.001', '$0.250'])
    expect(rendered.map(item => item.children[9].textContent)).toEqual(['999 毫秒', '1.0 秒', '10.0 秒', '10 秒', '12 秒', '—', '—', '850 毫秒', '1.5 秒'])
  })

  test('bounds automatic startup retries and offers page reload for expired credentials on either endpoint', async () => {
    const ui = dashboardHarness('?view=details')
    for (let attempt = 0; attempt < 3; attempt++) {
      await ui.reply(attempt, {}, 503)
      expect(ui.timers.size).toBe(1)
      for (const timer of [...ui.timers.values()]) timer()
    }
    await ui.reply(3, {}, 503)
    expect(ui.timers.size).toBe(0)
    ui.click('retry')
    await ui.reply(4, {}, 403)
    expect(ui.control('reload').hidden).toBe(false)
    ui.click('reload')
    expect(ui.location.reloads).toBe(1)
    ui.click('refresh')
    await ui.reply(5, { range, sources: [local] })
    await ui.reply(6, {}, 403)
    expect(ui.control('rows-reload').hidden).toBe(false)
    ui.click('rows-reload')
    expect(ui.location.reloads).toBe(2)
  })
})

describe('diagnostic page', () => {
  const sourceStatus = readFileSync(new URL('../../ui/sources/onboarding.js', import.meta.url), 'utf8')

  function mount(revision: string, fetch: (path: string, init: RequestInit) => Promise<Response>) {
    const { control, document } = documentHarness()
    let active = true
    let panel!: { enter(route: { revision: string }): void; leave(): void }
    const host = { visible: true }
    const window = Object.assign(new EventTarget(), { usageHubHost: host, usageHubConfig: {
      isActive: () => active, url: (path: string) => `../${path}`, waitForService() {},
      register(_name: string, value: typeof panel) { panel = value },
    } })
    const timers = new Set<() => void>()
    runInNewContext(`${options}\n;${sourceStatus}\n;${diagnostics}`, {
      document: Object.assign(new EventTarget(), document), window, AbortController, AbortSignal,
      fetch: (path: string, init: RequestInit) => path === '../api/sources'
        ? Promise.resolve(Response.json({ revision: '11111111-1111-4111-8111-111111111111', sources: [] })) : fetch(path, init),
      setInterval(callback: () => void) { timers.add(callback); return callback },
      clearInterval(callback: () => void) { timers.delete(callback) },
    })
    panel.enter({ revision })
    return { control, timers,
      visibility(visible: boolean) { host.visible = visible; window.dispatchEvent(new Event('usage-host-visibility')) },
      leave() { active = false; panel.leave() },
      enter() { active = true; panel.enter({ revision }) },
    }
  }

  test('shows whether the service has adopted the saved Options revision', async () => {
    const revision = '11111111-1111-4111-8111-111111111111'
    let ready = false
    const { control } = mount(revision, async () => Response.json({ schema: 'magpie-usage-hub/status-v1', role: 'center', ready,
      phase: ready ? 'ready' : 'starting', loadedRevision: revision, appliedRevision: ready ? revision : null }))
    await Bun.sleep(0)
    expect(control('notice').textContent).toContain('等待后台采用')
    ready = true
    control('refresh').dispatchEvent(new Event('click'))
    await Bun.sleep(0)
    expect(control('applied-revision').textContent).toBe(revision)
  })

  test('shows center retry guidance and the next retry time', async () => {
    const { control } = mount('', async () => Response.json({ schema: 'magpie-usage-hub/status-v1', role: 'center', ready: false,
      phase: 'retrying', retryAt: observedAt, failure: { stage: 'center', code: 'timeout' } }))
    await Bun.sleep(0)
    expect(control('runtime-heading').textContent).toBe('中心服务')
    expect(control('phase').textContent).toBe('等待重试')
    expect(control('failure-label').hidden).toBe(false)
    expect(control('failure').textContent).toContain('核对中心本机网关')
    expect(control('retry-row').hidden).toBe(false)
  })

  test('pauses polling when hidden, ignores late responses and preserves the last successful status on error', async () => {
    const reads: { pending: PromiseWithResolvers<Response>; signal: AbortSignal | null | undefined }[] = []
    const ui = mount('', (_path, init) => {
      const pending = Promise.withResolvers<Response>()
      reads.push({ pending, signal: init.signal })
      return pending.promise
    })
    const status = (phase: string) => Response.json({ schema: 'magpie-usage-hub/status-v1', role: 'center', phase })
    await Bun.sleep(0)
    ui.leave()
    expect(reads[0].signal?.aborted).toBe(true)
    expect(ui.timers.size).toBe(0)
    ui.enter()
    await Bun.sleep(0)
    reads[1].pending.resolve(status('ready'))
    reads[0].pending.resolve(status('blocked'))
    await Bun.sleep(0)
    expect(ui.control('phase').textContent).toBe('后台已就绪')
    ui.visibility(false)
    expect(ui.timers.size).toBe(0)
    ui.visibility(true)
    await Bun.sleep(0)
    reads[2].pending.resolve(new Response(null, { status: 503 }))
    await Bun.sleep(0)
    expect(ui.control('notice').textContent).toContain('上次读取')
    expect(ui.control('status').hidden).toBe(false)
    expect(ui.control('phase').textContent).toBe('后台已就绪')
  })
})
