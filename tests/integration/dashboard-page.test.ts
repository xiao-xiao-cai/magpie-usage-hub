import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const localization = [readFileSync(new URL('../../page/messages.js', import.meta.url), 'utf8'), readFileSync(new URL('../../page/i18n.js', import.meta.url), 'utf8')].join('\n;')
const navigator = { language: 'zh-CN', languages: ['zh-CN'] }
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
const moment = '2026-11-27T08:00:00+08:00'
const row = { sourceId: windows.id, title: '合成会话', agent: 'fixture-agent', models: ['sample'], first: moment, last: moment,
  totals: { ...empty, calls: 1, input: 1, cacheRead: 11, unpriced: 1 } }

function pricedSession(input: number, cost: number | null) {
  return { ...row, totals: { ...row.totals, input, cost: cost ?? 0, priced: Number(cost !== null), unpriced: Number(cost === null) } }
}

class Control extends EventTarget {
  dataset: Record<string, string> = {}
  id = ''
  className = ''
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
  style = { left: '', top: '', width: '', height: '', maxWidth: '', maxHeight: '', setProperty() {} }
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
  contains(target: Control): boolean { return target === this || this.children.some(child => child.contains(target)) }
  querySelector(selector: string): Control | null {
    for (const child of this.children) {
      if (child.className.split(' ').includes(selector.slice(1))) return child
      const match = child.querySelector(selector)
      if (match) return match
    }
    return null
  }
  get offsetWidth() { return 300 }
  get offsetHeight() { return 24 }
  getBoundingClientRect() { return { left: 8, right: 308, top: 8, bottom: 32, width: this.offsetWidth, height: this.offsetHeight } }
  getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()] }
  scrollIntoView() {}
}

