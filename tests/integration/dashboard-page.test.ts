import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createCalendar } from '../../src/center/time.ts'
import { publicTotals } from '../../src/center/dashboard-usage.ts'
import { addTotals, emptyTotals, speedStats, usageTotals, type Totals } from '../../src/sync/summary.ts'
import type { UsageRow } from '../../src/sync/protocol.ts'

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
const localization = ['page/messages.js', 'page/i18n.js'].map(read).join('\n;')
const navigator = { language: 'zh-CN', languages: ['zh-CN'] }
const diagnostics = read('ui/status.js')
const options = read('page/options.js')
const dashboardHtml = read('ui/dashboard/index.html')
const hostScript = read('ui/host.js')
const scriptSources = Array.from(dashboardHtml.matchAll(/<script defer src="([^"]+)"/gu), ([, src]) => {
  if (!src.startsWith('../')) return read(`ui/dashboard/${src}`)
  const name = src.slice(3)
  return read(`${['host.js', 'segmented.js'].includes(name) ? 'ui' : 'page'}/${name}`)
})
const scripts = scriptSources.join('\n;')
const connectedScripts = scriptSources.map(script => script === hostScript
  ? 'window.usageHubHost = { connected: true, visible: true, usageDisplay: { chineseUnits: false, rate: 0 } }'
  : script).join('\n;')
const queryToken = 'e'.repeat(64)
const observedAt = '2026-11-27T10:00:00.000Z'
const range = { from: '2026-11-27T00:00:00.000Z', to: '2026-11-27T02:00:00.000Z', timeZone: 'Asia/Shanghai' }
const middle = '2026-11-27T01:00:00.000Z'
const intervals = [{ from: range.from, to: middle }, { from: middle, to: range.to }]
const remoteId = '01ed2b80-c848-48f1-b7a2-5852505416d5'
const waitingId = '01ed2b80-c848-48f1-b7a2-5852505416d6'
const local = { id: 'local', name: 'Fixture hub', transport: 'local', freshness: 'current', lastSyncedAt: observedAt,
  hasPublishedData: true, coverage: { from: range.from, to: range.to }, gap: null,
  runtime: { sampledAt: observedAt, capacity: { requests: 0, waiting: 0 }, modelCount: 7, providerCount: 2 } }
const windows = { ...local, id: remoteId, name: 'Windows fixture', transport: 'push', freshness: 'offline',
  coverage: { from: middle, to: range.to }, runtime: { ...local.runtime, capacity: null, modelCount: null, providerCount: null } }
const waiting = { ...windows, id: waitingId, name: 'Waiting device', freshness: 'new', hasPublishedData: false, coverage: null, runtime: null }
const devices = [local, windows, waiting]
const facets = { sources: devices.map(({ id, name }) => ({ id, name })), agents: ['claude', 'codex'], models: ['claude-sonnet-4-6', 'gpt-5', 'gpt-5-mini'] }
const empty = publicTotals(emptyTotals())

function contribution(values: Partial<UsageRow>): Totals {
  return usageTotals({ rowKey: 'a'.repeat(64), seq: 1, t: range.from, agent: 'codex', model: 'gpt-5', sessionKey: null,
    sessionFile: false, handedOn: false, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cacheUnknown: false,
    cost: null, status: 200, durationMs: null, ttftMs: null, firstTextMs: null, firstReasoningMs: null, flowMs: null,
    reasoningHidden: false, upBytes: 0, downBytes: 0, imageFilesSaved: 0, compaction: null, tries: 1, failed: false, canceled: false, ...values })
}

type Hour = { sourceId: string; agent: string; model: string; index: number; totals: Totals }
const hours: Hour[] = [
  { sourceId: 'local', agent: 'codex', model: 'gpt-5', index: 0, totals: contribution({ input: 11, output: 120, cacheRead: 4, cacheWrite: 3,
    cost: 0.001, durationMs: 5000, ttftMs: 1000, upBytes: 1200, downBytes: 2000, compaction: false }) },
  { sourceId: 'local', agent: 'codex', model: 'gpt-5', index: 0, totals: contribution({ input: 10, output: 10, reasoning: 2, cacheUnknown: true, compaction: false }) },
  { sourceId: 'local', agent: 'codex', model: 'gpt-5-mini', index: 1, totals: contribution({ input: 20, output: 140,
    cost: 0, durationMs: 3000, ttftMs: 1000, compaction: false, upBytes: 100, downBytes: 200 }) },
  { sourceId: remoteId, agent: 'claude', model: 'claude-sonnet-4-6', index: 1, totals: contribution({ agent: 'claude', input: 30, output: 2000,
    cacheUnknown: true, cost: 0.1, sessionFile: true, durationMs: 20_000, reasoning: 100 }) },
  { sourceId: remoteId, agent: 'claude', model: 'claude-sonnet-4-6', index: 1, totals: contribution({ agent: 'claude', input: 10, output: 100,
    cacheUnknown: true, ttftMs: 2000 }) },
]

function measure(rows: Hour[]) {
  const total = emptyTotals()
  for (const row of rows) addTotals(total, row.totals)
  return { totals: publicTotals(total), speed: speedStats(total) }
}
function tokens(value: typeof empty) { return value.input + value.output + value.cacheRead + value.cacheWrite }
function groups(rows: Hour[]) {
  const grouped = (dimension: 'agent' | 'model') => [...new Set(rows.map(row => row[dimension]))].map(name => ({ name,
    ...measure(rows.filter(row => row[dimension] === name)) }))
  return { ...measure(rows), agents: grouped('agent'), models: grouped('model').map(({ name, ...values }) => ({ model: name, ...values })) }
}
function trend(rows: Hour[]) {
  return intervals.map((interval, index) => ({ ...interval, ...groups(rows.filter(row => row.index === index)) }))
}

type Filters = { sourceId?: string; agent?: string; model?: string }
function usageData(filters: Filters = {}) {
  const sourceRows = hours.filter(row => !filters.sourceId || row.sourceId === filters.sourceId)
  const selected = sourceRows.filter(row => (!filters.agent || row.agent === filters.agent) && (!filters.model || row.model === filters.model))
  const unique = (field: 'agent' | 'model', other: 'agent' | 'model') => [...new Set(sourceRows.filter(row => !filters[other] || row[other] === filters[other]).map(row => row[field]))].sort()
  return { range, grain: 'hour', ...groups(selected), buckets: trend(selected), heatmap: [],
    facets: { sources: facets.sources, agents: unique('agent', 'model'), models: unique('model', 'agent') },
    sources: devices.filter(device => !filters.sourceId || device.id === filters.sourceId).map(device => {
      const data = selected.filter(row => row.sourceId === device.id)
      return { ...device, ...groups(data), buckets: device.hasPublishedData ? trend(data) : [], heatmap: [] }
    }) }
}

function pricedSession(input: number, cost: number | null, values: Partial<typeof empty> = {}) {
  return { sourceId: remoteId, title: null as string | null, agent: 'claude', models: ['claude-sonnet-4-6'], first: range.from, last: middle,
    totals: { ...empty, calls: 1, input, cost: cost ?? 0, priced: Number(cost !== null), unpriced: Number(cost === null), ...values } }
}
const sessionRows = [pricedSession(12, 0, { output: 2, cacheRead: 4, cacheWrite: 2 }), pricedSession(50, null)]
function sessionData(rows = sessionRows, filters: Filters = {}) {
  const data = usageData(filters)
  return { range, facets: { sources: facets.sources, agents: facets.agents }, rows, nextPage: 'session-cursor', summary: {
    count: rows.length, totals: data.totals, grain: 'hour', buckets: data.buckets.map((bucket, index) => ({ ...bucket, count: index + 1 })),
    agents: data.agents.map(({ name, totals }, index) => ({ agent: name, count: index + 1, totals })), models: data.models,
    heatmap: [{ slot: 15, tokens: 900, calls: 2 }, { slot: 16, tokens: 100, calls: 10 }],
    top: { tokens: rows.length ? [rows.at(-1)!, rows[0]] : [], cost: rows.filter(row => row.totals.priced > 0) },
    activity: filters.agent ? { activeSeconds: null, projectCount: null, coveredSources: 0, totalSources: 3, sampledAt: null }
      : { activeSeconds: 0, projectCount: 0, coveredSources: 2, totalSources: 3, sampledAt: observedAt },
  } }
}
function hourlyData(nextPage: string | null = 'hour-cursor', index = 0) {
  const row = hours[index]
  const matching = hours.filter(item => item.index === row.index && item.sourceId === row.sourceId && item.agent === row.agent && item.model === row.model)
  return { range, nextPage, rows: [{ sourceId: row.sourceId, agent: row.agent, model: row.model, ...intervals[row.index], ...measure(matching) }] }
}
function yearData() {
  const calendar = createCalendar(range.timeZone)
  const year = calendar.heatmap(Date.parse(observedAt))
  return { range: { from: new Date(year.range.from).toISOString(), to: new Date(year.range.to).toISOString(), timeZone: range.timeZone },
    days: year.days.map(({ from, to }, index) => {
      const totals = index === 0 ? { ...empty, input: 100, calls: 1, priced: 1 } : index === 1 ? { ...empty, input: 25, calls: 5, unpriced: 1 } : empty
      return { date: calendar.date(from), from: calendar.format(from), to: calendar.format(to), totals, tokens: tokens(totals), calls: totals.calls }
    }) }
}

