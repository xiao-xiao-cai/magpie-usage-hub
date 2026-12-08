const queryToken = document.querySelector('meta[name="usage-query-token"]')?.content

const pages = { overview: overviewPage, requests: requestsPage, sessions: sessionsPage, context: contextPage }
const views = Object.keys(pages)
const periods = ['today', '24h', '7d', '30d', '90d', 'all', 'custom']
const storageKey = 'magpie-usage-hub.dashboard.views'

function decodeState(search) {
  const params = new URLSearchParams(usageHubOptions.dashboardSearch(search))
  return {
    view: params.get('view') ?? 'overview', period: params.get('period') ?? '7d',
    from: params.get('from') ?? '', to: params.get('to') ?? '', recentHours: 0,
    sourceId: params.get('sourceId') ?? '', agent: params.get('agent'), model: params.get('model'),
    metric: params.get('metric') ?? 'tokens', split: params.get('split') ?? 'model',
    chart: params.get('chart') ?? 'bars', bucket: params.get('bucket') ?? 'auto',
    heat: params.get('heat') ?? 'tokens', week: params.get('week') ?? 'tokens', top: params.get('top') ?? 'tokens',
  }
}

function filterParams(selection) {
  const params = new URLSearchParams()
  if (selection.sourceId) params.set('sourceId', selection.sourceId)
  if (selection.view !== 'overview' && selection.agent !== null) params.set('agent', selection.agent)
  if (['requests', 'context'].includes(selection.view) && selection.model !== null) params.set('model', selection.model)
  return params
}

function rangeParams(selection) {
  const params = filterParams(selection)
  params.set('period', selection.period)
  if (selection.period === 'custom') { params.set('from', selection.from); params.set('to', selection.to) }
  return params
}

function primaryParams(selection) {
  const params = rangeParams(selection)
  if (selection.view === 'requests' && selection.bucket !== 'auto') params.set('bucket', selection.bucket)
  return params
}

function searchFor(selection) {
  const params = rangeParams(selection)
  params.set('view', selection.view)
  if (selection.view === 'requests') {
    if (selection.split !== 'model') params.set('split', selection.split)
    if (selection.chart !== 'bars') params.set('chart', selection.chart)
    if (selection.bucket !== 'auto') params.set('bucket', selection.bucket)
    if (selection.heat !== 'tokens') params.set('heat', selection.heat)
  }
  if (selection.view === 'sessions') {
    if (selection.top !== 'tokens') params.set('top', selection.top)
    if (selection.week !== 'tokens') params.set('week', selection.week)
  }
  if (selection.metric !== 'tokens') params.set('metric', selection.metric)
  return usageHubOptions.dashboardSearch(String(params))
}

const tabStates = Object.fromEntries(views.map(view => [view, decodeState(`?view=${view}`)]))
try {
  const saved = JSON.parse(window.sessionStorage?.getItem(storageKey) ?? '{}')
  for (const view of views) {
    const decoded = decodeState(saved[view])
    if (decoded.view === view && typeof saved[view] === 'string') tabStates[view] = decoded
  }
} catch { /* Each tab also keeps its selection in the current document. */ }
let state = decodeState(location.search)
tabStates[state.view] = state
const snapshots = new Map()
let deviceFacets = []
let mainRead
let pageRead
let yearRead
let yearCache
let lastRefreshStarted = -Infinity

function keyFor(selection = state) { return `${selection.view}?${primaryParams(selection)}` }

function currentSnapshot() {
  const snapshot = snapshots.get(state.view)
  return snapshot?.key === keyFor() ? snapshot : undefined
}

function saveNavigation(mode = 'replace') {
  tabStates[state.view] = state
  try { window.sessionStorage?.setItem(storageKey, JSON.stringify(Object.fromEntries(views.map(view => [view, searchFor(tabStates[view])])))) } catch {}
  const search = searchFor(state)
  if (search !== location.search) {
    if (mode === 'push') history.pushState(null, '', search)
    else history.replaceState(null, '', search)
  }
  const settings = `../configuration/?${new URLSearchParams({ back: search })}#view=sources`
  byId('settings').href = settings
  byId('register').href = `${settings}&add=`
}

