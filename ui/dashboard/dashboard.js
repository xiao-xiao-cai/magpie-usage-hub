const byId = id => document.getElementById(id)
const queryToken = document.querySelector('meta[name="usage-query-token"]')?.content
const host = window.usageHubHost
let number = new Intl.NumberFormat('zh-CN')
const viaNames = { through: '网关', direct: '本机会话' }
const callsNotes = { through: '按设备账本汇总原生网关请求', conversation: '按设备账本汇总原生会话请求', all: '全部分项，同次业务调用可能重叠' }
const sourceProgress = { new: '等待首次同步', catching_up: '正在补齐', rebuilding: '正在重建',
  recovery_required: '待确认重建', offline: '暂未连通', stalled: '同步暂缓', paused: '已暂停' }
const scopeNames = { through: '网关', conversation: '会话', all: '全部分项' }
const periods = ['today', '7d', '30d', 'custom']
const chartStyles = ['bars', 'line']
const metricLabels = { tokens: 'Token', calls: '次数', cost: '已计价费用' }
const metrics = Object.keys(metricLabels)
const svgNamespace = 'http://www.w3.org/2000/svg'
const pickerOptions = byId('filter-options')
const pickerItems = new Map()
const exactTooltip = byId('exact-tooltip')
const urlState = new URLSearchParams(usageHubOptions.dashboardSearch(location.search))
const state = {
  view: urlState.get('view') || 'overview', period: urlState.get('period') || '7d',
  via: urlState.get('via') || 'through', metric: urlState.get('metric') || 'tokens',
  bucket: urlState.get('bucket') || 'auto', chart: urlState.get('chart') || 'bars',
  sourceId: urlState.get('sourceId') || '', model: urlState.get('model'),
  from: urlState.get('from') || '', to: urlState.get('to') || '',
  detailFrom: urlState.get('detailFrom') || '', detailTo: urlState.get('detailTo') || '',
}
let usage
let activeRequest
let rowsRequest
let retryTimer
let retryRange
let pageState
let timeFormats
let chartPoints = []
let selectedPoint = 0
let openPicker
let activeOption = 0
let tooltipAnchor
const expandedModels = new Set()
const initialModelCount = 6
let showAllModels = false
const heatmapDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
const hoursPerDay = 24
const heatmapCells = []
let heatmapMetric = 'tokens'
let heatmapIndex = 0

const timestamp = usageHubOptions.dashboardTimestamp
function validRange(from, to) { return timestamp(from) < timestamp(to) }

if (state.period === 'custom' && !validRange(state.from, state.to)) state.period = '7d'
byId('from').value = validRange(state.from, state.to) ? state.from : ''
byId('to').value = validRange(state.from, state.to) ? state.to : ''
setOptions('via', Object.entries(scopeNames), state.via)
setOptions('bucket', [['auto', '自动'], ['hour', '按小时'], ['day', '按日']], state.bucket)
setOptions('source', [['', '全部来源']], '')
setOptions('model', [['', '全部模型']], '')

function updateNavigation() {
  const params = new URLSearchParams({ view: state.view, period: state.period, via: state.via })
  if (state.period === 'custom') { params.set('from', state.from); params.set('to', state.to) }
  if (state.sourceId) params.set('sourceId', state.sourceId)
  if (state.model !== null) params.set('model', state.model)
  if (state.metric !== 'tokens') params.set('metric', state.metric)
  if (state.bucket !== 'auto') params.set('bucket', state.bucket)
  if (state.chart === 'line') params.set('chart', state.chart)
  if (state.detailFrom) { params.set('detailFrom', state.detailFrom); params.set('detailTo', state.detailTo) }
  const search = usageHubOptions.dashboardSearch(`?${params}`)
  if (search !== location.search) history.replaceState(null, '', search)
  const settings = `../sources/?${new URLSearchParams({ back: search })}`
  byId('settings').href = settings
  byId('register').href = `${settings}#add`
  for (const [group, options] of [['view', ['overview', 'details']], ['period', periods], ['metric', metrics], ['chart', chartStyles]]) {
    for (const option of options) byId(`${group}-${option}`).setAttribute('aria-pressed', String(state[group] === option))
  }
  byId('overview').hidden = state.view !== 'overview'
  byId('rows-section').hidden = state.view !== 'details'
  byId('model-field').hidden = state.view !== 'details'
  if (openPicker && !openPicker.getClientRects().length) closePicker()
  byId('detail-range').hidden = !state.detailFrom || !timeFormats
  byId('back-overview').hidden = !state.detailFrom
  if (state.detailFrom && timeFormats) byId('detail-range').textContent = formatRange(state.detailFrom, state.detailTo)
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

function note(parent, text) { parent.append(element('small', text, 'detail-meta')) }
function pair(left, right, format = compactCount) { return `${format(left)} / ${format(right)}` }
function tokens(totals) { return totals.input + totals.output }

function compactCount(value) {
  const { chineseUnits, lang } = host.usageDisplay
  if (chineseUnits && (lang === 'zh' || lang === 'zh-TW')) {
    if (value >= 1e8) return `${Number((value / 1e8).toFixed(2))} ${lang === 'zh-TW' ? '億' : '亿'}`
    if (value >= 1e4) return `${Number((value / 1e4).toFixed(1))} ${lang === 'zh-TW' ? '萬' : '万'}`
    return String(value)
  }
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (value >= 1e7) return `${Math.round(value / 1e6)}M`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e5) return `${Math.round(value / 1e3)}K`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return String(value)
}

