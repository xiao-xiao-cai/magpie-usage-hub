import { expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const scripts = ['messages.js', 'i18n.js'].map(file => readFileSync(new URL(`../../page/${file}`, import.meta.url), 'utf8')).join('\n;')
const dashboard = new URL('../../ui/dashboard/', import.meta.url)
const formatScript = readFileSync(new URL('format.js', dashboard), 'utf8')
type Catalogs = Record<string, Record<string, string>> & { singular: Record<string, Record<string, string>> }
type Locale = {
  nativeReady: Promise<boolean>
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
    usageHubFormat: null as unknown as { activeTime(value: number | null): string },
    usageHubHost: { usageDisplay: { chineseUnits: false, rate: null } },
  })
  if (!embedded) window.parent = window
  const root = Object.assign(new Node(), { lang: 'en', hidden: true })
  root.setAttribute('data-locale-pending', '')
  const label = new Node()
  label.dataset.t = 'Source name'
  const input = Object.assign(new Node(), { value: '书房电脑', selectionStart: 2 })
  input.setAttribute('data-t-placeholder', 'Paste the enrollment code from the hub')
  const feedback = new Node()
  const nodes = [label, input, feedback]
  const notices: Node[] = []
  const document = Object.assign(new EventTarget(), { documentElement: root, createElement: () => new Node(),
    body: { append(node: Node) { notices.push(node); nodes.push(node) } }, querySelectorAll(selector: string) {
    const attribute = selector.slice(1, -1)
    return nodes.filter(node => attribute === 'data-t' ? node.dataset.t : node.attributes.has(attribute))
  } })
  const timers = new Map<number, () => void>()
  let sequence = 0
  runInNewContext(`${scripts}\n;${formatScript}`, { window, document, Event, navigator: { languages, language: languages[0] ?? 'en' },
    setTimeout(callback: () => void) { const id = ++sequence; timers.set(id, callback); return id },
    clearTimeout(id: number) { timers.delete(id) },
  })
  document.dispatchEvent(new Event('DOMContentLoaded'))
  return { root, label, input, feedback, notices, locale: window.usageHubLocale, catalogs: window.usageHubMessages, format: window.usageHubFormat, hello,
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
  const { root, theme, hello, locale } = harness(['en-US'], true, true)
  expect(root.hidden).toBe(true)
  theme('zh-TW')
  expect(root.hidden).toBe(true)
  hello.resolve({ lang: 'de' })
  await hello.promise
  expect(await locale.nativeReady).toBe(true)
  expect(root.lang).toBe('zh-TW')
  expect(root.hidden).toBe(false)
})

test('static pages explain the unavailable access session outside the host', async () => {
  const { root, hello, timeout, notices, locale } = harness(['zh-CN'], false, true)
  timeout()
  hello.resolve({ lang: 'zh' })
  await hello.promise
  expect(root.getAttribute('data-host-failed')).toBe('')
  expect(root.hidden).toBe(false)
  expect(await locale.nativeReady).toBe(false)
  expect(notices.map(notice => notice.textContent)).toEqual(['当前没有已授权的访问会话，请在 Magpie 中打开插件。'])
})

