(() => {
  const pending = new Map()
  let sequence = 0
  let usageDisplayRead = 0
  let receivedTheme = false
  let receivedLanguage = false
  let receivedVisibility = false
  const desktopPage = document.body?.hasAttribute('data-desktop-service')
  const desktopEntry = desktopPage && window.usageHubOptions.desktopEntryLink(new URLSearchParams(location.hash.slice(1)).get('entry'))
  const desktopUrl = desktopEntry ? new URL(desktopEntry) : null
  const origin = desktopPage ? desktopUrl?.origin : new URL(location.href).origin
  const wails = desktopUrl?.protocol === 'wails:'
  const dashboard = location.pathname.endsWith('/dashboard/')

  function paint(theme) {
    if (typeof theme?.dark !== 'boolean') return
    const root = document.documentElement
    root.dataset.theme = theme.dark ? 'dark' : 'light'
    for (const key of ['bg', 'card', 'fg', 'fg-2', 'muted', 'faint', 'line', 'accent', 'accent-soft', 'accent-fg', 'green', 'red', 'amber', 'font', 'code']) {
      const value = theme.tokens?.[key]
      if (typeof value === 'string' && value.trim()) root.style.setProperty(`--magpie-${key}`, value)
      else root.style.removeProperty(`--magpie-${key}`)
    }
  }

  function setVisible(visible) {
    if (typeof visible !== 'boolean' || visible === host.visible) return
    host.visible = visible
    window.dispatchEvent(new Event('usage-host-visibility'))
  }

  function updateUsageDisplay(change) {
    const previous = host.usageDisplay
    const next = { ...previous, ...change }
    if (previous.chineseUnits === next.chineseUnits && previous.rate === next.rate) return
    host.usageDisplay = next
    window.dispatchEvent(new Event('usage-display-change'))
  }

  async function readUsageDisplay() {
    const read = ++usageDisplayRead
    void readUsageUnits(read)
    try {
      const display = await call('read', { name: 'usage:day' })
      if (read !== usageDisplayRead || (display?.currency !== 'usd' && display?.currency !== 'cny')) return
      const rate = display.currency === 'cny' && Number.isFinite(display.rate) && display.rate > 0 ? display.rate : 0
      updateUsageDisplay({ rate })
    } catch {}
  }

  async function readUsageUnits(read) {
    const token = document.querySelector('meta[name="usage-query-token"]')?.content
    if (!/^[0-9a-f]{64}$/u.test(token ?? '')) return
    try {
      const response = await fetch('../api/usage-display', { headers: { 'X-Magpie-Usage-Query': token },
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5_000) })
      if (!response.ok) return
      const display = await response.json()
      if (read === usageDisplayRead && typeof display?.chineseUnits === 'boolean') updateUsageDisplay({ chineseUnits: display.chineseUnits })
    } catch {}
  }

  function call(method, params) {
    if (window.parent === window || !origin) return Promise.reject(new Error('host_unavailable'))
    const id = ++sequence
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { pending.delete(id); reject(new Error('host_timeout')) }, 10_000)
      pending.set(id, message => {
        clearTimeout(timeout)
        if (message.error) reject(new Error('host_request_failed'))
        else resolve(message.result)
      })
      window.parent.postMessage({ magpie: 1, id, method, params }, wails ? '*' : origin)
    })
  }

  window.addEventListener('message', event => {
    const fromHost = event.origin === origin || (wails && (event.origin === 'null' || event.origin === 'wails://localhost'))
    if (event.source !== window.parent || !fromHost || event.data?.magpie !== 1) return
    const message = event.data
    if (message.event === 'theme') {
      receivedTheme = true
      paint(message.data)
      receivedLanguage = window.usageHubLocale.fromHost(message.data?.lang) || receivedLanguage
    }
    if (message.event === 'visibility') {
      receivedVisibility = true
      setVisible(message.data?.visible)
      if (dashboard && host.connected && message.data?.visible === true) void readUsageDisplay()
    }
    const reply = pending.get(message.id)
    if (reply) { pending.delete(message.id); reply(message) }
  })

  function backSearch() {
    const raw = new URL(location.href).searchParams.get('back')
    return window.usageHubOptions.dashboardSearch(raw)
  }
  const host = { backSearch, connected: false, visible: false, usageDisplay: { chineseUnits: false, rate: 0 } }
  if (document.getElementById('configuration-workspace') || document.body?.matches('[data-source-service], [data-center-setup-service]')) {
    let nextWriteAt = 0
    host.getOptions = async () => {
      if (!host.connected && !await host.ready) throw new Error('host_unavailable')
      return call('options.get')
    }
    host.setOptions = async options => {
      if (!host.connected && !await host.ready) throw new Error('host_unavailable')
      const delay = Math.ceil(nextWriteAt - performance.now())
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      try { return await call('options.set', { options }) }
      finally { nextWriteAt = performance.now() + 1000 }
    }
  }
  window.usageHubHost = host
  host.ready = call('hello').then(theme => {
    if (typeof theme?.dark !== 'boolean') throw new Error('host_response_invalid')
    if (!receivedTheme) paint(theme)
    if (!receivedLanguage) window.usageHubLocale.fromHost(theme?.lang)
    if (!receivedVisibility) setVisible(theme.visible !== false)
    host.connected = true
    document.documentElement.hidden = false
    if (dashboard && theme?.visible !== false) void readUsageDisplay()
    window.dispatchEvent(new Event('usage-host-ready'))
    return true
  }).catch(() => { window.usageHubLocale.showHostFailure(); return false })
})()