class Control extends EventTarget {
  dataset: Record<string, string> = {}
  id = ''
  className = ''
  hidden = false
  disabled = false
  value = ''
  href = ''
  dateTime = ''
  title = ''
  content = ''
  lang = ''
  tabIndex = -1
  checked = false
  scrollLeft = 0
  scrollTop = 0
  clientWidth = 390
  clientHeight = 900
  children: Control[] = []
  parentElement: Control | null = null
  attributes = new Map<string, string>()
  private ownText = ''
  private styles = new Map<string, string>()
  private dataKey(name: string) { return name.slice(5).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase()) }
  classList = {
    contains: (name: string) => this.className.split(/\s+/u).includes(name),
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/u).filter(Boolean), ...names])].join(' ') },
    remove: (...names: string[]) => { this.className = this.className.split(/\s+/u).filter(name => !names.includes(name)).join(' ') },
    toggle: (name: string, force = !this.classList.contains(name)) => {
      if (force) this.classList.add(name)
      else this.classList.remove(name)
      return force
    },
  }
  style = { left: '', right: '', top: '', bottom: '', width: '', height: '', minHeight: '', maxWidth: '', maxHeight: '', transform: '', gridArea: '', backgroundColor: '',
    setProperty: (name: string, value: string) => this.styles.set(name, value), removeProperty: (name: string) => this.styles.delete(name),
    getPropertyValue: (name: string) => this.styles.get(name) ?? '' }
  onFocus?: (control: Control) => void
  constructor(readonly tag = 'div') { super(); if (['button', 'a', 'input'].includes(tag)) this.tabIndex = 0 }
  get firstElementChild() { return this.children[0] ?? null }
  get textContent(): string { return this.ownText + this.children.map(child => child.textContent).join('') }
  set textContent(value: string) { this.replaceChildren(); this.ownText = String(value ?? '') }
  appendText(value: string) { this.ownText += value }
  append(...children: Control[]) {
    for (const child of children) {
      if (child.parentElement) child.parentElement.children = child.parentElement.children.filter(item => item !== child)
      child.parentElement = this
      this.children.push(child)
    }
  }
  prepend(child: Control) { this.append(child); this.children.unshift(this.children.pop()!) }
  replaceChildren(...children: Control[]) {
    for (const child of this.children) child.parentElement = null
    this.children = []
    this.ownText = ''
    this.append(...children)
  }
  setAttribute(name: string, value: string) {
    value = String(value)
    this.attributes.set(name, value)
    if (name.startsWith('data-')) this.dataset[this.dataKey(name)] = value
    if (name === 'id') this.id = value
    if (name === 'class') this.className = value
    if (name === 'hidden') this.hidden = true
    if (name === 'disabled') this.disabled = true
    if (name === 'tabindex') this.tabIndex = Number(value)
    if (name === 'value') this.value = value
    if (name === 'href') this.href = value
    if (name === 'title') this.title = value
    if (name === 'content') this.content = value
  }
  getAttribute(name: string): string | null {
    if (name.startsWith('data-')) return this.dataset[this.dataKey(name)] ?? null
    if (name === 'id') return this.id || null
    if (name === 'class') return this.className || null
    if (name === 'hidden') return this.hidden ? '' : null
    if (name === 'disabled') return this.disabled ? '' : null
    if (name === 'tabindex') return String(this.tabIndex)
    if (name === 'href') return this.href || null
    return this.attributes.get(name) ?? null
  }
  hasAttribute(name: string) { return this.getAttribute(name) !== null }
  removeAttribute(name: string) {
    this.attributes.delete(name)
    if (name.startsWith('data-')) delete this.dataset[this.dataKey(name)]
    if (name === 'hidden') this.hidden = false
    if (name === 'disabled') this.disabled = false
  }
  toggleAttribute(name: string, enabled: boolean) { enabled ? this.setAttribute(name, '') : this.removeAttribute(name) }
  focus() { this.onFocus?.(this); this.dispatchEvent(new Event('focus')) }
  contains(target: unknown): boolean { return target === this || this.children.some(child => child.contains(target)) }
  get isConnected(): boolean { return this.tag === '#document' || this.parentElement?.isConnected === true }
  matches(selector: string): boolean {
    return selector.split(',').some(part => {
      const attributes = [...part.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/gu)]
      if (attributes.some(([, name, value]) => value === undefined ? !this.hasAttribute(name) : this.getAttribute(name) !== value)) return false
      const simple = part.replace(/\[[^\]]+\]/gu, '').trim()
      if (!simple) return true
      if (simple.startsWith('.')) return this.classList.contains(simple.slice(1))
      if (simple.startsWith('#')) return this.id === simple.slice(1)
      return this.tag === simple
    })
  }
  querySelectorAll(selector: string): Control[] {
    const direct = /^:scope > :is\((.+)\)$/u.exec(selector)
    if (direct) return this.children.filter(child => child.matches(direct[1]))
    return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)])
  }
  querySelector(selector: string): Control | null { return this.querySelectorAll(selector)[0] ?? null }
  closest(selector: string): Control | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null }
  get offsetWidth() { return this.hidden ? 0 : 300 }
  get offsetHeight() { return this.hidden ? 0 : 24 }
  get offsetLeft() { return 0 }
  get offsetTop() { return 0 }
  get scrollWidth() { return 1200 }
  getBoundingClientRect() { return { left: 8, right: 308, top: 8, bottom: 32, width: this.offsetWidth, height: this.offsetHeight } }
  getClientRects(): object[] { return this.hidden || (this.parentElement && !this.parentElement.getClientRects().length) ? [] : [this.getBoundingClientRect()] }
  scrollIntoView() {}
}

function documentHarness(html?: string, token = queryToken) {
  const root = new Control('#document')
  let activeElement: Control | undefined
  const createControl = (tag: string) => Object.assign(new Control(tag), { onFocus(node: Control) { activeElement = node } })
  if (html) {
    const stack = [root]
    const voidTags = new Set(['meta', 'link', 'input', 'br', 'img', 'hr'])
    for (const [piece] of html.matchAll(/<!--[\s\S]*?-->|<![^>]*>|<\/?[\w:-]+(?:\s+[^>]*?)?\/?>|[^<]+/gu)) {
      if (piece.startsWith('<!')) continue
      if (piece.startsWith('</')) { stack.pop(); continue }
      const markup = /^<([\w:-]+)([\s\S]*?)\/?>(?:)$/u.exec(piece)
      if (!markup) { stack.at(-1)!.appendText(piece); continue }
      const [, tag, attrs] = markup
      const node = createControl(tag)
      for (const [, name, double, single, bare] of attrs.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu)) {
        node.setAttribute(name, (double ?? single ?? bare ?? '').replaceAll('&amp;', '&'))
      }
      if (node.getAttribute('name') === 'usage-query-token') node.content = token
      stack.at(-1)!.append(node)
      if (!voidTags.has(tag) && !piece.endsWith('/>')) stack.push(node)
    }
  } else {
    const html = createControl('html')
    html.append(createControl('body'))
    root.append(html)
  }
  const documentElement = root.querySelector('html')!
  const body = root.querySelector('body')!
  function getElementById(id: string) {
    const existing = root.querySelector(`#${id}`)
    if (existing || html) return existing
    const created = Object.assign(createControl('div'), { id })
    body.append(created)
    return created
  }
  const document = Object.assign(new EventTarget(), { documentElement, body, hidden: false, getElementById,
    querySelectorAll: (selector: string) => root.querySelectorAll(selector), querySelector: (selector: string) => root.querySelector(selector),
    createElement: createControl, createElementNS: (_namespace: string, tag: string) => createControl(tag) })
  Object.defineProperty(document, 'activeElement', { enumerable: true, get: () => activeElement })
  function control(id: string) {
    const node = getElementById(id)
    if (!node) throw new Error(`Missing element #${id}`)
    return node
  }
  return { control, document: document as typeof document & { readonly activeElement: Control | undefined } }
}

function part(row: Control, selector: string) {
  const match = row.querySelector(selector)
  if (!match) throw new Error(`Missing ${selector} in ${row.id || row.className}`)
  return match
}

function dashboardHarness(search = '', settings: { embedded?: boolean; preferences?: Map<string, string>; token?: string; lang?: string } = {}) {
  const { control, document } = documentHarness(dashboardHtml, settings.token)
  // Interaction fixtures start after the host has revealed the page.
  if (!settings.embedded) document.documentElement.hidden = false
  const requests: { path: string; init: RequestInit; pending: PromiseWithResolvers<Response>; settled: boolean }[] = []
  const displayReads: typeof requests = []
  const origin = 'https://fixture.example'
  const location = { href: `${origin}/dashboard/${search}`, pathname: '/dashboard/', search, reloads: 0, reload() { this.reloads++ } }
  const messages: { id: number; method: string; params?: unknown }[] = []
  const preferences = settings.preferences ?? new Map<string, string>()
  const storage = { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value) }
  const matchMedia = () => Object.assign(new EventTarget(), { matches: false })
  const window = Object.assign(new EventTarget(), { localStorage: storage, sessionStorage: storage, matchMedia,
    parent: { postMessage(message: typeof messages[number]) { messages.push(message) } } })
  if (!settings.embedded) Object.defineProperty(window, 'parent', { value: window })
  const timers = new Map<number, { fn: () => void; delay: number; due: number }>()
  let nextTimer = 0
  let elapsed = 0
  let currentTime = Date.parse(observedAt)
  class Clock extends Date {
    constructor(value?: string | number) { super(value ?? currentTime) }
    static now() { return currentTime }
  }
  class Observer { observe() {} }
  const historyEntries = [search]
  let historyIndex = 0
  function navigate(search: string) { location.search = search; location.href = `${origin}/dashboard/${search}` }
  const lang = settings.lang ?? 'en-US'
  runInNewContext(settings.embedded ? scripts : connectedScripts, { window, document, navigator: { language: lang, languages: [lang] }, AbortController, AbortSignal, URL, URLSearchParams,
    Event, Date: Clock, performance: { now: () => elapsed }, Intl, location, matchMedia, ResizeObserver: Observer, MutationObserver: Observer,
    getComputedStyle: (node: Control) => node.style,
    history: {
      replaceState(_state: unknown, _title: string, search: string) { historyEntries[historyIndex] = search; navigate(search) },
      pushState(_state: unknown, _title: string, search: string) { historyEntries.splice(++historyIndex, Infinity, search); navigate(search) },
    },
    setTimeout(fn: () => void, delay: number) { timers.set(++nextTimer, { fn, delay, due: elapsed + delay }); return nextTimer }, clearTimeout(id: number) { timers.delete(id) },
    fetch(path: string, init: RequestInit) {
      const pending = Promise.withResolvers<Response>()
      const queue = path === '../api/usage-display' ? displayReads : requests
      queue.push({ path, init, pending, settled: false })
      return pending.promise
    },
  })
  document.dispatchEvent(new Event('DOMContentLoaded'))
  const endpoint = (index: number) => new URL(requests[index].path, location.href).pathname.slice('/api/'.length)
  return { control, document, requests, displayReads, location, timers, messages, historyEntries,
    bridge(message: object, sender = window.parent, senderOrigin = origin) {
      window.dispatchEvent(Object.assign(new Event('message'), { origin: senderOrigin, source: sender, data: { magpie: 1, ...message } }))
    },
    setClock(value: string) { currentTime = Date.parse(value) },
    async advance(ms: number) {
      const end = elapsed + ms
      while (true) {
        const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0]
        if (!next) break
        const [id, timer] = next
        currentTime += timer.due - elapsed
        elapsed = timer.due
        timers.delete(id)
        timer.fn()
        await Bun.sleep(0)
      }
      currentTime += end - elapsed
      elapsed = end
      await Bun.sleep(0)
    },
    focus() { window.dispatchEvent(new Event('focus')) },
    visibility(visible: boolean) { document.hidden = !visible; document.dispatchEvent(new Event('visibilitychange')) },
    back() { navigate(historyEntries[--historyIndex]); window.dispatchEvent(new Event('popstate')) },
    click(target: string | Control) { const node = typeof target === 'string' ? control(target) : target; if (!node.disabled) node.dispatchEvent(new Event('click', { cancelable: true })) },
    press(target: string | Control, key: string) {
      const node = typeof target === 'string' ? control(target) : target
      node.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }))
    },
    change(id: string, value: string) { control(id).value = value; control(id).dispatchEvent(new Event('change')) },
    input(id: string, value: string) { control(id).value = value; control(id).dispatchEvent(new Event('input')) },
    endpoint,
    pending(path: string) {
      const index = requests.findIndex((entry, index) => !entry.settled && !entry.init.signal?.aborted && endpoint(index) === path)
      if (index < 0) throw new Error(`No pending request for ${path}`)
      return index
    },
    params(index: number) { return Object.fromEntries(new URL(requests[index].path, location.href).searchParams) },
    search() { return Object.fromEntries(new URLSearchParams(location.search)) },
    async reply(index: number, data: unknown, status = 200) { requests[index].settled = true; requests[index].pending.resolve(Response.json(data, { status })); await Bun.sleep(0) },
    async reject(index: number) { requests[index].settled = true; requests[index].pending.reject(new TypeError('synthetic network interruption')); await Bun.sleep(0) },
    async retryPending() {
      const retry = [...timers.values()].filter(timer => timer.delay === 1500)
      expect(retry).toHaveLength(1)
      retry[0].fn()
      await Bun.sleep(0)
    },
    async replyDisplay(index: number, chineseUnits: boolean | null) {
      displayReads[index].pending.resolve(Response.json({ chineseUnits })); await Bun.sleep(0)
    },
  }
}

