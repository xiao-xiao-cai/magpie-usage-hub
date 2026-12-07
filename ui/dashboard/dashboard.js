const locale = window.usageHubLocale
const { t, text: localText, date, collator } = locale
const byId = id => document.getElementById(id)
const queryToken = document.querySelector('meta[name="usage-query-token"]')?.content
const host = window.usageHubHost
const { compactCount, cost, summaryAmount, createTimeFormats, createRangeClock } = window.usageHubFormat
let number = locale.number()
const callsNotes = { through: 'Native gateway requests from device ledgers', conversation: 'Native session requests from device ledgers', reported: 'Third-party reported requests from device ledgers', all: 'All categories. A request may appear in more than one.' }
const sourceProgress = { new: 'Waiting for the first sync', catching_up: 'Catching up', rebuilding: 'Rebuilding…',
  recovery_required: 'Waiting for rebuild confirmation', offline: 'Not connected yet', stalled: 'Sync on hold', paused: 'Paused' }
const scopeNames = { through: 'Gateway', conversation: 'Sessions', reported: 'Third-party reports', all: 'All categories' }
const periods = ['today', '7d', '30d', 'custom']
const chartStyles = ['bars', 'line']
const metricLabels = { tokens: 'Token', calls: 'Count', cost: 'Priced cost' }
const metrics = Object.keys(metricLabels)
const sessionMetricLabels = { tokens: 'Token', output: 'Output tokens', calls: 'Requests', count: 'Session count', cost: 'Priced cost' }
const svgNamespace = 'http://www.w3.org/2000/svg'
const pickerMenu = byId('filter-menu')
const pickerOptions = byId('filter-options')
const pickerSearch = byId('filter-search')
const pickerQuery = byId('filter-query')
const pickerItems = new Map()
const searchablePickers = new Set(['source', 'model', 'session-agent'])
const exactTooltip = byId('exact-tooltip')
const scopeLabelGroup = byId('scope-label-group')
const scopeHelp = byId('scope-help')
const scopeTooltip = byId('scope-tooltip')
const urlState = new URLSearchParams(usageHubOptions.dashboardSearch(location.search))
const state = {
  view: urlState.get('view') || 'overview', period: urlState.get('period') || '7d',
  via: urlState.get('via') || 'through', metric: urlState.get('metric') || 'tokens',
  bucket: urlState.get('bucket') || 'auto', chart: urlState.get('chart') || 'bars',
  sourceId: urlState.get('sourceId') || '', model: urlState.get('model'),
  agent: urlState.get('agent'),
  from: urlState.get('from') || '', to: urlState.get('to') || '',
}
let usage
let activeRequest
let rowsRequest
let pageState
let sessionPoint = -1
let sessionMetric = 'tokens'
let sessionOrder = 'tokens'
let timeFormats
let rangeClock
let chartPoints = []
let selectedPoint = 0
let openPicker
let activeOption = 0
let tooltipAnchor
const expandedModels = new Set()
const rankOrders = [['tokens', 'Token'], ['cost', 'Cost'], ['calls', 'Calls'], ['name', 'Name']]
const rankedGroups = ['agents', 'models', 'providers']
function preference(key, value) {
  try {
    const name = `magpie-usage-hub.dashboard.${key}`
    if (value === undefined) return window.localStorage.getItem(name)
    window.localStorage.setItem(name, value)
  } catch { /* The embedded page also works with storage disabled. */ }
}
const initialModelCount = 6
let showAllModels = false
const heatmapDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const hoursPerDay = 24
const heatmapCells = []
let heatmapMetric = 'tokens'
let heatmapIndex = 0

const timestamp = usageHubOptions.dashboardTimestamp
function validRange(from, to) { return timestamp(from) < timestamp(to) }

if (state.period === 'custom' && !validRange(state.from, state.to)) state.period = '7d'
const bucketOptions = [['auto', 'Auto'], ['hour', 'Hourly'], ['day', 'Daily']]
const translatedOptions = items => items.map(([value, key]) => [value, t(key)])
const sourceName = source => source.id === 'local' ? t('Local hub') : source.name

function updateNavigation() {
  const params = new URLSearchParams({ view: state.view, period: state.period, via: state.via })
  if (state.period === 'custom') { params.set('from', state.from); params.set('to', state.to) }
  if (state.sourceId) params.set('sourceId', state.sourceId)
  if (state.model !== null) params.set('model', state.model)
  if (state.agent !== null) params.set('agent', state.agent)
  if (state.metric !== 'tokens') params.set('metric', state.metric)
  if (state.bucket !== 'auto') params.set('bucket', state.bucket)
  if (state.chart === 'line') params.set('chart', state.chart)
  const search = usageHubOptions.dashboardSearch(`?${params}`)
  if (search !== location.search) history.replaceState(null, '', search)
  const settings = `../configuration/?${new URLSearchParams({ back: search })}#view=sources`
  byId('settings').href = settings
  byId('register').href = `${settings}&add=`
  for (const [group, options] of [['view', ['overview', 'details']], ['period', periods], ['metric', metrics], ['chart', chartStyles]]) {
    for (const option of options) byId(`${group}-${option}`).setAttribute('aria-pressed', String(state[group] === option))
  }
  const customLabel = state.period === 'custom' && rangeClock ? describeCustomRange() : t('Custom')
  byId('custom-period-label').textContent = customLabel
  byId('period-custom').title = customLabel
  byId('overview').hidden = state.view !== 'overview'
  byId('rows-section').hidden = state.view !== 'details'
  byId('model-field').hidden = state.view !== 'overview'
  byId('session-agent-field').hidden = state.view !== 'details'
  byId('via-field').hidden = state.view !== 'overview'
  if (openPicker && !openPicker.getClientRects().length) closePicker()
}

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function cell(row, value, heading = false) {
  const node = element(heading ? 'th' : 'td', value)
  if (heading) node.scope = 'row'
  row.append(node)
  return node
}

function pair(left, right, format = compactCount) { return `${format(left)} / ${format(right)}` }
function tokens(totals) { return totals.input + totals.output }

function unpricedText(count) { return t('{count} unpriced records', { count: number.format(count) }, count) }

function usageDateLabel(instant) {
  const { date, day, year } = timeFormats
  const currentYear = year.format(Date.parse(usage.readAt))
  return (year.format(instant) === currentYear ? day : date).format(instant)
}

function formatRange(from, to) {
  const start = Date.parse(from)
  const end = Date.parse(to)
  const { clock, date } = timeFormats
  const clockLabel = instant => clock.format(instant).replace(/:00$/, '')
  const endDate = date.format(start) === date.format(end) ? '' : `${usageDateLabel(end)} `
  return `${usageDateLabel(start)} ${clockLabel(start)} – ${endDate}${clockLabel(end)}`
}

function exactValue(node, exact, focusable = true) {
  node.classList.add('exact-value')
  node.tabIndex = 0
  node.setAttribute('data-exact', exact)
  if (!focusable) return
  node.setAttribute('role', 'group')
  node.setAttribute('aria-label', exact)
}

function showValue(node, text, exact) {
  if (node === tooltipAnchor) hideExactTooltip()
  node.textContent = text
  if (exact) exactValue(node, exact)
  else {
    node.tabIndex = -1
    node.classList.remove('exact-value')
    node.removeAttribute('data-exact')
    node.removeAttribute('role')
    node.removeAttribute('aria-label')
  }
}

function compactValue(node, value, label, format = compactCount) {
  showValue(node, value === null ? '—' : format(value), value === null ? '' : `${label} ${number.format(value)}`)
}

function numericNode(tag, value, exact, label) {
  const node = element(tag, value)
  if (value !== exact) exactValue(node, `${label} ${exact}`)
  return node
}

function appendTime(parent, value, today) {
  const instant = Date.parse(value)
  const date = timeFormats.date.format(instant) === today ? '' : `${usageDateLabel(instant)} `
  const time = element('time', `${date}${timeFormats.clock.format(instant).slice(0, 5)}`)
  time.dateTime = value
  time.title = timeFormats.full.format(instant)
  parent.append(time)
}

function emptyTotals() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, priced: 0, unpriced: 0,
    cacheUnknownCalls: 0, credits: 0, credited: 0, errors: 0, canceled: 0, retried: 0, fallbacks: 0, ttftSamples: 0, ttftMs: 0 }
}
function addTotals(sum, totals) { for (const key of Object.keys(sum)) sum[key] += totals[key] ?? 0 }

function combine(sources, field, key) {
  const groups = new Map()
  for (const source of sources) {
    for (const item of source[field] ?? []) {
      if (!groups.has(item[key])) groups.set(item[key], { ...item, totals: emptyTotals() })
      addTotals(groups.get(item[key]).totals, item.totals)
    }
  }
  return [...groups.values()]
}

function grain() {
  if (state.bucket !== 'auto') return state.bucket
  return state.period === 'today' || (state.period === 'custom' && timestamp(state.to) - timestamp(state.from) <= 86_400_000) ? 'hour' : 'day'
}

function summaryParams() {
  const params = new URLSearchParams()
  if (state.period === 'custom') { params.set('from', state.from); params.set('to', state.to) }
  else params.set('period', state.period)
  if (state.via !== 'all') params.set('via', state.via)
  if (state.model !== null) params.set('model', state.model)
  return params
}

function matchesSummary() { return usage?.key === summaryParams().toString() }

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
    throw new Error(['bucket_range_too_large', 'invalid_page'].includes(code) ? code : 'query_failed')
  }
  return response.json()
}

function setOptions(id, items, value) {
  const button = byId(id)
  const previous = pickerItems.get(id)
  const changed = !previous || previous.length !== items.length || items.some(([key, label], index) => key !== previous[index][0] || label !== previous[index][1])
  if (openPicker === button && (changed || button.value !== value)) closePicker(true)
  if (changed) pickerItems.set(id, items)
  button.value = value
  if (searchablePickers.has(id)) {
    button.setAttribute('data-picker-search', '')
    button.toggleAttribute('data-filtered', Boolean(value))
  }
  byId(`${id}-value`).textContent = items.find(([key]) => key === value)?.[1] ?? items[0][1]
}

