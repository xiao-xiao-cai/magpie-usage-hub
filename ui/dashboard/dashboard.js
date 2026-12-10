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
const drawings = Object.fromEntries(views.map(view => [view, {}]))
let deviceFacets = []
let mainRead
let pageRead
let yearRead
let yearCache
let readingTimer
let lastRefreshStarted = -Infinity
const { loadingDelay, waitForRead, deferLoading } = usageHubOptions

function keyFor(selection = state) { return `${selection.view}?${primaryParams(selection)}` }
function sameData(a, b) { return a === b || JSON.stringify(a) === JSON.stringify(b) }

function clearDrawings() {
  for (const view of views) drawings[view] = {}
}

function updateReading() {
  const button = byId('refresh')
  const reading = Boolean(mainRead || pageRead || yearRead)
  if (!reading) {
    clearTimeout(readingTimer)
    readingTimer = undefined
    button.classList.remove('reading')
  } else if (readingTimer === undefined && !button.classList.contains('reading')) {
    readingTimer = setTimeout(() => {
      readingTimer = undefined
      if (mainRead || pageRead || yearRead) button.classList.add('reading')
    }, loadingDelay)
  }
}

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
  const configuration = `../configuration/?${new URLSearchParams({ back: search })}`
  byId('settings').href = `${configuration}#view=settings`
  byId('register').href = `${configuration}#view=sources&add=`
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
  updateFilters()
}