type Harness = ReturnType<typeof dashboardHarness>
async function loadRequests(ui: Harness, data = usageData()) {
  await ui.reply(ui.pending('usage'), data)
  await ui.reply(ui.pending('usage/heatmap'), yearData())
  await ui.reply(ui.pending('usage/hours'), hourlyData())
}
function tileValue(ui: Harness, id: string, index: number) { return part(ui.control(id).children[index], '.metric-value').textContent }
function tableRows(ui: Harness, id: string) { return part(ui.control(id), 'tbody').children }
function pickerValues(ui: Harness) { return ui.control('filter-options').children.map(node => node.dataset.value) }

describe('dashboard page', () => {
  test('draws monotone curves through peaks, preserves gaps and closes measured bands at zero', () => {
    const chartPath = runInNewContext(`${read('ui/dashboard/charts.js')}\nchartPath`, {
      byId: () => new EventTarget(), window: new EventTarget(),
    }) as (values: (number | null)[], max: number, width: number, height: number, inset: number, mode?: 'line' | 'curve' | 'area') => string
    expect(chartPath([0, 10, 0, 5], 10, 120, 100, 0, 'curve')).toBe('M0.00 100.00C13.33 50.00 26.67 0.00 40.00 0.00C53.33 0.00 66.67 100.00 80.00 100.00C93.33 100.00 106.67 75.00 120.00 50.00')
    const values = [0, 10, null, 5, null, 2, 4]
    expect(chartPath(values, 10, 120, 100, 0, 'curve')).toBe('M0.00 100.00C6.67 66.67 13.33 33.33 20.00 0.00M60.00 50.00h0.1M100.00 80.00C106.67 73.33 113.33 66.67 120.00 60.00')
    expect(chartPath(values, 10, 120, 100, 0, 'area')).toBe('M0.00 100.00C6.67 66.67 13.33 33.33 20.00 0.00L20.00 100.00L0.00 100.00ZM100.00 80.00C106.67 73.33 113.33 66.67 120.00 60.00L120.00 100.00L100.00 100.00Z')
    expect(chartPath(values, 10, 120, 100, 0)).toBe('M0.00 100.00L20.00 0.00M60.00 50.00h0.1M100.00 80.00L120.00 60.00')
    expect(chartPath([5], 10, 120, 100, 0)).toBe('M60.00 50.00h0.1')
    expect(chartPath([null, null], 0, 120, 100, 0)).toBe('')
  })

  test('fast first reads and refreshes show real results without a loading frame', async () => {
    for (const view of ['overview', 'requests', 'sessions', 'context']) {
      for (const delay of [50, 100, 199]) {
        const ui = dashboardHarness(`?view=${view}`)
        const path = view === 'sessions' ? 'usage/sessions' : 'usage'
        const data = view === 'sessions' ? sessionData() : usageData()
        await ui.advance(delay)
        expect(ui.control('results').hidden).toBe(true)
        expect(ui.control(view).classList.contains('loading')).toBe(false)
        expect(ui.control('refresh').classList.contains('reading')).toBe(false)
        await ui.reply(ui.pending(path), data)
        expect(ui.control('results').hidden).toBe(false)
        expect(ui.control(view).querySelector('.skeleton')).toBeNull()
        if (view === 'requests') {
          expect(ui.control('hours-table').hidden).toBe(true)
          await ui.reply(ui.pending('usage/heatmap'), yearData())
          await ui.reply(ui.pending('usage/hours'), hourlyData())
          expect(ui.control('hours-table').hidden).toBe(false)
        }
        const node = part(ui.control(view), view === 'overview' ? '.device-card' : view === 'context' ? '.context-card' : '.metric-value')
        ui.click('refresh')
        await ui.advance(delay)
        expect(ui.control('refresh').classList.contains('reading')).toBe(false)
        expect(ui.control(view).contains(node)).toBe(true)
        await ui.reply(ui.pending(path), data)
        if (view === 'requests') {
          await ui.reply(ui.pending('usage/heatmap'), yearData())
          await ui.reply(ui.pending('usage/hours'), hourlyData())
        }
        expect(ui.control(view).contains(node)).toBe(true)
        expect(ui.timers.size).toBe(0)
      }
    }
  })

  test('keeps first loading visible for 150 ms only when it appeared', async () => {
    for (const view of ['overview', 'requests', 'sessions', 'context']) {
      for (const delay of [250, 1000]) {
        const ui = dashboardHarness(`?view=${view}`)
        const path = view === 'sessions' ? 'usage/sessions' : 'usage'
        await ui.advance(delay)
        expect(ui.control(view).classList.contains('loading')).toBe(true)
        await ui.reply(ui.pending(path), view === 'sessions' ? sessionData() : usageData())
        if (delay === 250) {
          expect(ui.control(view).classList.contains('loading')).toBe(true)
          await ui.advance(99)
          expect(ui.control(view).classList.contains('loading')).toBe(true)
          await ui.advance(1)
        }
        expect(ui.control(view).classList.contains('loading')).toBe(false)
        expect(ui.control('read-at').dateTime).toBe(new Date(Date.parse(observedAt) + delay).toISOString())
        if (view === 'requests') {
          await ui.reply(ui.pending('usage/heatmap'), yearData())
          await ui.reply(ui.pending('usage/hours'), hourlyData())
        }
        expect(ui.timers.size).toBe(0)
      }
    }
  })

  test('delays the first hourly list independently and cancels the minimum hold on tab changes', async () => {
    const ui = dashboardHarness('?view=requests')
    await ui.advance(50)
    await ui.reply(ui.pending('usage'), usageData())
    const metric = ui.control('request-strip').children[0]
    await ui.reply(ui.pending('usage/heatmap'), yearData())
    await ui.advance(199)
    expect(ui.control('hours-table').hidden).toBe(true)
    await ui.advance(1)
    expect(ui.control('hours-table').querySelectorAll('.led-sk')).toHaveLength(5)
    await ui.advance(50)
    await ui.reply(ui.pending('usage/hours'), hourlyData())
    expect(ui.control('hours-table').querySelectorAll('.led-sk')).toHaveLength(5)
    await ui.advance(99)
    expect(ui.control('hours-table').querySelectorAll('.led-sk')).toHaveLength(5)
    await ui.advance(1)
    expect(tableRows(ui, 'hours-table')).toHaveLength(1)
    expect(ui.control('request-strip').children[0]).toBe(metric)
    ui.click('view-context')
    await ui.advance(250)
    expect(ui.control('context-cards').textContent).toBe('Reading context statistics…')
    await ui.reply(ui.pending('usage'), usageData())
    ui.click('view-sessions')
    await ui.advance(50)
    await ui.reply(ui.pending('usage/sessions'), sessionData())
    await ui.advance(200)
    expect(ui.control('sessions').hidden).toBe(false)
    expect(ui.control('context').hidden).toBe(true)
    expect(ui.control('context-cards').querySelector('.context-card')).toBeNull()
    expect(ui.timers.size).toBe(0)
  })

  test('keeps context results through a slow filter change and failure', async () => {
    const ui = dashboardHarness('?view=context')
    await ui.reply(0, usageData())
    const card = part(ui.control('context-cards'), '.context-card')
    const timestamp = ui.control('read-at').dateTime
    ui.click('period-30d')
    await ui.advance(1000)
    expect(ui.control('context-cards').contains(card)).toBe(true)
    expect(ui.control('read-at').dateTime).toBe(timestamp)
    expect(ui.control('context').classList.contains('loading')).toBe(false)
    await ui.reply(ui.pending('usage'), {}, 500)
    expect(ui.control('context-cards').contains(card)).toBe(true)
    expect(ui.control('notice').textContent).toContain('last successful result')
    ui.click('retry')
    await ui.reply(ui.pending('usage'), usageData())
    expect(ui.control('context-cards').querySelector('.context-card')).not.toBeNull()
    expect(ui.control('notice').textContent).toBe('')
  })

  test('uses the native loading structure of each dashboard view', async () => {
    const ui = dashboardHarness()
    const pending = async (view: string) => {
      expect(ui.control('results').hidden).toBe(true)
      await ui.advance(199)
      expect(ui.control('results').hidden).toBe(true)
      await ui.advance(1)
      expect(ui.control('results').hidden).toBe(false)
      expect(ui.control('results').getAttribute('aria-busy')).toBe('true')
      expect(ui.control(view).hidden).toBe(false)
      expect(ui.control('notice').textContent).toBe('')
      expect(ui.control('scope-time').hidden).toBe(true)
      expect(ui.control(view).classList.contains('loading')).toBe(true)
    }
    await pending('overview')
    expect(ui.control('device-cards').querySelectorAll('.skeleton-card')).toHaveLength(2)
    expect(ui.control('device-cards').querySelectorAll('.skeleton')).toHaveLength(6)
    ui.click('view-requests')
    await pending('requests')
    expect(ui.control('request-strip').hidden).toBe(true)
    expect(ui.control('request-trend').closest('section')!.hidden).toBe(true)
    expect(ui.control('year-heatmap').closest('section')!.hidden).toBe(true)
    expect(ui.control('hours-table').querySelectorAll('.led-sk')).toHaveLength(5)
    await ui.reply(ui.pending('usage'), usageData())
    expect(ui.control('request-strip').hidden).toBe(true)
    await ui.advance(150)
    expect(ui.control('request-strip').hidden).toBe(false)
    expect(ui.control('request-trend').closest('section')!.hidden).toBe(false)
    expect(ui.control('year-heatmap').closest('section')!.hidden).toBe(true)
    expect(ui.control('hours-table').querySelectorAll('.led-sk')).toHaveLength(5)
    expect(ui.control('year-heatmap').getAttribute('aria-busy')).toBe('true')
    expect(ui.control('hours-table').getAttribute('aria-busy')).toBe('true')
    ui.click('view-sessions')
    await pending('sessions')
    expect(ui.control('session-strip').querySelectorAll('.loading-kpi')).toHaveLength(6)
    expect(ui.control('detail-rows').querySelectorAll('.sess-sk')).toHaveLength(4)
    expect(ui.control('session-trend').closest('section')!.hidden).toBe(true)
    expect(ui.control('sessions').querySelector('.session-grid')!.hidden).toBe(true)
    await ui.reply(ui.pending('usage/sessions'), {}, 500)
    expect(ui.control('retry').hidden).toBe(false)
    expect(ui.control('results').getAttribute('aria-busy')).toBe('false')
    ui.click('view-context')
    await pending('context')
    expect(ui.control('context-cards').textContent).toBe('Reading context statistics…')
    expect(ui.control('context-cards').querySelector('.context-card')).toBeNull()
    await ui.reply(ui.pending('usage'), {}, 500)
    expect(ui.control('context-cards').textContent).toBe('')
    expect(ui.control('retry').hidden).toBe(false)
  })

  test('keeps requests dimmed and sessions unchanged while different filters are read', async () => {
    const ui = dashboardHarness('?view=requests')
    await loadRequests(ui)
    const metric = ui.control('request-strip').children[0]
    const hour = tableRows(ui, 'hours-table')[0]
    const cell = ui.control('year-cell-1')
    const timestamp = ui.control('read-at').dateTime
    ui.change('model', 'model:gpt-5')
    expect(ui.control('requests').classList.contains('led-pending')).toBe(false)
    await ui.advance(199)
    expect(ui.control('requests').classList.contains('led-pending')).toBe(false)
    await ui.advance(1)
    expect(ui.control('requests').classList.contains('led-pending')).toBe(true)
    expect(ui.control('request-strip').children[0]).toBe(metric)
    expect(tableRows(ui, 'hours-table')[0]).toBe(hour)
    expect(ui.control('year-cell-1')).toBe(cell)
    expect(ui.control('read-at').dateTime).toBe(timestamp)
    await ui.reply(ui.pending('usage'), usageData({ model: 'gpt-5' }))
    expect(ui.control('requests').classList.contains('led-pending')).toBe(false)
    expect(ui.control('hours-table').classList.contains('led-pending')).toBe(true)
    expect(tableRows(ui, 'hours-table')[0]).toBe(hour)
    expect(ui.control('hours-pages').hidden).toBe(false)
    expect(ui.control('hours-next').disabled).toBe(true)
    expect(ui.control('year-cell-1')).toBe(cell)
    await ui.reply(ui.pending('usage/hours'), hourlyData(null, 3))
    await ui.reply(ui.pending('usage/heatmap'), yearData())
    expect(ui.control('hours-table').classList.contains('led-pending')).toBe(false)
    expect(tableRows(ui, 'hours-table')[0]).not.toBe(hour)
    ui.click('view-sessions')
    await ui.reply(ui.pending('usage/sessions'), sessionData())
    const session = ui.control('session-strip').children[0]
    const row = ui.control('detail-rows').children[0]
    ui.click('period-30d')
    expect(ui.control('session-strip').children[0]).toBe(session)
    expect(ui.control('detail-rows').children[0]).toBe(row)
    expect(ui.control('sessions').classList.contains('led-pending')).toBe(false)
    await ui.reply(ui.pending('usage/sessions'), {}, 500)
    expect(ui.control('session-strip').children[0]).toBe(session)
    expect(ui.control('notice').textContent).toContain('last successful result')
    ui.click('retry')
    await ui.reply(ui.pending('usage/sessions'), sessionData())
    expect(ui.control('results').getAttribute('aria-busy')).toBe('false')
  })

  test('keeps unchanged query nodes and delays refresh feedback until 200 ms', async () => {
    const ui = dashboardHarness('?view=requests')
    const refresh = ui.control('refresh')
    expect(refresh.classList.contains('reading')).toBe(false)
    expect([...ui.timers.values()].some(timer => timer.delay === 200)).toBe(true)
    await loadRequests(ui)
    expect(refresh.classList.contains('reading')).toBe(false)
    expect(ui.timers.size).toBe(0)
    const metric = ui.control('request-strip').children[0]
    const trend = ui.control('request-trend-plot')
    const yearCell = ui.control('year-cell-1')
    const hourlyRow = tableRows(ui, 'hours-table')[0]
    yearCell.focus()
    const selected = ui.control('year-point').textContent
    const unchanged = () => {
      expect(ui.control('request-strip').children[0]).toBe(metric)
      expect(ui.control('request-trend-plot')).toBe(trend)
      expect(ui.control('year-cell-1')).toBe(yearCell)
      expect(tableRows(ui, 'hours-table')[0]).toBe(hourlyRow)
      expect(ui.document.activeElement).toBe(yearCell)
      expect(ui.control('year-point').textContent).toBe(selected)
    }
    ui.setClock('2026-11-27T10:02:00.000Z')
    ui.click('refresh')
    expect(refresh.classList.contains('reading')).toBe(false)
    unchanged()
    await ui.reply(ui.pending('usage'), usageData())
    unchanged()
    await ui.reply(ui.pending('usage/heatmap'), yearData())
    expect(refresh.classList.contains('reading')).toBe(false)
    await ui.reply(ui.pending('usage/hours'), hourlyData())
    unchanged()
    expect(ui.control('read-at').dateTime).toBe('2026-11-27T10:02:00.000Z')
    expect(refresh.classList.contains('reading')).toBe(false)

    ui.setClock('2026-11-27T10:03:00.000Z')
    ui.focus()
    expect(refresh.classList.contains('reading')).toBe(false)
    await ui.advance(200)
    expect(refresh.classList.contains('reading')).toBe(true)
    const stale = ui.pending('usage')
    ui.visibility(false)
    expect(refresh.classList.contains('reading')).toBe(false)
    ui.visibility(true)
    await ui.reply(stale, usageData())
    expect(ui.control('results').getAttribute('aria-busy')).toBe('true')
    expect([...ui.timers.values()].some(timer => timer.delay === 200)).toBe(true)
    await loadRequests(ui)
    expect(refresh.classList.contains('reading')).toBe(false)
    unchanged()
  })

  test('loads the real four-tab entry and presents device capacity, usage and sync state', async () => {
    const ui = dashboardHarness('?view=invalid&period=invalid&agent=codex&model=gpt-5')
    const views = ['overview', 'requests', 'sessions', 'context']
    const tabs = ui.document.querySelectorAll('[role="tab"]')
    expect(tabs.map(tab => tab.id)).toEqual(views.map(view => `view-${view}`))
    expect(tabs.map(tab => tab.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false', 'false'])
    expect(tabs.map(tab => tab.tabIndex)).toEqual([0, -1, -1, -1])
    expect(views.map(view => ui.control(view).getAttribute('aria-labelledby'))).toEqual(views.map(view => `view-${view}`))
    expect(views.map(view => ui.control(view).hidden)).toEqual([false, true, true, true])
    expect(ui.control('agent').hidden).toBe(true)
    expect(ui.control('model').hidden).toBe(true)
    expect(ui.params(0)).toEqual({ period: '7d' })
    expect(ui.requests[0].init).toMatchObject({ headers: { 'X-Magpie-Usage-Query': queryToken }, cache: 'no-store', credentials: 'omit', redirect: 'error' })
    await ui.reply(0, usageData())
    expect(ui.control('results').hidden).toBe(false)
    expect(ui.control('results').getAttribute('aria-busy')).toBe('false')
    const cards = ui.control('device-cards').children
    expect(cards).toHaveLength(3)
    expect(cards.map(card => part(card, '.device-status').dataset.status)).toEqual(['current', 'offline', 'new'])
    expect(part(cards[0], '.device-capacity').children.map(fact => fact.children[1].textContent)).toEqual(['0', '0', '7', '2'])
    expect(part(cards[1], '.device-capacity').children.map(fact => fact.children[1].textContent)).toEqual(['—', '—', '—', '—'])
    expect(part(cards[1], '.device-capacity').querySelector('.skeleton')).toBeNull()
    expect(part(cards[1], '.coverage-partial').textContent).toContain('Coverage')
    expect(part(part(cards[0], '.device-usage-info'), '.device-meta').textContent).toContain('Sampled at')
    expect(part(part(cards[0], '.device-usage-chart'), '.sparkline-path').getAttribute('d')).toMatch(/^M[\d. ]+L[\d. ]+$/u)
    expect(part(cards[2], '.device-usage-values').textContent).toContain('Preparing')
    ui.click('period-30d')
    const pendingCards = ui.control('device-cards').children
    expect(pendingCards).toEqual(cards)
    await ui.advance(250)
    expect(ui.control('device-cards').children).toEqual(cards)
    await ui.reply(ui.pending('usage'), usageData())
    expect(ui.control('device-cards').children).toHaveLength(3)
  })

  test('shows upgrade requirements supplied by usage data while preserving published usage', async () => {
    const ui = dashboardHarness()
    const data = usageData()
    await ui.reply(0, { ...data, sources: [data.sources[0],
      { ...data.sources[1], freshness: 'current', reportingIssue: 'source_update_required' },
      { ...data.sources[2], reportingIssue: 'center_update_required' }] })
    const cards = () => ui.control('device-cards').children
    expect(cards().map(card => part(card, '.device-status').textContent)).toEqual(['Connected', 'Source plugin update required', 'Hub plugin update required'])
    expect(cards().map(card => part(card, '.device-status').dataset.status)).toEqual(['current', 'source_update_required', 'center_update_required'])
    expect(ui.control('device-summary').textContent).toBe('1 of 3 connected')
    expect(part(cards()[1], '.device-usage').querySelector('.sparkline')).not.toBeNull()
    expect(part(cards()[2], '.device-usage-values').textContent).toBe('No published records yet')
    expect(ui.requests.map(request => new URL(request.path, ui.location.href).pathname)).toEqual(['/api/usage'])

    ui.click('refresh')
    await ui.reply(1, data)
    expect(cards().map(card => part(card, '.device-status').dataset.status)).toEqual(['current', 'offline', 'new'])
  })

  test('keeps the device registry available after filtering and carries the selected period into request navigation', async () => {
    const ui = dashboardHarness('?period=90d')
    await ui.reply(0, usageData())
    ui.click('source')
    expect(pickerValues(ui)).toEqual(['', 'local', waitingId, remoteId])
    expect(ui.document.activeElement).toBe(ui.control('filter-query'))
    ui.input('filter-query', 'windows')
    expect(pickerValues(ui)).toEqual([remoteId])
    ui.press('filter-query', 'Enter')
    expect(ui.document.activeElement).toBe(ui.control('source'))
    expect(ui.control('filter-menu').hidden).toBe(true)
    expect(ui.params(1)).toEqual({ period: '90d', sourceId: remoteId })
    await ui.reply(1, usageData({ sourceId: remoteId }))
    expect(ui.control('device-cards').children).toHaveLength(1)
    ui.click('source')
    expect(pickerValues(ui)).toContain('local')
    expect(pickerValues(ui)).toContain(waitingId)
    ui.press('filter-query', 'Escape')
    const target = ui.control(`device-requests-${remoteId}`)
    expect(Object.fromEntries(new URLSearchParams(target.href))).toMatchObject({ view: 'requests', sourceId: remoteId, period: '90d' })
    ui.click(target)
    expect(ui.control('view-requests').getAttribute('aria-selected')).toBe('true')
    expect(ui.document.activeElement).toBe(ui.control('view-requests'))
    expect(ui.params(2)).toEqual({ sourceId: remoteId, period: '90d' })
    expect(new URL(ui.control('settings').href, ui.location.href).searchParams.get('back')).toBe(ui.location.search)
    expect(new URL(ui.control('settings').href, ui.location.href).hash).toBe('#view=settings')
    expect(new URL(ui.control('register').href, ui.location.href).hash).toBe('#view=sources&add=')
  })

  test('restores independent tab filters, chart choices and browser back navigation', async () => {
    const preferences = new Map<string, string>()
    const ui = dashboardHarness('?view=requests&period=90d&sourceId=local&agent=codex&model=gpt-5&metric=speed&split=agent&chart=line&bucket=week&heat=cost', { preferences })
    const firstParams = { sourceId: 'local', agent: 'codex', model: 'gpt-5', period: '90d', bucket: 'week' }
    expect(ui.params(0)).toEqual(firstParams)
    ui.press('view-requests', 'ArrowRight')
    expect(ui.requests[0].init.signal?.aborted).toBe(true)
    expect(ui.document.activeElement).toBe(ui.control('view-sessions'))
    expect(ui.endpoint(1)).toBe('usage/sessions')
    expect(ui.params(1)).toEqual({ period: '7d', summary: '1' })
    expect(ui.control('model').hidden).toBe(true)
    expect(ui.control('agent').hidden).toBe(false)
    await ui.reply(1, sessionData())
    ui.click('period-30d')
    ui.change('agent', 'agent:claude')
    const sessionRequest = ui.pending('usage/sessions')
    expect(ui.params(sessionRequest)).toEqual({ agent: 'claude', period: '30d', summary: '1' })
    await ui.reply(sessionRequest, sessionData(sessionRows, { agent: 'claude' }))
    ui.click('week-calls')
    ui.click('session-top-cost')
    expect(ui.search()).toMatchObject({ view: 'sessions', period: '30d', agent: 'claude', week: 'calls', top: 'cost' })
    ui.press('view-sessions', 'End')
    expect(ui.control('view-context').getAttribute('aria-selected')).toBe('true')
    expect(ui.control('model').hidden).toBe(false)
    ui.click('view-requests')
    expect(ui.params(ui.pending('usage'))).toEqual(firstParams)
    expect(ui.search()).toMatchObject({ view: 'requests', metric: 'speed', split: 'agent', chart: 'line', bucket: 'week', heat: 'cost' })
    ui.back()
    expect(ui.control('view-context').getAttribute('aria-selected')).toBe('true')
    ui.back()
    expect(ui.search()).toMatchObject({ view: 'sessions', period: '30d', agent: 'claude', week: 'calls', top: 'cost' })
    const reopened = dashboardHarness(ui.location.search, { preferences })
    reopened.click('view-requests')
    expect(reopened.params(reopened.pending('usage'))).toEqual(firstParams)
  })

  test('renders the native metric strip, three trend splits and sortable model timing samples', async () => {
    const ui = dashboardHarness('?view=requests')
    await loadRequests(ui)
    const strip = ui.control('request-strip')
    expect(strip.children).toHaveLength(5)
    expect(strip.children.every(tile => tile.classList.contains('metric-block'))).toBe(true)
    expect(tileValue(ui, 'request-strip', 0)).toBe('2.5K')
    expect(part(strip.children[0], '.metric-value').getAttribute('data-exact')).toContain('2,458')
    expect(tileValue(ui, 'request-strip', 1)).toBe('5')
    expect(tileValue(ui, 'request-strip', 2)).toBe('$0.101+')
    expect(tileValue(ui, 'request-strip', 3)).toBe('10.5%')
    expect(strip.children[4].textContent).toContain('Samples 2')
    expect(ui.control('request-trend').parentElement).toBe(ui.control('request-rank').parentElement)
    expect(ui.control('request-trend').parentElement?.className).toBe('request-trend-body')
    const rankNames = () => ui.control('request-rank').children.map(item => part(item, '.rank-name').textContent)
    expect(rankNames()).toEqual(['claude-sonnet-4-6', 'gpt-5-mini', 'gpt-5'])
    expect(ui.control('request-rank').children.every(item => item.getAttribute('role') === 'listitem')).toBe(true)
    const bars = part(ui.control('request-trend'), '.trend-bars')
    expect(bars.children).toHaveLength(2)
    expect(bars.children[1].children.reduce((sum, piece) => sum + Number.parseFloat(piece.style.height), 0)).toBeCloseTo(100)
    const requestsBefore = ui.requests.length
    ui.click('split-agent')
    expect(rankNames()).toEqual(['Claude Code', 'Codex'])
    ui.click('split-device')
    expect(rankNames()).toEqual(['Windows fixture', 'Local hub'])
    ui.click('metric-flow')
    expect(rankNames()).toEqual(['Local hub', 'Windows fixture'])
    expect(part(ui.control('request-rank').children[0], '.rank-note').textContent).toContain('↑')
    expect(part(ui.control('request-rank').children[0], '.rank-value').textContent).toBe('3.5 KB')
    ui.click('metric-ttft')
    expect(rankNames()).toEqual(['Windows fixture', 'Local hub'])
    expect(part(ui.control('request-rank').children[0], '.rank-value').textContent).toBe('2.0 s')
    ui.click('metric-speed')
    expect(part(ui.control('request-rank').children[0], '.rank-value').textContent).toMatch(/^≥100/u)
    expect(ui.control('request-trend').querySelectorAll('.trend-mark').length).toBeGreaterThan(0)
    expect(ui.requests).toHaveLength(requestsBefore)
    const speedNames = () => tableRows(ui, 'speed-table').map(item => item.children[0].textContent)
    expect(speedNames()).toEqual(['gpt-5-mini', 'gpt-5', 'claude-sonnet-4-6'])
    expect(tableRows(ui, 'speed-table').at(-1)!.children[1].textContent).toBe('—')
    ui.click('speed-sort-rankTps')
    expect(speedNames()).toEqual(['gpt-5', 'gpt-5-mini', 'claude-sonnet-4-6'])
    expect(ui.document.activeElement).toBe(ui.control('speed-sort-rankTps'))
    expect(ui.control('speed-sort-rankTps').parentElement?.getAttribute('aria-sort')).toBe('ascending')
  })

  test('selects and clears a rank filter without losing the device, period or other facet options', async () => {
    const ui = dashboardHarness('?view=requests&sourceId=local&agent=codex&period=90d')
    await loadRequests(ui, usageData({ sourceId: 'local', agent: 'codex' }))
    const rank = 'request-rank-model-gpt-5'
    ui.click(rank)
    expect(ui.document.activeElement).toBe(ui.control('model'))
    expect(ui.params(ui.pending('usage'))).toEqual({ sourceId: 'local', agent: 'codex', model: 'gpt-5', period: '90d' })
    await ui.reply(ui.pending('usage'), usageData({ sourceId: 'local', agent: 'codex', model: 'gpt-5' }))
    expect(ui.control(rank).getAttribute('aria-pressed')).toBe('true')
    ui.click('model')
    expect(pickerValues(ui)).toContain('model:gpt-5-mini')
    ui.press('filter-query', 'Escape')
    ui.click(rank)
    expect(ui.params(ui.pending('usage'))).toEqual({ sourceId: 'local', agent: 'codex', period: '90d' })
  })

  test('distinguishes unpublished device data from a published interval with zero matching requests', async () => {
    const ui = dashboardHarness(`?view=requests&sourceId=${waitingId}`)
    await ui.reply(0, usageData({ sourceId: waitingId }))
    expect(tileValue(ui, 'request-strip', 0)).toBe('—')
    expect(ui.control('request-trend').textContent).toContain('Preparing usage data')
    await ui.reply(ui.pending('usage/hours'), { range, rows: [], nextPage: null })
    expect(ui.control('hours-table').textContent).toContain('No hourly totals')
    ui.change('source', 'local')
    ui.change('model', 'model:other')
    await ui.reply(ui.pending('usage'), usageData({ sourceId: 'local', model: 'other' }))
    expect(tileValue(ui, 'request-strip', 0)).toBe('0')
    expect(tileValue(ui, 'request-strip', 1)).toBe('0')
    expect(tileValue(ui, 'request-strip', 3)).toBe('—')
    expect(tileValue(ui, 'request-strip', 4)).toBe('—')
  })

  test('preserves the inspected chart bucket and focus across chart types and drills a full hour', async () => {
    const ui = dashboardHarness('?view=requests&chart=invalid&bucket=hour')
    const data = usageData()
    const to = '2026-11-27T01:37:00.000Z'
    await loadRequests(ui, { ...data, range: { ...range, to }, buckets: [data.buckets[0], { ...data.buckets[1], to }] })
    const plot = ui.control('request-trend-plot')
    plot.focus()
    ui.press(plot, 'Home')
    const inspected = plot.getAttribute('aria-valuetext')
    expect(plot.getAttribute('aria-valuenow')).toBe('1')
    const before = ui.requests.length
    ui.click('chart-line')
    const line = ui.control('request-trend-plot')
    expect(ui.document.activeElement).toBe(line)
    expect(line.getAttribute('aria-valuetext')).toBe(inspected)
    expect(line.querySelectorAll('.trend-line').length).toBeGreaterThan(1)
    expect(line.querySelectorAll('.trend-band')).toHaveLength(3)
    expect(line.querySelectorAll('.total-line')).toHaveLength(0)
    expect(line.querySelectorAll('.trend-line').every(path => path.getAttribute('d')?.includes('C'))).toBe(true)
    ui.click('metric-speed')
    expect(ui.control('request-trend-plot').querySelectorAll('.trend-band')).toHaveLength(0)
    expect(ui.control('request-trend-plot').querySelectorAll('.total-line')).toHaveLength(1)
    ui.click('metric-tokens')
    expect(ui.requests).toHaveLength(before)
    ui.press('request-trend-plot', 'End')
    expect(ui.control('request-trend-plot').getAttribute('aria-valuenow')).toBe('2')
    ui.click('chart-bars')
    expect(ui.control('request-trend-plot').getAttribute('aria-valuenow')).toBe('2')
    ui.click('request-trend-drill')
    expect(ui.params(ui.pending('usage'))).toEqual({ period: 'custom', from: middle, to: range.to })
    expect(ui.control('period-custom').getAttribute('aria-pressed')).toBe('true')
    expect(ui.document.activeElement).toBe(ui.control('period-custom'))
  })

  test('uses independent annual heatmap data and preserves its position across metrics and date drilling', async () => {
    const ui = dashboardHarness('?view=requests&sourceId=local&agent=codex&model=gpt-5&period=30d')
    await ui.reply(0, usageData({ sourceId: 'local', agent: 'codex', model: 'gpt-5' }))
    const annual = ui.pending('usage/heatmap')
    expect(ui.params(annual)).toEqual({ sourceId: 'local', agent: 'codex', model: 'gpt-5' })
    const data = yearData()
    await ui.reply(annual, data)
    await ui.reply(ui.pending('usage/hours'), hourlyData())
    const grid = part(ui.control('year-heatmap'), '.year-grid')
    expect(grid.querySelectorAll('.heatmap-cell')).toHaveLength(data.days.length)
    expect(data.days.length).toBeGreaterThanOrEqual(365)
    expect(ui.control('year-cell-0').style.gridArea).toBe('2 / 2')
    expect(ui.control('year-cell-7').style.gridArea).toBe('2 / 3')
    expect(ui.control('year-cell-0').getAttribute('data-level')).toBe('4')
    ui.control('year-cell-0').focus()
    ui.press('year-cell-0', 'ArrowDown')
    expect(ui.document.activeElement).toBe(ui.control('year-cell-1'))
    ui.control('year-heatmap').scrollLeft = 50
    ui.control('year-heatmap').dispatchEvent(new Event('scroll'))
    const before = ui.requests.length
    ui.click('heat-cost')
    expect(ui.control('year-cell-0').hasAttribute('data-unknown')).toBe(false)
    expect(ui.control('year-cell-1').hasAttribute('data-unknown')).toBe(true)
    expect(ui.control('year-heatmap').scrollLeft).toBe(50)
    expect(ui.control('year-cell-1').tabIndex).toBe(0)
    expect(ui.requests).toHaveLength(before)
    ui.click('year-cell-1')
    expect(ui.params(ui.pending('usage'))).toMatchObject({ sourceId: 'local', agent: 'codex', model: 'gpt-5', period: 'custom',
      from: data.days[1].from, to: new Date(data.days[1].to).toISOString() })
    await ui.reply(ui.pending('usage'), usageData({ sourceId: 'local', agent: 'codex', model: 'gpt-5' }))
    expect(ui.params(ui.pending('usage/heatmap'))).toEqual({ sourceId: 'local', agent: 'codex', model: 'gpt-5' })
  })

  test('renders lifetime session metrics, cached zero activity, all model ranks and native session titles', async () => {
    const ui = dashboardHarness('?view=sessions&model=gpt-5')
    expect(ui.endpoint(0)).toBe('usage/sessions')
    expect(ui.params(0)).toEqual({ period: '7d', summary: '1' })
    const data = sessionData([{ ...sessionRows[0], title: 'Synthetic session title' }, sessionRows[1]])
    await ui.reply(0, data)
    expect(ui.requests).toHaveLength(1)
    expect(ui.control('session-strip').children).toHaveLength(6)
    expect(tileValue(ui, 'session-strip', 0)).toBe('2')
    expect(tileValue(ui, 'session-strip', 4)).toBe('0 s')
    expect(tileValue(ui, 'session-strip', 5)).toBe('0')
    expect(ui.control('session-strip').children[4].textContent).toContain('2 of 3')
    expect(ui.control('session-model-rows').children).toHaveLength(3)
    expect(ui.control('detail-rows').textContent).toContain('Untitled session')
    expect(ui.control('detail-rows').textContent).toContain('Synthetic session title')
    expect(ui.control('session-top-rows').textContent).toContain('Synthetic session title')
    const [zero, unknown] = ui.control('detail-rows').children
    expect(part(zero, '.session-tokens').children[0].textContent).toBe('20')
    expect(part(zero, '.stat-fee').textContent).toBe('$0.000')
    expect(part(unknown, '.stat-fee').textContent).toBe('—')
    expect(ui.control('session-grain-note').textContent).toContain('when it occurred')
    ui.click('session-top-cost')
    expect(ui.control('session-top-rows').children).toHaveLength(1)
    ui.click('session-metric-count')
    expect(ui.control('session-grain-note').textContent).toContain('last active hour')
    ui.press('session-trend-plot', 'Home')
    const inspected = ui.control('session-trend-plot').getAttribute('aria-valuetext')
    const summary = ui.control('session-strip').textContent
    ui.click('rows-next')
    const page = ui.pending('usage/sessions')
    expect(ui.params(page)).toEqual({ period: '7d', page: 'session-cursor' })
    expect(ui.control('rows-next').disabled).toBe(true)
    await ui.reply(page, { range, rows: [pricedSession(999, 0.125)], nextPage: null })
    expect(ui.control('rows-page').textContent).toBe('Page 2')
    expect(ui.control('session-strip').textContent).toBe(summary)
    expect(ui.control('session-trend-plot').getAttribute('aria-valuetext')).toBe(inspected)
    expect(ui.control('rows-next').disabled).toBe(true)
    ui.click('rows-previous')
    expect(ui.params(ui.pending('usage/sessions'))).toEqual({ period: '7d' })
    await ui.reply(ui.pending('usage/sessions'), { range, rows: sessionRows, nextPage: 'session-cursor' })
    expect(ui.control('rows-page').textContent).toBe('Page 1')
  })

  test('uses native agent names and icons for remote sessions and rankings', async () => {
    const ui = dashboardHarness('?view=sessions')
    const agents = ['workbuddy', 'orca', 'cursor', 'other']
    const rows = agents.map(agent => ({ ...sessionRows[0], agent }))
    const data = sessionData(rows)
    data.facets.agents = agents
    data.summary.agents = rows.map(({ agent, totals }) => ({ agent, totals, count: 1 }))
    await ui.reply(0, data)
    const ranks = ui.control('session-agent-rows').children
    const recent = ui.control('detail-rows').children
    for (const [index, name, file] of [[0, 'WorkBuddy', 'workbuddy-color.svg'], [1, 'Orca', 'orca.png'], [2, 'Cursor CLI', 'cursor.svg']] as const) {
      for (const row of [ranks[index], recent[index]]) {
        expect(row.textContent).toContain(name)
        expect(part(row, '.stat-icon').getAttribute('aria-hidden')).toBe('true')
        expect(part(row, 'img').getAttribute('src')).toBe(`icons/${file}`)
      }
    }
    expect(part(recent[3], 'use').getAttribute('href')).toBe('#icon-generic')
    const mono = part(recent[2], 'img') as Control & { onload: () => void }
    mono.onload()
    expect(part(recent[2], '.brand-mask').style.getPropertyValue('--brand-image')).toBe('url("icons/cursor.svg")')
  })

  test('navigates session model ranking into the request tab with device, agent and period intact', async () => {
    const ui = dashboardHarness(`?view=sessions&period=30d&sourceId=${remoteId}&agent=claude`)
    await ui.reply(0, sessionData(sessionRows, { sourceId: remoteId, agent: 'claude' }))
    expect(tileValue(ui, 'session-strip', 4)).toBe('—')
    expect(tileValue(ui, 'session-strip', 5)).toBe('—')
    const model = part(ui.control('session-model-rows').children[0], '.group-link')
    ui.click(model)
    expect(ui.params(ui.pending('usage'))).toEqual({ sourceId: remoteId, agent: 'claude', model: 'claude-sonnet-4-6', period: '30d' })
    expect(ui.control('model').hidden).toBe(false)
    expect(ui.search()).toMatchObject({ view: 'requests', sourceId: remoteId, agent: 'claude', model: 'claude-sonnet-4-6' })
  })

  test('draws a full weekday-hour grid and retains the keyboard-selected slot when changing its metric', async () => {
    const ui = dashboardHarness('?view=sessions')
    await ui.reply(0, sessionData())
    const grid = part(ui.control('week-heatmap'), '.week-grid')
    expect(grid.querySelectorAll('.heatmap-cell')).toHaveLength(168)
    expect(ui.control('week-zone').textContent).toBe(range.timeZone)
    expect(ui.control('week-cell-15').tabIndex).toBe(0)
    expect(ui.control('week-cell-15').getAttribute('data-level')).toBe('4')
    expect(ui.control('week-cell-24').style.gridArea).toBe('2 / 2')
    ui.control('week-cell-15').focus()
    ui.press('week-cell-15', 'ArrowRight')
    expect(ui.document.activeElement).toBe(ui.control('week-cell-16'))
    ui.click('week-calls')
    expect(ui.control('week-cell-16').tabIndex).toBe(0)
    expect(ui.control('week-point').textContent).toContain('10')
    expect(ui.control('week-cell-16').getAttribute('data-level')).toBe('4')
    expect(ui.search().week).toBe('calls')
    expect(ui.requests).toHaveLength(1)
  })

  test('shows context prompt/output/cache/compaction coverage separately for each agent', async () => {
    const ui = dashboardHarness('?view=context')
    expect(ui.params(0)).toEqual({ period: '7d' })
    await ui.reply(0, usageData())
    expect(ui.requests).toHaveLength(1)
    const [claude, codex] = ui.control('context-cards').children
    expect(part(claude, '.context-head').textContent).toContain('Claude Code')
    expect(part(codex, '.context-head').textContent).toContain('Codex')
    const facts = (card: Control) => card.querySelectorAll('.context-fact').map(fact => fact.children[1].textContent)
    expect(facts(claude)).toEqual(['40', '—', '2.1K', '0×', '100', '—'])
    expect(facts(codex)).toEqual(['48', '10.5%', '270', '0.2×', '2', '0'])
    expect(codex.textContent).toContain('3 of 3')
    expect(claude.textContent).toContain('No compaction samples')
    const contextLines = part(codex, '.context-spark').querySelectorAll('.trend-line')
    expect(contextLines).toHaveLength(2)
    for (const line of contextLines) expect(line.getAttribute('d')).toMatch(/^M[\d. ]+L[\d. ]+$/u)
    ui.change('agent', 'agent:claude')
    expect(ui.params(ui.pending('usage'))).toEqual({ agent: 'claude', period: '7d' })
    await ui.reply(ui.pending('usage'), usageData({ agent: 'claude' }))
    expect(ui.control('context-cards').children).toHaveLength(1)
    ui.click('agent')
    expect(pickerValues(ui)).toContain('agent:codex')
  })

  test('declares the native split layout, five request metrics, two-column sessions and responsive narrow grids', () => {
    const { document, control } = documentHarness(dashboardHtml)
    const requestBody = part(control('requests'), '.request-trend-body')
    expect(requestBody.children.map(node => node.id)).toEqual(['request-trend', 'request-rank'])
    expect(part(control('sessions'), '.session-grid').children).toHaveLength(4)
    expect(control('request-strip').classList.contains('requests-strip')).toBe(true)
    expect(document.querySelectorAll('[role="tabpanel"]')).toHaveLength(4)
    const css = read('ui/dashboard/dashboard.css')
    expect(css).toMatch(/\.requests-strip[^{}]*\{[^}]*grid-template-columns:\s*repeat\(5,/u)
    expect(css).toMatch(/\.request-trend-body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+\d+px/u)
    expect(css).toMatch(/\.session-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,/u)
    expect(css).toMatch(/\.year-grid\s*\{[^}]*repeat\(53,/u)
    expect(css).toMatch(/\.week-grid\s*\{[^}]*repeat\(24,/u)
    expect(css).toMatch(/@media[^{}]*\{[\s\S]*?\.request-trend-body\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u)
    expect(css).toMatch(/@media[^{}]*\{[\s\S]*?\.session-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u)
  })

  test('preserves successful requests when annual or hourly reads fail and retries their own scopes', async () => {
    const ui = dashboardHarness('?view=requests&period=24h&sourceId=local')
    await ui.reply(0, usageData({ sourceId: 'local' }))
    const year = ui.pending('usage/heatmap')
    const hourly = ui.pending('usage/hours')
    await ui.reply(year, { error: { code: 'private-message' } }, 500)
    await ui.reply(hourly, { error: { code: 'query_token_invalid' } }, 403)
    expect(ui.control('results').hidden).toBe(false)
    expect(ui.control('results').getAttribute('aria-busy')).toBe('false')
    expect(tileValue(ui, 'request-strip', 1)).toBe('3')
    expect(ui.control('year-retry').hidden).toBe(false)
    expect(ui.control('year-notice').textContent).not.toContain('private-message')
    expect(ui.control('hours-reload').hidden).toBe(false)
    expect(ui.control('hours-retry').hidden).toBe(true)
    expect(ui.control('notice').textContent).toBe('')
    ui.click('year-retry')
    expect(ui.params(ui.pending('usage/heatmap'))).toEqual({ sourceId: 'local' })
    await ui.reply(ui.pending('usage/heatmap'), yearData())
    expect(ui.control('year-retry').hidden).toBe(true)
    ui.click('hours-reload')
    expect(ui.location.reloads).toBe(1)
  })

  test('keeps same-filter annual data and hourly rows visible after a secondary refresh failure', async () => {
    const ui = dashboardHarness('?view=requests&period=7d')
    await loadRequests(ui)
    ui.control('year-cell-1').focus()
    const selection = ui.control('year-point').textContent
    const firstHour = tableRows(ui, 'hours-table')[0].textContent
    ui.click('refresh')
    expect(ui.control('notice').textContent).toBe('')
    await ui.reply(ui.pending('usage'), usageData())
    expect(ui.control('year-notice').textContent).toBe('')
    expect(ui.control('hours-notice').textContent).toBe('')
    expect(ui.control('year-point').textContent).toBe(selection)
    expect(tableRows(ui, 'hours-table')[0].textContent).toBe(firstHour)
    await ui.reply(ui.pending('usage/heatmap'), {}, 500)
    await ui.reply(ui.pending('usage/hours'), {}, 500)
    expect(ui.control('year-notice').textContent).toContain('last successful result')
    expect(ui.control('hours-notice').textContent).toContain('last successful result')
    expect(ui.control('year-point').textContent).toBe(selection)
    expect(tableRows(ui, 'hours-table')[0].textContent).toBe(firstHour)
    expect(ui.control('notice').textContent).toBe('')
    ui.click('hours-retry')
    expect(ui.params(ui.pending('usage/hours'))).toEqual({ period: '7d' })
    await ui.reply(ui.pending('usage/hours'), hourlyData(null, 3))
    expect(ui.control('hours-notice').textContent).toBe('')
    expect(tableRows(ui, 'hours-table')[0].textContent).toContain('Windows fixture')
  })

  test('keeps the loaded session summary and rows when the next cursor expires its query authorization', async () => {
    const ui = dashboardHarness('?view=sessions&period=30d')
    await ui.reply(0, sessionData())
    const summary = ui.control('session-strip').textContent
    const rows = ui.control('detail-rows').textContent
    ui.click('rows-next')
    await ui.reply(ui.pending('usage/sessions'), {}, 403)
    expect(ui.control('rows-page').textContent).toBe('Page 1')
    expect(ui.control('session-strip').textContent).toBe(summary)
    expect(ui.control('detail-rows').textContent).toBe(rows)
    expect(ui.control('rows-reload').hidden).toBe(false)
    expect(ui.control('rows-retry').hidden).toBe(true)
    expect(ui.control('notice').textContent).toBe('')
    ui.click('rows-reload')
    expect(ui.location.reloads).toBe(1)
  })

  test('advances hourly cursor pages after temporary failures and refreshes an invalid cursor', async () => {
    const ui = dashboardHarness('?view=requests&period=today')
    await loadRequests(ui)
    const summary = ui.control('request-strip').textContent
    ui.click('hours-next')
    const page = ui.pending('usage/hours')
    expect(ui.params(page)).toEqual({ period: 'today', page: 'hour-cursor' })
    await ui.reject(page)
    expect(ui.control('hours-page').textContent).toBe('Page 1')
    expect(ui.control('hours-next').disabled).toBe(true)
    await ui.retryPending()
    const retry = ui.pending('usage/hours')
    expect(ui.requests[retry].path).toBe(ui.requests[page].path)
    await ui.reply(retry, hourlyData('hour-cursor-2', 3))
    expect(ui.control('hours-page').textContent).toBe('Page 2')
    expect(tableRows(ui, 'hours-table')[0].textContent).toContain('Windows fixture')
    expect(ui.control('request-strip').textContent).toBe(summary)
    ui.click('hours-next')
    await ui.reply(ui.pending('usage/hours'), { error: { code: 'invalid_page' } }, 400)
    expect(ui.params(ui.pending('usage'))).toEqual({ period: 'today' })
    await loadRequests(ui)
    expect(ui.control('hours-page').textContent).toBe('Page 1')
  })

  test('retains the last successful read time and cancels obsolete reads on filter, tab and visibility changes', async () => {
    const ui = dashboardHarness('?view=requests')
    await loadRequests(ui)
    const timestamp = ui.control('read-at').dateTime
    ui.setClock('2026-11-27T10:02:00.000Z')
    ui.click('refresh')
    expect(ui.control('results').hidden).toBe(false)
    expect(ui.control('results').getAttribute('aria-busy')).toBe('true')
    await ui.reply(ui.pending('usage'), {}, 500)
    expect(ui.control('read-at').dateTime).toBe(timestamp)
    expect(ui.control('notice').textContent).toContain('last successful result')
    expect(ui.control('retry').hidden).toBe(false)
    ui.click('retry')
    const stale = ui.pending('usage')
    ui.change('model', 'model:gpt-5')
    expect(ui.requests[stale].init.signal?.aborted).toBe(true)
    const latest = ui.pending('usage')
    await ui.reply(stale, usageData())
    expect(ui.control('results').hidden).toBe(false)
    expect(ui.control('notice').textContent).toBe('')
    expect(ui.control('requests').classList.contains('led-pending')).toBe(false)
    await ui.advance(200)
    expect(ui.control('requests').classList.contains('led-pending')).toBe(true)
    expect(ui.control('read-at').dateTime).toBe(timestamp)
    await ui.reply(latest, usageData({ model: 'gpt-5' }))
    expect(ui.control('requests').classList.contains('led-pending')).toBe(false)
    const annual = ui.pending('usage/heatmap')
    const hourly = ui.pending('usage/hours')
    ui.click('view-sessions')
    expect(ui.requests[annual].init.signal?.aborted).toBe(true)
    expect(ui.requests[hourly].init.signal?.aborted).toBe(true)
    await ui.reply(annual, yearData())
    await ui.reply(hourly, hourlyData())
    const session = ui.pending('usage/sessions')
    ui.visibility(false)
    expect(ui.requests[session].init.signal?.aborted).toBe(true)
    expect(ui.control('results').getAttribute('aria-busy')).toBe('false')
    ui.visibility(true)
    await ui.reply(ui.pending('usage/sessions'), sessionData())
    expect(ui.control('sessions').hidden).toBe(false)
    expect(ui.control('notice').textContent).toBe('')
  })

  test('bounds retries, cancels sleeping retries and offers reload for invalid query credentials', async () => {
    const ui = dashboardHarness('?view=sessions')
    for (let attempt = 0; attempt < 3; attempt++) {
      await ui.reply(ui.pending('usage/sessions'), {}, 503)
      await ui.retryPending()
    }
    await ui.reply(ui.pending('usage/sessions'), {}, 503)
    expect(ui.requests).toHaveLength(4)
    expect(ui.timers.size).toBe(0)
    expect(ui.control('retry').hidden).toBe(false)
    ui.click('retry')
    await ui.reply(ui.pending('usage/sessions'), {}, 503)
    expect([...ui.timers.values()].filter(timer => timer.delay === 1500)).toHaveLength(1)
    ui.click('period-24h')
    await Bun.sleep(0)
    expect([...ui.timers.values()].some(timer => timer.delay === 1500)).toBe(false)
    expect(ui.params(ui.pending('usage/sessions'))).toEqual({ period: '24h', summary: '1' })
    await ui.reply(ui.pending('usage/sessions'), {}, 403)
    expect(ui.control('reload').hidden).toBe(false)
    expect(ui.control('retry').hidden).toBe(true)
    ui.click('reload')
    expect(ui.location.reloads).toBe(1)
    const invalid = dashboardHarness('?view=context', { token: 'invalid' })
    await Bun.sleep(0)
    expect(invalid.requests).toHaveLength(0)
    expect(invalid.control('reload').hidden).toBe(false)
  })

  test('clears an unavailable device selection and retains the current period', async () => {
    const ui = dashboardHarness(`?view=requests&period=90d&sourceId=${remoteId}&model=gpt-5`)
    await ui.reply(0, { error: { code: 'source_not_found' } }, 404)
    expect(ui.params(ui.pending('usage'))).toEqual({ period: '90d', model: 'gpt-5' })
    await ui.reply(ui.pending('usage'), usageData({ model: 'gpt-5' }))
    expect(ui.control('source').value).toBe('')
    expect(ui.search().sourceId).toBeUndefined()
    expect(ui.control('notice').textContent).toContain('Showing all sources')
  })

  test('falls back from a rejected explicit grain while preserving time and dimension filters', async () => {
    const ui = dashboardHarness('?view=requests&period=all&bucket=hour&agent=codex')
    expect(ui.params(0)).toEqual({ period: 'all', bucket: 'hour', agent: 'codex' })
    await ui.reply(0, { error: { code: 'bucket_range_too_large' } }, 400)
    expect(ui.params(ui.pending('usage'))).toEqual({ period: 'all', agent: 'codex' })
    await ui.reply(ui.pending('usage'), { ...usageData({ agent: 'codex' }), grain: 'week' })
    expect(ui.control('grain').textContent).toBe('Weekly')
    expect(ui.params(ui.pending('usage/hours'))).toEqual({ period: 'all', agent: 'codex' })
    expect(ui.params(ui.pending('usage/heatmap'))).toEqual({ agent: 'codex' })
  })

  test('validates custom whole-hour controls in the center timezone and handles the skipped DST hour', async () => {
    const from = '2026-03-08T05:00:00.000Z'
    const to = '2026-03-09T04:00:00.000Z'
    const ui = dashboardHarness(`?${new URLSearchParams({ view: 'requests', period: 'custom', from, to })}`)
    await ui.reply(0, { ...usageData(), range: { from, to, timeZone: 'America/New_York' } })
    ui.click('period-custom')
    expect(ui.control('custom-range').hidden).toBe(false)
    const count = ui.requests.length
    ui.change('range-from-time', '02:00')
    ui.click('apply-clock')
    expect(ui.control('range-from-time').getAttribute('aria-invalid')).toBe('true')
    expect(ui.control('range-error').textContent).toContain('invalid')
    expect(ui.requests).toHaveLength(count)
    ui.change('range-from-time', '03:00')
    ui.click('apply-clock')
    expect(ui.params(ui.pending('usage'))).toEqual({ period: 'custom', from: '2026-03-08T07:00:00.000Z', to })
    expect(ui.control('custom-range').hidden).toBe(true)
    const recent = dashboardHarness()
    await recent.reply(0, usageData())
    recent.click('period-custom')
    recent.input('recent-hours', '1.5')
    recent.click('apply-hours')
    expect(recent.control('recent-hours').getAttribute('aria-invalid')).toBe('true')
    recent.input('recent-hours', '24')
    recent.press('recent-hours', 'Enter')
    expect(recent.params(recent.pending('usage'))).toEqual({ period: 'custom', from: '2026-11-26T10:00:00.000Z', to: observedAt })
  })

  test('formats native count and price boundaries while host unit and currency changes keep the cursor page', async () => {
    const ui = dashboardHarness('?view=sessions&sourceId=local', { embedded: true, lang: 'zh-CN' })
    expect(ui.document.documentElement.hidden).toBe(true)
    expect(ui.requests).toHaveLength(0)
    ui.bridge({ id: ui.messages[0].id, result: { dark: true, lang: 'zh-TW', visible: true } })
    await Bun.sleep(0)
    expect(ui.document.documentElement.hidden).toBe(false)
    expect(ui.document.documentElement.dataset.theme).toBe('dark')
    expect(ui.displayReads[0].init.headers).toEqual({ 'X-Magpie-Usage-Query': queryToken })
    await ui.replyDisplay(0, true)
    ui.bridge({ id: ui.messages[1].id, result: { currency: 'cny', rate: 2 } })
    await Bun.sleep(0)
    const rows = [pricedSession(9999, 0), pricedSession(10_000, 0.125), pricedSession(100_000_000, null)]
    await ui.reply(ui.pending('usage/sessions'), sessionData(rows))
    const rendered = () => ui.control('detail-rows').children
    expect(rendered().map(item => part(item, '.session-tokens').children[0].textContent)).toEqual(['9999', '1 萬', '1 億'])
    expect(rendered().map(item => part(item, '.stat-fee').textContent)).toEqual(['¥0.000', '¥0.250', '—'])
    ui.click('rows-next')
    await ui.reply(ui.pending('usage/sessions'), { range, rows: [pricedSession(123_456, 0.00012)], nextPage: null })
    expect(part(rendered()[0], '.session-tokens').children[0].textContent).toBe('12.3 萬')
    ui.bridge({ event: 'theme', data: { dark: false, lang: 'en' } }, { postMessage() {} })
    expect(ui.document.documentElement.dataset.theme).toBe('dark')
    ui.bridge({ event: 'theme', data: { dark: false, lang: 'en' } })
    expect(ui.document.documentElement.dataset.theme).toBe('light')
    expect(part(rendered()[0], '.session-tokens').children[0].textContent).toBe('123K')
    expect(part(rendered()[0], '.stat-fee').textContent).toBe('¥0.00024')
    expect(ui.control('source').value).toBe('local')
    expect(ui.requests).toHaveLength(2)
  })

  test('shows a host failure notice without starting dashboard reads when the bridge times out', async () => {
    const ui = dashboardHarness('', { embedded: true, lang: 'zh-CN' })
    expect(ui.requests).toHaveLength(0)
    await ui.advance(10_000)
    expect(ui.document.documentElement.getAttribute('data-host-failed')).toBe('')
    expect(ui.document.documentElement.hidden).toBe(false)
    expect(ui.document.body.querySelector('.host-failure')?.textContent).toBe('宿主尚未响应，请重新打开插件页。')
    expect(ui.requests).toHaveLength(0)
  })

  test('keeps the latest independent currency and unit reads through out-of-order host replies', async () => {
    const ui = dashboardHarness('?view=sessions&sourceId=local', { embedded: true, lang: 'zh-CN' })
    ui.bridge({ id: ui.messages[0].id, result: { dark: false, lang: 'zh', visible: true } })
    await Bun.sleep(0)
    await ui.replyDisplay(0, false)
    ui.bridge({ id: ui.messages[1].id, result: { currency: 'usd', rate: 0 } })
    await ui.reply(ui.pending('usage/sessions'), sessionData())
    ui.click('rows-next')
    await ui.reply(ui.pending('usage/sessions'), { range, rows: [pricedSession(123_456, 0.00012)], nextPage: null })
    const visible = { event: 'visibility', data: { visible: true } }
    ui.bridge(visible)
    ui.bridge(visible)
    await Bun.sleep(0)
    await ui.replyDisplay(2, true)
    ui.bridge({ id: ui.messages[3].id, result: { currency: 'cny', rate: 7 } })
    await ui.replyDisplay(1, false)
    ui.bridge({ id: ui.messages[2].id, result: { currency: 'usd', rate: 0 } })
    await Bun.sleep(0)
    const row = ui.control('detail-rows').children[0]
    expect(part(row, '.session-tokens').children[0].textContent).toBe('12.3 万')
    expect(part(row, '.stat-fee').textContent).toBe('¥0.00084')
    expect(ui.control('rows-previous').disabled).toBe(false)
    expect(ui.control('rows-next').disabled).toBe(true)
    expect(ui.control('source').value).toBe('local')
    expect(ui.requests).toHaveLength(2)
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
      navigator, performance, setTimeout, clearTimeout,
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

  test('shows actionable database recovery details for the hub and local collector', async () => {
    const { control } = mount('', async () => Response.json({ schema: 'magpie-usage-hub/status-v1', role: 'center', phase: 'ready',
      failure: { stage: 'state', code: 'ledger_version_unsupported' }, collectorPhase: 'blocked',
      collectorFailure: { stage: 'state', code: 'aggregate_rebuild_failed' } }))
    await Bun.sleep(0)
    expect(control('failure-label').hidden).toBe(false)
    expect(control('failure').textContent).toContain('中心数据库不可用，请保留现有数据')
    expect(control('collector-failure').textContent).toContain('请保留现有数据，核对本机汇总库')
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