function placePopup(popup, anchor, heightLimit, alignRight = false) {
  const anchorBox = anchor.getBoundingClientRect()
  const viewport = document.documentElement
  const edge = 8
  const gap = 5
  const above = anchorBox.top - edge - gap
  const below = viewport.clientHeight - anchorBox.bottom - edge - gap
  if (heightLimit !== undefined) {
    popup.style.maxWidth = `${Math.max(0, viewport.clientWidth - edge * 2)}px`
    popup.style.maxHeight = Number.isFinite(heightLimit) ? `${heightLimit}px` : ''
  }
  const up = popup.offsetHeight > below && above > below
  if (heightLimit !== undefined) popup.style.maxHeight = `${Math.max(0, Math.min(heightLimit, up ? above : below))}px`
  const width = popup.offsetWidth
  const height = popup.offsetHeight
  const left = alignRight ? anchorBox.right - width : anchorBox.left
  const x = Math.max(edge, Math.min(left, viewport.clientWidth - width - edge))
  const y = up ? anchorBox.top - height - gap : anchorBox.bottom + gap
  popup.style.left = `${x}px`
  popup.style.top = `${Math.max(edge, Math.min(y, viewport.clientHeight - height - edge))}px`
  popup.toggleAttribute('data-up', up)
  popup.style.setProperty('--popup-origin', `${Math.max(0, Math.min(width, anchorBox.left + anchorBox.width / 2 - x))}px`)
}

function isRangeTime(button) { return button === rangeFromTime || button === rangeToTime }

function closePicker(restoreFocus = false) {
  if (!openPicker) return
  const button = openPicker
  openPicker = undefined
  button.setAttribute('aria-expanded', 'false')
  pickerMenu.hidden = true
  if (restoreFocus && button.getClientRects().length) button.focus({ preventScroll: true })
}

function activateOption(index) {
  const options = pickerOptions.children
  options[activeOption]?.removeAttribute('data-active')
  activeOption = options.length ? Math.max(0, Math.min(options.length - 1, index)) : -1
  const option = options[activeOption]
  if (!option) {
    pickerOptions.removeAttribute('aria-activedescendant')
    return
  }
  option.setAttribute('data-active', '')
  pickerOptions.setAttribute('aria-activedescendant', option.id)
  option.scrollIntoView({ block: 'nearest' })
}

function chooseOption(value) {
  const button = openPicker
  const items = pickerItems.get(button.id)
  closePicker(true)
  if (value === button.value) return
  setOptions(button.id, items, value)
  button.dispatchEvent(new Event('change'))
}

function placePicker() {
  const maxHeight = Math.min(360, document.documentElement.clientHeight * .7)
  placePopup(pickerMenu, openPicker, maxHeight, openPicker.id.startsWith('sort-'))
}

function drawPicker(activeKey = openPicker.value) {
  const terms = pickerQuery.value.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean)
  const items = pickerItems.get(openPicker.id).filter(([, label]) =>
    terms.every(term => label.toLocaleLowerCase().includes(term)))
  pickerOptions.replaceChildren(...items.map(([key, label], index) => {
    const option = element('div', undefined, 'picker-option')
    const tick = element('span', undefined, 'picker-tick')
    tick.setAttribute('aria-hidden', 'true')
    option.append(tick, element('span', label))
    option.id = `filter-option-${index}`
    option.dataset.value = key
    option.setAttribute('role', 'option')
    option.setAttribute('aria-selected', String(key === openPicker.value))
    option.addEventListener('click', () => chooseOption(key))
    return option
  }))
  byId('filter-empty').hidden = Boolean(items.length)
  pickerOptions.scrollTop = 0
  placePicker()
  activateOption(items.findIndex(([key]) => key === activeKey))
}

function showPicker(button, query = '', activeKey = button.value) {
  if (!isRangeTime(button)) closeRangePicker()
  closePicker()
  hideExactTooltip()
  setScopeTooltip(false)
  openPicker = button
  const searchable = searchablePickers.has(button.id)
  pickerMenu.toggleAttribute('data-wide', searchable || button.id.startsWith('sort-'))
  pickerMenu.toggleAttribute('data-clock', isRangeTime(button))
  pickerSearch.hidden = !searchable
  byId('filter-search-label').textContent = byId(`${button.id}-label`).textContent
  pickerQuery.value = query
  pickerOptions.setAttribute('aria-labelledby', `${button.id}-label`)
  button.setAttribute('aria-expanded', 'true')
  pickerMenu.hidden = false
  drawPicker(activeKey)
  const focus = searchable && !window.matchMedia?.('(pointer: coarse)').matches ? pickerQuery : pickerOptions
  focus.focus({ preventScroll: true })
}

function hideExactTooltip() {
  tooltipAnchor = undefined
  exactTooltip.hidden = true
}

function showExactTooltip(event) {
  const anchor = event.target.closest?.('[data-exact]')
  if (!anchor || anchor === tooltipAnchor || openPicker || rangeDraft || !scopeTooltip.hidden) return
  tooltipAnchor = anchor
  exactTooltip.textContent = anchor.getAttribute('data-exact')
  exactTooltip.hidden = false
  placePopup(exactTooltip, anchor)
}

function leaveExactTooltip(event) {
  if (tooltipAnchor?.contains(event.target) && !tooltipAnchor.contains(event.relatedTarget)) hideExactTooltip()
}

function setScopeTooltip(open) {
  if (open && (openPicker || rangeDraft)) return
  scopeTooltip.hidden = !open
  scopeHelp.setAttribute('aria-expanded', String(open))
  if (open) {
    hideExactTooltip()
    placePopup(scopeTooltip, scopeHelp, Infinity)
  }
}

function selectSource(sourceId) {
  state.sourceId = sourceId
  resetRows()
  render()
  if (state.view === 'details') void loadRows(0)
}

function selectSessionAgent(agent) {
  state.agent = agent
  setOptions('session-agent', pickerItems.get('session-agent'), agent === null ? '' : `agent:${agent}`)
  updateNavigation()
  resetRows()
  void loadRows(0)
}

function chartPath(values, width, height, inset) {
  const max = Math.max(0, ...values) || 1
  const coordinates = values.map((value, index) => {
    const horizontal = values.length === 1 ? width / 2 : index * width / (values.length - 1)
    return `${horizontal.toFixed(2)} ${(height - inset - value / max * (height - 2 * inset)).toFixed(2)}`
  })
  return values.length === 1 ? `M${coordinates[0]}h0.1` : `M${coordinates.join('L')}`
}

function metricShare(totals, denominator, published = true) {
  const ratio = published && denominator > 0 ? metricValue(totals) / denominator : null
  const share = element('span', undefined, 'list-share')
  const bar = element('meter')
  bar.setAttribute('aria-hidden', 'true')
  bar.min = 0
  bar.max = 1
  bar.value = ratio ?? 0
  share.append(bar, element('span', ratio === null ? '—' : `${Math.round(100 * ratio)}%`))
  return share
}

function sourceCard(source, denominator) {
  const item = element('li')
  const button = element('button', undefined, 'panel source-card')
  const name = element('span', sourceName(source), 'source-name')
  const totals = source.totals
  const amount = element('strong', source.hasPublishedData ? metricText(totals) : '—', 'source-value')
  const billed = summaryAmount(totals)
  const secondaryMetrics = [
    ...(state.metric === 'tokens' ? [] : [t('{count} tokens', { count: compactCount(tokens(totals)) })]),
    ...(state.metric === 'calls' ? [] : [t('{count} requests', { count: compactCount(totals.calls) }, totals.calls)]),
    ...(state.metric === 'cost' || billed === null ? [] : [t('{cost} priced', { cost: cost(billed) })]),
    ...(totals.unpriced ? [unpricedText(totals.unpriced)] : []),
  ]
  const status = t(sourceProgress[source.freshness])
  const secondary = element('span', source.hasPublishedData ? secondaryMetrics.join(' · ') : status || t('Preparing usage data'), 'detail-meta source-meta')
  const sparkline = element('span', undefined, 'source-sparkline')
  if (source.buckets.length) {
    const spark = document.createElementNS(svgNamespace, 'svg')
    spark.setAttribute('viewBox', '0 0 100 24')
    spark.setAttribute('aria-hidden', 'true')
    const line = document.createElementNS(svgNamespace, 'path')
    line.setAttribute('class', 'trend-line')
    line.setAttribute('d', chartPath(source.buckets.map(bucket => metricValue(bucket.totals)), 100, 24, 2))
    spark.append(line)
    sparkline.append(spark)
  }
  button.id = `source-card-${source.id}`
  name.id = `source-name-${source.id}`
  amount.id = `source-value-${source.id}`
  secondary.id = `source-meta-${source.id}`
  const share = metricShare(totals, denominator, source.hasPublishedData)
  share.id = `source-share-${source.id}`
  button.type = 'button'
  button.setAttribute('aria-labelledby', name.id)
  const descriptions = [amount.id, secondary.id, share.id]
  button.append(name, amount, secondary, sparkline, share)
  const firstRecord = Date.parse(source.coverage?.from)
  if (source.hasPublishedData && (status || firstRecord > Date.parse(usage.range.from))) {
    const coverage = element('span', status || t('Earliest hub record: {date} {time}', { date: usageDateLabel(firstRecord), time: timeFormats.clock.format(firstRecord) }), 'source-coverage')
    coverage.id = `source-coverage-${source.id}`
    descriptions.push(coverage.id)
    button.append(coverage)
  }
  button.setAttribute('aria-pressed', String(state.sourceId === source.id))
  item.append(button)
  if (source.hasPublishedData && [tokens(totals), totals.calls].some(value => compactCount(value) !== String(value))) {
    const exact = t('{tokens} tokens · {calls} requests', { tokens: number.format(tokens(totals)), calls: number.format(totals.calls) }, totals.calls)
    exactValue(button, exact, false)
    const exactDescription = element('span', exact, 'sr-only')
    exactDescription.id = `source-exact-${source.id}`
    descriptions.push(exactDescription.id)
    item.append(exactDescription)
  }
  button.setAttribute('aria-describedby', descriptions.join(' '))
  button.addEventListener('click', () => {
    selectSource(state.sourceId === source.id ? '' : source.id)
    byId(button.id)?.focus({ preventScroll: true })
  })
  return item
}

function selectView(view) {
  state.view = view
  updateNavigation()
  renderBilling()
  const range = view === 'details' ? pageState?.range ?? usage?.range : usage?.range
  if (range && timeFormats) byId('range-label').textContent = formatRange(range.from, range.to)
  if (view === 'overview' && rowsRequest) {
    rowsRequest.abort()
    rowsRequest = undefined
    localText(byId('rows-notice'), '')
    rowsControls()
  } else if (view === 'details' && !pageState?.loaded) void loadRows(0)
}

