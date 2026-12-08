import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const localization = [readFileSync(new URL('../../page/messages.js', import.meta.url), 'utf8'), readFileSync(new URL('../../page/i18n.js', import.meta.url), 'utf8')].join('\n;')
const navigator = { language: 'zh-CN', languages: ['zh-CN'] }
type Options = Record<string, unknown>
type ViewState = {
  result: string
  saved: Options | null
  writing: boolean
  refreshing: boolean
  pending: boolean
  differences?: string[]
}
type PageOptions = {
  revision(value: unknown): string
  createId(): string
  dashboardSearch(raw: unknown): string
  sourceFragment(raw: unknown): string
  pageServiceLink(service: unknown, current: string): string
  desktopEntryLink(value: string | null): string
  desktopSourceLink(current: string, port?: unknown): string
  settingsView(saved: Options): Options
  settingsPatch(draft: Options): Options
  sourcePatch(enrollmentFile: string, requestTimeoutSec?: number): Options
  reportAddress(draft: Options): string
  createSession(
    bridge: { get(): Promise<unknown>; set(value: Options): Promise<void> },
    publish: (state: ViewState) => void,
  ): {
    refresh(): Promise<void>
    submit(patch: Options): Promise<void>
    adoptLatest(): void
  }
}

test('previews the default or advanced report address without changing Options', () => {
  const draft = { ingestHost: '192.168.0.100', ingestPort: 3494, reportUrl: '' }
  expect(page.reportAddress(draft)).toBe('http://192.168.0.100:3494')
  expect(page.reportAddress({ ...draft, ingestHost: 'fd00::1', ingestPort: 80 })).toBe('http://[fd00::1]:80')
  expect(page.reportAddress({ ...draft, reportUrl: 'https://192.168.0.100' })).toBe('https://192.168.0.100:443')
  expect(page.reportAddress({ ...draft, ingestHost: '' })).toBe('')
  expect(page.reportAddress({ ...draft, ingestPort: undefined })).toBe('')
  expect(() => page.reportAddress({ ...draft, reportUrl: 'https://192.168.0.100/path' })).toThrow()
})

const source = readFileSync(new URL('../../page/options.js', import.meta.url), 'utf8')
const page = runInNewContext(`${source}\nusageHubOptions`, { crypto, URL, URLSearchParams, Intl }) as PageOptions
const revisionOne = '11111111-1111-4111-8111-111111111111'
const enrollmentFile = `${'a'.repeat(64)}.json`
const settings = { ingestHost: '', ingestPort: 3494, centerGatewayUrl: 'http://127.0.0.1:3425/',
  sourceAllowedCidrs: '', timeZone: 'Asia/Shanghai', requestTimeoutSec: 30,
}
const original = { schema: 2, enabled: true, center: settings, role: 'center', configRevision: revisionOne }
const configuration = readFileSync(new URL('../../page/configuration.js', import.meta.url), 'utf8')