function cost(value, unpriced = 0, axis = false) {
  if (value === null || (value === 0 && unpriced)) return '—'
  const { rate } = host.usageDisplay
  const amount = value * (rate || 1)
  const sign = rate ? '¥' : '$'
  if (axis) return sign + amount.toFixed(amount >= 10 ? 0 : amount >= 1 ? 1 : 2)
  const digits = amount >= 1 ? 2 : amount > 0 && amount < 1e-3 ? 1 - Math.floor(Math.log10(amount)) : 3
  const text = digits > 100 ? amount.toExponential(1) : amount.toFixed(digits)
  return sign + text
}

function duration(value) {
  if (!Number.isFinite(value) || value <= 0) return '—'
  const milliseconds = Math.round(value)
  return milliseconds < 1000 ? `${milliseconds} 毫秒` : `${(milliseconds / 1000).toFixed(milliseconds < 10_000 ? 1 : 0)} 秒`
}

function unpricedText(count) { return `缺价 ${number.format(count)} 条` }

function createTimeFormats(timeZone) {
  const format = options => new Intl.DateTimeFormat('zh-CN', { timeZone, ...options })
  const day = { month: 'short', day: 'numeric' }
  const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
  return {
    day: format(day), date: format({ ...day, year: 'numeric' }), year: format({ year: 'numeric' }),
    clock: format(clock), full: format({ ...clock, year: 'numeric', month: 'numeric', day: 'numeric' }),
  }
}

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
  const date = timeFormats.date.format(instant) === today ? '' : `${timeFormats.day.format(instant)} `
  const time = element('time', `${date}${timeFormats.clock.format(instant)}`)
  time.dateTime = value
  time.title = timeFormats.full.format(instant)
  parent.append(time)
}

function emptyTotals() { return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, unpriced: 0, cacheUnknownCalls: 0 } }
function addTotals(sum, totals) { for (const key of Object.keys(sum)) sum[key] += totals[key] ?? 0 }