const agentBrands = new Map([
  ['codex', ['Codex', 'codex-color']], ['claude', ['Claude Code', 'claudecode-color']],
  ['claude-desktop', ['Claude Desktop', 'claude-color']], ['dsh', ['DeepSeek Harness', 'deepseek-color']],
  ['gemini', ['Gemini CLI', 'gemini-color']], ['magpie', ['magpie', 'magpie']],
])
function brandIcon(key) {
  const icon = document.createElementNS(svgNamespace, 'svg')
  icon.setAttribute('class', 'stat-icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(svgNamespace, 'use')
  use.setAttribute('href', `#icon-${key}`)
  icon.append(use)
  return icon
}
function groupIdentity(group, name) {
  const id = name.toLowerCase()
  if (group === 'agents') return agentBrands.get(id) ?? [name || t('Unlabeled agent'), 'generic']
  if (group === 'models') {
    const family = id.split('/').pop()
    if (/^(?:gpt-|o[134](?:-|$)|codex)/.test(family)) return [name, 'openai']
    const brand = /^(claude|deepseek|gemini)(?:-|$)/.exec(family)?.[1]
    return [name || t('Unlabeled model'), brand ? `${brand}-color` : 'generic']
  }
  const known = { openai: 'openai', anthropic: 'claude-color', deepseek: 'deepseek-color', gemini: 'gemini-color', magpie: 'magpie' }
  return [name || t('Unlabeled provider'), Object.hasOwn(known, id) ? known[id] : 'generic']
}
function feeNode(totals) {
  const charge = cost(summaryAmount(totals))
  const fee = element('span', charge !== '—' && totals.unpriced ? `${charge}+` : charge, 'stat-fee')
  if (charge === '—') fee.classList.add('muted')
  if (totals.unpriced) {
    const feeLabel = `${charge === '—' ? t('No priced cost') : t('{cost} priced', { cost: charge })} · ${unpricedText(totals.unpriced)}`
    exactValue(fee, feeLabel)
  }
  return fee
}
function statRow(group, item, total, index) {
  const isModel = group === 'models'
  const [name, icon] = groupIdentity(group, isModel ? item.model : item.name)
  const { totals } = item
  const row = element('li', undefined, 'stat-row')
  const who = element('div', undefined, 'stat-identity')
  const label = element(isModel ? 'button' : 'span', name, 'stat-name')
  label.title = name
  if (isModel) {
    label.type = 'button'
    label.id = `model-name-${encodeURIComponent(item.model)}`
    label.setAttribute('aria-pressed', String(state.model === item.model))
    label.addEventListener('click', () => {
      const focus = document.activeElement === label ? { id: label.id, top: label.getBoundingClientRect().top } : null
      state.model = state.model === item.model ? null : item.model
      updateNavigation()
      void refresh(focus)
    })
  }
  const facts = [t('{count} calls', { count: number.format(totals.calls) }, totals.calls)]
  for (const [field, unit] of [['errors', '{count} failed'], ['retried', '{count} succeeded on retry'], ['canceled', '{count} canceled'], ['fallbacks', '{count} handed off']]) {
    if (totals[field]) facts.push(t(unit, { count: number.format(totals[field]) }))
  }
  if (totals.ttftSamples) facts.push(t('First content {duration}', { duration: window.usageHubFormat.duration(totals.ttftMs / totals.ttftSamples) }))
  if (group === 'providers' && totals.credited) facts.push(t('{count} credits', { count: number.format(totals.credits) }))
  who.append(label, element('small', facts.join(' · '), 'stat-sub'))
  const count = tokens(totals)
  const ratio = total > 0 ? Math.min(100, 100 * count / total) : 0
  const track = element('span', undefined, 'stat-track')
  track.title = t('{percent}% of tokens in the current filter', { percent: number.format(ratio) })
  track.setAttribute('role', 'img')
  track.setAttribute('aria-label', track.title)
  const fill = element('i')
  fill.style.width = `${ratio ? Math.max(1.5, ratio) : 0}%`
  track.append(fill)
  const amount = element('div', undefined, 'stat-amount')
  const parts = [t('Input {count}', { count: compactCount(totals.input) }), t('Output {count}', { count: compactCount(totals.output) })]
  if (totals.cacheRead) parts.push(t('Cached {count}', { count: compactCount(totals.cacheRead) }))
  if (totals.cacheRead && !totals.cacheUnknownCalls) {
    const prompt = totals.input + totals.cacheRead + totals.cacheWrite
    const percent = 100 * totals.cacheRead / prompt
    const visible = percent === 100 ? 100 : Math.max(.01, Math.min(99.99, percent))
    parts.push(t('Hit rate {percent}%', { percent: locale.number({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(visible) }))
  }
  amount.append(numericNode('b', compactCount(count), number.format(count), 'Token'), element('small', parts.join(' · ')))
  row.append(brandIcon(icon), who, track, amount, feeNode(totals))
  if (isModel) appendModelDetails(row, item, index, name)
  return row
}
function appendModelDetails(row, item, index, name) {
  const { totals } = item
  const details = element('dl', undefined, 'model-details')
  details.id = `model-fields-${index}`
  for (const [label, value, exact = value] of [
    [t('Input / output'), pair(totals.input, totals.output), pair(totals.input, totals.output, number.format)],
    [t('Cache read / write'), pair(totals.cacheRead, totals.cacheWrite), pair(totals.cacheRead, totals.cacheWrite, number.format)],
    [t('Cache unknown'), number.format(totals.cacheUnknownCalls)],
    [t('Reasoning tokens'), compactCount(totals.reasoning), number.format(totals.reasoning)],
    [t('Count'), compactCount(totals.calls), number.format(totals.calls)],
    [t('Priced cost'), cost(summaryAmount(totals))],
    [t('Unpriced records'), number.format(totals.unpriced)],
  ]) {
    const field = element('div')
    field.append(element('dt', label), numericNode('dd', value, exact, label))
    details.append(field)
  }
  const toggle = element('button', undefined, 'quiet model-disclosure disclosure')
  toggle.id = `model-detail-${encodeURIComponent(item.model)}`
  toggle.type = 'button'
  toggle.setAttribute('aria-label', t('Breakdown for {name}', { name: name }))
  toggle.title = t('Breakdown')
  toggle.setAttribute('aria-controls', details.id)
  const expand = open => {
    details.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    if (open) expandedModels.add(item.model)
    else expandedModels.delete(item.model)
  }
  expand(expandedModels.has(item.model))
  toggle.addEventListener('click', () => expand(details.hidden))
  row.append(toggle, details)
}

function metricValue(totals) { return state.metric === 'tokens' ? tokens(totals) : totals[state.metric] }
function metricText(totals, format = compactCount) {
  if (state.metric === 'cost') return cost(summaryAmount(totals))
  const value = metricValue(totals)
  return t(state.metric === 'tokens' ? '{count} tokens' : '{count} requests', { count: format(value) }, value)
}

function inspectPoint(index) {
  if (!chartPoints.length) return
  selectedPoint = Math.max(0, Math.min(chartPoints.length - 1, index))
  const point = chartPoints[selectedPoint]
  const totals = point.totals
  const time = formatRange(point.from, point.to)
  const billed = cost(summaryAmount(totals))
  const charge = billed === '—' ? t('No priced cost') : t('{cost} priced', { cost: billed })
  const values = format => t('{tokens} tokens · Input {input} · Output {output} · {calls} requests · {cost} · {unpriced}', { tokens: format(tokens(totals)), input: format(totals.input), output: format(totals.output), calls: format(totals.calls), cost: charge, unpriced: unpricedText(totals.unpriced) }, totals.calls)
  byId('point-time').textContent = time
  byId('point-drill').hidden = (chartPoints.length <= 1 && usage.grain !== 'day') || rangeClock.wall(timestamp(point.from)) % rangeHourMs !== 0
  const pointText = values(compactCount)
  const exactPoint = values(number.format)
  showValue(byId('point-value'), pointText, pointText === exactPoint ? '' : exactPoint)
  const size = chartPoints.length
  const fraction = state.chart === 'bars' ? (selectedPoint + .5) / size : size === 1 ? .5 : selectedPoint / (size - 1)
  byId('point-guide').style.left = `${fraction * 100}%`
  byId('plot').setAttribute('aria-valuenow', String(selectedPoint + 1))
  byId('plot').setAttribute('aria-valuetext', `${time} · ${exactPoint}`)
}

function renderBars(id, values, max, input = () => 0) {
  byId(id).replaceChildren(...values.map((value, index) => {
    const bar = element('span', undefined, 'trend-bar')
    const column = element('span', undefined, 'trend-column')
    const base = element('i', undefined, 'trend-input')
    const cap = element('i', undefined, 'trend-output')
    const split = input(index)
    base.style.height = `${100 * split / (max || 1)}%`
    cap.style.height = `${100 * (value - split) / (max || 1)}%`
    column.append(cap, base)
    bar.append(column)
    return bar
  }))
}

function renderTrendAxis(id, points, grain, range) {
  const indices = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])]
  const multiDay = timestamp(range.to) - timestamp(range.from) > 86_400_000
  byId(id).replaceChildren(...indices.map(index => {
    const instant = Date.parse(points[index].from)
    const day = timeFormats.day.format(instant)
    const hour = timeFormats.clock.format(instant).slice(0, 2)
    return element('span', grain === 'hour' ? (multiDay ? `${day} ${hour}` : hour) : day)
  }))
}

function renderChart() {
  byId('grain').textContent = usage.trendLimited ? '' : usage.grain === 'hour' ? t('Hourly') : usage.hourLimited ? t('Daily · Selected range exceeds the hourly trend limit') : t('Daily')
  byId('chart').hidden = chartPoints.length === 0
  byId('trend-empty').hidden = chartPoints.length > 0
  if (!chartPoints.length) {
    byId('trend-empty-title').textContent = usage.trendLimited ? t('Selected range exceeds the trend limit') : t('No trend data')
    byId('trend-empty-hint').textContent = usage.trendLimited ? t('Choose a shorter range or view the totals and details for this range.') : t('Try another time range or source.')
    return
  }
  const values = chartPoints.map(point => metricValue(point.totals))
  const max = Math.max(...values)
  const bars = state.chart === 'bars'
  const ticks = max ? [max, max / 2, 0] : [0]
  let peak
  let axisLabels
  if (state.metric === 'cost') {
    let priced = 0
    let unpriced = 0
    for (const { totals } of chartPoints) {
      priced += totals.priced
      unpriced += totals.unpriced
    }
    const amount = summaryAmount({ cost: max, priced, unpriced })
    peak = cost(amount)
    axisLabels = ticks.map(value => cost(amount === null ? null : value, true))
  } else {
    peak = t(state.metric === 'tokens' ? '{count} tokens' : '{count} requests', { count: compactCount(max) }, max)
    axisLabels = ticks.map(value => compactCount(Math.round(value)))
  }
  byId('chart').setAttribute('data-chart', state.chart)
  byId('chart-peak').textContent = peak === '—' ? t('No priced cost') : t('Peak {value}', { value: peak })
  byId('trend-bars').hidden = !bars
  byId('trend-svg').toggleAttribute('hidden', bars)
  byId('y-axis').hidden = bars
  if (bars) {
    renderBars('trend-bars', values, max, index => state.metric === 'tokens' ? chartPoints[index].totals.input : 0)
  } else {
    const line = chartPath(values, 1000, 124, 4)
    byId('trend-line').setAttribute('d', line)
    byId('trend-area').setAttribute('d', values.length > 1 ? `${line}L1000 120H0Z` : '')
  }
  byId('plot').setAttribute('aria-valuemax', String(values.length))
  byId('y-axis').replaceChildren(...axisLabels.map(label => element('span', label)))
  renderTrendAxis('x-axis', chartPoints, usage.grain, usage.range)
  inspectPoint(selectedPoint)
}