async function settingsPage() {
  class Control extends EventTarget {
    checked = false
    disabled = false
    hidden = false
    href = ''
    value = ''
    textContent = ''
    attributes = new Map<string, string>()
    get valueAsNumber() { return this.value === '' ? NaN : Number(this.value) }
    setAttribute(name: string, value: string) { this.attributes.set(name, value) }
    removeAttribute(name: string) { this.attributes.delete(name) }
    replaceChildren() {}
    toggleAttribute() {}
  }
  const controls = new Map<string, Control>()
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control())
    return controls.get(id)!
  }
  let stored: typeof original = structuredClone(original)
  const writes: Options[] = []
  const writeTimes: number[] = []
  let beforeWrite: (() => Promise<unknown>) | undefined
  let afterWrite: (() => Promise<unknown>) | undefined
  let beforeRead: (() => Promise<unknown>) | undefined
  const navigations: string[] = []
  const service = 'https://usage.example.com/plugins/fixture/_magpie/service/'
  const back = new URLSearchParams({ back: '?view=requests&period=30d&sourceId=local&model=&chart=line&token=fixture' })
  const timers = new Map<number, () => void>()
  let nextTimer = 0
  let clock = 0
  runInNewContext(`${localization}\n;${configuration}`, {
    navigator,
    usageHubOptions: page,
    location: { href: "https://usage.example.com/plugins/fixture/settings.html" },
    document: { documentElement: {}, addEventListener() {}, getElementById: control, createElement: () => new Control() },
    window: {
      location: { href: `https://usage.example.com/plugins/fixture/settings.html?${back}`, assign: (url: string) => navigations.push(url) },
      magpie: { service, options: {
        async get() { await beforeRead?.(); return { ...stored } },
        async set(next: Options) { writes.push(next); writeTimes.push(clock); await beforeWrite?.(); stored = next as typeof original; await afterWrite?.() },
      } },
    },
    Event, URL, URLSearchParams, performance: { now: () => clock },
    setTimeout(callback: () => void, delay: number) {
      const id = ++nextTimer
      if (delay === 1500) timers.set(id, callback)
      if (delay <= 1000) queueMicrotask(() => { clock += delay; callback() })
      return id
    },
    clearTimeout(id: number) { timers.delete(id) },
  })
  await Bun.sleep(0)
  return {
    control, writes, writeTimes, navigations,
    get stored() { return stored },
    update(next: Options) { stored = { ...stored, ...next } },
    onWrite(handler?: () => Promise<unknown>) { beforeWrite = handler },
    afterWrite(handler: () => Promise<unknown>) { afterWrite = handler },
    onRead(handler?: () => Promise<unknown>) { beforeRead = handler },
    expireToast() { for (const callback of timers.values()) callback(); timers.clear() },
    edit(id: string, value: string, commit = true) {
      control(id).value = value
      control(id).dispatchEvent(new Event('input'))
      if (commit) control(id).dispatchEvent(new Event('change'))
    },
  }
}

function harness(initial: Options = original) {
  let stored: Options = { ...initial }
  let readNext: (() => Promise<unknown>) | undefined
  let rejectWrite = false
  let afterWrite: (() => void) | undefined
  const writes: Options[] = []
  const views: ViewState[] = []
  const session = page.createSession({
    async get() {
      const next = readNext
      readNext = undefined
      return next ? next() : { ...stored }
    },
    async set(value) {
      writes.push(value)
      if (rejectWrite) throw new Error('synthetic write error')
      stored = value
      afterWrite?.()
    },
  }, view => views.push(view))
  return {
    ...session,
    writes,
    get last() { return views.at(-1)! },
    update(next: Options) { stored = { ...stored, ...next } },
    nextRead(read: () => Promise<unknown>) { readNext = read },
    failWrite() { rejectWrite = true },
    afterWrite(run: () => void) { afterWrite = run },
  }
}

