(() => {
  const tags = { en: 'en', zh: 'zh-CN', 'zh-TW': 'zh-TW', ja: 'ja-JP', de: 'de-DE' }
  const browserLanguage = (navigator.languages.length ? navigator.languages : [navigator.language]).map(tag => {
    const lower = tag.toLowerCase()
    if (/^zh-(?:tw|hk|mo|hant)(?:-|$)/u.test(lower)) return 'zh-TW'
    return lower.split('-')[0]
  }).find(tag => Object.hasOwn(tags, tag)) ?? 'en'
  const root = document.documentElement
  const messages = window.usageHubMessages
  const liveText = new WeakMap()
  const formatters = new Map()
  const attributes = ['aria-label', 'title', 'placeholder', 'alt']
  let language = browserLanguage
  let initialized = false
  let loaded = false
  let timer
  let hostFailed = false
  let nativeReady = Promise.resolve(false)

  function t(key, variables = {}, count) {
    if (typeof key !== 'string') return ''
    const catalog = messages[language]
    let text = catalog && Object.hasOwn(catalog, key) ? catalog[key] : key
    if (count !== undefined && formatter(Intl.PluralRules).select(count) === 'one') {
      text = messages.singular[language]?.[key] ?? text
    }
    return text.replace(/\{(\w+)\}/gu, (slot, name) => Object.hasOwn(variables, name) ? String(variables[name]) : slot)
  }

  function formatter(Type, options = {}) {
    const tag = language === 'en' && /^en(?:-|$)/iu.test(navigator.language) ? navigator.language : tags[language]
    const key = JSON.stringify([Type.name, tag, options])
    if (!formatters.has(key)) formatters.set(key, new Type(tag, options))
    return formatters.get(key)
  }

  function text(node, value) {
    node.removeAttribute('data-t')
    if (typeof value === 'function') {
      liveText.set(node, value)
      node.setAttribute('data-t-live', '')
      node.textContent = value()
    } else {
      liveText.delete(node)
      node.removeAttribute('data-t-live')
      node.textContent = value
    }
  }

  function paint() {
    root.lang = tags[language]
    if (!loaded) return
    for (const node of document.querySelectorAll('[data-t]')) node.textContent = t(node.dataset.t)
    for (const attribute of attributes) {
      for (const node of document.querySelectorAll(`[data-t-${attribute}]`)) {
        node.setAttribute(attribute, t(node.getAttribute(`data-t-${attribute}`)))
      }
    }
    for (const node of document.querySelectorAll('[data-t-live]')) {
      const render = liveText.get(node)
      if (render) node.textContent = render()
    }
    window.dispatchEvent(new Event('usage-locale-change'))
    root.removeAttribute('data-locale-pending')
  }

  function fromHost(tag) {
    if (typeof tag !== 'string' || !Object.hasOwn(tags, tag)) return false
    clearTimeout(timer)
    const changed = !initialized || language !== tag
    language = tag
    initialized = true
    if (changed) paint()
    else root.lang = tags[language]
    return true
  }

  function fallback() {
    initialized = true
    paint()
  }

  function showHostFailure() {
    if (hostFailed) return
    hostFailed = true
    const notice = document.createElement('p')
    notice.className = 'workspace host-failure'
    notice.setAttribute('role', 'alert')
    text(notice, () => t(window.parent === window ? 'No authorized access session is available. Open the plugin in Magpie.' : 'The host has not responded. Reopen the plugin page.'))
    document.body.append(notice)
    root.setAttribute('data-host-failed', '')
    root.hidden = false
  }

  window.usageHubLocale = {
    t,
    text,
    fromHost,
    showHostFailure,
    get nativeReady() { return nativeReady },
    get language() { return language },
    date: options => formatter(Intl.DateTimeFormat, options),
    number: options => formatter(Intl.NumberFormat, options),
    collator: options => formatter(Intl.Collator, options),
  }
  if (window.magpie) {
    let receivedUpdate = fromHost(window.magpie.theme?.lang)
    window.magpie.onTheme?.(theme => { receivedUpdate = fromHost(theme?.lang) || receivedUpdate })
    if (window.parent === window || !window.magpie.ready) showHostFailure()
    else {
      nativeReady = new Promise(resolve => {
        const fail = () => { showHostFailure(); resolve(false) }
        const hostTimer = setTimeout(fail, 10_000)
        void window.magpie.ready.then(theme => {
          clearTimeout(hostTimer)
          if (hostFailed) return
          if (!receivedUpdate) fromHost(theme?.lang)
          else root.lang = tags[language]
          root.hidden = false
          resolve(true)
        }).catch(() => { clearTimeout(hostTimer); fail() })
      })
    }
  }
  document.addEventListener('DOMContentLoaded', () => {
    loaded = true
    if (initialized) paint()
    else if (window.parent === window) fallback()
    else timer = setTimeout(fallback, 750)
  }, { once: true })
})()