function ranked(sources, group) {
  const field = group === 'models' ? 'model' : 'name'
  const order = byId(`sort-${group}`).value
  const value = totals => order === 'cost' ? summaryAmount(totals) ?? -Infinity : order === 'calls' ? totals.calls : tokens(totals)
  const names = (a, b) => Number(!a[field]) - Number(!b[field]) || collator({ numeric: true, sensitivity: 'base' }).compare(groupIdentity(group, a[field])[0], groupIdentity(group, b[field])[0])
  return combine(sources, group, field).sort(order === 'name' ? names : (a, b) =>
    value(b.totals) - value(a.totals) || tokens(b.totals) - tokens(a.totals) || names(a, b))
}
function renderModels(sources, total = sources.reduce((sum, source) => sum + tokens(source.totals), 0)) {
  const models = ranked(sources, 'models')
  const canExpand = models.length > initialModelCount
  const expanded = canExpand && showAllModels
  const visible = expanded ? models : models.slice(0, initialModelCount)
  const list = byId('model-rows')
  const focusId = document.activeElement && list.contains(document.activeElement) && document.activeElement.id
  list.replaceChildren(...visible.map((item, index) =>
    statRow('models', item, total, index)))
  byId('models-empty').hidden = models.length > 0
  byId('model-rows').hidden = models.length === 0
  const more = byId('models-more')
  more.hidden = !canExpand
  more.textContent = !canExpand ? '' : expanded ? t('Show fewer models') : t('Show {count} more', { count: number.format(models.length - initialModelCount) })
  more.setAttribute('aria-expanded', String(expanded))
  if (focusId) (byId(focusId) ?? byId('fold-models')).focus({ preventScroll: true })
  return models
}

function renderLists(sources) {
  const denominator = usage.sources.reduce((sum, source) => sum + metricValue(source.totals), 0)
  byId('source-metric').textContent = t('Share for {name}', { name: t(metricLabels[state.metric]) })
  byId('summary-rows').replaceChildren(...usage.sources.map(source => sourceCard(source, denominator)))
  const total = sources.reduce((sum, source) => sum + tokens(source.totals), 0)
  for (const key of ['agents', 'providers']) {
    const values = ranked(sources, key)
    byId(`${key}-card`).hidden = !values.length
    byId(`${key}-rows`).replaceChildren(...values.map(item => statRow(key, item, total)))
  }
  renderRuntime(sources)
  return renderModels(sources, total)
}

function renderRuntime(sources) {
  const items = []
  for (const source of sources) {
    const { runtime } = source
    if (!runtime) continue
    const { capacity, modelCount, quotas, sampledAt } = runtime
    const card = element('li', undefined, 'runtime-row')
    const header = element('div', undefined, 'runtime-header')
    const stats = []
    if (capacity) stats.push(t('{count} in progress', { count: number.format(capacity.requests) }), t('{count} queued', { count: number.format(capacity.waiting) }))
    if (modelCount !== null) stats.push(t('{count} models available', { count: number.format(modelCount) }, modelCount))
    const seen = element('time', t('Sampled at {time}', { time: timeFormats.full.format(Date.parse(sampledAt)) }), 'stat-sub')
    seen.dateTime = sampledAt
    header.append(element('strong', sourceName(source), 'stat-name'), seen)
    card.append(header)
    if (stats.length) card.append(element('small', stats.join(' · '), 'stat-sub'))
    const groups = new Map()
    function quotaGroup(provider) {
      if (!groups.has(provider)) {
        const block = element('div', undefined, 'quota-group')
        block.append(element('strong', provider))
        groups.set(provider, block)
        card.append(block)
      }
      return groups.get(provider)
    }
    for (const { provider, name: window, used, resetsAt } of quotas?.windows ?? []) {
      const line = element('div', undefined, 'quota-window')
      const track = element('span', undefined, 'stat-track')
      track.setAttribute('aria-hidden', 'true')
      const fill = element('i')
      fill.style.width = `${used}%`
      track.append(fill)
      line.append(element('span', window), track, element('span', t('{percent}% used', { percent: number.format(used) })))
      if (resetsAt) line.append(element('small', t('Resets {time}', { time: timeFormats.full.format(Date.parse(resetsAt)) })))
      quotaGroup(provider).append(line)
    }
    for (const { provider, currency, lowest } of quotas?.balances ?? []) {
      const balance = element('div', undefined, 'quota-balance')
      balance.append(element('span', t('Lowest balance')), element('b', `${currency} ${number.format(lowest)}`))
      quotaGroup(provider).append(balance)
    }
    items.push(card)
  }
  byId('runtime-card').hidden = !items.length
  byId('runtime-rows').replaceChildren(...items)
}

function selectHeatmapCell(index, text) {
  heatmapCells[heatmapIndex].tabIndex = -1
  heatmapIndex = index
  const cell = heatmapCells[index]
  cell.tabIndex = 0
  byId('heatmap-point').textContent = text ?? cell.getAttribute('aria-label')
}

function createHeatmap() {
  const rows = byId('heatmap-rows')
  const axis = byId('heatmap-hours')
  for (const day of heatmapDays) {
    const row = element('tr')
    cell(row, t(day), true).dataset.t = day
    for (let hour = 0; hour < hoursPerDay; hour++) {
      const index = heatmapCells.length
      const gridCell = cell(row, '')
      const button = element('button', undefined, 'heatmap-cell')
      button.type = 'button'
      button.tabIndex = -1
      button.addEventListener('focus', () => selectHeatmapCell(index))
      button.addEventListener('click', () => selectHeatmapCell(index))
      button.addEventListener('keydown', event => {
        const moves = {
          ArrowLeft: index - Number(hour > 0), ArrowRight: index + Number(hour < hoursPerDay - 1),
          ArrowUp: index - hoursPerDay, ArrowDown: index + hoursPerDay,
          Home: 0, End: heatmapCells.length - 1,
        }
        if (!Object.hasOwn(moves, event.key)) return
        event.preventDefault()
        heatmapCells[moves[event.key]]?.focus()
      })
      gridCell.append(button)
      heatmapCells.push(button)
    }
    rows.append(row)
  }
  for (let hour = 0; hour < hoursPerDay; hour++) cell(axis, hour % 6 ? '' : String(hour))
}

function heatmapGrades(values, peak) {
  const nonzero = values.filter(value => value > 0).sort((left, right) => left - right)
  if (nonzero.length < 8) return value => value > 0 ? Math.ceil(4 * value / peak) : 0
  const bounds = [.25, .5, .75].map(quantile => nonzero[Math.floor(quantile * nonzero.length)])
  return value => {
    if (value === 0) return 0
    if (value === peak) return 4
    const bound = bounds.findIndex(limit => value <= limit)
    return bound < 0 ? 4 : bound + 1
  }
}

function renderHeatmap(sources) {
  byId('heatmap-zone').textContent = usage.range.timeZone
  const values = Array(heatmapCells.length).fill(0)
  const complete = sources.every(source => Array.isArray(source.heatmap))
  const populated = complete && sources.some(source => source.heatmap.some(item => item.tokens > 0 || item.calls > 0))
  byId('heatmap-body').hidden = !populated
  const empty = byId('heatmap-empty')
  empty.hidden = populated
  if (!populated) {
    empty.textContent = complete ? t('No usage in this period.') : t('Could not read hourly usage.')
    return
  }
  for (const source of sources) {
    for (const item of source.heatmap) values[item.slot] += item[heatmapMetric]
  }
  const peak = Math.max(...values)
  const grade = heatmapGrades(values, peak)
  for (const [index, button] of heatmapCells.entries()) {
    const day = t(heatmapDays[Math.floor(index / hoursPerDay)])
    const hour = String(index % hoursPerDay).padStart(2, '0')
    const count = values[index]
    const value = t(heatmapMetric === 'tokens' ? '{count} tokens' : '{count} requests', { count: number.format(count) }, count)
    const label = `${day} ${hour}:00 · ${value}`
    button.setAttribute('data-level', String(grade(values[index])))
    button.setAttribute('aria-label', label)
    button.setAttribute('data-exact', label)
  }
  if (document.activeElement === heatmapCells[heatmapIndex]) selectHeatmapCell(heatmapIndex)
  else {
    const index = values.indexOf(peak)
    const text = peak > 0 ? t('Peak: {label}', { label: heatmapCells[index].getAttribute('aria-label') }) : t('{metric} is zero for this period', { metric: t(metricLabels[heatmapMetric]) })
    selectHeatmapCell(index, text)
  }
}

function visibleSources() { return usage.sources.filter(source => !state.sourceId || source.id === state.sourceId) }

function renderBilling() {
  if (!matchesSummary()) return
  const sources = visibleSources()
  const totals = emptyTotals()
  for (const source of sources) addTotals(totals, source.totals)
  byId('billing').hidden = state.view === 'details'
  byId('billed').textContent = sources.some(source => source.hasPublishedData) ? cost(summaryAmount(totals)) : '—'
  byId('unpriced').hidden = !totals.unpriced
  byId('unpriced').textContent = unpricedText(totals.unpriced)
}