function changeState(patch, fetchData = true) {
  closePopups()
  Object.assign(state, patch)
  if (patch.period && patch.period !== 'custom') state.recentHours = 0
  syncNavigation('push')
  if (fetchData) void refresh()
  else if (currentSnapshot()) renderCurrent(currentSnapshot(), false)
  else renderPending()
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
    await waitForRead(signal, 1500)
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
  for (const id of ['scope-time', 'year-heatmap', 'year-point', 'hours-table', 'rows-table']) byId(id).setAttribute('aria-busy', 'false')
  for (const id of ['requests', 'hours-table', 'scope-time']) byId(id).classList.remove('led-pending')
  updateReading()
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

function renderPagination(snapshot, force = false) {
  const prefix = snapshot.view === 'sessions' ? 'rows' : 'hours'
  const page = snapshot.page
  const displayPage = page ?? snapshot.stalePage?.page
  const pending = Boolean(pageRead || mainRead)
  byId(`${prefix}-pages`).hidden = !displayPage || !(displayPage.index || displayPage.next)
  byId(`${prefix}-previous`).disabled = pending || !page?.index
  byId(`${prefix}-next`).disabled = pending || !page?.next
  if (!displayPage) return
  const drawing = drawings[snapshot.view]
  const rows = displayPage.rows
  const facets = page ? snapshot.data.facets : snapshot.stalePage?.facets ?? snapshot.data.facets
  const displayKey = !page && snapshot.stalePage ? snapshot.stalePage.key : snapshot.key
  if (force || drawing.page?.key !== displayKey || !sameData(drawing.page.rows, rows) || !sameData(drawing.page.facets, facets)) {
    if (prefix === 'rows') sessionsPage.renderRows(rows, facets)
    else requestsPage.renderHours(rows, facets)
    drawing.page = { key: displayKey, rows, facets }
  }
  byId(`${prefix}-page`).textContent = t('Page {page}', { page: number.format(displayPage.index + 1) })
}

function renderAnnual(force = false) {
  const data = yearCache?.data
  const section = byId('year-heatmap').closest('section')
  section.hidden = !data && !byId('year-notice').textContent
  if (!data) return
  const drawing = drawings.requests
  if (force || drawing.year?.filters !== yearCache.key || drawing.year.metric !== state.heat || !sameData(drawing.year.data, data)) {
    requestsPage.renderYear(data)
    drawing.year = { filters: yearCache.key, metric: state.heat, data }
  }
}

function renderScope(snapshot) {
  const { data, readAt } = snapshot
  setDashboardZone(data.range.timeZone)
  byId('range-label').textContent = formatRange(data.range.from, data.range.to)
  const time = byId('read-at')
  time.dateTime = readAt
  time.textContent = timeFormats.clock.format(Date.parse(readAt))
  time.title = timeFormats.full.format(Date.parse(readAt))
  byId('scope-time').hidden = false
  byId('scope-time').setAttribute('aria-busy', 'false')
}

function renderCurrent(snapshot, force = true) {
  const focusId = byId('results').contains(document.activeElement) && document.activeElement?.id
  byId('results').hidden = false
  const { data, view } = snapshot
  const drawing = drawings[view]
  const selection = searchFor(state)
  const redraw = force || drawing.selection !== selection || !sameData(drawing.data, data)
  const pane = byId(view)
  if (view === 'requests' && snapshot.stalePage && pane.classList.contains('led-pending')) byId('hours-table').classList.add('led-pending')
  pane.classList.remove('loading', 'led-pending')
  byId('scope-time').classList.remove('led-pending')
  for (const section of pane.querySelectorAll('[data-load-after]')) section.hidden = false
  renderScope(snapshot)
  updateFilters(snapshot)
  localText(byId('custom-period-label'), state.period === 'custom' ? describeCustomRange() : t('Custom'))
  if (redraw) {
    hideExactTooltip()
    pages[view].render(data)
  }
  drawing.selection = selection
  drawing.data = data
  if (view === 'requests') {
    renderAnnual(force)
    renderPagination(snapshot, force)
  } else if (view === 'sessions') renderPagination(snapshot, force)
  if (focusId && document.activeElement !== byId(focusId)) byId(focusId)?.focus({ preventScroll: true })
}

function renderPending() {
  hideExactTooltip()
  const previous = snapshots.get(state.view)
  const pane = byId(state.view)
  if (previous) {
    byId('results').hidden = false
    renderScope(previous)
    if (['requests', 'sessions'].includes(state.view)) {
      const prefix = state.view === 'requests' ? 'hours' : 'rows'
      byId(`${prefix}-previous`).disabled = byId(`${prefix}-next`).disabled = true
    }
    return
  }
  byId('scope-time').hidden = true
  byId('results').hidden = !pane.classList.contains('loading')
  if (state.view === 'context' && mainRead && !byId('results').hidden) contextPage.renderLoading()
}

function renderLoading() {
  const pane = byId(state.view)
  pane.classList.add('loading')
  for (const section of pane.querySelectorAll('[data-load-after]')) section.hidden = true
  const drawing = drawings[state.view]
  drawing.selection = drawing.data = drawing.page = undefined
  pages[state.view].renderLoading()
  if (state.view === 'requests') {
    renderAnnual()
    byId('hours-pages').hidden = true
  } else if (state.view === 'sessions') {
    byId('rows-pages').hidden = true
  }
  byId('results').hidden = false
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
  updateReading()
  const loaded = Boolean(yearCache)
  byId('year-heatmap').setAttribute('aria-busy', 'true')
  byId('year-point').setAttribute('aria-busy', 'true')
  notice('year', '')
  try {
    const data = await query('usage/heatmap', new URLSearchParams(snapshot.filters), controller.signal)
    if (yearRead !== controller || currentSnapshot() !== snapshot) return
    validateRange(data)
    if (!Array.isArray(data.days)) throw new Error('query_failed')
    yearCache = { key: snapshot.filters, data }
    renderAnnual()
    notice('year', '')
  } catch (error) {
    if (yearRead === controller && currentSnapshot() === snapshot) {
      failureNotice('year', error, loaded)
      byId('year-heatmap').closest('section').hidden = false
    }
  } finally {
    if (yearRead === controller) {
      yearRead = undefined
      byId('year-heatmap').setAttribute('aria-busy', 'false')
      byId('year-point').setAttribute('aria-busy', 'false')
      updateReading()
    }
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
  updateReading()
  byId(`${prefix}-table`).setAttribute('aria-busy', 'true')
  notice(prefix, '')
  byId(`${prefix}-previous`).disabled = byId(`${prefix}-next`).disabled = true
  const table = byId(`${prefix}-table`)
  const first = prefix === 'hours' && !previous && !snapshot.stalePage && table.hidden
  const dim = prefix === 'hours' && (snapshot.stalePage || (previous && previous.index !== index)) && !table.classList.contains('led-pending')
  const finishLoading = first ? deferLoading(controller.signal, () => requestsPage.renderHours())
    : dim ? deferLoading(controller.signal, () => table.classList.add('led-pending')) : undefined
  try {
    const data = await query(path, params, controller.signal)
    if (pageRead !== controller || currentSnapshot() !== snapshot) return
    validateRange(data)
    if (!Array.isArray(data.rows)) throw new Error('query_failed')
    await finishLoading?.(first)
    if (pageRead !== controller || currentSnapshot() !== snapshot) return
    const page = reset || index === 0 ? newPage(data) : { ...previous, rows: data.rows, next: data.nextPage, index, retryIndex: index, range: data.range }
    page.tokens[index + 1] = data.nextPage
    snapshot.page = page
    snapshot.stalePage = undefined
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
    failureNotice(prefix, error, Boolean(previous || snapshot.stalePage))
  } finally {
    void finishLoading?.()
    if (pageRead === controller) {
      pageRead = undefined
      table.classList.remove('led-pending')
      byId(`${prefix}-table`).setAttribute('aria-busy', 'false')
      renderPagination(snapshot)
      updateReading()
    }
  }
}

async function refresh(sourceUnavailable = false) {
  if (!host.connected) return
  cancelReads()
  const selection = { ...state }
  const view = selection.view
  const key = keyFor(selection)
  const previous = currentSnapshot()
  const last = snapshots.get(view)
  const controller = new AbortController()
  mainRead = controller
  updateReading()
  lastRefreshStarted = Date.now()
  notice('', '')
  byId('results').setAttribute('aria-busy', 'true')
  for (const prefix of ['rows', 'hours', 'year']) notice(prefix, '')
  if (!last) {
    byId(view).classList.remove('loading')
    if (view === 'requests') byId('hours-table').hidden = true
  }
  if (previous) renderCurrent(previous, false)
  else renderPending()
  const finishLoading = !last ? deferLoading(controller.signal, renderLoading)
    : !previous && view === 'requests' ? deferLoading(controller.signal, () => {
      byId(view).classList.add('led-pending')
      byId('scope-time').classList.add('led-pending')
    }) : undefined
  try {
    const data = await readPrimary(selection, controller.signal)
    if (mainRead !== controller || keyFor() !== key) return
    validatePrimary(data, view)
    const readAt = new Date().toISOString()
    await finishLoading?.(!last)
    if (mainRead !== controller || keyFor() !== key) return
    deviceFacets = data.facets.sources
    const snapshot = { view, key, data, readAt, params: String(rangeParams(selection)),
      filters: String(filterParams(selection)), page: view === 'sessions' ? newPage(data) : previous?.page, retryIndex: 0 }
    if (view === 'requests' && !snapshot.page) snapshot.stalePage = last?.page ? { key: last.key, page: last.page, facets: last.data.facets } : last?.stalePage
    snapshots.set(view, snapshot)
    renderCurrent(snapshot, false)
    notice('', sourceUnavailable ? () => t('The selected source is unavailable. Showing all sources.') : '')
    if (view === 'requests') {
      mainRead = undefined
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
    if (previous) { snapshots.set(view, previous); renderCurrent(previous, false) }
    else if (!last) {
      snapshots.delete(view)
      if (view === 'context') byId('context-cards').replaceChildren()
    }
    failureNotice('', error, Boolean(last))
  } finally {
    void finishLoading?.()
    if (mainRead === controller) {
      mainRead = undefined
      byId('results').setAttribute('aria-busy', 'false')
      byId('scope-time').setAttribute('aria-busy', 'false')
      byId(view).classList.remove('led-pending')
      byId('scope-time').classList.remove('led-pending')
      if (['requests', 'sessions'].includes(view) && currentSnapshot()) renderPagination(currentSnapshot())
      updateReading()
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
  if (!host.connected) return
  if (host.visible && !document.hidden) { void refresh(); return }
  closePopups()
  cancelReads()
  byId('results').setAttribute('aria-busy', 'false')
}
window.addEventListener('focus', resumeRefresh)
window.addEventListener('usage-host-ready', () => void refresh())
window.addEventListener('usage-host-visibility', visibilityChanged)
document.addEventListener('visibilitychange', visibilityChanged)
window.addEventListener('usage-display-change', () => {
  clearDrawings()
  if (currentSnapshot()) renderCurrent(currentSnapshot())
  else renderPending()
})
window.addEventListener('usage-locale-change', () => {
  clearDrawings()
  repaintControls()
  syncNavigation()
  if (currentSnapshot()) renderCurrent(currentSnapshot())
  else renderPending()
})

syncNavigation()
void refresh()