function updateFilters(snapshot = snapshots.get(state.view)) {
  const facets = snapshot?.data.facets
  const sources = [...(facets?.sources ?? deviceFacets)].sort((a, b) => Number(b.id === 'local') - Number(a.id === 'local') || collator({ numeric: true }).compare(sourceName(a), sourceName(b)))
  const sourceItems = [['', t('All devices')], ...sources.map(source => [source.id, sourceName(source)])]
  if (state.sourceId && !sources.some(source => source.id === state.sourceId)) sourceItems.push([state.sourceId, t('Selected device')])
  setOptions('source', sourceItems, state.sourceId)
  for (const field of ['agent', 'model']) {
    const values = [...(facets?.[`${field}s`] ?? [])]
    if (state[field] !== null && !values.includes(state[field])) values.push(state[field])
    const items = values.map(value => [`${field}:${value}`, groupIdentity(`${field}s`, value)[0]])
      .sort((a, b) => collator({ numeric: true }).compare(a[1], b[1]))
    setOptions(field, [['', t(field === 'agent' ? 'All agents' : 'All models')], ...items], state[field] === null ? '' : `${field}:${state[field]}`)
  }
  setOptions('bucket', [['auto', t('Auto')], ['hour', t('Hourly')], ['day', t('Daily')], ['week', t('Weekly')]], state.bucket)
}

function syncNavigation(mode = 'replace') {
  saveNavigation(mode)
  for (const view of views) {
    const selected = state.view === view
    byId(`view-${view}`).setAttribute('aria-selected', String(selected))
    byId(`view-${view}`).tabIndex = selected ? 0 : -1
    byId(view).hidden = !selected
  }
  byId('agent').hidden = state.view === 'overview'
  byId('model').hidden = !['requests', 'context'].includes(state.view)
  setPressed('period', periods, state.period)
  const customLabel = state.period === 'custom' && rangeClock ? describeCustomRange() : t('Custom')
  localText(byId('custom-period-label'), customLabel)
  byId('period-custom').title = customLabel
  byId('loading').dataset.view = state.view
  updateFilters()
}

function changeState(patch, fetchData = true) {
  closePopups()
  Object.assign(state, patch)
  if (patch.period && patch.period !== 'custom') state.recentHours = 0
  syncNavigation('push')
  if (fetchData) void refresh()
  else if (currentSnapshot()) renderCurrent(currentSnapshot())
}

function changeView(view, nextState, mode = 'push') {
  if (view === state.view && !nextState) return
  closePopups()
  state = nextState ?? tabStates[view]
  tabStates[view] = state
  syncNavigation(mode)
  void refresh()
}