function render() {
  if (!matchesSummary()) return
  hideExactTooltip()
  const sources = visibleSources()
  const published = sources.some(source => source.hasPublishedData)
  const totals = emptyTotals()
  for (const source of sources) addTotals(totals, source.totals)
  renderBilling()
  compactValue(byId('kpi-tokens'), published ? tokens(totals) : null, 'Token')
  const tokenNote = format => published ? t('Input {input} · Output {output}', { input: format(totals.input), output: format(totals.output) }) : t('Input — · Output —')
  const tokenText = tokenNote(compactCount)
  const exactTokens = tokenNote(number.format)
  showValue(byId('token-note'), tokenText, tokenText === exactTokens ? '' : exactTokens)
  compactValue(byId('kpi-cache'), published ? totals.cacheRead : null, t('Cache read'))
  const cacheNote = format => published ? t('Cache writes {count}{unknown}', { count: format(totals.cacheWrite), unknown: totals.cacheUnknownCalls ? t(' · {count} records with unknown cache', { count: number.format(totals.cacheUnknownCalls) }, totals.cacheUnknownCalls) : '' }) : t('Cache writes —')
  const cacheText = cacheNote(compactCount)
  const exactCache = cacheNote(number.format)
  showValue(byId('cache-note'), cacheText, cacheText === exactCache ? '' : exactCache)
  compactValue(byId('kpi-reasoning'), published ? totals.reasoning : null, t('Reasoning tokens'))
  compactValue(byId('kpi-calls'), published ? totals.calls : null, t('Metered requests'), String)
  byId('calls-note').textContent = t(callsNotes[usage.via])
  const range = state.view === 'details' ? pageState?.range ?? usage.range : usage.range
  byId('range-label').textContent = formatRange(range.from, range.to)
  const readAt = byId('read-at')
  const readInstant = Date.parse(usage.readAt)
  readAt.dateTime = usage.readAt
  readAt.textContent = timeFormats.clock.format(readInstant)
  readAt.title = timeFormats.full.format(readInstant)
  setOptions('source', [['', t('All sources')], ...usage.sources.map(source => [source.id, sourceName(source)])], state.sourceId)
  const models = renderLists(sources)
  renderHeatmap(sources)
  byId('usage-empty').hidden = models.length > 0
  if (published) {
    byId('usage-empty-title').textContent = t('No usage in this period')
    byId('usage-empty-hint').textContent = t('Try another reporting period or source.')
  } else if (usage.sources.every(source => source.id === 'local')) {
    byId('usage-empty-title').textContent = t('No usage yet')
    byId('usage-empty-hint').textContent = t('Add a device under Usage by source.')
  } else {
    byId('usage-empty-title').textContent = t('Preparing usage data')
    byId('usage-empty-hint').textContent = t('Usage will appear after the first sync.')
  }
  const names = models.map(item => item.model)
  if (state.model !== null && !names.includes(state.model)) names.push(state.model)
  setOptions('model', [['', t('All models')], ...names.map(name => [`model:${name}`, name || t('Unlabeled model')])], state.model === null ? '' : `model:${state.model}`)
  const previousPoint = chartPoints[selectedPoint]?.from
  chartPoints = combine(sources, 'buckets', 'from').sort((left, right) => Date.parse(left.from) - Date.parse(right.from))
  const previousIndex = chartPoints.findIndex(point => point.from === previousPoint)
  selectedPoint = previousIndex < 0 ? chartPoints.length - 1 : previousIndex
  renderChart()
  updateNavigation()
  byId('results').hidden = false
}

function sessionRow(item, today) {
  const row = element('li', undefined, 'session-row')
  const source = usage.sources.find(source => source.id === item.sourceId)
  const { totals } = item
  const who = element('div', undefined, 'stat-identity')
  const [agentName, icon] = groupIdentity('agents', item.agent || '')
  who.append(element('strong', item.title || t('Untitled session'), 'stat-name'), element('small', [source && sourceName(source), item.agent && agentName, ...item.models].filter(Boolean).join(' · '), 'stat-sub'))
  const time = element('div', undefined, 'session-time')
  time.append(element('small', t('Active period')))
  if (item.first && item.first !== item.last) {
    appendTime(time, item.first, today)
    time.append(element('span', ' – '))
    today = timeFormats.date.format(Date.parse(item.first))
  }
  appendTime(time, item.last, today)
  const amount = element('div', undefined, 'stat-amount')
  const count = tokens(totals)
  const reading = element('div', undefined, 'session-tokens')
  const unit = t('Token')
  reading.append(numericNode('b', compactCount(count), number.format(count), unit), element('span', ` ${unit}`))
  amount.append(reading, element('small', t('{count} calls', { count: number.format(totals.calls) }, totals.calls)))
  row.append(brandIcon(icon), who, time, amount, feeNode(totals))
  return row
}

function sessionTrendValue(point) {
  if (sessionMetric === 'count') return point.count
  if (sessionMetric === 'tokens') return tokens(point.totals)
  return point.totals[sessionMetric]
}

function inspectSessionPoint(index) {
  const points = pageState?.summary?.buckets
  if (!points?.length) return
  sessionPoint = Math.max(0, Math.min(points.length - 1, index))
  const point = points[sessionPoint]
  const time = formatRange(point.from, point.to)
  const amount = sessionMetric === 'cost' ? cost(summaryAmount(point.totals)) : number.format(sessionTrendValue(point))
  const missing = sessionMetric === 'cost' && point.totals.unpriced ? ` · ${unpricedText(point.totals.unpriced)}` : ''
  const value = `${t(sessionMetricLabels[sessionMetric])} · ${amount}${missing}`
  byId('session-point-time').textContent = time
  byId('session-point-value').textContent = value
  byId('session-guide').style.left = `${(sessionPoint + .5) / points.length * 100}%`
  const plot = byId('session-plot')
  plot.setAttribute('aria-valuenow', String(sessionPoint + 1))
  plot.setAttribute('aria-valuetext', `${time} · ${value}`)
}

function renderSessionTrend({ count, grain, buckets }) {
  const showChart = count > 0 && buckets.length > 0
  byId('session-trend').hidden = !count
  byId('session-grain').textContent = grain ? t(grain === 'hour' ? 'Hourly' : 'Daily') : ''
  byId('session-chart').hidden = !showChart
  byId('session-trend-empty').hidden = showChart || !count
  byId('session-trend-empty').textContent = t('Selected range exceeds the trend limit')
  byId('session-trend-note').textContent = t(sessionMetric === 'count'
    ? 'Each session is counted at its last active hour, if that hour falls within the selected range.'
    : 'Session usage is counted when it occurred.')
  if (!showChart) return
  const values = buckets.map(sessionTrendValue)
  const max = Math.max(...values)
  const allUnpriced = sessionMetric === 'cost'
    && buckets.some(point => point.totals.unpriced) && !buckets.some(point => point.totals.priced)
  const peak = sessionMetric === 'cost' ? cost(max) : compactCount(max)
  byId('session-peak').textContent = allUnpriced ? t('No priced cost') : t('Peak {value}', { value: peak })
  byId('session-plot').setAttribute('aria-valuemax', String(values.length))
  renderBars('session-bars', values, max, index => sessionMetric === 'tokens' ? buckets[index].totals.input : 0)
  renderTrendAxis('session-x-axis', buckets, grain, pageState.range)
  inspectSessionPoint(sessionPoint < 0 ? Math.max(0, values.findLastIndex(value => value > 0)) : sessionPoint)
}

function renderTopSessions(summary) {
  const rows = summary.top[sessionOrder]
  byId('session-top-empty').hidden = Boolean(rows.length)
  byId('session-top-empty').textContent = t(summary.count ? 'No priced cost' : 'No sessions in this period')
  byId('session-top-rows').replaceChildren(...rows.map(item => {
    const row = element('li', undefined, 'session-top-row')
    const source = usage.sources.find(source => source.id === item.sourceId)
    const [agent, icon] = groupIdentity('agents', item.agent)
    const identity = element('div', undefined, 'stat-identity')
    const detail = element('small', [source && sourceName(source), agent, timeFormats.full.format(Date.parse(item.last))].filter(Boolean).join(' · '), 'stat-sub')
    identity.append(element('strong', item.title || t('Untitled session'), 'stat-name'), detail)
    const count = tokens(item.totals)
    const value = sessionOrder === 'cost' ? feeNode(item.totals)
      : numericNode('span', compactCount(count), number.format(count), t('Token'))
    row.append(brandIcon(icon), identity, value)
    return row
  }))
}

function renderSessionSummary() {
  const summary = pageState?.summary
  const agentIds = summary ? summary.agents.map(({ agent }) => agent)
    : (pickerItems.get('session-agent') ?? []).slice(1).map(([value]) => value.slice(6))
  if (state.agent !== null && !agentIds.includes(state.agent)) agentIds.push(state.agent)
  setOptions('session-agent', [['', t('All agents')], ...agentIds.map(agent => [`agent:${agent}`, groupIdentity('agents', agent)[0]])],
    state.agent === null ? '' : `agent:${state.agent}`)
  if (!summary) return
  byId('session-summary').hidden = false
  const { count, totals, agents } = summary
  const published = visibleSources().some(source => source.hasPublishedData)
  compactValue(byId('session-count'), published ? count : null, t('Session count'))
  compactValue(byId('session-tokens'), published ? tokens(totals) : null, t('Token'))
  compactValue(byId('session-calls'), published ? totals.calls : null, t('Metered requests'))
  const amount = cost(summaryAmount(totals))
  byId('session-cost').textContent = count ? amount : '—'
  const sizeNote = format => count ? t('Average {average} · Max {max} tokens', {
    average: format(Math.round(tokens(totals) / count)), max: format(tokens(summary.top.tokens[0].totals)),
  }) : '—'
  const tokenNote = format => t('Input {input} · Output {output}', {
    input: published ? format(totals.input) : '—', output: published ? format(totals.output) : '—',
  })
  for (const [id, note] of [['session-count-note', sizeNote], ['session-token-note', tokenNote]]) {
    const text = note(compactCount)
    const exact = note(number.format)
    showValue(byId(id), text, text === exact ? '' : exact)
  }
  const averageCalls = count ? locale.number({ maximumFractionDigits: 1 }).format(totals.calls / count) : '—'
  byId('session-call-note').textContent = t('{average} per session · {count} failed', {
    average: averageCalls, count: published ? number.format(totals.errors) : '—',
  }, totals.errors)
  byId('session-cost-note').textContent = t('Priced {priced} · Unpriced {unpriced}', {
    priced: published ? number.format(totals.priced) : '—', unpriced: published ? number.format(totals.unpriced) : '—',
  })

  renderSessionTrend(summary)
  byId('session-rankings').hidden = !agents.length
  const largest = agents[0]?.count || 1
  byId('session-agent-rows').replaceChildren(...agents.map(({ agent, count }) => {
    const row = element('li')
    const [name, icon] = groupIdentity('agents', agent)
    const control = element('button', undefined, 'session-agent-row')
    control.type = 'button'
    control.setAttribute('aria-pressed', String(state.agent === agent))
    const track = element('span', undefined, 'stat-track')
    const fill = element('i')
    fill.style.width = `${count / largest * 100}%`
    track.setAttribute('aria-hidden', 'true')
    track.append(fill)
    const value = element('span', number.format(count), 'session-agent-count')
    value.setAttribute('aria-label', `${t('Session count')} ${value.textContent}`)
    control.append(brandIcon(icon), element('span', name, 'stat-name'), value, track)
    control.addEventListener('click', () => {
      byId('session-agent').focus({ preventScroll: true })
      selectSessionAgent(state.agent === agent ? null : agent)
    })
    row.append(control)
    return row
  }))
  renderTopSessions(summary)
}