describe('plugin Options page', () => {
  test('validates the center listen address, CIDRs and local gateway before saving', () => {
    const defaults = { ...settings, reportUrl: '', centerGatewayUrl: '', requestTimeoutSec: '30', ingestPort: '' }
    expect(page.settingsView({})).toEqual(defaults)
    expect(page.settingsView(original)).toEqual({ ...defaults, centerGatewayUrl: settings.centerGatewayUrl, ingestPort: '3494' })
    expect(page.settingsPatch({ ...settings, reportUrl: '', ingestPort: undefined }).center).not.toHaveProperty('ingestPort')
    const draft = { ...settings, reportUrl: 'https://192.168.0.100:443', centerGatewayUrl: 'http://[::1]:3425', ingestHost: '192.168.0.100',
      sourceAllowedCidrs: '192.168.0.101/32  fd00::5/128', requestTimeoutSec: 60 }
    expect(page.settingsPatch(draft)).toEqual({ schema: 2, enabled: true, role: 'center', center: {
      ...draft, reportUrl: 'https://192.168.0.100/', centerGatewayUrl: 'http://[::1]:3425/', sourceAllowedCidrs: '192.168.0.101/32,fd00::5/128',
    } })
    expect(page.settingsPatch({ ...draft, centerGatewayUrl: '' }).center).not.toHaveProperty('centerGatewayUrl')
    expect(() => page.settingsPatch({ ...draft, ingestPort: undefined })).toThrow(/Choose a listen port/)
    for (const sourceAllowedCidrs of ['127.0.0.1/32', '192.168.0.0/15', '192.168.0.0/33', '192.168.0.0/032', '192.168.0.101', 'fd00::/6', 'fe80::/64',
      '172.15.0.0/16', '100.128.0.0/24', '192.0.2.2/32', 'fd00::/129', '192.168.0.101/32,']) {
      expect(() => page.settingsPatch({ ...draft, sourceAllowedCidrs })).toThrow(/private CIDR range/)
    }
    for (const url of ['https://other.example/', 'http://127.0.0.1/?', 'http://127.0.0.1/#',
      'http://127.0.0.1/anything/..', 'http://@127.0.0.1', 'ftp://127.0.0.1/']) {
      expect(() => page.settingsPatch({ ...draft, centerGatewayUrl: url })).toThrow(/loopback gateway base URL/)
    }
    for (const timeout of [0, 121, Number.NaN, 1.5]) {
      expect(() => page.settingsPatch({ ...draft, requestTimeoutSec: timeout })).toThrow(/1 to 120/)
    }
    expect(() => page.settingsPatch({ ...draft, timeZone: 'Fixture/Unknown' })).toThrow(/IANA time zone/)
  })

  test('uses the host service root on the same origin', () => {
    const base = 'https://usage.example.com/plugins/synthetic-token/'
    const service = `${base}_magpie/service/`
    const pageUrl = `${base}index.html`
    expect(page.pageServiceLink(service, pageUrl)).toBe(service)
    expect(page.pageServiceLink('_magpie/service/', pageUrl)).toBe(service)
    expect(page.pageServiceLink('', pageUrl)).toBe('')
    expect(page.pageServiceLink(service, 'https://elsewhere.example/')).toBe('')
    expect(page.pageServiceLink(`${service}?unknown=value#untrusted`, pageUrl)).toBe(service)
    expect(page.pageServiceLink('https://user@usage.example.com/plugins/fixture/_magpie/service/', pageUrl)).toBe('')
  })

  test('opens the source service from the native plugin entry with the configured port', () => {
    for (const origin of ['http://wails.localhost', 'wails://localhost']) {
      const entry = `${origin}/_magpie/plugin/${'a'.repeat(32)}/index.html`
      for (const [port, expected] of [[undefined, 3493], [3507, 3507], [' 3507 ', 3507], [65536, 3493]] as const) {
        const target = new URL(page.desktopSourceLink(`${entry}?role=choose#draft`, port))
        expect(target.origin).toBe(`http://127.0.0.1:${expected}`)
        expect(target.search).toBe('?view=source-desktop')
        expect(page.desktopEntryLink(new URLSearchParams(target.hash.slice(1)).get('entry'))).toBe(entry)
      }
    }
    for (const entry of ['https://example.org', 'https://wails.localhost', 'http://127.0.0.1:3498', 'http://wails.localhost:80@elsewhere.example']) {
      expect(page.desktopSourceLink(`${entry}/_magpie/plugin/${'a'.repeat(32)}/index.html`, 3507)).toBe('')
    }
    expect(page.desktopEntryLink('http://wails.localhost/api/settings')).toBe('')
  })

  test('uses the native parent bridge for source settings and theme after service navigation', async () => {
    const script = readFileSync(new URL('../../ui/host.js', import.meta.url), 'utf8')
    for (const native of ['http://wails.localhost', 'wails://localhost']) {
      const entry = `${native}/_magpie/plugin/${'a'.repeat(32)}/index.html`
      const location = new URL(page.desktopSourceLink(entry, 3507))
      const sent: { method: string; id: number; target: string }[] = []
      const parent = { postMessage(message: { method: string; id: number }, target: string) { sent.push({ ...message, target }) } }
      let language = ''
      const root = { dataset: {} as Record<string, string>, style: { setProperty() {}, removeProperty() {} } }
      const window = Object.assign(new EventTarget(), {
        parent, usageHubOptions: page, usageHubLocale: { fromHost(value: string) { language = value; return true } },
        usageHubHost: null as unknown as { visible: boolean; getOptions(): Promise<Options>; setOptions(value: Options): Promise<Options> },
      })
      runInNewContext(script, {
        URL, URLSearchParams, location, window, Event, performance,
        document: { body: { hasAttribute: (name: string) => name === 'data-source-desktop', matches: () => true },
          documentElement: root, getElementById: () => null },
        setTimeout, clearTimeout,
      })
      const origin = native.startsWith('wails:') ? 'null' : native
      const reply = (data: object, source = parent, from = origin) => window.dispatchEvent(Object.assign(new Event('message'), {
        source, origin: from, data: { magpie: 1, ...data },
      }))
      expect(sent[0]).toMatchObject({ method: 'hello', target: native.startsWith('wails:') ? '*' : native })
      reply({ id: sent[0]!.id, result: { dark: true, lang: 'zh', visible: false } })
      await Bun.sleep(0)
      expect(root.dataset.theme).toBe('dark')
      expect(language).toBe('zh')
      expect(window.usageHubHost.visible).toBe(false)
      const reading = window.usageHubHost.getOptions()
      const saved = { schema: 2, role: 'source', enabled: true, servicePort: 3507 }
      reply({ id: sent[1]!.id, result: {} }, parent, 'https://unrelated.example')
      reply({ id: sent[1]!.id, result: {} }, { postMessage() {} })
      reply({ id: sent[1]!.id, result: saved })
      expect(await reading).toEqual(saved)
      const writing = window.usageHubHost.setOptions(saved)
      expect(sent[2]).toMatchObject({ method: 'options.set', params: { options: saved } })
      reply({ id: sent[2]!.id, result: saved })
      expect(await writing).toEqual(saved)
    }
  })

  test('opens the desktop source page, confirms enrollment and preserves settings across update requirements', async () => {
    const script = readFileSync(new URL('../../page/entry.js', import.meta.url), 'utf8')
    const entry = `http://wails.localhost/_magpie/plugin/${'a'.repeat(32)}/index.html`
    const target = page.desktopSourceLink(entry, 3507)
    class Control extends EventTarget {
      hidden = true
      disabled = false
      value = ''
      href = ''
      textContent = ''
      dataset: Record<string, string> = {}
      attributes = new Map<string, string>()
      querySelectorAll() { return [] }
      querySelector() { return new Control() }
      focus() {}
      setAttribute(name: string, value: string) { this.attributes.set(name, value) }
      removeAttribute(name: string) { this.attributes.delete(name) }
    }
    for (const desktop of [false, true]) {
      const controls = new Map<string, Control>()
      function control(id: string) {
        if (!controls.has(id)) controls.set(id, new Control())
        return controls.get(id)!
      }
      const navigations: string[] = []
      const reportHistory: string[] = []
      const location = Object.assign(new URL(desktop ? target : entry), { replace(url: string) { navigations.push(url) } })
      let stored: Options = { schema: 2, role: 'source', enabled: true, servicePort: 3507, configRevision: revisionOne, source: {} }
      let restarting = false
      let enrollmentError = ''
      let failure: { stage: string; code: string } | null = null
      let applied = true
      const writes: Options[] = []
      const bridge = { async get() { return stored }, async set(value: Options) { writes.push(value); stored = value; restarting = true } }
      const invalidCodeMessage = '接入码格式不正确，请完整复制后粘贴。'
      const window = Object.assign(new EventTarget(), {
        usageHubLocale: {
          t: (key: string) => key === 'The enrollment code is invalid. Copy and paste the full code.' ? invalidCodeMessage : key,
          text: (node: Control, value: string | (() => string)) => {
            node.textContent = typeof value === 'function' ? value() : value
            if (node === control('source-report-state')) reportHistory.push(node.textContent)
          },
          date: (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en', opts),
        },
        usageHubOptions: page, magpie: { service: '', ready: Promise.resolve(), options: bridge },
        usageHubHost: { getOptions: bridge.get, setOptions: bridge.set, visible: true },
      })
      runInNewContext(script, {
        window, location, document: { body: { hasAttribute: () => desktop }, getElementById: control,
          querySelector: () => ({ content: 'e'.repeat(64) }) },
        Event, URL, URLSearchParams, AbortSignal, performance,
        setInterval() {}, setTimeout(callback: () => void) { queueMicrotask(callback); return 1 }, clearTimeout() {},
        async fetch(url: URL) {
          if (url.pathname === '/api/source-enrollment' || url.pathname === '/api/source-enrollment/preview') {
            if (enrollmentError) return Response.json({ error: { code: enrollmentError } }, { status: 409 })
            return Response.json(url.pathname.endsWith('/preview') ? { centerAddress: 'http://192.168.0.100:3494' } : { enrollmentFile })
          }
          if (restarting) { restarting = false; return new Response(null, { status: 503 }) }
          return Response.json({ role: 'source', loadedRevision: stored.configRevision, appliedRevision: applied ? stored.configRevision : null,
            phase: applied ? 'ready' : 'blocked', collectorPhase: failure ? 'blocked' : 'ready', failure,
            centerAddress: 'http://192.168.0.100:3494', lastSyncedAt: '2026-12-08T00:00:00Z' })
        },
      })
      await Bun.sleep(0)
      if (!desktop) {
        expect(navigations).toEqual([target])
        continue
      }
      expect(control('source-panel').hidden).toBe(false)
      expect(control('source-enrollment-row').hidden).toBe(false)
      expect(control('source-role-link').href).toBe(`${entry}?role=choose`)
      control('enrollment-code').value = 'invalid'
      control('source-form').dispatchEvent(new Event('submit', { cancelable: true }))
      expect(control('source-feedback').textContent).toBe(invalidCodeMessage)
      expect(stored.source).toEqual({})
      control('enrollment-code').value = 'muh1.fixture'
      control('source-form').dispatchEvent(new Event('submit', { cancelable: true }))
      await Bun.sleep(0)
      expect(stored.source).toEqual({ enrollmentFile })
      expect(stored.configRevision).not.toBe(revisionOne)
      expect(control('enrollment-code').value).toBe('')
      expect(control('source-report-state').textContent).toBe('Synced')
      expect(reportHistory).toContain('Waiting for settings to take effect')
      expect(reportHistory).not.toContain('Status unavailable')
      expect(navigations).toEqual([])

      const existing = structuredClone(stored)
      for (const [code, label, device] of [
        ['source_update_required', 'Source plugin update required', 'the source device'],
        ['center_update_required', 'Hub plugin update required', 'the hub'],
      ]) {
        const hint = `The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on ${device}.`
        enrollmentError = code
        control('enrollment-code').value = 'muh1.synthetic'
        control('enrollment-code').dispatchEvent(new Event('input'))
        control('source-form').dispatchEvent(new Event('submit', { cancelable: true }))
        await Bun.sleep(0)
        expect(control('source-preview-address').textContent).toBe(label)
        expect(control('source-feedback').textContent).toBe(hint)
        expect(control('enrollment-code').value).toBe('muh1.synthetic')
        expect(control('enrollment-code').attributes.get('aria-invalid')).toBeUndefined()
        expect(control('save-source').disabled).toBe(false)
        expect(stored).toEqual(existing)
        expect(writes).toHaveLength(1)

        failure = { stage: 'center', code }
        control('refresh-source-config').dispatchEvent(new Event('click'))
        await Bun.sleep(0)
        expect(control('source-report-state').textContent).toBe(label)
        expect(control('source-report-state').dataset.tone).toBe('error')
        expect(control('source-report-hint').textContent).toBe(hint)
        expect(control('source-report-address').textContent).toBe('http://192.168.0.100:3494')
        expect(control('enrollment-code').value).toBe('muh1.synthetic')
      }

      applied = false
      failure = { stage: 'state', code: 'aggregate_rebuild_failed' }
      control('refresh-source-config').dispatchEvent(new Event('click'))
      await Bun.sleep(0)
      expect(control('source-report-state').textContent).toBe('Local summary database unavailable')
      expect(control('source-report-hint').textContent).toContain('Keep the existing data')
      failure = { stage: 'state', code: 'state_read_failed' }
      control('refresh-source-config').dispatchEvent(new Event('click'))
      await Bun.sleep(0)
      expect(control('source-report-state').textContent).toBe('Local state unavailable')
      expect(control('source-report-hint').textContent).toContain('Keep the existing settings and data')
      applied = true
      failure = null
      enrollmentError = ''
      control('refresh-source-config').dispatchEvent(new Event('click'))
      await Bun.sleep(0)
      expect(control('source-report-state').textContent).toBe('Synced')
      expect(control('source-report-hint').hidden).toBe(true)
      expect(stored).toEqual(existing)
      expect(writes).toHaveLength(1)
    }
  })

  test('preserves every supported dashboard selection and accepts only a valid ordered custom range', () => {
    const filters = { period: 'custom', from: '2026-11-26T08:00:00+08:00', to: '2026-11-27T00:00:00Z',
      view: 'requests', sourceId: revisionOne, model: '', agent: 'codex', metric: 'speed', split: 'device', bucket: 'week', chart: 'line', heat: 'cost' }
    const raw = new URLSearchParams({ ...filters, token: 'fixture', after: 'fixture', layout: 'table' })
    expect(Object.fromEntries(new URLSearchParams(page.dashboardSearch(String(raw))))).toEqual(filters)
    expect(page.dashboardSearch('?view=requests&period=today&sourceId=local&model=vendor%2Fgpt')).toBe('?view=requests&period=today&sourceId=local&model=vendor%2Fgpt')
    expect(page.dashboardSearch('?view=context&period=90d&sourceId=local&agent=codex&model=gpt-5')).toBe('?view=context&period=90d&sourceId=local&agent=codex&model=gpt-5')
    expect(page.dashboardSearch('?view=sessions&period=all&metric=count&top=cost&week=calls&sourceId=local&agent=&model=gpt-5&split=model')).toBe('?view=sessions&period=all&metric=count&top=cost&week=calls&sourceId=local&agent=')
    for (const from of ['2026-02-30T00:00:00Z', '2026-11-28T00:00:00Z', '2026-11-26T00:00:00', '2026-11-26T00:00:00.00001Z']) {
      const invalid = new URLSearchParams({ ...filters, from })
      expect(new URLSearchParams(page.dashboardSearch(String(invalid))).has('period')).toBe(false)
    }
    expect(page.dashboardSearch('?view=config&via=unknown&layout=mobile&metric=usd&sourceId=token&model=%00')).toBe('')
    expect(page.dashboardSearch(`?view=requests&model=${'m'.repeat(513)}`)).toBe('?view=requests')
    expect(Object.fromEntries(new URLSearchParams(page.dashboardSearch(String(new URLSearchParams({ ...filters, view: 'overview' })))))).toEqual({
      view: 'overview', period: 'custom', from: filters.from, to: filters.to, sourceId: revisionOne,
    })
    expect(page.dashboardSearch('?view=overview&period=24h&sourceId=local&metric=cost&via=all')).toBe('?view=overview&period=24h&sourceId=local')
  })

  test('keeps only a valid device recovery ID or selected source in navigation fragments', () => {
    expect(page.sourceFragment(`#add=${revisionOne}&endpoint=http%3A%2F%2F192.168.0.101&key=fixture`)).toBe(`#add=${revisionOne}`)
    expect(page.sourceFragment('#add&key=fixture')).toBe('#add')
    expect(page.sourceFragment('#add=other&key=fixture')).toBe('')
    expect(page.sourceFragment('#source=local&endpoint=fixture')).toBe('#source=local')
  })

  test('preserves each saved role configuration when switching roles', async () => {
    const ui = harness()
    await ui.refresh()
    await ui.submit({ role: 'source', source: {} })
    expect(ui.last).toMatchObject({ result: 'confirmed', saved: { role: 'source', center: settings, source: {} } })
    await ui.refresh()
    expect(ui.last.saved?.role).toBe('source')
    await ui.submit(page.sourcePatch(enrollmentFile, 60))
    const source = { enrollmentFile, requestTimeoutSec: 60 }
    expect(ui.last).toMatchObject({ result: 'confirmed', saved: { role: 'source', center: settings, source } })
    await ui.submit({ role: 'center' })
    expect(ui.last).toMatchObject({ result: 'confirmed', saved: { role: 'center', center: settings, source } })
    expect(ui.last.saved?.configRevision).not.toBe(revisionOne)
  })

  test('hydrates only the current schema and writes recognized valid fields', async () => {
    const unsupported = { ...original, schema: 99, center: { ...settings, requestTimeoutSec: 96 }, servicePort: ' 4393 ' }
    for (const input of [unsupported, { ...unsupported, schema: 2, role: 'unrecognized' }]) {
      expect(page.settingsView(input)).toEqual(page.settingsView({}))
      const ui = harness(input)
      await ui.refresh()
      expect(ui.last.saved).toEqual({ servicePort: input.servicePort })
      await ui.submit({ schema: 2, enabled: true, role: 'source', source: {} })
      expect(ui.writes[0]).toEqual({ schema: 2, enabled: true, role: 'source', source: {}, servicePort: input.servicePort,
        configRevision: expect.any(String) })
    }
    const ui = harness({ ...original, servicePort: '70000', unrelated: true,
      center: { ...settings, reportUrl: 'http://example.org', unknown: true }, source: { enrollmentFile: '../outside.json', requestTimeoutSec: 5 } })
    await ui.refresh()
    expect(ui.last.saved).toEqual({ ...original, source: { requestTimeoutSec: 5 } })
    await ui.submit({ center: settings, unrelated: true })
    expect(ui.writes[0]).toEqual({ ...original, source: { requestTimeoutSec: 5 }, configRevision: expect.any(String) })
  })

  test('retains a center address draft when another window changes the timeout', async () => {
    const ui = await settingsPage()
    const { control } = ui
    for (const [id, tab] of [['return-dashboard', 'dashboard'], ['sources-link', 'sources'], ['diagnostic-link', 'status']]) {
      const url = new URL(control(id).href)
      expect(url.pathname).toBe(`/plugins/fixture/_magpie/service/${tab === 'dashboard' ? '' : 'configuration/'}`)
      const fragment = new URLSearchParams(url.hash.slice(1))
      expect(fragment.get('view')).toBe(tab === 'dashboard' ? null : tab)
      if (tab === 'status') expect(fragment.get('revision')).toBe(revisionOne)
      expect(url.searchParams.get('back')).toBe('?view=requests&period=30d&chart=line&sourceId=local&model=')
    }
    ui.update({ center: { ...settings, requestTimeoutSec: 60 }, configRevision: page.createId() })
    ui.edit('centerGatewayUrl', 'http://127.0.0.1:3456/')
    await Bun.sleep(0)
    expect(control('rebase-options').hidden).toBe(false)
    expect(ui.stored.center.centerGatewayUrl).toBe(settings.centerGatewayUrl)
    expect(control('settings-saved').textContent).toBe('')
    control('rebase-options').dispatchEvent(new Event('click'))
    expect(control('centerGatewayUrl').value).toBe('http://127.0.0.1:3456/')
    expect(control('requestTimeoutSec').value).toBe('60')
    control('retry-save').dispatchEvent(new Event('click'))
    await Bun.sleep(0)
    expect(ui.stored).toMatchObject({ center: { centerGatewayUrl: 'http://127.0.0.1:3456/', requestTimeoutSec: 60 } })
    ui.edit('centerGatewayUrl', '')
    await Bun.sleep(0)
    expect(ui.stored.center.centerGatewayUrl).toBeUndefined()
  })

  test('detects a simultaneous host service port change before saving', async () => {
    const ui = harness({ ...original, servicePort: 4393 })
    await ui.refresh()
    ui.update({ servicePort: 4493 })
    await ui.submit({ center: { ...settings, requestTimeoutSec: 60 } })
    expect(ui.last).toMatchObject({ result: 'conflict', differences: ['Page service port'] })
    expect(ui.writes).toHaveLength(0)
    ui.adoptLatest()
    await ui.submit({ center: { ...settings, requestTimeoutSec: 60 } })
    expect(ui.last).toMatchObject({ result: 'confirmed', saved: { servicePort: 4493, center: { requestTimeoutSec: 60 } } })
  })

  test('commits validated edits in order and keeps later typing out of a queued write', async () => {
    const ui = await settingsPage()
    const { control } = ui
    const gate = Promise.withResolvers<void>()
    ui.edit('requestTimeoutSec', '')
    expect(control('requestTimeoutSec').attributes.get('aria-invalid')).toBe('true')
    expect(ui.writes).toHaveLength(0)
    ui.onWrite(() => gate.promise)
    ui.edit('requestTimeoutSec', '31', false)
    await Bun.sleep(0)
    expect(ui.writes).toHaveLength(0)
    control('requestTimeoutSec').dispatchEvent(new Event('change'))
    await Bun.sleep(0)
    ui.edit('timeZone', 'UTC')
    ui.edit('timeZone', 'Asia/Tokyo', false)
    expect(control('diagnostic-link').href).toContain(`revision=${revisionOne}`)
    expect(control('settings-saved').textContent).toBe('')
    expect(ui.writes).toHaveLength(1)
    gate.resolve()
    await Bun.sleep(0)
    expect(ui.writes).toHaveLength(2)
    expect(ui.stored).toMatchObject({ center: { requestTimeoutSec: 31, timeZone: 'UTC' } })
    expect(control('timeZone').value).toBe('Asia/Tokyo')
    control('timeZone').dispatchEvent(new Event('change'))
    control('timeZone').dispatchEvent(new Event('change'))
    const navigate = new Event('click', { cancelable: true })
    control('diagnostic-link').dispatchEvent(navigate)
    expect(navigate.defaultPrevented).toBe(true)
    expect(ui.navigations).toHaveLength(0)
    await Bun.sleep(0)
    expect(ui.writes).toHaveLength(3)
    expect(ui.writeTimes).toEqual([0, 1000, 2000])
    expect(ui.stored.center.timeZone).toBe('Asia/Tokyo')
    expect(control('diagnostic-link').href).toContain(`revision=${ui.stored.configRevision}`)
    expect(control('settings-message').textContent).toBe('')
    expect(control('settings-saved').textContent).toBe('已保存')
    expect(ui.navigations).toEqual([control('diagnostic-link').href])
    expect(ui.navigations[0]).toContain(`revision=${ui.stored.configRevision}`)
    ui.expireToast()
    expect(control('settings-saved').textContent).toBe('')
  })

  test('keeps failed drafts and only confirms a revision after a successful readback', async () => {
    const ui = await settingsPage()
    const { control } = ui
    ui.onWrite(async () => { throw new Error('fixture write failure') })
    ui.edit('requestTimeoutSec', '31')
    await Bun.sleep(0)
    expect(control('retry-save').hidden).toBe(false)
    expect(control('requestTimeoutSec').value).toBe('31')
    expect(control('settings-saved').textContent).toBe('')
    ui.onWrite(async () => ui.onRead(async () => { throw new Error('fixture readback failure') }))
    control('retry-save').dispatchEvent(new Event('click'))
    await Bun.sleep(0)
    expect(control('reload-options').hidden).toBe(false)
    expect(control('diagnostic-link').href).toContain(`revision=${revisionOne}`)
    expect(control('settings-saved').textContent).toBe('')
    ui.onRead()
    control('reload-options').dispatchEvent(new Event('click'))
    await Bun.sleep(0)
    expect(ui.writes).toHaveLength(2)
    expect(control('diagnostic-link').href).toContain(`revision=${ui.stored.configRevision}`)
    expect(control('settings-saved').textContent).toBe('已保存')
  })

  test('retains the saved view after write rejection and mismatched readback', async () => {
    const rejected = harness()
    await rejected.refresh()
    rejected.failWrite()
    await rejected.submit({ center: { ...settings, requestTimeoutSec: 20 } })
    expect(rejected.last).toMatchObject({ result: 'write_failed', saved: original, writing: false, pending: false })

    const different = harness()
    await different.refresh()
    different.afterWrite(() => different.update({ center: { ...settings, requestTimeoutSec: 40 } }))
    await different.submit({ center: { ...settings, requestTimeoutSec: 20 } })
    expect(different.last).toMatchObject({ result: 'readback_mismatch', saved: original, differences: ['Hub settings'] })
  })

  test('retries a failed readback with a single write', async () => {
    const ui = harness()
    await ui.refresh()
    ui.afterWrite(() => ui.nextRead(async () => { throw new Error('synthetic readback error') }))
    await ui.submit({ center: { ...settings, requestTimeoutSec: 20 } })
    expect(ui.last).toMatchObject({ result: 'readback_failed', saved: original, pending: true })
    await ui.submit({ center: { ...settings, requestTimeoutSec: 20 } })
    await ui.refresh()
    expect(ui.last).toMatchObject({ result: 'confirmed', saved: { center: { requestTimeoutSec: 20 } }, pending: false })
    expect(ui.writes).toHaveLength(1)
  })

  test('reads back a write whose acknowledgement was lost without repeating it', async () => {
    const ui = await settingsPage()
    ui.afterWrite(async () => { throw new Error('fixture lost acknowledgement') })
    ui.edit('requestTimeoutSec', '31')
    await Bun.sleep(0)
    expect(ui.writes).toHaveLength(1)
    expect(ui.stored.center.requestTimeoutSec).toBe(31)
    expect(ui.control('settings-saved').textContent).toBe('已保存')
  })

  test('keeps a newer Options read busy after an earlier response completes', async () => {
    const ui = harness()
    const old = Promise.withResolvers<Options>()
    const latest = Promise.withResolvers<Options>()
    ui.nextRead(() => old.promise)
    const older = ui.refresh()
    ui.nextRead(() => latest.promise)
    const newer = ui.refresh()
    old.resolve({ enabled: false })
    await older
    expect(ui.last).toMatchObject({ result: 'loading', saved: null, refreshing: true })
    latest.resolve(original)
    await newer
    expect(ui.last).toMatchObject({ result: 'loaded', saved: original, refreshing: false })
  })
})