test('static pages retain the host timeout notice until reopened', async () => {
  const { root, hello, timeout, notices, locale } = harness(['zh-CN'], true, true)
  timeout()
  expect(root.getAttribute('data-host-failed')).toBe('')
  expect(notices.map(notice => notice.textContent)).toEqual(['宿主尚未响应，请重新打开插件页。'])
  expect(await locale.nativeReady).toBe(false)
  hello.resolve({ lang: 'zh' })
  await hello.promise
  expect(await locale.nativeReady).toBe(false)
  expect(notices).toHaveLength(1)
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

test('localizes the hub setup guide in every supported language', () => {
  const { locale, catalogs } = harness(['en-US'], false)
  const settings = readFileSync(new URL('../../page/settings.html', import.meta.url), 'utf8')
  const guide = settings.match(/<section\b[^>]*id="center-guide"[\s\S]*?<\/section>/u)?.[0] ?? ''
  const keys = [...guide.matchAll(/\bdata-t="([^"]+)"/gu)].map(match => match[1])
  expect(keys).toHaveLength(6)
  for (const key of keys) expect(locale.t(key)).toBe(key)
  for (const lang of ['zh', 'zh-TW', 'ja', 'de']) {
    locale.fromHost(lang)
    for (const key of keys) {
      expect(Object.hasOwn(catalogs[lang], key)).toBe(true)
      expect(locale.t(key)).toBe(catalogs[lang][key])
    }
    expect(locale.t(keys[3])).toContain('192.168.0.101/32')
  }
})

test('localizes the device to update and the guidance for keeping settings', () => {
  const { locale, catalogs } = harness(['en-US'], false)
  const source = 'The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on the source device.'
  const hub = 'The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on the hub.'
  for (const [lang, sourceLabel, hubLabel] of [
    ['en', 'Source plugin update required', 'Hub plugin update required'],
    ['zh', '来源插件需要升级', '中心插件需要升级'],
    ['zh-TW', '來源外掛需要更新', '中心外掛需要更新'],
    ['ja', '送信元のプラグインの更新が必要', 'ハブのプラグインの更新が必要'],
    ['de', 'Quell-Plugin muss aktualisiert werden', 'Hub-Plugin muss aktualisiert werden'],
  ]) {
    expect(locale.fromHost(lang)).toBe(true)
    expect(locale.t('Source plugin update required')).toBe(sourceLabel)
    expect(locale.t('Hub plugin update required')).toBe(hubLabel)
    expect(locale.t(source)).not.toBe(locale.t(hub))
    if (lang !== 'en') {
      expect(locale.t(source)).toBe(catalogs[lang][source])
      expect(locale.t(hub)).toBe(catalogs[lang][hub])
      expect(locale.t(source)).not.toBe(source)
      expect(locale.t(hub)).not.toBe(hub)
    }
  }
  expect(catalogs.zh[source]).toBe('上报协议不兼容，请保留现有配置，升级来源设备上的 Usage Hub 插件。')
  expect(catalogs.zh[hub]).toBe('上报协议不兼容，请保留现有配置，升级中心设备上的 Usage Hub 插件。')
})

function dashboardKeys(): Map<string, Set<string>> {
  const keys = new Map<string, Set<string>>()
  const translatedArgument: Record<string, number> = { t: 0, tile: 0, fact: 0, sectionEmpty: 0, countNode: 2, tableHead: 1 }
  const labelTables = new Set(['statusLabels', 'requestMetrics', 'sessionMetrics', 'weekdays', 'message'])
  for (const file of readdirSync(dashboard)) {
    if (!file.endsWith('.html') && !file.endsWith('.js')) continue
    const text = readFileSync(new URL(file, dashboard), 'utf8')
    function add(key: string) {
      if (!key) return
      let files = keys.get(key)
      if (!files) { files = new Set(); keys.set(key, files) }
      files.add(file)
    }
    if (file.endsWith('.html')) {
      for (const match of text.matchAll(/\bdata-t(?:-(?:aria-label|title|placeholder|alt))?\s*=\s*(?:"([^"]+)"|'([^']+)')/gu)) add(match[1] ?? match[2])
      for (const [, , attributes, label] of text.matchAll(/<(button|span|h[1-6]|p|strong|title|a|small|label|th|td)\b([^>]*)>([^<]+)<\/\1>/gu)) {
        if (/\p{L}/u.test(label) && !/\bdata-t\s*=/u.test(attributes)) throw new Error(`${file}: untranslated label ${label.trim()}`)
      }
      continue
    }
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    function labels(node: ts.Expression | undefined) {
      if (!node) return
      if (ts.isStringLiteralLike(node)) add(node.text)
      else if (ts.isConditionalExpression(node)) { labels(node.whenTrue); labels(node.whenFalse) }
      else if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
        labels(node.left); labels(node.right)
      } else if (ts.isArrayLiteralExpression(node)) node.elements.forEach(labels)
      else if (ts.isObjectLiteralExpression(node)) {
        for (const field of node.properties) if (ts.isPropertyAssignment(field)) labels(field.initializer)
      } else if (ts.isElementAccessExpression(node) && ts.isObjectLiteralExpression(node.expression)) labels(node.expression)
    }
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && Object.hasOwn(translatedArgument, node.expression.text)) {
        labels(node.arguments[translatedArgument[node.expression.text]])
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        if (labelTables.has(node.name.text)) labels(node.initializer)
        // Sortable speed table columns hold [field, translated label].
        if (node.name.text === 'columns' && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
          for (const column of node.initializer.elements) if (ts.isArrayLiteralExpression(column)) labels(column.elements[1])
        }
      }
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer) && ts.isArrayLiteralExpression(node.expression)) {
        const binding = node.initializer.declarations[0]?.name
        if (binding && ts.isArrayBindingPattern(binding) && binding.elements[0].getText(source) === 'label') {
          for (const entry of node.expression.elements) if (ts.isArrayLiteralExpression(entry)) labels(entry.elements[0])
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return keys
}

test('dashboard markup, chart labels, metric tiles, tables and notices have translations', () => {
  const { catalogs } = harness(['en-US'], false)
  const keys = dashboardKeys()
  for (const key of ['Overview', 'Requests', 'Sessions', 'Context', 'Median speed', 'Prompt tokens', 'Trend unavailable for this period']) {
    expect(keys.has(key)).toBe(true)
  }
  for (const lang of ['zh', 'zh-TW', 'ja', 'de']) {
    const missing = [...keys].filter(([key]) => !Object.hasOwn(catalogs[lang], key))
      .map(([key, files]) => `${lang}: ${key} (${[...files].join(', ')})`)
    expect(missing).toEqual([])
  }
})

test('the four-page dashboard renders coverage, duration and count messages in each language', () => {
  const { locale, format } = harness(['en-US'], false)
  const cases = [
    ['en', 'Context', 'Other', '1 session', '2 sessions', '1 of 2 devices sampled', '1 h 2 min', '2 min', '0 s', '1 record with unknown cache'],
    ['zh', '上下文', '其他', '1 个会话', '2 个会话', '1 / 2 台设备有采样数据', '1 小时 2 分钟', '2 分钟', '0 秒', '1 条记录的缓存情况未知'],
    ['zh-TW', '上下文', '其他', '1 個會話', '2 個會話', '1 / 2 台設備有採樣資料', '1 小時 2 分鐘', '2 分鐘', '0 秒', '1 筆記錄的快取狀態未知'],
    ['ja', 'コンテキスト', 'その他', '1 件のセッション', '2 件のセッション', '2 台中 1 台の計測データあり', '1 時間 2 分', '2 分', '0 秒', '1 件のキャッシュ情報が不明'],
    ['de', 'Kontext', 'Sonstige', '1 Sitzung', '2 Sitzungen', '1 von 2 Geräten erfasst', '1 h 2 min', '2 min', '0 s', '1 Eintrag mit unbekanntem Cache'],
  ]
  for (const [lang, context, other, one, many, coverage, active, minutes, zero, unknownCache] of cases) {
    expect(locale.fromHost(lang)).toBe(true)
    expect(locale.t('Context')).toBe(context)
    expect(locale.t('Other')).toBe(other)
    expect(locale.t('{count} sessions', { count: 1 }, 1)).toBe(one)
    expect(locale.t('{count} sessions', { count: 2 }, 2)).toBe(many)
    expect(locale.t('{covered} of {total} devices sampled', { covered: 1, total: 2 })).toBe(coverage)
    expect(locale.t('{count} records with unknown cache', { count: 1 }, 1)).toBe(unknownCache)
    expect(format.activeTime(3720)).toBe(active)
    expect(format.activeTime(120)).toBe(minutes)
    expect(format.activeTime(0)).toBe(zero)
    expect(format.activeTime(null)).toBe('—')
  }
  for (const [lang, one, many, sampled] of [
    ['en', 'First token 1 s · 1 sample', 'First token 1 s · 2 samples', '1 of 1 request sampled'],
    ['de', 'Erstes Token 1 s · 1 Messwert', 'Erstes Token 1 s · 2 Messwerte', '1 von 1 Anfrage erfasst'],
  ]) {
    locale.fromHost(lang)
    expect(locale.t('First token {duration} · {count} samples', { duration: '1 s', count: 1 }, 1)).toBe(one)
    expect(locale.t('First token {duration} · {count} samples', { duration: '1 s', count: 2 }, 2)).toBe(many)
    expect(locale.t('{count} of {total} requests sampled', { count: 1, total: 1 }, 1)).toBe(sampled)
  }
})