function rowsControls() {
  byId('row-pages').hidden = !(pageState?.loaded && (pageState.index || pageState.next))
  byId('previous-rows').disabled = Boolean(rowsRequest || activeRequest || !pageState?.index)
  byId('next-rows').disabled = Boolean(rowsRequest || activeRequest || !pageState?.next)
  byId('rows-section').setAttribute('aria-busy', String(Boolean(rowsRequest)))
}

function resetRows() {
  rowsRequest?.abort()
  rowsRequest = undefined
  pageState = { tokens: [null], index: 0, next: null, loaded: false, retryIndex: 0 }
  sessionPoint = -1
  byId('session-summary').hidden = true
  byId('rows-table').hidden = true
  byId('rows-retry').hidden = true
  byId('rows-reload').hidden = true
  byId('detail-rows').replaceChildren()
  localText(byId('rows-notice'), '')
  rowsControls()
}

function renderDetails() {
  if (!pageState?.loaded) return
  hideExactTooltip()
  const today = timeFormats.date.format(new Date())
  byId('detail-rows').replaceChildren(...pageState.rows.map(item => sessionRow(item, today)))
  byId('current-page').textContent = t('Page {page}', { page: number.format(pageState.index + 1) })
  if (state.view === 'details' && pageState.range) byId('range-label').textContent = formatRange(pageState.range.from, pageState.range.to)
}

async function loadRows(index, includeSummary = !pageState?.loaded) {
  if (!matchesSummary() || state.view !== 'details' || activeRequest || rowsRequest) return
  const params = summaryParams()
  params.delete('via')
  params.delete('model')
  if (state.sourceId) params.set('sourceId', state.sourceId)
  if (state.agent !== null) params.set('agent', state.agent)
  if (index) params.set('page', pageState.tokens[index])
  else if (includeSummary) params.set('summary', '1')
  const controller = new AbortController()
  rowsRequest = controller
  byId('rows-notice').setAttribute('data-tone', 'pending')
  localText(byId('rows-notice'), () => t(pageState.loaded ? 'Refreshing. Showing the last successful result.' : 'Loading session summaries…'))
  byId('rows-retry').hidden = true
  byId('rows-reload').hidden = true
  rowsControls()
  try {
    const details = await query('usage/sessions', params, controller.signal)
    if (controller !== rowsRequest) return
    pageState.rows = details.rows
    pageState.index = index
    pageState.loaded = true
    if (includeSummary) {
      pageState.summary = details.summary
      pageState.range = details.range
      pageState.tokens = [null]
      renderSessionSummary()
    }
    renderDetails()
    byId('rows-table').hidden = !details.rows.length
    byId('rows-notice').removeAttribute('data-tone')
    localText(byId('rows-notice'), details.rows.length ? '' : () => t(visibleSources().some(source => source.hasPublishedData) ? 'No sessions in this period' : 'Preparing usage data'))
    pageState.next = details.nextPage
    pageState.tokens[index + 1] = details.nextPage
  } catch (error) {
    if (controller !== rowsRequest) return
    if (error.message === 'invalid_page' && pageState.tokens[index]) {
      rowsRequest = undefined
      void loadRows(0, true)
      return
    }
    const expired = error.message === 'query_token_invalid'
    pageState.retryIndex = index
    byId('rows-reload').hidden = !expired
    byId('rows-retry').hidden = expired
    byId('rows-notice').setAttribute('data-tone', 'error')
    localText(byId('rows-notice'), () => `${t(expired ? 'The query session has expired. Reload the page.' : 'Session summaries are unavailable. Try again.')}${pageState.loaded ? t(' Showing the last successful result.') : ''}`)
  } finally {
    if (controller === rowsRequest) { rowsRequest = undefined; rowsControls() }
  }
}

async function refresh(modelFocus = null) {
  activeRequest?.abort()
  rowsRequest?.abort()
  rowsRequest = undefined
  const controller = new AbortController()
  activeRequest = controller
  const params = summaryParams()
  const key = params.toString()
  const requestedGrain = grain()
  const sameScope = usage?.key === key
  let refreshed = false
  if (sameScope) {
    if (byId('results').hidden) render()
  } else {
    byId('results').hidden = true
    byId('billing').hidden = true
    resetRows()
  }
  byId('loading').hidden = sameScope
  rowsControls()
  byId('results').setAttribute('aria-busy', 'true')
  byId('notice').setAttribute('data-tone', 'pending')
  localText(byId('notice'), () => t(sameScope ? 'Refreshing. Showing the last successful result.' : 'Loading usage…'))
  byId('retry').hidden = true
  byId('reload').hidden = true
  try {
    let data, bucket = requestedGrain
    for (;;) {
      if (bucket) params.set('bucket', bucket)
      else params.delete('bucket')
      try { data = await query('usage', params, controller.signal); break }
      catch (error) {
        if (error.message !== 'bucket_range_too_large' || !bucket || controller !== activeRequest) throw error
        bucket = bucket === 'hour' ? 'day' : null
      }
    }
    if (controller !== activeRequest) return
    if (!validRange(data.range.from, data.range.to) || !Array.isArray(data.sources)) throw new Error('query_failed')
    const nextTimeFormats = createTimeFormats(data.range.timeZone)
    const sources = data.sources.sort((left, right) => Number(right.id === 'local') - Number(left.id === 'local') || collator({ numeric: true }).compare(sourceName(left), sourceName(right)))
    usage = { ...data, sources, key, readAt: new Date().toISOString(), grain: bucket, via: state.via,
      hourLimited: requestedGrain === 'hour' && bucket === 'day', trendLimited: !bucket }
    timeFormats = nextTimeFormats
    if (rangeTimeZone !== data.range.timeZone) {
      closeRangePicker(true)
      rangeTimeZone = data.range.timeZone
      rangeClock = createRangeClock(rangeTimeZone)
      rangeButton.disabled = false
    }
    const missingSource = state.sourceId && !sources.some(source => source.id === state.sourceId)
    if (missingSource) { state.sourceId = ''; state.model = null }
    if (missingSource) resetRows()
    refreshed = true
    render()
    if (modelFocus && document.activeElement === document.body) {
      const target = byId(modelFocus.id) ?? byId('fold-models')
      target.focus({ preventScroll: true })
      window.scrollBy(0, target.getBoundingClientRect().top - modelFocus.top)
    }
    byId('notice').removeAttribute('data-tone')
    localText(byId('notice'), missingSource ? () => t('The selected source is unavailable. Showing all sources.') : '')
  } catch (error) {
    if (controller !== activeRequest) return
    const expired = error.message === 'query_token_invalid'
    const message = expired ? 'The query session has expired. Reload the page.' : 'Could not read usage. Try again.'
    byId('notice').setAttribute('data-tone', 'error')
    localText(byId('notice'), () => `${t(message)}${sameScope ? t(' Showing the last successful result.') : ''}`)
    byId('retry').hidden = expired
    byId('reload').hidden = !expired
  } finally {
    if (controller === activeRequest) {
      activeRequest = undefined
      byId('loading').hidden = true
      byId('results').setAttribute('aria-busy', 'false')
      rowsControls()
      if (refreshed || !pageState?.loaded) void loadRows(0, true)
    }
  }
}

for (const period of periods.slice(0, -1)) byId(`period-${period}`).addEventListener('click', () => {
  closeRangePicker()
  if (state.period === period) return
  state.period = period
  updateNavigation()
  void refresh()
})

