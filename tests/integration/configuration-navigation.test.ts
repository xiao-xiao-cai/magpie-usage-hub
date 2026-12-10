import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const navigationScript = readFileSync(new URL('../../ui/configuration-navigation.js', import.meta.url), 'utf8')
const optionsScript = readFileSync(new URL('../../page/options.js', import.meta.url), 'utf8')
const revision = '11111111-1111-4111-8111-111111111111'

class Element extends EventTarget {
  hidden = false
  href = ''
  attributes = new Map<string, string>()
  constructor(readonly id: string, readonly dataset: Record<string, string> = {}, private readonly document?: DocumentState) { super() }
  closest(selector: string) {
    if (selector === 'nav') return this.dataset.configView ? this : null
    if (selector.startsWith('#config-')) return this.dataset.panel === selector.slice('#config-'.length) ? this : null
    return null
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  removeAttribute(name: string) { this.attributes.delete(name) }
  focus() { if (this.document) this.document.activeElement = this }
}

class DocumentState extends EventTarget {
  hidden = false
  activeElement: Element | null = null
  readonly elements = new Map<string, Element>()
  getElementById(id: string) {
    if (!this.elements.has(id)) this.elements.set(id, new Element(id, {}, this))
    return this.elements.get(id)!
  }
}

const back = '?view=requests&period=30d&metric=speed&split=device&sourceId=local'
const backQuery = String(new URLSearchParams({ back }))

function harness(hash = '', search = `?${backQuery}`) {
  const document = new DocumentState()
  const location = {
    href: `http://127.0.0.1:3493/configuration/${search}${hash}`,
    hash,
    search,
    assigned: [] as string[],
    reloaded: 0,
    replace(value: string) { this.assigned.push(value); this.hash = value.startsWith('#') ? value : this.hash },
    assign(value: string) { this.assigned.push(value) },
    reload() { this.reloaded++ },
  }
  Object.assign(document.getElementById('configuration-workspace'), {
    querySelectorAll() { return links },
  })
  const links = ['settings', 'sources', 'status'].map(view => {
    const link = new Element(`${view}-link`, { configView: view }, document)
    link.href = `#view=${view}`
    return link
  })
  const panels = new Map(['sources', 'settings', 'status'].map(view => [view, document.getElementById(`config-${view}`)]))
  const dashboard = document.getElementById('back-dashboard')
  const window = Object.assign(new EventTarget(), {
    location,
    history: { replaceState(_state: unknown, _title: string, value: string) { location.hash = value } },
    usageHubHost: { connected: true, backSearch: () => back },
  })
  let currentView = ''
  const entered: string[] = []
  const left: string[] = []
  runInNewContext(`${optionsScript}\n;${navigationScript}`, {
    window, document, URL, URLSearchParams, AbortSignal, fetch: async () => new Response(), setTimeout,
  })
  const navigation = (window as typeof window & { usageHubConfig: {
    register(view: string, panel: { enter(route: object): void; leave(): void; needsLeave?(): boolean; confirmLeave?(): Promise<boolean> }): void
    reopenSources(): void
  } }).usageHubConfig
  for (const view of ['sources', 'settings', 'status']) navigation.register(view, {
    enter(route) { currentView = view; entered.push(`${view}:${JSON.stringify(route)}`) },
    leave() { left.push(view) },
  })
  document.dispatchEvent(new Event('DOMContentLoaded'))
  function route(hashValue: string, eventName = 'hashchange') {
    location.hash = hashValue
    window.dispatchEvent(new Event(eventName))
  }
  return { document, location, links, panels, dashboard, entered, left, route, navigation, get currentView() { return currentView } }
}

test('switches configuration panels and browser history without document navigation', () => {
  const ui = harness()
  expect(ui.currentView).toBe('settings')
  ui.route('#view=sources')
  ui.route('#view=settings')
  expect(ui.currentView).toBe('settings')
  expect(ui.panels.get('sources')?.hidden).toBe(true)
  expect(ui.panels.get('settings')?.hidden).toBe(false)
  ui.route('#view=status')
  expect(ui.currentView).toBe('status')
  ui.route('#view=sources', 'popstate')
  expect(ui.currentView).toBe('sources')
  expect(ui.left).toEqual(['settings', 'sources', 'settings', 'status'])
  expect(ui.location.assigned).toEqual([])
  expect(ui.dashboard.href).toBe(`http://127.0.0.1:3493/?${backQuery}`)
  expect(ui.links.find(link => link.dataset.configView === 'sources')?.attributes.get('aria-current')).toBe('page')
})

test('opens source and diagnostic deep links inside the shared configuration shell', () => {
  const sources = harness('#view=sources&add=')
  expect(sources.currentView).toBe('sources')
  expect(sources.entered[0]).toContain('"hash":"#add"')
  expect(sources.links[1].href).toBe('#view=sources&add=')
  sources.route('#view=settings')
  expect(sources.links[1].href).toBe('#view=sources&add=')
  const status = harness(`#view=status&revision=${revision}`)
  expect(status.currentView).toBe('status')
  expect(status.entered[0]).toContain(`"revision":"${revision}"`)
  expect(harness(`#add=${revision}`).entered[0]).toContain('"hash":""')
  expect(harness('#view=unrecognized&source=local').entered[0]).toContain('"hash":""')
})

test('guards history navigation away from dirty settings', async () => {
  const ui = harness('#view=settings')
  let dirty = true
  let allow = false
  ui.navigation.register('settings', { enter() {}, leave() {}, needsLeave: () => dirty, async confirmLeave() {
    if (allow) dirty = false
    return allow
  } })
  ui.route('#view=sources', 'popstate')
  await Bun.sleep(0)
  expect(ui.currentView).toBe('settings')
  expect(ui.location.hash).toBe('#view=settings')
  allow = true
  ui.route('#view=status', 'popstate')
  await Bun.sleep(0)
  expect(ui.currentView).toBe('status')
  expect(ui.location.hash).toBe('#view=status')
})

test('reopens sources with a new document and a normalized return location', () => {
  const fragment = `#view=sources&add=${revision}`
  const matching = harness(fragment)
  matching.navigation.reopenSources()
  expect(matching.location.reloaded).toBe(1)
  expect(matching.location.assigned).toEqual([])
  expect(matching.location.hash).toBe(fragment)

  const extra = harness(`${fragment}&unknown=fixture`, '?back=fixture&extra=fixture')
  extra.navigation.reopenSources()
  expect(extra.location.reloaded).toBe(0)
  expect(extra.location.assigned).toEqual([`http://127.0.0.1:3493/configuration/?${backQuery}${fragment}`])
})

test('the unavailable center entry opens the shared settings page and preserves the dashboard return', async () => {
  const entry = readFileSync(new URL('../../ui/entry.js', import.meta.url), 'utf8')
  const document = new DocumentState()
  const location = new URL(`http://127.0.0.1:3493/?revision=${revision}`)
  Object.assign(document, { querySelector: () => ({ content: 'no' }) })
  runInNewContext(entry, {
    window: { usageHubHost: { ready: Promise.resolve(true), backSearch: () => back }, usageHubLocale: { t: (text: string) => text, text() {} } },
    usageHubOptions: { revision: (value: string) => value, async serviceStatus() { return { role: 'center', loadedRevision: revision, phase: 'blocked' } } },
    URL, URLSearchParams, location, document, setTimeout,
  })
  await Bun.sleep(0)
  const link = document.getElementById('configure')
  expect(link.hidden).toBe(false)
  expect(link.href).toBe(`http://127.0.0.1:3493/configuration/?${backQuery}#view=settings`)
})