function combine(sources, field, key) {
  const groups = new Map()
  for (const source of sources) {
    for (const item of source[field]) {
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
  return params
}

function matchesSummary() { return usage?.key === summaryParams().toString() }

async function query(path, params, signal) {
  if (!/^[0-9a-f]{64}$/u.test(queryToken ?? '')) throw new Error('query_token_invalid')
  const response = await fetch(`../api/${path}?${params}`, { headers: { 'X-Magpie-Usage-Query': queryToken },
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
  if (response.status === 403) throw new Error('query_token_invalid')
  if (response.status === 503) throw new Error('unavailable')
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
  byId(`${id}-value`).textContent = items.find(([key]) => key === value)?.[1] ?? items[0][1]
}

function placePopup(popup, anchor, scrollable) {
  const anchorBox = anchor.getBoundingClientRect()
  const viewport = document.documentElement
  const above = anchorBox.top - 8
  const below = viewport.clientHeight - anchorBox.bottom - 8
  if (scrollable) popup.style.maxWidth = `${viewport.clientWidth - 16}px`
  if (scrollable) popup.style.maxHeight = `${Math.max(0, Math.min(256, Math.max(above, below)))}px`
  const { width, height } = popup.getBoundingClientRect()
  const top = below < height && above > below ? anchorBox.top - height - 4 : anchorBox.bottom + 4
  popup.style.left = `${Math.max(8, Math.min(anchorBox.left, viewport.clientWidth - width - 8))}px`
  popup.style.top = `${Math.max(8, top)}px`
}

function closePicker(restoreFocus = false) {
  if (!openPicker) return
  const button = openPicker
  openPicker = undefined
  button.setAttribute('aria-expanded', 'false')
  pickerOptions.hidden = true
  if (restoreFocus && button.getClientRects().length) button.focus({ preventScroll: true })
}

function activateOption(index) {
  const options = pickerOptions.children
  options[activeOption]?.removeAttribute('data-active')
  activeOption = Math.max(0, Math.min(options.length - 1, index))
  const option = options[activeOption]
  option.setAttribute('data-active', '')
  pickerOptions.setAttribute('aria-activedescendant', option.id)
  option.scrollIntoView({ block: 'nearest' })
}

function chooseOption(index) {
  const button = openPicker
  const items = pickerItems.get(button.id)
  const [value] = items[index]
  closePicker(true)
  if (value === button.value) return
  setOptions(button.id, items, value)
  button.dispatchEvent(new Event('change'))
}

function showPicker(button) {
  closePicker()
  hideExactTooltip()
  openPicker = button
  const items = pickerItems.get(button.id)
  pickerOptions.replaceChildren(...items.map(([key, label], index) => {
    const option = element('div', label, 'picker-option')
    option.id = `filter-option-${index}`
    option.setAttribute('role', 'option')
    option.setAttribute('aria-selected', String(key === button.value))
    option.addEventListener('click', () => chooseOption(index))
    return option
  }))
  pickerOptions.setAttribute('aria-labelledby', `${button.id}-label`)
  button.setAttribute('aria-expanded', 'true')
  pickerOptions.hidden = false
  pickerOptions.style.minWidth = `${Math.min(160, document.documentElement.clientWidth - 16)}px`
  placePopup(pickerOptions, button, true)
  pickerOptions.focus({ preventScroll: true })
  activateOption(items.findIndex(([key]) => key === button.value))
}

function hideExactTooltip() {
  tooltipAnchor = undefined
  exactTooltip.hidden = true
}

function showExactTooltip(event) {
  const anchor = event.target.closest?.('[data-exact]')
  if (!anchor || anchor === tooltipAnchor || openPicker) return
  tooltipAnchor = anchor
  exactTooltip.textContent = anchor.getAttribute('data-exact')
  exactTooltip.hidden = false
  placePopup(exactTooltip, anchor, false)
}

function leaveExactTooltip(event) {
  if (tooltipAnchor?.contains(event.target) && !tooltipAnchor.contains(event.relatedTarget)) hideExactTooltip()
}

function selectSource(sourceId) {
  state.sourceId = sourceId
  state.model = null
  resetRows()
  render()
  if (state.view === 'details') void loadRows(0)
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
  const name = element('span', source.name, 'source-name')
  const totals = source.totals
  const amount = element('strong', source.hasPublishedData ? metricText(totals) : '—', 'source-value')
  const secondaryMetrics = [
    ...(state.metric === 'tokens' ? [] : [`${compactCount(tokens(totals))} Token`]),
    ...(state.metric === 'calls' ? [] : [`${compactCount(totals.calls)} 次`]),
    ...(state.metric === 'cost' ? [] : [`${cost(totals.cost, totals.unpriced)} 已计价`]),
    ...(totals.unpriced ? [unpricedText(totals.unpriced)] : []),
  ]
  const status = sourceProgress[source.freshness]
  const secondary = element('span', source.hasPublishedData ? secondaryMetrics.join(' · ') : status ?? '用量准备中', 'detail-meta source-meta')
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
    const coverage = element('span', status ?? `中心最早记录 ${usageDateLabel(firstRecord)} ${timeFormats.clock.format(firstRecord)}`, 'source-coverage')
    coverage.id = `source-coverage-${source.id}`
    descriptions.push(coverage.id)
    button.append(coverage)
  }
  button.setAttribute('aria-pressed', String(state.sourceId === source.id))
  item.append(button)
  if (source.hasPublishedData && [tokens(totals), totals.calls].some(value => compactCount(value) !== String(value))) {
    const exact = `${number.format(tokens(totals))} Token · ${number.format(totals.calls)} 次`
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
  if (view === 'overview' && state.detailFrom) {
    state.detailFrom = ''
    state.detailTo = ''
    resetRows()
  }
  state.view = view
  updateNavigation()
  renderBilling()
  if (view === 'overview' && rowsRequest) {
    rowsRequest.abort()
    rowsRequest = undefined
    byId('rows-notice').textContent = ''
    rowsControls()
  } else if (view === 'details' && !pageState?.loaded) void loadRows(0)
}

function modelRow(item, peak, index, cacheUnknown) {
  const row = element('li', undefined, 'model-row')
  const link = element('button', item.model || '未标注模型', 'model-name')
  link.type = 'button'
  link.title = link.textContent
  link.addEventListener('click', () => {
    state.detailFrom = ''
    state.detailTo = ''
    state.model = item.model
    setOptions('model', pickerItems.get('model'), `model:${item.model}`)
    resetRows()
    selectView('details')
    byId('model').focus()
  })
  const totals = item.totals
  const tokenCount = tokens(totals)
  const track = element('span', undefined, 'model-track')
  track.setAttribute('aria-hidden', 'true')
  const fill = element('i')
  fill.style.width = `${tokenCount > 0 ? Math.max(1.5, 100 * tokenCount / peak) : 0}%`
  track.append(fill)
  const amount = numericNode('span', compactCount(tokenCount), number.format(tokenCount), 'Token')
  amount.classList.add('model-tokens')
  const charge = cost(totals.cost, onlyUnpriced(totals))
  const fee = element('span', charge !== '—' && totals.unpriced ? `${charge}+` : charge, 'model-fee')
  if (charge === '—') fee.classList.add('muted')
  if (totals.unpriced) {
    const feeLabel = `${charge === '—' ? '暂无已计价费用' : `${charge} 已计价`} · ${unpricedText(totals.unpriced)}`
    fee.title = feeLabel
    fee.setAttribute('role', 'group')
    fee.setAttribute('aria-label', feeLabel)
  }
  const details = element('dl', undefined, 'model-details')
  details.id = `model-fields-${index}`
  for (const [label, value, exact = value] of [
    ['输入 / 输出', pair(totals.input, totals.output), pair(totals.input, totals.output, number.format)],
    ['缓存读 / 写', pair(totals.cacheRead, totals.cacheWrite), pair(totals.cacheRead, totals.cacheWrite, number.format)],
    ['缓存未知', cacheUnknown],
    ['推理 Token', compactCount(totals.reasoning), number.format(totals.reasoning)],
    ['次数', compactCount(totals.calls), number.format(totals.calls)],
    ['已计价费用', charge],
    ['缺价记录', number.format(totals.unpriced)],
  ]) {
    const field = element('div')
    field.append(element('dt', label), numericNode('dd', value, exact, label))
    details.append(field)
  }
  const toggle = element('button', undefined, 'quiet model-disclosure disclosure')
  toggle.type = 'button'
  toggle.setAttribute('aria-label', `细项 ${link.textContent}`)
  toggle.title = '细项'
  toggle.setAttribute('aria-controls', details.id)
  const expand = open => {
    details.hidden = !open
    toggle.setAttribute('aria-expanded', String(open))
    if (open) expandedModels.add(item.model)
    else expandedModels.delete(item.model)
  }
  expand(expandedModels.has(item.model))
  toggle.addEventListener('click', () => expand(details.hidden))
  row.append(link, track, amount, fee, toggle, details)
  return row
}

function metricValue(totals) { return state.metric === 'tokens' ? tokens(totals) : totals[state.metric] }
function onlyUnpriced(totals) { return totals.unpriced > 0 && totals.unpriced === totals.calls }
function metricText(totals, format = compactCount) {
  if (state.metric === 'cost') return cost(totals.cost, totals.unpriced)
  return `${format(metricValue(totals))} ${state.metric === 'tokens' ? 'Token' : '次'}`
}

function inspectPoint(index) {
  if (!chartPoints.length) return
  selectedPoint = Math.max(0, Math.min(chartPoints.length - 1, index))
  const point = chartPoints[selectedPoint]
  const totals = point.totals
  const time = formatRange(point.from, point.to)
  const billed = cost(totals.cost, onlyUnpriced(totals))
  const charge = billed === '—' ? '暂无已计价费用' : `${billed} 已计价`
  const values = format => `${format(tokens(totals))} Token · 输入 ${format(totals.input)} · 输出 ${format(totals.output)} · ${format(totals.calls)} 次 · ${charge} · ${unpricedText(totals.unpriced)}`
  byId('point-time').textContent = time
  const pointText = values(compactCount)
  const exactPoint = values(number.format)
  showValue(byId('point-value'), pointText, pointText === exactPoint ? '' : exactPoint)
  const size = chartPoints.length
  const fraction = state.chart === 'bars' ? (selectedPoint + .5) / size : size === 1 ? .5 : selectedPoint / (size - 1)
  byId('point-guide').style.left = `${fraction * 100}%`
  byId('plot').setAttribute('aria-valuenow', String(selectedPoint + 1))
  byId('plot').setAttribute('aria-valuetext', `${time} · ${exactPoint}`)
}

function openBucketDetails() {
  if (!matchesSummary() || activeRequest || !chartPoints.length) return
  const point = chartPoints[selectedPoint]
  state.detailFrom = point.from
  state.detailTo = point.to
  state.model = null
  setOptions('model', pickerItems.get('model'), '')
  resetRows()
  selectView('details')
  byId('rows-heading').focus()
}

function renderChart() {
  byId('grain').textContent = usage.trendLimited ? '' : usage.grain === 'hour' ? '按小时' : usage.hourLimited ? '按日 · 所选区间超过小时趋势上限' : '按日'
  byId('chart').hidden = chartPoints.length === 0
  byId('trend-empty').hidden = chartPoints.length > 0
  if (!chartPoints.length) {
    byId('trend-empty-title').textContent = usage.trendLimited ? '所选区间超过趋势上限' : '暂无趋势数据'
    byId('trend-empty-hint').textContent = usage.trendLimited ? '可缩短起止时间，或查看当前区间的汇总和明细。' : '可切换时段或来源。'
    return
  }
  const values = chartPoints.map(point => metricValue(point.totals))
  const max = Math.max(...values)
  const bars = state.chart === 'bars'
  const unpriced = chartPoints.some(point => onlyUnpriced(point.totals))
    && chartPoints.every(point => !point.totals.calls || onlyUnpriced(point.totals))
  const peak = state.metric === 'cost' ? cost(max, unpriced) : `${compactCount(max)} ${state.metric === 'tokens' ? 'Token' : '次'}`
  byId('chart').setAttribute('data-chart', state.chart)
  byId('chart-peak').textContent = peak === '—' ? '暂无已计价费用' : `峰值 ${peak}`
  byId('trend-bars').hidden = !bars
  byId('trend-svg').toggleAttribute('hidden', bars)
  byId('y-axis').hidden = bars
  if (bars) {
    byId('trend-bars').replaceChildren(...chartPoints.map(({ totals }, index) => {
      const bar = element('span', undefined, 'trend-bar')
      const column = element('span', undefined, 'trend-column')
      const input = state.metric === 'tokens' ? totals.input : 0
      const base = element('i', undefined, 'trend-input')
      const cap = element('i', undefined, 'trend-output')
      base.style.height = `${100 * input / (max || 1)}%`
      cap.style.height = `${100 * (values[index] - input) / (max || 1)}%`
      column.append(cap, base)
      bar.append(column)
      return bar
    }))
  } else {
    const line = chartPath(values, 1000, 124, 4)
    byId('trend-line').setAttribute('d', line)
    byId('trend-area').setAttribute('d', values.length > 1 ? `${line}L1000 120H0Z` : '')
  }
  byId('plot').setAttribute('aria-valuemax', String(values.length))
  const ticks = max ? [max, max / 2, 0] : [0]
  byId('y-axis').replaceChildren(...ticks.map(value => element('span', state.metric === 'cost' ? cost(value, max ? 0 : unpriced, true) : compactCount(Math.round(value)))))
  const indices = [...new Set([0, Math.floor((values.length - 1) / 2), values.length - 1])]
  const multiDay = timestamp(usage.range.to) - timestamp(usage.range.from) > 86_400_000
  byId('x-axis').replaceChildren(...indices.map(index => {
    const instant = Date.parse(chartPoints[index].from)
    const day = timeFormats.day.format(instant)
    const hour = timeFormats.clock.format(instant).slice(0, 2)
    return element('span', usage.grain === 'hour' ? (multiDay ? `${day} ${hour}` : hour) : day)
  }))
  inspectPoint(selectedPoint)
}

function renderModels(sources) {
  const models = combine(sources, 'models', 'model')
    .sort((left, right) => tokens(right.totals) - tokens(left.totals) || left.model.localeCompare(right.model))
  const peak = models.length ? tokens(models[0].totals) : 0
  const canExpand = models.length > initialModelCount
  const expanded = canExpand && showAllModels
  const visible = expanded ? models : models.slice(0, initialModelCount)
  byId('model-rows').replaceChildren(...visible.map((item, index) =>
    modelRow(item, peak, index, number.format(item.totals.cacheUnknownCalls))))
  byId('models-empty').hidden = models.length > 0
  byId('model-rows').hidden = models.length === 0
  const more = byId('models-more')
  more.hidden = !canExpand
  more.textContent = !canExpand ? '' : expanded ? '收起模型' : `还有 ${number.format(models.length - initialModelCount)} 个`
  more.setAttribute('aria-expanded', String(expanded))
  return models
}

function renderLists(sources) {
  const denominator = usage.sources.reduce((sum, source) => sum + metricValue(source.totals), 0)
  byId('source-metric').textContent = `${metricLabels[state.metric]}占比`
  byId('summary-rows').replaceChildren(...usage.sources.map(source => sourceCard(source, denominator)))
  return renderModels(sources)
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
    cell(row, day, true)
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
    empty.textContent = complete ? '此时段暂无用量。' : '暂时无法读取按时段用量。'
    return
  }
  for (const source of sources) {
    for (const item of source.heatmap) values[item.slot] += item[heatmapMetric]
  }
  const peak = Math.max(...values)
  const grade = heatmapGrades(values, peak)
  for (const [index, button] of heatmapCells.entries()) {
    const day = heatmapDays[Math.floor(index / hoursPerDay)]
    const hour = String(index % hoursPerDay).padStart(2, '0')
    const unit = heatmapMetric === 'tokens' ? ' Token' : ' 次'
    const label = `${day} ${hour}:00 · ${number.format(values[index])}${unit}`
    button.setAttribute('data-level', String(grade(values[index])))
    button.setAttribute('aria-label', label)
    button.setAttribute('data-exact', label)
  }
  if (document.activeElement === heatmapCells[heatmapIndex]) selectHeatmapCell(heatmapIndex)
  else {
    const index = values.indexOf(peak)
    const text = peak > 0 ? `峰值：${heatmapCells[index].getAttribute('aria-label')}` : `此时段${metricLabels[heatmapMetric]}为 0`
    selectHeatmapCell(index, text)
  }
}

function visibleSources() { return usage.sources.filter(source => !state.sourceId || source.id === state.sourceId) }

function renderBilling() {
  if (!matchesSummary()) return
  const sources = visibleSources()
  const totals = emptyTotals()
  for (const source of sources) {
    const item = state.view === 'details' && state.model !== null ? source.models.find(item => item.model === state.model) : source
    if (item) addTotals(totals, item.totals)
  }
  byId('billing').hidden = state.view === 'details' && Boolean(state.detailFrom)
  byId('billed').textContent = sources.some(source => source.hasPublishedData) ? cost(totals.cost, totals.unpriced) : '—'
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
  byId('register-banner').hidden = !(usage.sources.length === 1 && usage.sources[0].id === 'local')
  renderBilling()
  compactValue(byId('kpi-tokens'), published ? tokens(totals) : null, 'Token')
  const tokenNote = format => published ? `输入 ${format(totals.input)} · 输出 ${format(totals.output)}` : '输入 — · 输出 —'
  const tokenText = tokenNote(compactCount)
  const exactTokens = tokenNote(number.format)
  showValue(byId('token-note'), tokenText, tokenText === exactTokens ? '' : exactTokens)
  compactValue(byId('kpi-cache'), published ? totals.cacheRead : null, '缓存读取')
  const cacheNote = format => published ? `缓存写入 ${format(totals.cacheWrite)}${totals.cacheUnknownCalls ? ` · ${number.format(totals.cacheUnknownCalls)} 条缓存未知` : ''}` : '缓存写入 —'
  const cacheText = cacheNote(compactCount)
  const exactCache = cacheNote(number.format)
  showValue(byId('cache-note'), cacheText, cacheText === exactCache ? '' : exactCache)
  compactValue(byId('kpi-reasoning'), published ? totals.reasoning : null, '推理 Token')
  compactValue(byId('kpi-calls'), published ? totals.calls : null, '计量次数', String)
  byId('calls-note').textContent = callsNotes[usage.via]
  byId('range-label').textContent = `${scopeNames[usage.via]} · ${formatRange(usage.range.from, usage.range.to)}`
  const readAt = byId('read-at')
  const readInstant = Date.parse(usage.readAt)
  readAt.dateTime = usage.readAt
  readAt.textContent = timeFormats.clock.format(readInstant)
  readAt.title = timeFormats.full.format(readInstant)
  setOptions('source', [['', '全部来源'], ...usage.sources.map(source => [source.id, source.name])], state.sourceId)
  const models = renderLists(sources)
  renderHeatmap(sources)
  byId('usage-empty').hidden = models.length > 0
  byId('usage-empty-title').textContent = published ? '此时段暂无用量' : '用量准备中'
  byId('usage-empty-hint').textContent = published ? '可切换统计时段或来源。' : '首次同步完成后，此处会显示统计结果。'
  const names = models.map(item => item.model)
  if (state.model !== null && !names.includes(state.model)) names.push(state.model)
  setOptions('model', [['', '全部模型'], ...names.map(name => [`model:${name}`, name || '未标注模型'])], state.model === null ? '' : `model:${state.model}`)
  const previousPoint = chartPoints[selectedPoint]?.from
  chartPoints = combine(sources, 'buckets', 'from').sort((left, right) => Date.parse(left.from) - Date.parse(right.from))
  const previousIndex = chartPoints.findIndex(point => point.from === previousPoint)
  selectedPoint = previousIndex < 0 ? chartPoints.length - 1 : previousIndex
  renderChart()
  updateNavigation()
  byId('results').hidden = false
}

function detailRow(item, today) {
  const row = element('tr')
  const source = usage.sources.find(source => source.id === item.sourceId)
  appendTime(cell(row, '', true), item.t, today)
  cell(row, source?.name ?? '来源')
  cell(row, item.model || '未标注模型')
  const via = cell(row, viaNames[item.via] ?? '未标注分项')
  if (item.handedOn) note(via, '中间尝试')
  cell(row).append(numericNode('span', pair(item.input, item.output), pair(item.input, item.output, number.format), '输入 / 输出'))
  const cache = item.cacheUnknown ? cell(row, '— / —') : cell(row)
  if (item.cacheUnknown) note(cache, '缓存计数未知')
  else cache.append(numericNode('span', pair(item.cacheRead, item.cacheWrite), pair(item.cacheRead, item.cacheWrite, number.format), '缓存读 / 写'))
  cell(row).append(numericNode('span', compactCount(item.reasoning), number.format(item.reasoning), '推理 Token'))
  const priceCell = cell(row, cost(item.cost))
  if (item.cost === null && item.input + item.output > 0) priceCell.title = '缺价'
  cell(row, item.status == null ? '—' : String(item.status))
  const elapsed = cell(row, duration(item.durationMs))
  if (Number.isFinite(item.durationMs) && item.durationMs > 0) elapsed.title = `${number.format(item.durationMs)} 毫秒`
  return row
}

function rowsControls() {
  byId('row-pages').hidden = !(pageState?.loaded && (pageState.index || pageState.next))
  byId('previous-rows').disabled = Boolean(rowsRequest || activeRequest || !pageState?.index)
  byId('next-rows').disabled = Boolean(rowsRequest || activeRequest || !pageState?.next)
  byId('rows-section').setAttribute('aria-busy', String(Boolean(rowsRequest)))
  byId('bucket-details').disabled = Boolean(activeRequest)
}

function resetRows() {
  rowsRequest?.abort()
  rowsRequest = undefined
  pageState = { tokens: [null], index: 0, next: null, loaded: false, retryIndex: 0 }
  byId('rows-table').hidden = true
  byId('rows-retry').hidden = true
  byId('rows-reload').hidden = true
  byId('detail-rows').replaceChildren()
  byId('rows-notice').textContent = ''
  rowsControls()
}

function renderDetails() {
  if (!pageState?.loaded) return
  hideExactTooltip()
  const today = timeFormats.date.format(new Date())
  byId('detail-rows').replaceChildren(...pageState.rows.map(item => detailRow(item, today)))
  byId('current-page').textContent = `第 ${number.format(pageState.index + 1)} 页`
}

async function loadRows(index) {
  if (!matchesSummary() || state.view !== 'details' || activeRequest || rowsRequest) return
  const params = new URLSearchParams({ from: state.detailFrom || usage.range.from, to: state.detailTo || usage.range.to })
  if (state.sourceId) params.set('sourceId', state.sourceId)
  if (state.model !== null) params.set('model', state.model)
  if (usage.via !== 'all') params.set('via', usage.via)
  if (pageState.tokens[index]) params.set('page', pageState.tokens[index])
  const controller = new AbortController()
  rowsRequest = controller
  byId('rows-notice').setAttribute('data-tone', 'pending')
  byId('rows-notice').textContent = '正在读取明细…'
  byId('rows-retry').hidden = true
  byId('rows-reload').hidden = true
  rowsControls()
  try {
    const details = await query('usage/rows', params, controller.signal)
    if (controller !== rowsRequest) return
    pageState.rows = details.rows
    pageState.index = index
    pageState.loaded = true
    renderDetails()
    byId('rows-table').hidden = !details.rows.length
    byId('rows-notice').removeAttribute('data-tone')
    byId('rows-notice').textContent = details.rows.length ? '' : visibleSources().some(source => source.hasPublishedData) ? '此时段暂无用量' : '用量准备中'
    pageState.next = details.nextPage
    pageState.tokens[index + 1] = details.nextPage
  } catch (error) {
    if (controller !== rowsRequest) return
    if (error.message === 'invalid_page' && pageState.tokens[index]) {
      rowsRequest = undefined
      resetRows()
      void loadRows(0)
      return
    }
    const expired = error.message === 'query_token_invalid'
    pageState.retryIndex = index
    byId('rows-reload').hidden = !expired
    byId('rows-retry').hidden = expired
    byId('rows-notice').setAttribute('data-tone', 'error')
    byId('rows-notice').textContent = expired ? '查询会话已失效。请重新加载页面。' : '明细暂时不可用，请重试。'
  } finally {
    if (controller === rowsRequest) { rowsRequest = undefined; rowsControls() }
  }
}

async function refresh(startupRetries = 0, pinnedRange) {
  clearTimeout(retryTimer)
  activeRequest?.abort()
  const controller = new AbortController()
  activeRequest = controller
  const params = summaryParams()
  const key = params.toString()
  const requestedGrain = grain()
  if (pinnedRange) {
    params.delete('period')
    params.set('from', pinnedRange.from)
    params.set('to', pinnedRange.to)
  }
  const sameScope = usage?.key === key
  retryRange = pinnedRange
  if (sameScope) {
    if (byId('results').hidden) render()
  } else {
    byId('results').hidden = true
    byId('billing').hidden = true
    byId('register-banner').hidden = true
    resetRows()
  }
  byId('loading').hidden = sameScope
  rowsControls()
  byId('results').setAttribute('aria-busy', 'true')
  byId('notice').setAttribute('data-tone', 'pending')
  byId('notice').textContent = sameScope ? '正在刷新，当前显示上次成功读取的结果。' : '正在读取用量…'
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
    const sources = data.sources.sort((left, right) => Number(right.id === 'local') - Number(left.id === 'local') || left.name.localeCompare(right.name))
    usage = { ...data, sources, key, readAt: new Date().toISOString(), grain: bucket, via: state.via,
      hourLimited: requestedGrain === 'hour' && bucket === 'day', trendLimited: !bucket }
    timeFormats = nextTimeFormats
    const missingSource = state.sourceId && !sources.some(source => source.id === state.sourceId)
    if (missingSource) { state.sourceId = ''; state.model = null }
    if (!pinnedRange || missingSource) resetRows()
    render()
    byId('notice').removeAttribute('data-tone')
    byId('notice').textContent = missingSource ? '原筛选的来源已不可用，现显示全部来源。' : ''
  } catch (error) {
    if (controller !== activeRequest) return
    const expired = error.message === 'query_token_invalid'
    const retrying = error.message === 'unavailable' && startupRetries > 0 && !usage
    const message = expired ? '查询会话已失效。请重新加载页面。' : retrying ? '中心服务正在准备，将自动重试。' : '暂时无法读取用量，请重试。'
    byId('notice').setAttribute('data-tone', retrying ? 'pending' : 'error')
    byId('notice').textContent = `${message}${sameScope ? ' 当前显示上次成功读取的结果。' : ''}`
    byId('retry').hidden = expired
    byId('reload').hidden = !expired
    if (retrying) retryTimer = setTimeout(() => { void refresh(startupRetries - 1) }, 1500)
  } finally {
    if (controller === activeRequest) {
      activeRequest = undefined
      byId('loading').hidden = true
      byId('results').setAttribute('aria-busy', 'false')
      rowsControls()
      if (!pageState?.loaded) void loadRows(0)
    }
  }
}

for (const period of periods) byId(`period-${period}`).addEventListener('click', () => {
  byId('range-error').textContent = ''
  byId('custom-range').hidden = period !== 'custom'
  byId('period-custom').setAttribute('aria-expanded', String(period === 'custom'))
  if (period === 'custom') {
    if (!byId('from').value && usage) { byId('from').value = usage.range.from; byId('to').value = usage.range.to }
    byId('from').focus()
    return
  }
  if (state.period === period) return
  state.period = period
  state.detailFrom = state.detailTo = ''
  updateNavigation()
  void refresh()
})

function applyCustomRange(event) {
  event.preventDefault()
  const from = byId('from').value.trim()
  const to = byId('to').value.trim()
  if (!validRange(from, to)) { byId('range-error').textContent = '请填写含时区的有效起止时间，结束须晚于开始，时间精度最多为毫秒。'; return }
  Object.assign(state, { period: 'custom', from, to })
  state.detailFrom = state.detailTo = ''
  byId('range-error').textContent = ''
  updateNavigation()
  void refresh()
}

const customRange = byId('custom-range')
const submitCustomRange = () => customRange.dispatchEvent(new Event('submit', { cancelable: true }))
customRange.addEventListener('submit', applyCustomRange)
byId('apply-range').addEventListener('click', submitCustomRange)
for (const field of ['from', 'to']) byId(field).addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return
  event.preventDefault()
  submitCustomRange()
})
for (const id of ['via', 'source', 'model', 'bucket']) {
  const button = byId(id)
  button.addEventListener('click', () => openPicker === button ? closePicker(true) : showPicker(button))
  button.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    showPicker(button)
  })
}
pickerOptions.addEventListener('keydown', event => {
  if (!openPicker) return
  if (event.key === 'Tab') { closePicker(true); return }
  const moves = { ArrowDown: activeOption + 1, ArrowUp: activeOption - 1, Home: 0, End: pickerOptions.children.length - 1 }
  if (Object.hasOwn(moves, event.key)) activateOption(moves[event.key])
  else if (event.key === 'Enter' || event.key === ' ') chooseOption(activeOption)
  else if (event.key === 'Escape') closePicker(true)
  else return
  event.preventDefault()
  event.stopPropagation()
})
for (const type of ['pointerdown', 'focusin']) document.addEventListener(type, event => {
  if (openPicker && !openPicker.contains(event.target) && !pickerOptions.contains(event.target)) closePicker()
})
for (const type of ['pointerover', 'focusin']) document.addEventListener(type, showExactTooltip)
for (const type of ['pointerout', 'focusout']) document.addEventListener(type, leaveExactTooltip)
function repositionPopups(event) {
  if (openPicker && (event.type === 'resize' || !pickerOptions.contains(event.target))) placePopup(pickerOptions, openPicker, true)
  if (tooltipAnchor) hideExactTooltip()
}
document.addEventListener('scroll', repositionPopups, true)
window.addEventListener('resize', repositionPopups)
byId('via').addEventListener('change', () => { state.via = byId('via').value; updateNavigation(); void refresh() })
byId('source').addEventListener('change', () => selectSource(byId('source').value))
byId('model').addEventListener('change', () => {
  const model = byId('model').value
  state.model = model.startsWith('model:') ? model.slice(6) : null
  updateNavigation()
  renderBilling()
  resetRows()
  void loadRows(0)
})
for (const view of ['overview', 'details']) byId(`view-${view}`).addEventListener('click', () => selectView(view))
byId('bucket').addEventListener('change', () => {
  state.bucket = byId('bucket').value
  updateNavigation()
  void refresh(0, matchesSummary() ? usage.range : undefined)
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
  if (hadFocus && showAllModels) byId('model-rows').children[initialModelCount]?.firstElementChild.focus()
})
for (const chart of chartStyles) byId(`chart-${chart}`).addEventListener('click', () => {
  if (state.chart === chart) return
  state.chart = chart
  updateNavigation()
  if (matchesSummary()) renderChart()
})
byId('bucket-details').addEventListener('click', openBucketDetails)
byId('back-overview').addEventListener('click', () => {
  selectView('overview')
  byId(chartPoints.length ? 'plot' : 'view-overview').focus()
})
for (const type of ['pointermove', 'pointerdown']) byId('plot').addEventListener(type, event => {
  const bounds = byId('plot').getBoundingClientRect()
  if (!bounds.width) return
  const fraction = (event.clientX - bounds.left) / bounds.width
  inspectPoint(state.chart === 'bars' ? Math.floor(fraction * chartPoints.length) : Math.round(fraction * (chartPoints.length - 1)))
})
byId('plot').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); openBucketDetails(); return }
  const keys = { ArrowLeft: selectedPoint - 1, ArrowDown: selectedPoint - 1,
    ArrowRight: selectedPoint + 1, ArrowUp: selectedPoint + 1, Home: 0, End: chartPoints.length - 1 }
  if (Object.hasOwn(keys, event.key)) { event.preventDefault(); inspectPoint(keys[event.key]) }
})
byId('refresh').addEventListener('click', () => { void refresh() })
byId('retry').addEventListener('click', () => { void refresh(0, retryRange) })
for (const id of ['reload', 'rows-reload']) byId(id).addEventListener('click', () => location.reload())
byId('rows-retry').addEventListener('click', () => { void loadRows(pageState.retryIndex) })
byId('previous-rows').addEventListener('click', () => { if (pageState.index) void loadRows(pageState.index - 1) })
byId('next-rows').addEventListener('click', () => { if (pageState.next) void loadRows(pageState.index + 1) })
function applyDisplayPreferences() {
  const locale = { zh: 'zh-CN', 'zh-TW': 'zh-TW', ja: 'ja-JP', de: 'de-DE' }[host.usageDisplay.lang] || 'en'
  number = new Intl.NumberFormat(locale)
  if (!matchesSummary()) return
  const focusId = document.activeElement?.id
  render()
  renderDetails()
  if (focusId && document.activeElement?.id !== focusId) byId(focusId)?.focus({ preventScroll: true })
}
window.addEventListener('usage-display-change', applyDisplayPreferences)
applyDisplayPreferences()
byId('custom-range').hidden = state.period !== 'custom'
byId('period-custom').setAttribute('aria-expanded', String(state.period === 'custom'))
updateNavigation()
void refresh(3)