const rangeButton = byId('period-custom')
const rangePopover = byId('custom-range')
const rangeDays = byId('range-days')
const rangeFromTime = byId('range-from-time')
const rangeToTime = byId('range-to-time')
for (const [button, count, initial] of [[rangeFromTime, 24, '00:00'], [rangeToTime, 25, '24:00']]) {
  const times = Array.from({ length: count }, (_, hour) => `${String(hour).padStart(2, '0')}:00`)
  setOptions(button.id, times.map(time => [time, time]), initial)
}
const recentHoursInput = byId('recent-hours')
const rangeError = byId('range-error')
const rangeDayMs = 86_400_000
const rangeHourMs = 3_600_000
const rangeDate = day => date({ timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' }).format(day)
const rangeMonth = day => date({ timeZone: 'UTC', year: 'numeric', month: 'long' }).format(day)
const monthDay = day => date({ timeZone: 'UTC', month: 'short', day: 'numeric' }).format(day)
const rangeShortcuts = [
  ['range-yesterday', today => [today - rangeDayMs, today - rangeDayMs]],
  ['range-this-month', today => [monthStart(today), today]],
  ['range-last-month', today => [monthStart(today, -1), monthStart(today) - rangeDayMs]],
  ['range-90d', today => [today - 89 * rangeDayMs, today]],
]
let rangeDraft
let rangeTimeZone
let recentHours = 0
rangeButton.disabled = true

const dayStart = wall => Math.floor(wall / rangeDayMs) * rangeDayMs
const wallClock = wall => new Date(wall).toISOString().slice(11, 16)

function monthStart(day, adjustment = 0) {
  const date = new Date(day)
  return date.setUTCMonth(date.getUTCMonth() + adjustment, 1)
}

function selectedRangeDays() {
  const from = rangeClock.wall(timestamp(state.from))
  const to = rangeClock.wall(timestamp(state.to))
  const lastDay = dayStart(rangeClock.wall(timestamp(state.to) - 1))
  return { from: dayStart(from), to: lastDay, fromTime: wallClock(from), toTime: dayStart(to) === lastDay ? wallClock(to) : '24:00' }
}

function describeCustomRange() {
  if (recentHours) return t('Last {count} hours', { count: number.format(recentHours) }, recentHours)
  const { from, to, fromTime, toTime } = selectedRangeDays()
  const today = rangeClock.wall(Date.now())
  const dayName = day => new Date(day).getUTCFullYear() === new Date(today).getUTCFullYear() ? monthDay(day) : rangeDate(day)
  const start = dayName(from)
  const end = dayName(to)
  if (fromTime === '00:00' && toTime === '24:00') return from === to ? start : `${start} – ${end}`
  return `${start} ${fromTime} – ${from === to ? '' : `${end} `}${toTime}`
}

function closeRangePicker(restoreFocus = false) {
  if (!rangeDraft) return
  if (isRangeTime(openPicker)) closePicker()
  rangeDraft = undefined
  rangePopover.hidden = true
  rangeButton.setAttribute('aria-expanded', 'false')
  if (restoreFocus) rangeButton.focus({ preventScroll: true })
}

function placeRangePicker() {
  placePopup(rangePopover, rangeButton, Infinity)
}

function drawRangeMonth(focusedDay, moveFocus = false) {
  const { month, today, first, selection } = rangeDraft
  const nextMonth = monthStart(month, 1)
  byId('range-month').textContent = rangeMonth(month)
  byId('range-prev').disabled = new Date(month).getUTCFullYear() <= 1 && new Date(month).getUTCMonth() === 0
  byId('range-next').disabled = nextMonth > today
  byId('range-hint').textContent = first === null ? t('Pick the first day, then the last') : t('Now the last day')
  byId('apply-clock').hidden = selection === null || first !== null
  const last = Math.min(today, nextMonth - rangeDayMs)
  const focusDay = Math.max(month, Math.min(focusedDay, last))
  const leading = (new Date(month).getUTCDay() + 6) % 7
  const cells = Array.from({ length: leading }, () => element('span'))
  let focusButton
  for (let day = month; day < nextMonth; day += rangeDayMs) {
    const button = element('button', String(new Date(day).getUTCDate()))
    const endpoint = first === null ? day === selection?.from || day === selection?.to : day === first
    const between = first === null && day > selection?.from && day < selection?.to
    button.type = 'button'
    button.disabled = day > today
    button.tabIndex = day === focusDay ? 0 : -1
    button.setAttribute('data-day', String(day))
    button.setAttribute('aria-label', rangeDate(day))
    button.setAttribute('aria-pressed', String(endpoint || between))
    if (day === today) button.setAttribute('aria-current', 'date')
    button.toggleAttribute('data-endpoint', endpoint)
    button.toggleAttribute('data-between', between)
    button.addEventListener('click', () => pickRangeDay(day))
    cells.push(button)
    if (day === focusDay) focusButton = button
  }
  rangeDays.replaceChildren(...cells)
  if (moveFocus) focusButton?.focus({ preventScroll: true })
  placeRangePicker()
}

function showRangePicker() {
  if (!rangeClock) return
  closePicker()
  hideExactTooltip()
  setScopeTooltip(false)
  const today = dayStart(rangeClock.wall(Date.now()))
  const original = state.period === 'custom' ? selectedRangeDays() : null
  const month = monthStart(Math.min(original?.to ?? today, today))
  rangeDraft = { today, month, first: null, selection: original, original }
  setOptions(rangeFromTime.id, pickerItems.get(rangeFromTime.id), original?.fromTime ?? '00:00')
  setOptions(rangeToTime.id, pickerItems.get(rangeToTime.id), original?.toTime ?? '24:00')
  recentHoursInput.value = recentHours ? String(recentHours) : ''
  byId('apply-hours').hidden = !recentHours
  for (const [id, select] of rangeShortcuts) {
    const [from, to] = select(today)
    const selected = original?.from === from && original?.to === to && original.fromTime === '00:00' && original.toTime === '24:00'
    byId(id).setAttribute('aria-pressed', String(selected))
  }
  for (const input of [recentHoursInput, rangeFromTime, rangeToTime]) input.removeAttribute('aria-invalid')
  localText(rangeError, '')
  rangePopover.hidden = false
  rangeButton.setAttribute('aria-expanded', 'true')
  drawRangeMonth(original?.to ?? today, true)
}

function applyCustomRange(from, to, hours = 0) {
  recentHours = hours
  closeRangePicker(true)
  Object.assign(state, { period: 'custom', from, to })
  updateNavigation()
  void refresh()
}

function rangeInputError(message, input) {
  localText(rangeError, message)
  placeRangePicker()
  if (!input) return
  input.setAttribute('aria-invalid', 'true')
  input.focus()
}

function readRangeTime(day, input, end, preserve) {
  const clock = input.value
  if (!/^(?:[01]\d|2[0-3]):00$/u.test(clock) && !(end && clock === '24:00')) return undefined
  if (preserve && clock === preserve.clock && day === preserve.day) return preserve.instant
  const hour = Number(clock.slice(0, 2))
  return rangeClock.instant(day + hour * rangeHourMs, end ? clock === '24:00' : clock === '00:00')
}

function submitRangeDays(selection, useTimes) {
  const original = useTimes ? rangeDraft.original : null
  const from = useTimes
    ? readRangeTime(selection.from, rangeFromTime, false, original && { day: original.from, clock: original.fromTime, instant: timestamp(state.from) })
    : rangeClock.instant(selection.from, true)
  const to = useTimes
    ? readRangeTime(selection.to, rangeToTime, true, original && { day: original.to, clock: original.toTime, instant: timestamp(state.to) })
    : rangeClock.instant(selection.to + rangeDayMs, true)
  if (from === undefined || to === undefined) {
    const startInvalid = from === undefined
    rangeInputError(() => t(startInvalid ? 'Start time is invalid. Choose a valid full hour on the selected date.'
      : 'End time is invalid. Choose a valid full hour on the selected date.'), startInvalid ? rangeFromTime : rangeToTime)
    return
  }
  if (from >= to) {
    rangeInputError(() => t('The end must be after the start.'), rangeToTime)
    return
  }
  applyCustomRange(new Date(from).toISOString(), new Date(to).toISOString())
}

function pickRangeDay(day) {
  if (rangeDraft.first === null) {
    rangeDraft.first = day
    localText(rangeError, '')
    drawRangeMonth(day, true)
    return
  }
  rangeDraft.selection = { from: Math.min(day, rangeDraft.first), to: Math.max(day, rangeDraft.first) }
  rangeDraft.first = null
  drawRangeMonth(day, true)
  submitRangeDays(rangeDraft.selection, true)
}

rangeButton.addEventListener('click', () => rangeDraft ? closeRangePicker(true) : showRangePicker())
for (const [id, direction] of [['range-prev', -1], ['range-next', 1]]) byId(id).addEventListener('click', () => {
  rangeDraft.month = monthStart(rangeDraft.month, direction)
  drawRangeMonth(rangeDraft.month, monthStart(rangeDraft.month, 1) > rangeDraft.today && direction === 1)
})
for (const [id, select] of rangeShortcuts) byId(id).addEventListener('click', () => {
  const [from, to] = select(rangeDraft.today)
  submitRangeDays({ from, to }, false)
})

function applyClockTimes() {
  if (!rangeDraft.selection || rangeDraft.first !== null) rangeInputError(() => t('Select the start and end dates first.'))
  else submitRangeDays(rangeDraft.selection, true)
}

function applyRecentHours() {
  const value = recentHoursInput.value.trim()
  const hours = Number(value)
  if (!/^\d{1,3}$/u.test(value) || hours < 1 || hours > 720) {
    rangeInputError(() => t('Enter a whole number of hours from 1 to 720.'), recentHoursInput)
    return
  }
  const wallHour = Math.floor(rangeClock.wall(Date.now()) / rangeHourMs) * rangeHourMs
  const to = rangeClock.instant(wallHour, true)
  if (to === undefined) return rangeInputError(() => t('Could not determine the current full hour.'), recentHoursInput)
  applyCustomRange(new Date(to - hours * rangeHourMs).toISOString(), new Date(to).toISOString(), hours)
}

byId('apply-hours').addEventListener('click', applyRecentHours)
byId('apply-clock').addEventListener('click', applyClockTimes)
recentHoursInput.addEventListener('input', () => {
  recentHoursInput.removeAttribute('aria-invalid')
  localText(rangeError, '')
  byId('apply-hours').hidden = !recentHoursInput.value.trim()
  placeRangePicker()
})
recentHoursInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return
  event.preventDefault()
  applyRecentHours()
})
for (const input of [rangeFromTime, rangeToTime]) {
  input.addEventListener('change', () => {
    input.removeAttribute('aria-invalid')
    localText(rangeError, '')
    placeRangePicker()
  })
}
rangePopover.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeRangePicker(true)
    return
  }
  const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key]
  const day = event.target.getAttribute('data-day')
  if (!offset || day === null) return
  event.preventDefault()
  const next = Number(day) + offset * rangeDayMs
  if (next > rangeDraft.today || new Date(next).getUTCFullYear() < 1) return
  rangeDraft.month = monthStart(next)
  drawRangeMonth(next, true)
})
for (const key of ['sources', ...rankedGroups, 'runtime', 'rows']) {
  const button = byId(`fold-${key}`)
  const body = byId(`${key}-body`)
  const sortable = rankedGroups.includes(key)
  const show = expanded => {
    button.setAttribute('aria-expanded', String(expanded))
    body.hidden = !expanded
    if (sortable) byId(`sort-${key}`).hidden = !expanded
    if (key === 'sources') byId('source-metric').hidden = !expanded
  }
  show(preference(`fold.${key}`) !== 'closed')
  button.addEventListener('click', () => {
    const expand = body.hidden
    show(expand)
    preference(`fold.${key}`, expand ? 'open' : 'closed')
  })
  if (sortable) {
    const id = `sort-${key}`
    const saved = preference(id)
    setOptions(id, translatedOptions(rankOrders), rankOrders.some(([order]) => order === saved) ? saved : 'tokens')
    byId(id).addEventListener('change', () => {
      preference(id, byId(id).value)
      if (matchesSummary()) renderLists(visibleSources())
    })
  }
}
for (const id of ['via', 'source', 'model', 'session-agent', 'bucket', ...rankedGroups.map(key => `sort-${key}`),
  rangeFromTime.id, rangeToTime.id]) {
  const button = byId(id)
  button.addEventListener('click', () => openPicker === button ? closePicker(true) : showPicker(button))
  button.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    showPicker(button)
  })
}
pickerQuery.addEventListener('input', () => drawPicker())
function pickerKeys(event) {
  if (!openPicker || event.isComposing) return
  if (event.key === 'Tab') { closePicker(true); return }
  const searching = event.currentTarget === pickerQuery
  if (searching && !['ArrowDown', 'ArrowUp', 'Enter', 'Escape'].includes(event.key)) return
  const moves = { ArrowDown: activeOption + 1, ArrowUp: activeOption - 1, Home: 0, End: pickerOptions.children.length - 1 }
  if (Object.hasOwn(moves, event.key)) {
    if (pickerOptions.children.length) {
      if (searching) pickerOptions.focus({ preventScroll: true })
      activateOption(searching && event.key === 'ArrowDown' ? activeOption : moves[event.key])
    }
  } else if (event.key === 'Enter' || event.key === ' ') {
    const option = pickerOptions.children[activeOption]
    if (option) chooseOption(option.dataset.value)
  } else if (event.key === 'Escape') closePicker(true)
  else return
  event.preventDefault()
  event.stopPropagation()
}
pickerOptions.addEventListener('keydown', pickerKeys)
pickerQuery.addEventListener('keydown', pickerKeys)
scopeHelp.addEventListener('pointerenter', event => {
  if (event.pointerType === 'mouse') setScopeTooltip(true)
})
scopeHelp.addEventListener('focus', () => {
  if (scopeHelp.matches(':focus-visible')) setScopeTooltip(true)
})
scopeHelp.addEventListener('click', event => {
  setScopeTooltip(scopeTooltip.hidden || event.pointerType === 'mouse')
})
scopeLabelGroup.addEventListener('pointerleave', event => {
  if (event.pointerType === 'mouse' && !scopeHelp.matches(':focus-visible')) setScopeTooltip(false)
})
for (const type of ['pointerdown', 'focusin']) document.addEventListener(type, event => {
  if (!scopeTooltip.hidden && !scopeLabelGroup.contains(event.target)) setScopeTooltip(false)
  if (openPicker && !openPicker.contains(event.target) && !pickerMenu.contains(event.target)) closePicker()
  if (rangeDraft && !rangeButton.contains(event.target) && !rangePopover.contains(event.target)
    && !(isRangeTime(openPicker) && pickerMenu.contains(event.target))) closeRangePicker()
})
for (const type of ['pointerover', 'focusin']) document.addEventListener(type, showExactTooltip)
for (const type of ['pointerout', 'focusout']) document.addEventListener(type, leaveExactTooltip)
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || (scopeTooltip.hidden && !tooltipAnchor)) return
  event.preventDefault()
  setScopeTooltip(false)
  hideExactTooltip()
})
function closePopups() {
  closePicker()
  closeRangePicker()
  setScopeTooltip(false)
  hideExactTooltip()
}
document.addEventListener('scroll', event => {
  if (pickerMenu.contains(event.target) || scopeTooltip.contains(event.target)) return
  if (rangePopover.contains(event.target)) {
    if (isRangeTime(openPicker)) closePicker(true)
    return
  }
  closePopups()
}, true)
window.addEventListener('resize', () => {
  if (!window.matchMedia?.('(pointer: coarse)').matches) { closePopups(); return }
  if (rangeDraft) placeRangePicker()
  if (openPicker) placePicker()
  if (!scopeTooltip.hidden) placePopup(scopeTooltip, scopeHelp, Infinity)
  hideExactTooltip()
})
window.addEventListener('usage-host-visibility', () => {
  if (!host.visible) closePopups()
})
byId('via').addEventListener('change', () => { state.via = byId('via').value; updateNavigation(); void refresh() })
byId('source').addEventListener('change', () => selectSource(byId('source').value))
byId('session-agent').addEventListener('change', () => {
  const value = byId('session-agent').value
  selectSessionAgent(value ? value.slice(6) : null)
})
for (const metric of Object.keys(sessionMetricLabels)) byId(`session-metric-${metric}`).addEventListener('click', () => {
  if (sessionMetric === metric || !pageState?.summary) return
  byId(`session-metric-${sessionMetric}`).setAttribute('aria-pressed', 'false')
  sessionMetric = metric
  byId(`session-metric-${metric}`).setAttribute('aria-pressed', 'true')
  renderSessionTrend(pageState.summary)
})
for (const sort of ['tokens', 'cost']) byId(`session-top-${sort}`).addEventListener('click', () => {
  if (sessionOrder === sort || !pageState?.summary) return
  byId(`session-top-${sessionOrder}`).setAttribute('aria-pressed', 'false')
  sessionOrder = sort
  byId(`session-top-${sort}`).setAttribute('aria-pressed', 'true')
  hideExactTooltip()
  renderTopSessions(pageState.summary)
})
byId('model').addEventListener('change', () => {
  const model = byId('model').value
  state.model = model.startsWith('model:') ? model.slice(6) : null
  updateNavigation()
  void refresh()
})
for (const view of ['overview', 'details']) byId(`view-${view}`).addEventListener('click', () => {
  closePopups()
  selectView(view)
})
byId('bucket').addEventListener('change', () => {
  state.bucket = byId('bucket').value
  updateNavigation()
  void refresh()
})
for (const metric of metrics) byId(`metric-${metric}`).addEventListener('click', () => { state.metric = metric; render() })
createHeatmap()
for (const metric of ['tokens', 'calls']) byId(`heatmap-${metric}`).addEventListener('click', () => {
  if (metric === heatmapMetric) return
  byId(`heatmap-${heatmapMetric}`).setAttribute('aria-pressed', 'false')
  heatmapMetric = metric
  byId(`heatmap-${heatmapMetric}`).setAttribute('aria-pressed', 'true')
  hideExactTooltip()
  if (matchesSummary()) renderHeatmap(visibleSources())
})
byId('models-more').addEventListener('click', () => {
  showAllModels = !showAllModels
  hideExactTooltip()
  const hadFocus = document.activeElement === byId('models-more')
  renderModels(visibleSources())
  if (hadFocus && showAllModels) byId('model-rows').children[initialModelCount]?.querySelector('.stat-name')?.focus()
})
for (const chart of chartStyles) byId(`chart-${chart}`).addEventListener('click', () => {
  if (state.chart === chart) return
  state.chart = chart
  updateNavigation()
  if (matchesSummary()) renderChart()
})
function bindTrendPlot(id, length, selection, inspect, bars = () => true) {
  const plot = byId(id)
  for (const type of ['pointermove', 'pointerdown']) plot.addEventListener(type, event => {
    const bounds = plot.getBoundingClientRect()
    const count = length()
    if (!bounds.width || !count) return
    const fraction = (event.clientX - bounds.left) / bounds.width
    inspect(bars() ? Math.floor(fraction * count) : Math.round(fraction * (count - 1)))
  })
  plot.addEventListener('keydown', event => {
    const index = selection()
    const keys = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: length() - 1 }
    if (Object.hasOwn(keys, event.key)) { event.preventDefault(); inspect(keys[event.key]) }
  })
}
bindTrendPlot('plot', () => chartPoints.length, () => selectedPoint, inspectPoint, () => state.chart === 'bars')
bindTrendPlot('session-plot', () => pageState?.summary?.buckets.length ?? 0, () => sessionPoint, inspectSessionPoint)
byId('refresh').addEventListener('click', () => { void refresh() })
byId('point-drill').addEventListener('click', () => {
  const point = chartPoints[selectedPoint]
  if (!point || byId('point-drill').hidden) return
  // The last bucket can end at the sample time. Custom queries take local whole hours.
  let end = timestamp(point.to)
  while (rangeClock.wall(end) % rangeHourMs) end += rangeHourMs - rangeClock.wall(end) % rangeHourMs
  state.bucket = 'hour'
  setOptions('bucket', pickerItems.get('bucket'), state.bucket)
  rangeButton.focus({ preventScroll: true })
  applyCustomRange(point.from, new Date(end).toISOString())
})
byId('retry').addEventListener('click', () => { void refresh() })
for (const id of ['reload', 'rows-reload']) byId(id).addEventListener('click', () => location.reload())
byId('rows-retry').addEventListener('click', () => { void loadRows(pageState.retryIndex, pageState.retryIndex === 0) })
byId('previous-rows').addEventListener('click', () => { if (pageState.index) void loadRows(pageState.index - 1) })
byId('next-rows').addEventListener('click', () => { if (pageState.next) void loadRows(pageState.index + 1) })
function applyDisplayPreferences() {
  if (!matchesSummary()) return
  const focusId = document.activeElement?.id
  render()
  renderDetails()
  renderSessionSummary()
  if (focusId && document.activeElement?.id !== focusId) byId(focusId)?.focus({ preventScroll: true })
}
function applyLocale() {
  number = locale.number()
  if (usage) {
    timeFormats = createTimeFormats(usage.range.timeZone)
    usage.sources.sort((left, right) => Number(right.id === 'local') - Number(left.id === 'local')
      || collator({ numeric: true }).compare(sourceName(left), sourceName(right)))
  }
  const picker = openPicker
  const activeKey = pickerOptions.children[activeOption]?.dataset.value
  const query = pickerQuery.value
  setOptions('via', translatedOptions(Object.entries(scopeNames)), state.via)
  setOptions('bucket', translatedOptions(bucketOptions), state.bucket)
  for (const key of rankedGroups) {
    const id = `sort-${key}`
    setOptions(id, translatedOptions(rankOrders), byId(id).value)
  }
  if (matchesSummary()) applyDisplayPreferences()
  else {
    for (const [id, key] of [['source', 'All sources'], ['model', 'All models']]) {
      const items = pickerItems.get(id)
      setOptions(id, [['', t(key)], ...(items?.slice(1) ?? [])], items ? byId(id).value : '')
    }
    renderSessionSummary()
    updateNavigation()
  }
  if (picker?.getClientRects().length) {
    if (!openPicker) showPicker(picker, query, activeKey)
    else byId('filter-search-label').textContent = byId(`${picker.id}-label`).textContent
  }
  if (!scopeTooltip.hidden) placePopup(scopeTooltip, scopeHelp, Infinity)
  if (rangeDraft) {
    const focusedDay = document.activeElement?.getAttribute('data-day')
    const selectedDay = focusedDay ?? rangeDays.querySelector('[tabindex="0"]')?.getAttribute('data-day')
    drawRangeMonth(selectedDay == null ? rangeDraft.month : Number(selectedDay), focusedDay != null)
  }
}

window.addEventListener('usage-display-change', applyDisplayPreferences)
window.addEventListener('usage-locale-change', applyLocale)
applyLocale()
void refresh()