function documentHarness() {
  const controls = new Map<string, Control>()
  const document = Object.assign(new EventTarget(), { activeElement: undefined as Control | undefined,
    documentElement: { dataset: {}, removeAttribute() {}, clientWidth: 390, clientHeight: 900, style: { setProperty() {}, removeProperty() {} } },
    getElementById: control,
    querySelectorAll: (selector: string) => {
      const attribute = selector.slice(1, -1)
      const matches: Control[] = []
      function visit(node: Control) {
        if (attribute === 'data-t' ? node.dataset.t : node.attributes.has(attribute)) matches.push(node)
        node.children.forEach(visit)
      }
      controls.forEach(visit)
      return matches
    }, querySelector: () => ({ content: queryToken }),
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

function part(row: Control, name: string) {
  const match = row.querySelector(`.${name}`)
  if (!match) throw new Error(`Missing .${name} in .${row.className}`)
  return match
}

function dashboardHarness(search = '', embedded = false, preferences = new Map<string, string>()) {
  const { control, document } = documentHarness()
  control('scope-tooltip').hidden = true
  const requests: { path: string; init: RequestInit; pending: PromiseWithResolvers<Response> }[] = []
  const displayReads: typeof requests = []
  const origin = 'https://fixture.example'
  const location = { href: `${origin}/dashboard/${search}`, pathname: '/dashboard/', search, reloads: 0, reload() { this.reloads++ } }
  const messages: { id: number; method: string; params?: unknown }[] = []
  const window = Object.assign(new EventTarget(), { localStorage: { getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => preferences.set(key, value) },
    parent: { postMessage(message: typeof messages[number]) { messages.push(message) } } })
  if (!embedded) Object.defineProperty(window, 'parent', { value: window })
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  let currentTime = Date.parse(observedAt)
  class Clock extends Date {
    constructor(value?: string | number) { super(value ?? currentTime) }
    static now() { return currentTime }
  }
  runInNewContext(`${localization}\n;${options}\n;${host}\n;${format}\n;${dashboard}`, { window, document, navigator, AbortController, AbortSignal, URL, URLSearchParams, Event, Date: Clock, Intl, location,
    history: { replaceState(_state: unknown, _title: string, search: string) { location.search = search } },
    setTimeout(fn: () => void) { timers.set(++nextTimer, fn); return nextTimer }, clearTimeout(id: number) { timers.delete(id) },
    fetch(path: string, init: RequestInit) {
      const pending = Promise.withResolvers<Response>()
      const queue = path === '../api/usage-display' ? displayReads : requests
      queue.push({ path, init, pending })
      return pending.promise
    },
  })
  document.dispatchEvent(new Event('DOMContentLoaded'))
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
    async retryPending() {
      expect(timers.size).toBe(1)
      for (const timer of [...timers.values()]) timer()
      await Bun.sleep(0)
    },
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
    const cacheFields = () => ui.control('model-rows').children.map(model => part(model, 'model-details').children[2].children[1].textContent)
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
    await ui.reply(1, { rows: [pricedSession(10, 0), pricedSession(11, null)], nextPage: null })
    const [zero, unknown] = ui.control('detail-rows').children
    expect(part(zero, 'session-tokens').children[0].textContent).toBe('10')
    expect(part(zero, 'stat-fee').textContent).toBe('$0.000')
    expect(part(unknown, 'stat-fee').textContent).toBe('—')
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
    expect(ui.control('heatmap-point').textContent).toBe('峰值：周一 15:00 · 1,200 token')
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
    expect(ui.requests).toHaveLength(1)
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
    expect(part(ui.control('model-rows').children[0], 'stat-fee').textContent).toBe('—')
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
    expect(part(ui.control('model-rows').children[0], 'stat-fee').textContent).toBe('$0.000+')
    expect(ui.requests).toHaveLength(3)
  })

  test('opens the shared picker, navigates options and restores focus on selection and Escape', async () => {
    const ui = dashboardHarness()
    ui.press('via', 'ArrowDown')
    const picker = ui.control('filter-options')
    expect(ui.control('filter-menu').hidden).toBe(false)
    expect(ui.document.activeElement).toBe(picker)
    expect(picker.getAttribute('aria-activedescendant')).toBe('filter-option-0')
    ui.press('filter-options', 'End')
    expect(picker.getAttribute('aria-activedescendant')).toBe('filter-option-3')
    ui.press('filter-options', 'ArrowUp')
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

  test('opens scope help without changing the query and closes it for Escape or the scope picker', () => {
    const ui = dashboardHarness()
    const tooltip = ui.control('scope-tooltip')
    const help = ui.control('scope-help')
    ui.click('scope-help')
    expect(tooltip.hidden).toBe(false)
    expect(help.getAttribute('aria-expanded')).toBe('true')
    ui.document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }))
    expect(tooltip.hidden).toBe(true)
    expect(help.getAttribute('aria-expanded')).toBe('false')
    ui.click('scope-help')
    ui.click('via')
    expect(tooltip.hidden).toBe(true)
    expect(ui.control('filter-menu').hidden).toBe(false)
    expect(ui.requests).toHaveLength(1)
    expect(ui.params(0).via).toBe('through')
  })

  test('filters the source picker by label and selects the filtered option from the search field', async () => {
    const ui = dashboardHarness()
    await ui.reply(0, { range, sources: [local, windows] })
    ui.click('source')
    const query = ui.control('filter-query')
    const options = ui.control('filter-options')
    expect(ui.document.activeElement).toBe(query)
    query.value = 'does not match'
    query.dispatchEvent(new Event('input'))
    expect(ui.control('filter-empty').hidden).toBe(false)
    expect(options.getAttribute('aria-activedescendant')).toBeNull()
    ui.press('filter-query', 'ArrowDown')
    expect(ui.document.activeElement).toBe(query)
    ui.press('filter-query', 'Enter')
    expect(ui.control('filter-menu').hidden).toBe(false)
    query.value = 'WINDOWS 合成'
    query.dispatchEvent(new Event('input'))
    expect(ui.control('filter-empty').hidden).toBe(true)
    expect(options.children).toHaveLength(1)
    ui.press('filter-query', 'Enter')
    expect(ui.control('source').value).toBe(windows.id)
    expect(ui.document.activeElement).toBe(ui.control('source'))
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
    expect(center.children[1].textContent).toBe('23 token')
    expect(remote.children[2].textContent).toBe('2 次 · $0.001 已计价 · 缺价 1 条')
    expect(remote.children[4].children[1].textContent).toBe('50%')
    const sparkline = remote.children[3].children[0].children[0]
    expect(sparkline.attributes.get('d')).toMatch(/^M/u)
    ui.click('metric-cost')
    expect(ui.control('plot').attributes.get('aria-valuetext')).toContain('$0.002 已计价 · 缺价 2 条')
    expect(ui.sourceCards()[1].children[1].textContent).toBe('$0.001')
    expect(ui.sourceCards()[1].children[2].textContent).toBe('23 token · 2 次 · 缺价 1 条')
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
    indicator.getBoundingClientRect = () => ({ left: 8, right: 68, top: 870, bottom: 894, width: 60, height: 24 })
    const focus = new Event('focusin')
    Object.defineProperty(focus, 'target', { value: { closest: () => indicator } })
    ui.document.dispatchEvent(focus)
    expect(ui.control('exact-tooltip')).toMatchObject({ hidden: false, textContent: 'Token 1,280',
      style: { maxHeight: '', top: '841px' } })
    ui.document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }))
    expect(ui.control('exact-tooltip').hidden).toBe(true)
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
    part(ui.control('model-rows').children[0], 'stat-name').dispatchEvent(new Event('click'))
    const settings = new URL(ui.control('settings').href, 'https://fixture.example/dashboard/')
    const register = new URL(ui.control('register').href, settings)
    expect(settings).toMatchObject({ pathname: '/configuration/', hash: '#view=sources' })
    expect(register).toMatchObject({ pathname: settings.pathname, hash: '#view=sources&add=' })
    const back = settings.searchParams.get('back')!
    expect(register.searchParams.get('back')).toBe(back)
    expect(Object.fromEntries(new URLSearchParams(back))).toEqual({ view: 'overview', period: '30d', via: 'conversation',
      sourceId: 'local', model: '', metric: 'calls', chart: 'line' })
    expect(back).not.toContain('secret')
    expect(back).not.toContain(queryToken)
    const restored = dashboardHarness(back)
    await restored.reply(0, { range, sources: [local, waiting] })
    expect(restored.control('rows-section').hidden).toBe(true)
    expect(restored.control('model').value).toBe('model:')
    expect(restored.params(0)).toEqual({ period: '30d', via: 'conversation', model: '', bucket: 'day' })
    restored.click('view-overview')
    expect(restored.control('source').value).toBe('local')
    expect(restored.control('summary-rows').children).toHaveLength(2)
    expect(restored.control('metric-calls').attributes.get('aria-pressed')).toBe('true')
    expect(restored.control('chart-line').attributes.get('aria-pressed')).toBe('true')
    restored.click('view-details')
    expect(restored.params(1)).toEqual({ period: '30d', sourceId: 'local', summary: '1' })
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
    expect(ui.control('rows-notice').textContent).toBe('此时段暂无会话')
  })

  test('matches the estimate and its unpriced count for a model summary', async () => {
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
    expect(part(first, 'stat-name').textContent).toBe('target')
    expect(part(first, 'stat-track').children[0].style.width).toBe(`${100 * 130 / 135}%`)
    expect(part(first, 'stat-amount').children[0].textContent).toBe('130')
    expect(part(first, 'stat-fee').textContent).toBe('$0.250+')
    expect(part(first, 'stat-fee').getAttribute('aria-label')).toBe('$0.250 已计价 · 缺价 1 条')
    part(first, 'model-disclosure').dispatchEvent(new Event('click'))
    expect(part(first, 'model-details').hidden).toBe(false)
    expect(part(first, 'model-details').children[0].children[1].textContent).toBe('120 / 10')
    ui.click('metric-cost')
    const [target, otherModel] = ui.control('model-rows').children
    expect(part(target, 'stat-name').textContent).toBe('target')
    expect(part(otherModel, 'stat-name').textContent).toBe('other')
    expect(part(otherModel, 'stat-fee').textContent).toBe('$0.500+')
    expect(part(target, 'model-details').hidden).toBe(false)
    part(target, 'stat-name').dispatchEvent(new Event('click'))
    expect(ui.params(1)).toEqual({ period: '7d', via: 'conversation', model: 'target', bucket: 'day' })
    await ui.reply(1, { range, sources: [
      { ...local, totals: priced, models: [{ model: 'target', totals: priced }] },
      { ...windows, totals: nonpriced, models: [{ model: 'target', totals: nonpriced }] },
    ] })
    expect(ui.control('model').value).toBe('model:target')
    expect(ui.control('billed').textContent).toBe('$0.250')
    expect(ui.control('unpriced').textContent).toBe('缺价 1 条')
    ui.change('model', '')
    expect(ui.params(2)).not.toHaveProperty('model')
  })

  test('limits the Token-ranked model card to six until expanded and keeps every model available for filtering', async () => {
    const ui = dashboardHarness('?sourceId=local&metric=calls')
    const models = [0, 1, 100, 200, 300, 400, 500, 600].map(input => ({
      model: `model-${input}`, totals: { ...empty, input, calls: 2, priced: input === 0 ? 0 : 1, unpriced: input === 0 ? 2 : 1 },
    }))
    await ui.reply(0, { range, sources: [{ ...local, totals: { ...empty, input: 2101 }, models }, { ...windows, models: [{ ...models[0], totals: { ...empty, input: 1000 } }] }] })
    const list = ui.control('model-rows')
    const more = ui.control('models-more')
    expect(list.children.map(model => part(model, 'stat-name').textContent)).toEqual(['model-600', 'model-500', 'model-400', 'model-300', 'model-200', 'model-100'])
    expect(part(list.children[2], 'stat-track').children[0].style.width).toBe(`${100 * 400 / 2101}%`)
    expect(more.textContent).toBe('还有 2 个')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    more.focus()
    ui.click('models-more')
    const [, zero] = list.children.slice(6)
    expect(list.children).toHaveLength(8)
    expect(ui.document.activeElement).toBe(part(list.children[6], 'stat-name'))
    expect(part(list.children[6], 'stat-track').children[0].style.width).toBe('1.5%')
    expect(part(list.children[6], 'stat-fee').textContent).toBe('$0.000+')
    expect(part(zero, 'stat-track').children[0].style.width).toBe('0%')
    expect(part(zero, 'stat-fee').textContent).toBe('—')
    expect(part(zero, 'stat-fee').getAttribute('aria-label')).toBe('暂无已计价费用 · 缺价 2 条')
    expect(more.getAttribute('aria-expanded')).toBe('true')
    more.focus()
    ui.click('models-more')
    expect(list.children).toHaveLength(6)
    expect(ui.document.activeElement).toBe(more)
    ui.click('model')
    expect(ui.control('filter-options').children).toHaveLength(9)
    ui.press('filter-options', 'Escape')
    ui.click('models-more')
    part(list.children[7], 'stat-name').dispatchEvent(new Event('click'))
    expect(ui.params(1)).toMatchObject({ period: '7d', model: 'model-0' })
  })

  test('restores independent rankings and folded groups across filtering and reopening', async () => {
    const preferences = new Map<string, string>()
    const ui = dashboardHarness('', false, preferences)
    const agents = [
      { name: 'codex', totals: { ...empty, input: 10, calls: 4, priced: 1, cost: 0 } },
      { name: 'fixture', totals: { ...empty, input: 15, calls: 2, priced: 1, cost: 1 } },
      { name: 'unknown', totals: { ...empty, input: 20, calls: 1, unpriced: 1 } },
    ]
    const data = { range, sources: [{ ...local, totals: { ...empty, input: 45 }, agents, providers: agents }] }
    await ui.reply(0, data)
    ui.change('sort-agents', 'cost')
    ui.change('sort-providers', 'calls')
    const names = (list: Control) => list.children.map(row => part(row, 'stat-name').textContent)
    expect(names(ui.control('agents-rows'))).toEqual(['fixture', 'Codex', 'unknown'])
    expect(names(ui.control('providers-rows'))).toEqual(['codex', 'fixture', 'unknown'])
    expect(part(ui.control('agents-rows').children[2], 'stat-track').children[0].style.width).toBe(`${100 * 20 / 45}%`)
    ui.click('fold-agents')
    ui.change('source', 'local')
    expect(ui.control('agents-body').hidden).toBe(true)
    const restored = dashboardHarness('', false, preferences)
    await restored.reply(0, data)
    expect(restored.control('sort-agents').hidden).toBe(true)
    expect(restored.control('providers-body').hidden).toBe(false)
    restored.click('fold-agents')
    expect(restored.control('sort-agents').hidden).toBe(false)
    expect(names(restored.control('agents-rows'))).toEqual(['fixture', 'Codex', 'unknown'])
    expect(restored.control('sort-models').value).toBe('tokens')
    expect(restored.requests).toHaveLength(1)
  })

  test('opens the last partial day by hour using a whole-hour boundary in the center zone', async () => {
    const ui = dashboardHarness('?bucket=day')
    const partial = { timeZone: 'Asia/Kathmandu', from: '2026-11-26T18:15:00.000Z', to: '2026-11-27T10:20:46.500Z' }
    await ui.reply(0, { range: partial, sources: [{ ...local, buckets: [{ ...partial, totals }] }] })
    expect(ui.control('point-drill').hidden).toBe(false)
    ui.click('point-drill')
    expect(ui.params(1)).toMatchObject({ from: partial.from, to: '2026-11-27T11:15:00.000Z', bucket: 'hour' })
    expect(ui.control('bucket').value).toBe('hour')
    expect(ui.document.activeElement).toBe(ui.control('period-custom'))
  })

  test('groups sampled quota windows and currency balances under the correct provider', async () => {
    const ui = dashboardHarness()
    const runtime = { sampledAt: moment, capacity: { requests: 3, waiting: 1 }, modelCount: 5,
      quotas: { windows: [{ provider: 'alpha', name: '5h', used: 60, resetsAt: observedAt },
        { provider: 'alpha', name: '7d', used: 20 }, { provider: 'beta', name: '5h', used: 0 }],
        balances: [{ provider: 'beta', currency: 'USD', lowest: 0 }, { provider: 'beta', currency: 'CNY', lowest: 8 }] } }
    await ui.reply(0, { range, sources: [{ ...local, runtime }] })
    const device = ui.control('runtime-rows').children[0]
    expect(part(device, 'runtime-header').children[1].dateTime).toBe(moment)
    const groups = device.children.filter(child => child.className === 'quota-group')
    expect(groups.map(group => group.children[0].textContent)).toEqual(['alpha', 'beta'])
    expect(part(groups[0], 'stat-track').children[0].style.width).toBe('60%')
    expect(part(groups[0], 'quota-window').children[3].textContent).toContain('重置')
    expect(groups[1].children.slice(2).map(line => line.children[1].textContent)).toEqual(['USD 0', 'CNY 8'])
  })

  test('paginates session summaries and refreshes on a source change', async () => {
    const ui = dashboardHarness()
    await ui.reply(0, { range, sources: [local, windows] })
    ui.change('source', windows.id)
    ui.click('view-details')
    expect(ui.requests[1].path.startsWith('../api/usage/sessions?')).toBe(true)
    const filters = { period: '7d', sourceId: windows.id }
    expect(ui.params(1)).toEqual({ ...filters, summary: '1' })
    await ui.reply(1, { rows: [row], nextPage: 'fixture-next-page' })
    const detail = ui.control('detail-rows').children[0]
    expect(part(detail, 'stat-name').textContent).toBe(row.title)
    expect(part(detail, 'stat-sub').textContent).toBe(`${windows.name} · ${row.agent} · sample`)
    expect(part(detail, 'session-time').children[1]).toMatchObject({ dateTime: row.last, textContent: '08:00' })
    ui.click('next-rows')
    expect(ui.params(2)).toEqual({ ...filters, page: 'fixture-next-page' })
    ui.change('source', 'local')
    expect(ui.requests[2].init.signal?.aborted).toBe(true)
    expect(ui.params(3)).toEqual({ ...filters, sourceId: local.id, summary: '1' })
    await ui.reply(3, { rows: [{ ...row, sourceId: local.id, title: null }], nextPage: null })
    await ui.reply(2, { rows: [row], nextPage: null })
    const selected = ui.control('detail-rows').children[0]
    expect(part(selected, 'stat-name').textContent).toBe('未命名会话')
    expect(part(selected, 'stat-sub').textContent).toContain(local.name)
  })

  test('keeps the session dashboard independent of pagination and replaces it only for the current filters', async () => {
    const ui = dashboardHarness('?view=details&period=today')
    const usage = { range, sources: [local, windows] }
    const first = { range, rows: [row], nextPage: 'cursor', summary: {
      count: 70, totals: { ...totals, calls: 140, input: 9000, output: 100, errors: 3 }, grain: 'hour',
      agents: [{ agent: 'fixture-agent', count: 45 }, { agent: 'codex', count: 25 }],
      buckets: [{ from: range.from, to: middle, count: 20, totals: { ...totals, input: 120, output: 10, priced: 0, cost: 0 } },
        { from: middle, to: range.to, count: 49, totals: { ...totals, input: 380, output: 25, calls: 6 } }],
      top: { tokens: [pricedSession(4000, null)], cost: [pricedSession(100, 0)] },
    } }
    await ui.reply(0, usage)
    expect(ui.params(1)).toEqual({ period: 'today', summary: '1' })
    await ui.reply(1, first)
    expect(ui.control('session-summary').hidden).toBe(false)
    expect(ui.control('session-count').textContent).toBe('70')
    expect(ui.control('session-calls').textContent).toBe('140')
    expect(ui.control('session-count-note').textContent).toBe('平均 130 · 最大 4.0K token')
    expect(ui.control('session-count-note').getAttribute('data-exact')).toBe('平均 130 · 最大 4,000 token')
    expect(ui.control('session-token-note').textContent).toBe('输入 9.0K · 输出 100')
    expect(ui.control('session-call-note').textContent).toBe('每会话 2 次 · 失败 3 次')
    expect(ui.control('session-cost-note').textContent).toBe('已计价 1 条 · 缺价 1 条')
    expect(ui.control('session-bars').children).toHaveLength(2)
    ui.press('session-plot', 'Home')
    expect(ui.control('session-plot').getAttribute('aria-valuetext')).toContain('token · 130')
    ui.click('session-metric-output')
    expect(ui.control('session-point-value').textContent).toBe('输出 token · 10')
    ui.click('session-metric-calls')
    expect(ui.control('session-point-value').textContent).toBe('请求 · 2')
    ui.click('session-metric-cost')
    expect(ui.control('session-point-value').textContent).toBe('已计价费用 · — · 缺价 1 条')
    ui.press('session-plot', 'End')
    expect(ui.control('session-point-value').textContent).toBe('已计价费用 · $0.001 · 缺价 1 条')
    ui.click('session-metric-count')
    ui.press('session-plot', 'Home')
    expect(ui.control('session-plot').getAttribute('aria-valuetext')).toContain('会话数 · 20')
    expect(ui.requests).toHaveLength(2)
    ui.click('session-top-cost')
    expect(part(ui.control('session-top-rows').children[0], 'stat-fee').textContent).toBe('$0.000')
    ui.click('next-rows')
    expect(ui.params(2)).toEqual({ period: 'today', page: 'cursor' })
    await ui.reply(2, { range, rows: [row], nextPage: null })
    ui.click('previous-rows')
    expect(ui.params(3)).toEqual({ period: 'today' })
    await ui.reply(3, { range, rows: [row], nextPage: 'cursor' })
    expect(ui.control('session-count').textContent).toBe('70')
    expect(ui.control('session-count-note').textContent).toBe('平均 130 · 最大 4.0K token')
    expect(ui.control('session-plot').getAttribute('aria-valuenow')).toBe('1')

    ui.click('refresh')
    await ui.reply(4, usage)
    expect(ui.params(5)).toEqual({ period: 'today', summary: '1' })
    await ui.reply(5, {}, 500)
    expect(ui.control('session-count').textContent).toBe('70')
    expect(ui.control('rows-retry').hidden).toBe(false)
    ui.change('session-agent', 'agent:fixture-agent')
    expect(ui.control('session-summary').hidden).toBe(true)
    ui.change('session-agent', 'agent:codex')
    expect(ui.requests[6].init.signal?.aborted).toBe(true)
    expect(ui.params(7)).toEqual({ period: 'today', agent: 'codex', summary: '1' })
    await ui.reply(7, { ...first, nextPage: null, summary: { ...first.summary, count: 25 } })
    await ui.reply(6, first)
    expect(ui.control('session-count').textContent).toBe('25')
    expect(ui.control('session-call-note').textContent).toBe('每会话 5.6 次 · 失败 3 次')
    expect(ui.control('session-agent-rows').children[1].children[0].getAttribute('aria-pressed')).toBe('true')
    expect(ui.control('current-page').textContent).toBe('第 1 页')
    expect(new URLSearchParams(ui.location.search).get('agent')).toBe('codex')
    ui.change('source', 'local')
    await ui.reply(8, { ...first, rows: [], nextPage: null, summary: { count: 0, totals: { ...empty, errors: 0 },
      grain: 'hour', agents: [], buckets: [], top: { tokens: [], cost: [] } } })
    expect(ui.control('session-count-note').textContent).toBe('—')
    expect(ui.control('session-token-note').textContent).toBe('输入 0 · 输出 0')
    expect(ui.control('session-call-note').textContent).toBe('每会话 — 次 · 失败 0 次')
    expect(ui.control('session-cost-note').textContent).toBe('已计价 0 条 · 缺价 0 条')
  })

  test('keeps the period when grain changes and falls back to days', async () => {
    const ui = dashboardHarness('?period=30d&via=conversation&sourceId=local')
    const summary = { range: { ...range, timeZone: 'America/Los_Angeles' }, sources: [local, windows] }
    await ui.reply(0, summary)
    expect(ui.control('range-label').textContent).toBe('11月26日 16:00 – 18:00')
    expect(ui.control('read-at')).toMatchObject({ dateTime: observedAt, textContent: '02:00:00', title: '2026/11/27 02:00:00' })
    const scope = { period: '30d', via: 'conversation' }
    ui.change('bucket', 'hour')
    expect(ui.params(1)).toEqual({ ...scope, bucket: 'hour' })
    await ui.reply(1, { error: { code: 'bucket_range_too_large' } }, 400)
    expect(ui.params(2)).toEqual({ ...scope, bucket: 'day' })
    await ui.reply(2, summary)
    expect(ui.control('grain').textContent).toContain('按日')
    ui.press('plot', 'Home')
    expect(ui.control('point-time').textContent).toBe('11月26日 16:00 – 17:00')
    expect(ui.control('bucket').value).toBe('hour')
  })

  test('keeps precise custom links and uses the full summary when the trend range exceeds its limit', async () => {
    const custom = { from: '2024-01-01T08:00:00+08:00', to: '2026-11-27T02:00:00.000Z', timeZone: range.timeZone }
    const ui = dashboardHarness(`?${new URLSearchParams({ period: 'custom', from: custom.from, to: custom.to })}`)
    expect(ui.params(0)).toEqual({ from: custom.from, to: custom.to, bucket: 'day', via: 'through' })
    await ui.reply(0, { error: { code: 'bucket_range_too_large' } }, 400)
    expect(ui.params(1)).not.toHaveProperty('bucket')
    await ui.reply(1, { range: custom, sources: [{ ...local, buckets: [] }] })
    expect(ui.control('range-label').textContent).toBe('2024年1月1日 08:00 – 11月27日 10:00')
    expect(ui.control('trend-empty-title').textContent).toContain('上限')
    expect(ui.control('kpi-tokens').textContent).toBe('23')
    ui.click('period-custom')
    ui.click('apply-clock')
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
    ui.click('range-from-time')
    expect(ui.control('filter-options').children).toHaveLength(24)
    ui.press('filter-options', 'ArrowDown')
    ui.press('filter-options', 'ArrowDown')
    ui.press('filter-options', 'Enter')
    expect(ui.control('range-from-time-value').textContent).toBe('02:00')
    expect(ui.requests).toHaveLength(1)
    selectDay('2026-03-08')
    expect(ui.control('range-hint').textContent).toBe('再选最后一天')
    selectDay('2026-03-08')
    expect(ui.control('range-from-time').getAttribute('aria-invalid')).toBe('true')
    expect(ui.requests).toHaveLength(1)
    ui.click('range-to-time')
    expect(ui.control('filter-options').children).toHaveLength(25)
    ui.press('filter-options', 'Escape')
    expect(ui.document.activeElement).toBe(ui.control('range-to-time'))
    expect(ui.control('custom-range').hidden).toBe(false)
    ui.click('range-from-time')
    ui.press('filter-options', 'ArrowUp')
    ui.press('filter-options', 'Enter')
    ui.click('apply-clock')
    expect(ui.params(1)).toEqual({ from: '2026-03-08T06:00:00.000Z', to: '2026-03-09T04:00:00.000Z', bucket: 'hour', via: 'through' })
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
    expect(ui.params(3)).toEqual({ from: '2026-03-08T21:00:00.000Z', to: '2026-03-09T03:00:00.000Z', bucket: 'hour', via: 'through' })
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
    await ui.reply(2, { range, sources: [{ ...windows, name: '今日结果' }] })
    await ui.reply(1, { range, sources: [{ ...windows, name: '迟到结果' }] })
    expect(ui.sourceCards()[0].children[0].textContent).toBe('今日结果')
    expect(ui.control('results').attributes.get('aria-busy')).toBe('false')
    expect(ui.control('x-axis').children.map(label => label.textContent)).toEqual(['08', '09'])
    ui.click('view-details')
    expect(ui.params(3)).toEqual({ period: 'today', summary: '1' })
    ui.change('via', 'all')
    expect(ui.params(4)).not.toHaveProperty('via')
    expect(ui.requests[3].init.signal?.aborted).toBe(true)
    await ui.reply(3, { rows: [row], nextPage: null })
    expect(ui.control('detail-rows').children).toHaveLength(0)
    await ui.reply(4, {}, 500)
    expect(ui.control('results').hidden).toBe(true)
    expect(ui.control('billing').hidden).toBe(true)
    expect(ui.control('retry').hidden).toBe(false)
    ui.click('retry')
    const newRange = { ...range, to: '2026-11-27T02:30:00.000Z' }
    await ui.reply(5, { range: newRange, sources: [local] })
    expect(ui.params(6)).toEqual({ period: 'today', summary: '1' })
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
    await ui.reply(1, {}, 500)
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
    part(ui.control('model-rows').children[0], 'model-disclosure').dispatchEvent(new Event('click'))
    ui.click('view-details')
    const sample = { ...pricedSession(123_456, 0.00012), sourceId: 'local' }
    await ui.reply(1, { rows: [sample], nextPage: 'cursor' })
    ui.click('next-rows')
    await ui.reply(2, { rows: [sample], nextPage: null })
    expect(ui.params(2)).toMatchObject({ period: '7d', sourceId: 'local', page: 'cursor' })
    expect(part(ui.control('detail-rows').children[0], 'session-tokens').children[0].attributes.get('data-exact')).toBe('token 123,456')

    ui.bridge({ id: ui.messages[0].id, result: { dark: false, lang: 'zh', visible: true } })
    await Bun.sleep(0)
    expect(ui.messages[1]).toMatchObject({ method: 'read', params: { name: 'usage:day' } })
    expect(ui.displayReads[0].init.headers).toEqual({ 'X-Magpie-Usage-Query': queryToken })
    await ui.replyDisplay(0, true)
    ui.bridge({ id: ui.messages[1].id, result: { currency: 'cny', rate: 0 } })
    await Bun.sleep(0)
    expect(ui.control('kpi-tokens').textContent).toBe('12.3 万')
    expect(part(ui.control('detail-rows').children[0], 'stat-fee').textContent).toBe('$0.00012')
    ui.bridge(visible)
    ui.bridge(visible)
    await ui.replyDisplay(2, true)
    await ui.replyDisplay(1, false)
    ui.bridge({ id: ui.messages[3].id, result: { currency: 'cny', rate: 7 } })
    ui.bridge({ id: ui.messages[2].id, result: { currency: 'usd', rate: 7 } })
    await Bun.sleep(0)
    expect(ui.control('kpi-tokens').textContent).toBe('12.3 万')
    expect(ui.control('billed').textContent).toBe('¥0.00084')
    expect(part(ui.control('detail-rows').children[0], 'session-tokens').children[0].textContent).toBe('12.3 万')
    expect(part(ui.control('detail-rows').children[0], 'stat-fee').textContent).toBe('¥0.00084')
    expect(ui.control('current-page').textContent).toBe('第 2 页')
    expect(ui.control('plot').attributes.get('aria-valuenow')).toBe('1')
    expect(part(ui.control('model-rows').children[0], 'model-details').hidden).toBe(false)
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
    expect(part(ui.control('detail-rows').children[0], 'stat-fee').textContent).toBe('$0.00012')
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
    await ui.reply(1, { rows: sizes.map((input, index) => pricedSession(input, prices[index])), nextPage: null })
    const rendered = ui.control('detail-rows').children
    const cells = rendered.map(item => part(item, 'stat-fee'))
    expect(rendered.slice(0, 3).map(item => part(item, 'session-tokens').children[0].textContent)).toEqual(['9999', '1 萬', '1 億'])
    expect(cells.map(item => item.textContent)).toEqual(['¥9999.99', '¥10000.00', '¥100000000.00', '—'])
    expect(ui.control('kpi-tokens').textContent).toBe('1.23 億')
    expect(ui.control('billed').textContent).toBe('¥110001000.00')
    ui.click('metric-cost')
    expect(ui.sourceCards()[0].children[1].textContent).toBe('¥110001000.00')
    expect(part(ui.control('model-rows').children[0], 'stat-fee').textContent).toBe('¥110001000.00+')
    expect(ui.control('y-axis').children[0].textContent).toBe('¥110001000')
    expect(ui.control('plot').attributes.get('aria-valuetext')).toContain('¥110001000.00 已計價')
    ui.bridge({ event: 'theme', data: { dark: false, lang: 'en' } })
    expect(ui.control('kpi-tokens').textContent).toBe('123M')
  })

  test('matches native count and price boundaries in session summary cells', async () => {
    const ui = dashboardHarness('?view=details')
    const sizes = [999, 1000, 100_000, 1_000_000, 10_000_000, 1_200_000_000, 9999, 10_000, 100_000_000]
    const prices = [0, 0.125, 0.00012, 12.3, null, Number.MIN_VALUE, 1, 0.001, 0.25]
    await ui.reply(0, { range, sources: [local, windows] })
    await ui.reply(1, { rows: sizes.map((input, index) => pricedSession(input, prices[index])), nextPage: null })
    const rendered = ui.control('detail-rows').children
    expect(rendered.map(item => part(item, 'session-tokens').children[0].textContent)).toEqual(
      ['999', '1.0K', '100K', '1.0M', '10M', '1.20B', '10.0K', '10.0K', '100M'])
    expect(rendered.map(item => part(item, 'stat-fee').textContent)).toEqual(['$0.000', '$0.125', '$0.00012', '$12.30', '—', '$4.9e-324', '$1.00', '$0.001', '$0.250'])
  })

  test('bounds automatic query retries and offers page reload for expired credentials on either endpoint', async () => {
    const ui = dashboardHarness('?view=details')
    for (let attempt = 0; attempt < 3; attempt++) {
      await ui.reply(attempt, {}, 503)
      await ui.retryPending()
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

  test('recovers a refresh and a session page after transient reload errors without changing the query', async () => {
    const ui = dashboardHarness('?period=today&view=details')
    const data = { range, sources: [local, windows] }
    await ui.reply(0, data)
    await ui.reply(1, { range, rows: [row], nextPage: 'cursor' })
    ui.click('next-rows')
    ui.requests[2].pending.reject(new TypeError('synthetic network interruption'))
    await Bun.sleep(0)
    expect(ui.control('current-page').textContent).toBe('第 1 页')
    expect(ui.control('detail-rows').children).toHaveLength(1)
    await ui.retryPending()
    expect(ui.requests[3].path).toBe(ui.requests[2].path)
    await ui.reply(3, {}, 502)
    await ui.retryPending()
    expect(ui.requests[4].path).toBe(ui.requests[2].path)
    await ui.reply(4, { rows: [row], nextPage: null })
    expect(ui.control('current-page').textContent).toBe('第 2 页')
    expect(ui.control('rows-reload').hidden).toBe(true)
    ui.click('refresh')
    await ui.reply(5, {}, 504)
    expect(ui.control('results').getAttribute('aria-busy')).toBe('true')
    expect(ui.control('detail-rows').children).toHaveLength(1)
    await ui.retryPending()
    expect(ui.requests[6].path).toBe(ui.requests[5].path)
    await ui.reply(6, data)
    await ui.reply(7, { range, rows: [row], nextPage: null })
    expect(ui.control('notice').textContent).toBe('')
    expect(ui.control('rows-reload').hidden).toBe(true)
  })

  test('cancels sleeping retries when the summary or session filters change', async () => {
    const ui = dashboardHarness('?view=details')
    await ui.reply(0, {}, 503)
    expect(ui.timers.size).toBe(1)
    ui.click('period-today')
    await Bun.sleep(0)
    expect(ui.timers.size).toBe(0)
    expect(ui.requests).toHaveLength(2)
    await ui.reply(1, { range, sources: [local, windows] })
    await ui.reply(2, {}, 503)
    expect(ui.timers.size).toBe(1)
    ui.change('source', windows.id)
    await Bun.sleep(0)
    expect(ui.timers.size).toBe(0)
    expect(ui.requests).toHaveLength(4)
    expect(ui.params(3)).toMatchObject({ period: 'today', sourceId: windows.id })
    await ui.reply(3, { rows: [row], nextPage: null })
    expect(ui.control('rows-retry').hidden).toBe(true)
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
    runInNewContext(`${localization}\n;${options}\n;${sourceStatus}\n;${diagnostics}`, {
      navigator,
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
