const locale = window.usageHubLocale
const { t, text: localText, date, collator } = locale
const byId = id => document.getElementById(id)
const host = window.usageHubHost
const { compactCount, cost, summaryAmount, duration, createTimeFormats, createRangeClock } = window.usageHubFormat
const svgNamespace = 'http://www.w3.org/2000/svg'
const timestamp = usageHubOptions.dashboardTimestamp
const sourceName = source => source.id === 'local' ? t('Local hub') : source.name
let number = locale.number()
let timeFormats
let rangeClock
const pickerMenu = byId('filter-menu')
const pickerOptions = byId('filter-options')
const pickerSearch = byId('filter-search')
const pickerQuery = byId('filter-query')
const pickerItems = new Map()
const searchablePickers = new Set(['source', 'model', 'agent'])
const exactTooltip = byId('exact-tooltip')
let openPicker
let activeOption = 0
let tooltipAnchor

function validRange(from, to) { return timestamp(from) < timestamp(to) }

function element(tag, text, className) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  if (className) node.className = className
  return node
}

function skeleton(shape) {
  const node = element('span', undefined, `skeleton ${shape}`)
  node.setAttribute('aria-hidden', 'true')
  return node
}

function tokens(totals) { return totals.input + totals.output + (totals.cacheRead ?? 0) + (totals.cacheWrite ?? 0) }

function tokenText(count, compact = false) {
  return t('{count} tokens', { count: compact ? compactCount(count) : number.format(count) }, count)
}

function unpricedText(count) { return t('{count} unpriced records', { count: number.format(count) }, count) }

function usageDateLabel(instant) {
  const { date, day, year } = timeFormats
  const currentYear = year.format(Date.now())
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
  node.setAttribute('data-exact', exact)
  if (!focusable) { node.title = exact; return }
  node.tabIndex = 0
  node.setAttribute('role', 'group')
  node.setAttribute('aria-label', exact)
}