function requestLink(label, filters, id) {
  const target = { ...tabStates.requests, view: 'requests', period: state.period, from: state.from, to: state.to,
    recentHours: state.recentHours, sourceId: state.sourceId, agent: state.agent, model: null, ...filters }
  const link = element('a', label, 'quiet')
  link.id = id
  link.href = searchFor(target)
  link.addEventListener('click', event => {
    if (event.defaultPrevented || (event.button ?? 0) !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    byId('view-requests').focus({ preventScroll: true })
    changeView('requests', target)
  })
  return link
}

function drillPeriod(point) {
  let end = timestamp(point.to)
  // The final bucket can end at the sampling time. Custom bounds are full hours in the hub zone.
  while (rangeClock.wall(end) % rangeHourMs) end += rangeHourMs - rangeClock.wall(end) % rangeHourMs
  byId('period-custom').focus({ preventScroll: true })
  changeState({ period: 'custom', from: point.from, to: new Date(end).toISOString(), recentHours: 0, bucket: 'auto' })
}

async function query(path, params, signal) {
  if (!/^[0-9a-f]{64}$/u.test(queryToken ?? '')) throw new Error('query_token_invalid')
  let response
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    response = await fetch(`../api/${path}?${params}`, { headers: { 'X-Magpie-Usage-Query': queryToken },
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
      .catch(() => undefined)
    signal.throwIfAborted()
    if (response && ![502, 503, 504].includes(response.status)) break
    await response?.body?.cancel().catch(() => {})
    if (attempt === 3) throw new Error('unavailable')
    await new Promise(resolve => {
      function finish() {
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, 1500)
      signal.addEventListener('abort', finish, { once: true })
      if (signal.aborted) finish()
    })
  }
  if (response.status === 403) throw new Error('query_token_invalid')
  if (!response.ok) {
    const problem = await response.json().catch(() => null)
    const code = problem?.error?.code
    throw new Error(['bucket_range_too_large', 'invalid_page', 'source_not_found'].includes(code) ? code : 'query_failed')
  }
  return response.json()
}

function cancelReads() {
  mainRead?.abort()
  pageRead?.abort()
  yearRead?.abort()
  mainRead = pageRead = yearRead = undefined
}

function validateRange(data) {
  if (!validRange(data?.range?.from, data?.range?.to)) throw new Error('query_failed')
}

function validatePrimary(data, view) {
  validateRange(data)
  if (!Array.isArray(data.facets?.sources) || !Array.isArray(data.facets.agents)
    || (view === 'sessions' ? !data.summary || !Array.isArray(data.rows)
      : !Array.isArray(data.facets.models) || !Array.isArray(data.sources) || !Array.isArray(data.buckets))) throw new Error('query_failed')
}

async function readPrimary(selection, signal) {
  const params = primaryParams(selection)
  const path = selection.view === 'sessions' ? 'usage/sessions' : 'usage'
  if (selection.view === 'sessions') params.set('summary', '1')
  try { return await query(path, params, signal) }
  catch (error) {
    if (error.message !== 'bucket_range_too_large' || !params.has('bucket')) throw error
    params.delete('bucket')
    return query(path, params, signal)
  }
}

function newPage(data) {
  return { rows: data.rows, next: data.nextPage, tokens: [null, data.nextPage], index: 0, retryIndex: 0, range: data.range }
}

function renderPagination(snapshot) {
  const prefix = snapshot.view === 'sessions' ? 'rows' : 'hours'
  const page = snapshot.page
  const pending = Boolean(pageRead || mainRead)
  byId(`${prefix}-pages`).hidden = !page || !(page.index || page.next)
  byId(`${prefix}-previous`).disabled = pending || !page?.index
  byId(`${prefix}-next`).disabled = pending || !page?.next
  if (!page) { byId(`${prefix}-table`).hidden = true; return }
  if (prefix === 'rows') sessionsPage.renderRows(page.rows, snapshot.data.facets)
  else requestsPage.renderHours(page.rows, snapshot.data.facets)
  byId(`${prefix}-page`).textContent = t('Page {page}', { page: number.format(page.index + 1) })
}

function renderCurrent(snapshot) {
  hideExactTooltip()
  const focusId = byId('results').contains(document.activeElement) && document.activeElement?.id
  const { data, readAt, view } = snapshot
  setDashboardZone(data.range.timeZone)
  updateFilters(snapshot)
  byId('range-label').textContent = formatRange(data.range.from, data.range.to)
  const time = byId('read-at')
  time.dateTime = readAt
  time.textContent = timeFormats.clock.format(Date.parse(readAt))
  time.title = timeFormats.full.format(Date.parse(readAt))
  byId('scope-time').hidden = false
  localText(byId('custom-period-label'), state.period === 'custom' ? describeCustomRange() : t('Custom'))
  pages[view].render(data)
  if (view === 'requests') {
    const year = yearCache?.key === snapshot.filters ? yearCache.data : null
    if (year) requestsPage.renderYear(year)
    else { byId('year-heatmap').replaceChildren(); byId('year-point').textContent = '' }
    renderPagination(snapshot)
  } else if (view === 'sessions') renderPagination(snapshot)
  byId('results').hidden = false
  if (focusId && document.activeElement !== byId(focusId)) byId(focusId)?.focus({ preventScroll: true })
}

function failureNotice(prefix, error, loaded) {
  const expired = error.message === 'query_token_invalid'
  const message = expired ? 'The query session has expired. Reload the page.' : error.message === 'bucket_range_too_large'
    ? 'Trend unavailable for this period' : 'Could not read usage. Try again.'
  notice(prefix, () => `${t(message)}${loaded ? t(' Showing the last successful result.') : ''}`, 'error', !expired, expired)
}

async function loadYear(snapshot) {
  if (currentSnapshot() !== snapshot) return
  yearRead?.abort()
  const controller = new AbortController()
  yearRead = controller
  const loaded = yearCache?.key === snapshot.filters
  notice('year', () => t(loaded ? 'Refreshing. Showing the last successful result.' : 'Loading usage…'), 'pending')
  try {
    const data = await query('usage/heatmap', new URLSearchParams(snapshot.filters), controller.signal)
    if (yearRead !== controller || currentSnapshot() !== snapshot) return
    validateRange(data)
    if (!Array.isArray(data.days)) throw new Error('query_failed')
    yearCache = { key: snapshot.filters, data }
    requestsPage.renderYear(data)
    notice('year', '')
  } catch (error) {
    if (yearRead === controller && currentSnapshot() === snapshot) failureNotice('year', error, loaded)
  } finally {
    if (yearRead === controller) yearRead = undefined
  }
}

async function loadPage(snapshot, index, reset = false) {
  if (currentSnapshot() !== snapshot || mainRead || pageRead) return
  const prefix = snapshot.view === 'sessions' ? 'rows' : 'hours'
  const path = prefix === 'rows' ? 'usage/sessions' : 'usage/hours'
  const previous = snapshot.page
  const params = new URLSearchParams(snapshot.params)
  if (index) params.set('page', previous.tokens[index])
  const controller = new AbortController()
  pageRead = controller
  notice(prefix, () => t(previous ? 'Refreshing. Showing the last successful result.' : 'Loading usage…'), 'pending')
  byId(`${prefix}-previous`).disabled = byId(`${prefix}-next`).disabled = true
  try {
    const data = await query(path, params, controller.signal)
    if (pageRead !== controller || currentSnapshot() !== snapshot) return
    validateRange(data)
    if (!Array.isArray(data.rows)) throw new Error('query_failed')
    const page = reset || index === 0 ? newPage(data) : { ...previous, rows: data.rows, next: data.nextPage, index, retryIndex: index, range: data.range }
    page.tokens[index + 1] = data.nextPage
    snapshot.page = page
    snapshot.retryIndex = index
    notice(prefix, '')
  } catch (error) {
    if (pageRead !== controller || currentSnapshot() !== snapshot) return
    if (error.message === 'invalid_page' && index) {
      pageRead = undefined
      void refresh()
      return
    }
    snapshot.retryIndex = index
    failureNotice(prefix, error, Boolean(previous))
  } finally {
    if (pageRead === controller) {
      pageRead = undefined
      renderPagination(snapshot)
    }
  }
}

async function refresh(sourceUnavailable = false) {
  cancelReads()
  const selection = { ...state }
  const view = selection.view
  const key = keyFor(selection)
  const previous = currentSnapshot()
  const controller = new AbortController()
  mainRead = controller
  lastRefreshStarted = Date.now()
  notice('', () => t(previous ? 'Refreshing. Showing the last successful result.' : 'Loading usage…'), 'pending')
  byId('loading').hidden = Boolean(previous)
  byId('results').hidden = !previous
  byId('scope-time').hidden = !previous
  byId('results').setAttribute('aria-busy', 'true')
  for (const prefix of ['rows', 'hours', 'year']) notice(prefix, '')
  if (previous) renderCurrent(previous)
  try {
    const data = await readPrimary(selection, controller.signal)
    if (mainRead !== controller || keyFor() !== key) return
    validatePrimary(data, view)
    deviceFacets = data.facets.sources
    const snapshot = { view, key, data, readAt: new Date().toISOString(), params: String(rangeParams(selection)),
      filters: String(filterParams(selection)), page: view === 'sessions' ? newPage(data) : previous?.page, retryIndex: 0 }
    snapshots.set(view, snapshot)
    renderCurrent(snapshot)
    notice('', sourceUnavailable ? () => t('The selected source is unavailable. Showing all sources.') : '')
    if (view === 'requests') {
      mainRead = undefined
      byId('loading').hidden = true
      byId('results').setAttribute('aria-busy', 'false')
      void loadYear(snapshot)
      void loadPage(snapshot, 0, true)
    }
  } catch (error) {
    if (mainRead !== controller || keyFor() !== key) return
    if (error.message === 'source_not_found' && state.sourceId) {
      state.sourceId = ''
      syncNavigation()
      void refresh(true)
      return
    }
    if (previous) { snapshots.set(view, previous); renderCurrent(previous) }
    else { snapshots.delete(view); byId('results').hidden = true }
    failureNotice('', error, Boolean(previous))
  } finally {
    if (mainRead === controller) {
      mainRead = undefined
      byId('loading').hidden = true
      byId('results').setAttribute('aria-busy', 'false')
      if (['requests', 'sessions'].includes(view) && currentSnapshot()) renderPagination(currentSnapshot())
    }
  }
}

for (const view of views) {
  const tab = byId(`view-${view}`)
  tab.addEventListener('click', () => changeView(view))
  tab.addEventListener('keydown', event => {
    const index = views.indexOf(view)
    const keys = { ArrowLeft: (index + views.length - 1) % views.length, ArrowRight: (index + 1) % views.length, Home: 0, End: views.length - 1 }
    if (!Object.hasOwn(keys, event.key)) return
    event.preventDefault()
    const target = views[keys[event.key]]
    byId(`view-${target}`).focus()
    changeView(target)
  })
}
for (const period of periods.slice(0, -1)) byId(`period-${period}`).addEventListener('click', () => {
  if (state.period !== period) changeState({ period })
})
byId('source').addEventListener('change', () => changeState({ sourceId: byId('source').value }))
for (const field of ['agent', 'model']) byId(field).addEventListener('change', () => {
  const raw = byId(field).value
  changeState({ [field]: raw ? raw.slice(field.length + 1) : null })
})
byId('bucket').addEventListener('change', () => changeState({ bucket: byId('bucket').value }))
for (const [prefix, field, values] of [
  ['metric', 'metric', Object.keys(requestMetrics)], ['chart', 'chart', ['bars', 'line']], ['split', 'split', ['model', 'agent', 'device']],
  ['heat', 'heat', ['tokens', 'calls', 'cost']], ['session-metric', 'metric', Object.keys(sessionMetrics)],
  ['session-top', 'top', ['tokens', 'cost']], ['week', 'week', ['tokens', 'calls']],
]) for (const value of values) byId(`${prefix}-${value}`).addEventListener('click', () => {
  if (state[field] !== value) changeState({ [field]: value }, false)
})
for (const prefix of ['hours', 'rows']) {
  byId(`${prefix}-previous`).addEventListener('click', () => {
    const snapshot = currentSnapshot()
    if (snapshot?.page?.index) void loadPage(snapshot, snapshot.page.index - 1)
  })
  byId(`${prefix}-next`).addEventListener('click', () => {
    const snapshot = currentSnapshot()
    if (snapshot?.page?.next) void loadPage(snapshot, snapshot.page.index + 1)
  })
  byId(`${prefix}-retry`).addEventListener('click', () => {
    const snapshot = currentSnapshot()
    if (snapshot) void loadPage(snapshot, snapshot.retryIndex ?? 0)
  })
}
byId('year-retry').addEventListener('click', () => { if (currentSnapshot()) void loadYear(currentSnapshot()) })
for (const id of ['reload', 'rows-reload', 'hours-reload', 'year-reload']) byId(id).addEventListener('click', () => location.reload())
for (const id of ['refresh', 'retry']) byId(id).addEventListener('click', () => void refresh())

window.addEventListener('popstate', () => {
  const next = decodeState(location.search)
  changeView(next.view, next, 'replace')
})
function resumeRefresh() {
  if (!host.visible || document.hidden || mainRead) return
  if (Date.now() - lastRefreshStarted >= 1000 || !currentSnapshot()) void refresh()
}
function visibilityChanged() {
  if (host.visible && !document.hidden) { void refresh(); return }
  closePopups()
  cancelReads()
  byId('results').setAttribute('aria-busy', 'false')
  byId('loading').hidden = true
}
window.addEventListener('focus', resumeRefresh)
window.addEventListener('usage-host-visibility', visibilityChanged)
document.addEventListener('visibilitychange', visibilityChanged)
window.addEventListener('usage-display-change', () => { if (currentSnapshot()) renderCurrent(currentSnapshot()) })
window.addEventListener('usage-locale-change', () => {
  repaintControls()
  syncNavigation()
  if (currentSnapshot()) renderCurrent(currentSnapshot())
})

syncNavigation()
void refresh()
