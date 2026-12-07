import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const scripts = ['messages.js', 'i18n.js'].map(file => readFileSync(new URL(`../../page/${file}`, import.meta.url), 'utf8')).join('\n;')
type Catalogs = Record<string, Record<string, string>> & { singular: Record<string, Record<string, string>> }
type Locale = {
  t(key: string, values?: Record<string, unknown>, count?: number): string
  text(node: Node, value: string | (() => string)): void
  fromHost(language: string): boolean
}

class Node {
  textContent = ''
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  removeAttribute(name: string) { this.attributes.delete(name) }
  getAttribute(name: string) { return this.attributes.get(name) }
}

function harness(languages: string[], embedded: boolean, staticBridge = false) {
  const hello = Promise.withResolvers<{ lang: string }>()
  let notify: ((theme: { lang: string }) => void) | undefined
  const window = Object.assign(new EventTarget(), {
    parent: embedded ? {} : undefined,
    magpie: staticBridge ? { ready: hello.promise, onTheme(update: typeof notify) { notify = update } } : undefined,
    usageHubLocale: null as unknown as Locale,
    usageHubMessages: null as unknown as Catalogs,
  })
  if (!embedded) window.parent = window
  const root = Object.assign(new Node(), { lang: 'en' })
  root.setAttribute('data-locale-pending', '')
  const label = new Node()
  label.dataset.t = 'Source name'
  const input = Object.assign(new Node(), { value: '书房电脑', selectionStart: 2 })
  input.setAttribute('data-t-placeholder', 'Paste the enrollment code from the hub')
  const feedback = new Node()
  const nodes = [label, input, feedback]
  const document = Object.assign(new EventTarget(), { documentElement: root, querySelectorAll(selector: string) {
    const attribute = selector.slice(1, -1)
    return nodes.filter(node => attribute === 'data-t' ? node.dataset.t : node.attributes.has(attribute))
  } })
  const timers = new Map<number, () => void>()
  let sequence = 0
  runInNewContext(scripts, { window, document, Event, navigator: { languages, language: languages[0] ?? 'en' },
    setTimeout(callback: () => void) { const id = ++sequence; timers.set(id, callback); return id },
    clearTimeout(id: number) { timers.delete(id) },
  })
  document.dispatchEvent(new Event('DOMContentLoaded'))
  return { root, label, input, feedback, locale: window.usageHubLocale, catalogs: window.usageHubMessages, hello,
    theme(lang: string) { notify?.({ lang }) },
    timeout() { for (const callback of timers.values()) callback(); timers.clear() },
  }
}

test('waits for the host before showing text and updates a visible error without touching the draft', () => {
  const { root, label, input, feedback, locale } = harness(['zh-CN'], true)
  locale.text(feedback, () => locale.t('Could not save. Try again.'))
  expect(root.getAttribute('data-locale-pending')).toBe('')
  expect(label.textContent).toBe('')
  expect(locale.fromHost('de')).toBe(true)
  expect(root.lang).toBe('de-DE')
  expect(root.getAttribute('data-locale-pending')).toBeUndefined()
  expect(label.textContent).toBe('Quellenname')
  expect(input.getAttribute('placeholder')).toContain('Registrierungscode')
  expect(feedback.textContent).toContain('Speichern fehlgeschlagen')
  locale.fromHost('ja')
  expect(label.textContent).toBe('送信元名')
  expect(feedback.textContent).toBe('保存できませんでした。再試行してください。')
  expect([input.value, input.selectionStart]).toEqual(['书房电脑', 2])
})

test('keeps a newer native theme language when the static hello resolves late', async () => {
  const { root, theme, hello } = harness(['en-US'], true, true)
  theme('zh-TW')
  hello.resolve({ lang: 'de' })
  await hello.promise
  expect(root.lang).toBe('zh-TW')
})

test('uses browser language only for standalone or timeout and accepts a late host update', () => {
  expect(harness(['fr-FR', 'zh-Hant-HK'], false).root.lang).toBe('zh-TW')
  expect(harness(['fr-FR'], false).root.lang).toBe('en')
  const { root, locale, timeout } = harness(['ja-JP'], true)
  expect(locale.fromHost('unknown')).toBe(false)
  expect(root.getAttribute('data-locale-pending')).toBe('')
  timeout()
  expect(root.lang).toBe('ja-JP')
  locale.fromHost('zh')
  expect(root.lang).toBe('zh-CN')
})

test('every translated catalog covers the same keys and preserves named slots', () => {
  const { catalogs, locale } = harness(['en-US'], false)
  const slots = (value: string) => [...value.matchAll(/\{\w+\}/gu)].map(match => match[0]).sort()
  const keys = Object.keys(catalogs.zh).sort()
  for (const lang of ['zh', 'zh-TW', 'ja', 'de']) {
    expect(Object.keys(catalogs[lang]).sort()).toEqual(keys)
    for (const key of keys) {
      expect(catalogs[lang][key]).not.toBeEmpty()
      expect(slots(catalogs[lang][key])).toEqual(slots(key))
    }
  }
  for (const entries of Object.values(catalogs.singular)) {
    for (const [key, value] of Object.entries(entries)) {
      expect(keys).toContain(key)
      expect(slots(value)).toEqual(slots(key))
    }
  }
  expect(locale.t('{count} calls', { count: 1 }, 1)).toBe('1 call')
  expect(locale.t('{count} calls', { count: 2 }, 2)).toBe('2 calls')
  expect(locale.t('Untranslated text')).toBe('Untranslated text')
  expect(locale.t('Breakdown for {name}', { name: '{count} <name>' })).toBe('Breakdown for {count} <name>')
})