// Magpie agent.Clients() and app.js icon formats, baseline 003ea565e.
// Include every public agent ID so remote-only agents have the same logos.
const agentBrands = new Map([
  ['agy', ['Antigravity CLI', 'antigravity-color.svg']],
  ['aionui', ['AionUi', 'aionui.svg']],
  ['air', ['JetBrains Air', 'air.svg']],
  ['air-ide', ['Air (JetBrains IDEs)', 'air.svg']],
  ['alma', ['Alma', 'alma.png']],
  ['amp', ['Amp', 'amp-color.svg']],
  ['ante', ['Ante', 'generic']],
  ['antigravity', ['Antigravity', 'antigravity-color.svg']],
  ['aside', ['Aside', 'aside.svg']],
  ['astrbot', ['AstrBot', 'astrbot.svg']],
  ['atomcode', ['AtomCode', 'atomcode.png']],
  ['avibe', ['Avibe', 'avibe.png']],
  ['bob', ['Bob', 'bob-color.svg']],
  ['bub', ['Bub', 'bub.svg']],
  ['catpaw', ['CatPaw', 'catpaw.png']],
  ['cc-haha', ['cc-haha', 'cc-haha.svg']],
  ['cherrystudio', ['Cherry Studio', 'cherrystudio-color.svg']],
  ['cindy', ['Cindy', 'cindy.png']],
  ['claude', ['Claude Code', 'claudecode-color.svg']],
  ['claude-desktop', ['Claude Desktop', 'claude-color.svg']],
  ['claude-science', ['Claude Science', 'claude-color.svg']],
  ['cline', ['Cline', 'cline.svg']],
  ['codebuddy', ['CodeBuddy', 'codebuddy-color.svg']],
  ['codex', ['Codex', 'codex-color.svg']],
  ['commandcode', ['Command Code', 'commandcode.svg']],
  ['copilot', ['Copilot CLI', 'githubcopilot.svg']],
  ['copilot-app', ['GitHub Copilot', 'copilot-app.png']],
  ['copilot-jetbrains', ['Copilot (JetBrains)', 'githubcopilot.svg']],
  ['craft-agents', ['Craft Agents', 'craft-agents-color.svg']],
  ['crush', ['Crush', 'crush.png']],
  ['curl', ['curl', 'curl.svg']],
  ['cursor', ['Cursor CLI', 'cursor.svg']],
  ['cursor-local', ['Cursor Private Inference', 'cursor.svg']],
  ['deveco', ['DevEco Code', 'deveco-color.svg']],
  ['devin', ['Devin', 'devin.svg']],
  ['dim', ['Dim', 'dim-color.svg']],
  ['dimcode', ['DimCode', 'dim-color.svg']],
  ['droid', ['Droid', 'factory.svg']],
  ['ds-bot', ['DS Bot', 'deepseek-color.svg']],
  ['dsh', ['DeepSeek Harness', 'deepseek-color.svg']],
  ['empryo', ['Empryo', 'empryo-color.svg']],
  ['feynman', ['Feynman', 'feynman.svg']],
  ['flowdown', ['FlowDown', 'flowdown-color.svg']],
  ['fx', ['fx', 'fx.svg']],
  ['gemini', ['Gemini CLI', 'geminicli-color.svg']],
  ['goose', ['Goose', 'goose.svg']],
  ['grok', ['Grok Build', 'xai.svg']],
  ['grok-app', ['Grok App', 'grok.svg']],
  ['hanako', ['OpenHanako', 'hanako.png']],
  ['hermes', ['Hermes Agent', 'hermes.svg']],
  ['hindsight', ['Hindsight', 'hindsight.png']],
  ['infinitary', ['Infinitary', 'infinitary-color.svg']],
  ['jcode', ['jcode', 'jcode.svg']],
  ['kettu', ['Kettu', 'kettu-color.svg']],
  ['kigi', ['Kigi', 'kigi.svg']],
  ['kimi', ['Kimi Code', 'kimi.svg']],
  ['kimi-code-desktop', ['Kimi Code Desktop', 'kimi-code-desktop.png']],
  ['kirocrew', ['Kiro Crew', 'generic']],
  ['kun', ['Kun', 'kun.png']],
  ['liveagent', ['LiveAgent', 'liveagent-color.svg']],
  ['lobehub', ['LobeHub', 'lobehub-color.svg']],
  ['lody', ['Lody', 'lody.png']],
  ['magpie', ['magpie', 'magpie.svg']],
  ['memory', ['Memory', 'memory.svg']],
  ['mimocode', ['MiMo Code', 'mimocode.svg']],
  ['minimax-code', ['MiniMax Code', 'minimax-color.svg']],
  ['miniq', ['miniQ', 'miniq-color.svg']],
  ['morph', ['Mister Morph', 'mistermorph-color.svg']],
  ['mothx', ['MothX', 'mothx.png']],
  ['mu', ['mu', 'mu.svg']],
  ['muse', ['Muse Code', 'meta-color.svg']],
  ['nanobot', ['nanobot', 'nanobot-color.svg']],
  ['newmax', ['NewMax', 'generic']],
  ['nowledge-mem', ['Nowledge Mem', 'nowledge-mem.png']],
  ['obsidian', ['Obsidian', 'obsidian.svg']],
  ['oi', ['oi', 'oi.svg']],
  ['omo', ['OmO', 'omo.svg']],
  ['omp', ['omp', 'omp.svg']],
  ['open-code-review', ['Open Code Review', 'open-code-review.svg']],
  ['openbot', ['OpenBot', 'openbot.png']],
  ['openchamber', ['OpenChamber', 'openchamber.svg']],
  ['openclaw', ['OpenClaw', 'openclaw.svg']],
  ['opencode', ['OpenCode', 'opencode.svg']],
  ['openmausbot', ['OpenMausBot', 'openmausbot-color.svg']],
  ['openpencil', ['OpenPencil', 'generic']],
  ['orca', ['Orca', 'orca.png']],
  ['paimon', ['Paimon', 'paimon.svg']],
  ['paseo', ['Paseo', 'generic']],
  ['pencil', ['Pencil', 'generic']],
  ['penguin', ['PenguinHarness', 'penguin-color.svg']],
  ['pi', ['Pi', 'pi.svg']],
  ['pi-desktop', ['PI-Desktop', 'pi-desktop.png']],
  ['popagent', ['PopAgent', 'popagent.png']],
  ['prime-agent', ['Prime Agent', 'prime-agent.svg']],
  ['proval', ['Proval', 'proval-color.svg']],
  ['qoder', ['Qoder', 'qoder.svg']],
  ['qoder-cn', ['Qoder CN', 'qoder.svg']],
  ['qwen', ['Qwen Code', 'qwen-color.svg']],
  ['qwenpaw', ['QwenPaw', 'qwenpaw.svg']],
  ['raft', ['Raft', 'generic']],
  ['raycast', ['Raycast', 'raycast.svg']],
  ['reasonix', ['Reasonix Studio', 'reasonix-color.svg']],
  ['shelley', ['Shelley', 'shelley-color.svg']],
  ['snow', ['Snow CLI', 'snow.png']],
  ['stepcode', ['StepCode', 'stepfun.svg']],
  ['t3code', ['T3 Code', 't3code.svg']],
  ['tinycast', ['Tinycast', 'tinycast.svg']],
  ['tuanjie-cowork', ['Tuanjie Cowork', 'tuanjie-cowork-color.svg']],
  ['vibe', ['Mistral Vibe', 'mistral-color.svg']],
  ['vscode', ['VS Code', 'vscode.svg']],
  ['vscode-insiders', ['VS Code Insiders', 'vscode.svg']],
  ['vscodium', ['VSCodium', 'vscode.svg']],
  ['workbuddy', ['WorkBuddy', 'workbuddy-color.svg']],
  ['workbuddy-ai', ['WorkBuddy AI', 'workbuddy-color.svg']],
  ['wox', ['Wox', 'wox.svg']],
  ['zcode', ['ZCode', 'zcode.png']],
  ['zed', ['Zed', 'zed.svg']],
  ['zoo-code', ['Zoo Code', 'zoo-code.png']],
])
function brandIcon(key) {
  if (/\.(svg|png)$/.test(key)) {
    const icon = element('span', undefined, 'stat-icon brand-icon')
    icon.setAttribute('aria-hidden', 'true')
    icon.dataset.icon = key.replace(/\.(svg|png)$/, '')
    const image = element('img')
    const src = `icons/${key}`
    image.alt = ''
    image.draggable = false
    image.onerror = () => icon.replaceWith(brandIcon('generic'))
    if (key.endsWith('.svg') && !key.endsWith('-color.svg')) {
      image.onload = () => {
        const mask = element('span', undefined, 'brand-mask')
        mask.style.setProperty('--brand-image', `url("${src}")`)
        icon.replaceChildren(mask)
      }
    }
    image.setAttribute('src', src)
    icon.append(image)
    return icon
  }
  const icon = document.createElementNS(svgNamespace, 'svg')
  icon.setAttribute('class', 'stat-icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(svgNamespace, 'use')
  use.setAttribute('href', `#icon-${key}`)
  icon.append(use)
  return icon
}
function groupIdentity(group, name) {
  if (name === 'other') return [t(group === 'agents' ? 'Other agent' : 'Other model'), 'generic']
  const id = name.toLowerCase()
  if (group === 'agents') return agentBrands.get(id) ?? [name || t('Unlabeled agent'), 'generic']
  if (group === 'models') {
    const family = id.split('/').pop()
    if (/^(?:gpt-|o[134](?:-|$)|codex)/.test(family)) return [name, 'openai']
    const brand = /^(claude|deepseek|gemini)(?:-|$)/.exec(family)?.[1]
    return [name || t('Unlabeled model'), brand ? `${brand}-color` : 'generic']
  }
  return [name, 'generic']
}
function feeNode(totals, focusable = true) {
  const charge = cost(summaryAmount(totals))
  const fee = element('span', charge !== '—' && totals.unpriced ? `${charge}+` : charge, 'stat-fee')
  if (charge === '—') fee.classList.add('muted')
  if (totals.unpriced) {
    const feeLabel = `${charge === '—' ? t('No priced cost') : t('{cost} priced', { cost: charge })} · ${unpricedText(totals.unpriced)}`
    exactValue(fee, feeLabel, focusable)
  }
  return fee
}

function countText(value) { return Number.isFinite(value) ? compactCount(value) : '—' }

function percentage(value) {
  return Number.isFinite(value) ? locale.number({ style: 'percent', maximumFractionDigits: 1 }).format(value) : '—'
}

function countNode(tag, value, label, className, focusable = true) {
  const node = element(tag, countText(value), className)
  if (Number.isFinite(value) && node.textContent !== number.format(value)) exactValue(node, `${t(label)} ${number.format(value)}`, focusable)
  return node
}

function tokenParts(totals) {
  return [t('Input {input} · Output {output}', { input: countText(totals.input), output: countText(totals.output) }),
    t('Cache read {count}', { count: countText(totals.cacheRead) }), t('Cache writes {count}', { count: countText(totals.cacheWrite) })]
}

function track(value, className = 'stat-track') {
  const node = element('span', undefined, className)
  node.setAttribute('aria-hidden', 'true')
  const fill = element('i')
  fill.style.width = `${Math.max(0, Math.min(1, value ?? 0)) * 100}%`
  node.append(fill)
  return node
}

function tile(label, value, notes = [], request = false) {
  const node = element('section', undefined, request ? 'metric-block' : 'kpi')
  const heading = element('h2', t(label))
  const figure = typeof value === 'string' ? element('strong', value) : value
  figure.classList.add('metric-value')
  if (request) node.append(heading, figure)
  else node.append(figure, heading)
  for (const note of notes.filter(Boolean)) node.append(typeof note === 'string' ? element('small', note) : note)
  return node
}

function sectionEmpty(label) { return element('p', t(label), 'section-empty') }

function setPressed(prefix, options, value) {
  for (const option of options) byId(`${prefix}-${option}`).setAttribute('aria-pressed', String(value === option))
}

function notice(prefix, message, tone = '', retry = false, reload = false) {
  const base = prefix ? `${prefix}-` : ''
  const node = byId(`${base}notice`)
  if (tone) node.setAttribute('data-tone', tone)
  else node.removeAttribute('data-tone')
  localText(node, message)
  byId(`${base}retry`).hidden = !retry
  byId(`${base}reload`).hidden = !reload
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
  localText(byId(`${id}-value`), items.find(([key]) => key === value)?.[1] ?? items[0][1])
}

function placePopup(popup, anchor, heightLimit, alignRight = false) {
  const anchorBox = anchor.getBoundingClientRect()
  const viewport = document.documentElement
  const edge = 8
  const gap = 5
  const above = anchorBox.top - edge - gap
  const below = viewport.clientHeight - anchorBox.bottom - edge - gap
  if (heightLimit !== undefined) {
    popup.style.maxWidth = popup.hasAttribute('data-searchable') ? '' : `${Math.max(0, viewport.clientWidth - edge * 2)}px`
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
    option.append(tick, element('span', label, 'picker-label'))
    if (pickerMenu.hasAttribute('data-searchable')) option.title = label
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
  openPicker = button
  const searchable = searchablePickers.has(button.id)
  pickerMenu.toggleAttribute('data-wide', button.id.startsWith('sort-'))
  pickerMenu.toggleAttribute('data-searchable', searchable)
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
  if (!anchor || anchor === tooltipAnchor || openPicker || rangeDraft) return
  tooltipAnchor = anchor
  exactTooltip.textContent = anchor.getAttribute('data-exact')
  exactTooltip.hidden = false
  placePopup(exactTooltip, anchor)
}

function leaveExactTooltip(event) {
  if (tooltipAnchor?.contains(event.target) && !tooltipAnchor.contains(event.relatedTarget)) hideExactTooltip()
}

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
]
let rangeDraft
let rangeTimeZone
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
  if (state.recentHours) return t('Last {count} hours', { count: number.format(state.recentHours) }, state.recentHours)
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
  const today = dayStart(rangeClock.wall(Date.now()))
  const original = state.period === 'custom' ? selectedRangeDays() : null
  const month = monthStart(Math.min(original?.to ?? today, today))
  rangeDraft = { today, month, first: null, selection: original, original }
  setOptions(rangeFromTime.id, pickerItems.get(rangeFromTime.id), original?.fromTime ?? '00:00')
  setOptions(rangeToTime.id, pickerItems.get(rangeToTime.id), original?.toTime ?? '24:00')
  recentHoursInput.value = state.recentHours ? String(state.recentHours) : ''
  byId('apply-hours').hidden = !state.recentHours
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
  closeRangePicker(true)
  changeState({ period: 'custom', from, to, recentHours: hours })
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
for (const id of ['source', 'agent', 'model', 'bucket',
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
for (const type of ['pointerdown', 'focusin']) document.addEventListener(type, event => {
  if (openPicker && !openPicker.contains(event.target) && !pickerMenu.contains(event.target)) closePicker()
  if (rangeDraft && !rangeButton.contains(event.target) && !rangePopover.contains(event.target)
    && !(isRangeTime(openPicker) && pickerMenu.contains(event.target))) closeRangePicker()
})
for (const type of ['pointerover', 'focusin']) document.addEventListener(type, showExactTooltip)
for (const type of ['pointerout', 'focusout']) document.addEventListener(type, leaveExactTooltip)
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !tooltipAnchor) return
  event.preventDefault()
  hideExactTooltip()
})
function closePopups() {
  closePicker()
  closeRangePicker()
  hideExactTooltip()
}
document.addEventListener('scroll', event => {
  if (pickerMenu.contains(event.target)) return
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
  hideExactTooltip()
})
function setDashboardZone(zone) {
  timeFormats = createTimeFormats(zone)
  if (rangeTimeZone !== zone) {
    closeRangePicker(true)
    rangeTimeZone = zone
    rangeClock = createRangeClock(zone)
    rangeButton.disabled = false
  }
}
function repaintControls() {
  number = locale.number()
  if (rangeTimeZone) setDashboardZone(rangeTimeZone)
  if (openPicker) byId('filter-search-label').textContent = byId(`${openPicker.id}-label`).textContent
  if (rangeDraft) {
    const focusedDay = document.activeElement?.getAttribute('data-day')
    const selectedDay = focusedDay ?? rangeDays.querySelector('[tabindex="0"]')?.getAttribute('data-day')
    drawRangeMonth(selectedDay == null ? rangeDraft.month : Number(selectedDay), focusedDay != null)
  }
}
