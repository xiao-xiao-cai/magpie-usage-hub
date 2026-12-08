const chartSelections = new Map()
const heatSelections = new Map()
const yearScroll = byId('year-heatmap')
let yearAtEnd = true
yearScroll.addEventListener('scroll', () => {
  if (yearScroll.clientWidth) yearAtEnd = yearScroll.scrollWidth - yearScroll.clientWidth - yearScroll.scrollLeft <= 2
})
window.addEventListener('resize', () => {
  if (yearAtEnd) yearScroll.scrollLeft = yearScroll.scrollWidth
})

function svgElement(tag, attributes) {
  const node = document.createElementNS(svgNamespace, tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value))
  return node
}

function chartPath(values, max, width, height, inset = 2) {
  let started = false
  return values.map((value, index) => {
    if (!Number.isFinite(value)) { started = false; return '' }
    const x = values.length === 1 ? width / 2 : index * width / (values.length - 1)
    const y = height - inset - value / (max || 1) * (height - 2 * inset)
    const part = `${started ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`
    started = true
    // A single measured point also needs a visible mark.
    return part + (!Number.isFinite(values[index - 1]) && !Number.isFinite(values[index + 1]) ? 'h0.1' : '')
  }).join('')
}

function sparkline(values, label) {
  const chart = svgElement('svg', { viewBox: '0 0 100 28', preserveAspectRatio: 'none', class: 'sparkline', role: 'img', 'aria-label': label })
  const max = Math.max(0, ...values.filter(Number.isFinite))
  chart.append(svgElement('path', { class: 'sparkline-path', d: chartPath(values, max, 100, 28) }))
  return chart
}

function trendAxis(points, grain) {
  const axis = element('div', undefined, 'x-axis')
  if (!points.length) return axis
  const singleDay = timeFormats.date.format(Date.parse(points[0].from)) === timeFormats.date.format(Date.parse(points.at(-1).from))
  const hour = date({ timeZone: rangeTimeZone, hour: '2-digit', hourCycle: 'h23' })
  const label = point => {
    const instant = Date.parse(point.from)
    const day = usageDateLabel(instant)
    return grain === 'hour' ? (singleDay ? hour.format(instant) : `${day} ${hour.format(instant)}`) : day
  }
  const indices = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])]
  axis.append(...indices.map(index => element('span', label(points[index]))))
  axis.setAttribute('aria-hidden', 'true')
  return axis
}

function renderTrend(id, { points, grain, label, value, format, detail, chart = 'bars', series = [], additive = true, drill }) {
  const root = byId(id)
  const values = points.map(value)
  if (!points.length || !values.some(Number.isFinite)) {
    root.replaceChildren(sectionEmpty(points.length ? 'No measured data in this period' : 'Trend unavailable for this period'))
    return
  }
  const max = Math.max(0, ...values.filter(Number.isFinite), ...series.flatMap(item => item.values.filter(Number.isFinite)))
  const plot = element('div', undefined, 'trend-plot')
  plot.id = `${id}-plot`
  plot.tabIndex = 0
  plot.setAttribute('role', 'slider')
  plot.setAttribute('aria-label', `${t(label)} · ${t('Usage trend period')}`)
  plot.setAttribute('aria-valuemin', '1')
  plot.setAttribute('aria-valuemax', String(points.length))
  const graph = element('div', undefined, 'trend-graph')
  graph.setAttribute('aria-hidden', 'true')
  if (chart === 'line') {
    const svg = svgElement('svg', { viewBox: '0 0 1000 160', preserveAspectRatio: 'none' })
    for (const item of series) svg.append(svgElement('path', {
      class: 'trend-line', stroke: item.color, d: chartPath(item.values, max, 1000, 160, 3),
    }))
    svg.append(svgElement('path', { class: `trend-line${series.length ? ' total-line' : ''}`, stroke: 'var(--accent)', d: chartPath(values, max, 1000, 160, 3) }))
    graph.append(svg)
  } else {
    graph.classList.add('trend-bars')
    graph.style.gap = `min(2px, ${25 / points.length}%)`
    const height = amount => `${Math.max(0, amount ?? 0) / (max || 1) * 100}%`
    values.forEach((amount, index) => {
      const column = element('div', undefined, 'trend-column')
      if (additive && series.length) {
        for (const item of series) {
          const piece = element('i')
          piece.style.height = height(item.values[index])
          piece.style.backgroundColor = item.color
          column.append(piece)
        }
      } else {
        const bar = element('i')
        bar.style.height = height(amount)
        column.append(bar)
        for (const item of series) {
          if (!Number.isFinite(item.values[index])) continue
          const mark = element('span', undefined, 'trend-mark')
          mark.style.bottom = height(item.values[index])
          mark.style.backgroundColor = item.color
          column.append(mark)
        }
      }
      graph.append(column)
    })
  }
  const guide = element('span', undefined, 'point-guide')
  guide.setAttribute('aria-hidden', 'true')
  plot.append(graph, guide)
  const axis = element('div', undefined, 'y-axis')
  axis.setAttribute('aria-hidden', 'true')
  axis.append(...(max > 0 ? [max, max / 2, 0] : [0]).map(amount => element('span', format(amount, true))))
  const frame = element('div', undefined, 'plot-frame')
  frame.append(axis, plot, trendAxis(points, grain))
  const inspection = element('div', undefined, 'trend-inspection')
  const point = element('span', undefined, 'point-value')
  point.id = `${id}-point`
  inspection.append(point)
  let index = points.findIndex(point => point.from === chartSelections.get(id))
  if (index < 0) index = points.length - 1
  function inspect(next) {
    index = Math.min(points.length - 1, Math.max(0, next))
    const selected = points[index]
    chartSelections.set(id, selected.from)
    const message = `${formatRange(selected.from, selected.to)} · ${detail?.(selected) ?? format(values[index])}`
    point.textContent = message
    plot.setAttribute('aria-valuenow', String(index + 1))
    plot.setAttribute('aria-valuetext', message)
    guide.style.left = `${100 * (chart === 'bars' ? (index + .5) / points.length : points.length === 1 ? .5 : index / (points.length - 1))}%`
  }
  for (const type of ['pointermove', 'pointerdown']) plot.addEventListener(type, event => {
    const bounds = plot.getBoundingClientRect()
    if (!bounds.width) return
    const fraction = (event.clientX - bounds.left) / bounds.width
    inspect(chart === 'bars' ? Math.floor(fraction * points.length) : Math.round(fraction * (points.length - 1)))
  })
  plot.addEventListener('keydown', event => {
    const keys = { ArrowLeft: index - 1, ArrowDown: index - 1, ArrowRight: index + 1, ArrowUp: index + 1, Home: 0, End: points.length - 1 }
    if (!Object.hasOwn(keys, event.key)) return
    event.preventDefault()
    inspect(keys[event.key])
  })
  if (drill) {
    const button = element('button', t('View this period'), 'quiet')
    button.type = 'button'
    button.id = `${id}-drill`
    button.addEventListener('click', () => drill(points[index]))
    inspection.append(button)
  }
  inspect(index)
  const focusId = root.contains(document.activeElement) && document.activeElement?.id
  root.replaceChildren(frame, inspection)
  for (const item of series.filter(item => item.label)) {
    const legend = element('div', undefined, 'trend-legend')
    const swatch = element('i', undefined, 'rank-swatch')
    swatch.style.backgroundColor = item.color
    swatch.setAttribute('aria-hidden', 'true')
    legend.append(swatch, element('span', item.label))
    root.append(legend)
  }
  if (focusId) byId(focusId)?.focus({ preventScroll: true })
}

function heatmapGrade(values) {
  const nonzero = values.filter(value => Number.isFinite(value) && value > 0).sort((a, b) => a - b)
  const most = nonzero.at(-1)
  if (nonzero.length < 8) return value => value > 0 ? Math.ceil(4 * value / most - 1e-9) : 0
  const bounds = [.25, .5, .75].map(fraction => nonzero[Math.floor(fraction * nonzero.length)])
  return value => value > 0 ? value === most ? 4 : 1 + bounds.filter(bound => value > bound).length : 0
}

const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function renderHeatmap(id, cells, yearly, activate) {
  const root = byId(`${id}-heatmap`)
  const scrollLeft = root.scrollLeft
  const firstDraw = !root.children.length
  const focusId = root.contains(document.activeElement) && document.activeElement?.id
  const grid = element('div', undefined, yearly ? 'year-grid' : 'week-grid')
  const grade = heatmapGrade(cells.map(cell => cell.value))
  const peak = cells.reduce((best, cell, index) => (cell.value ?? -1) > (cells[best]?.value ?? -1) ? index : best, 0)
  const buttons = []
  let selected = cells.findIndex(cell => cell.key === heatSelections.get(id))
  if (selected < 0) selected = peak
  function inspect(index, focus = false) {
    if (!buttons[index]) return
    if (buttons[selected]) buttons[selected].tabIndex = -1
    selected = index
    heatSelections.set(id, cells[index].key)
    buttons[index].tabIndex = 0
    byId(`${id}-point`).textContent = cells[index].label
    if (focus) buttons[index].focus()
  }
  weekdays.forEach((day, index) => {
    const label = element('span', t(day), 'heat-axis')
    label.style.gridArea = `${index + (yearly ? 2 : 1)} / 1`
    grid.append(label)
  })
  if (yearly) {
    let previousMonth = ''
    cells.forEach((cell, index) => {
      if (index % 7 !== 0) return
      const month = cell.key.slice(0, 7)
      if (month === previousMonth) return
      previousMonth = month
      const label = element('span', date({ timeZone: 'UTC', month: 'short' }).format(Date.parse(`${cell.key}T00:00:00Z`)), 'heat-axis month')
      const week = Math.floor(index / 7)
      label.style.gridArea = `1 / ${week + 2} / 2 / span ${Math.min(3, 53 - week)}`
      grid.append(label)
    })
  } else {
    for (let hour = 0; hour < 24; hour += 6) {
      const label = element('span', String(hour), 'heat-axis')
      label.style.gridArea = `8 / ${hour + 2}`
      grid.append(label)
    }
  }
  cells.forEach((cell, index) => {
    const day = yearly ? index % 7 : Math.floor(index / 24)
    const column = yearly ? Math.floor(index / 7) : index % 24
    const button = element('button', undefined, 'heatmap-cell')
    button.id = `${id}-cell-${index}`
    button.type = 'button'
    button.tabIndex = -1
    button.setAttribute('aria-label', cell.label)
    button.setAttribute('data-level', String(grade(cell.value)))
    if (cell.value === null) button.setAttribute('data-unknown', '')
    button.style.gridArea = `${day + (yearly ? 2 : 1)} / ${column + 2}`
    for (const type of ['pointerenter', 'focus']) button.addEventListener(type, () => inspect(index))
    button.addEventListener('click', () => { inspect(index); activate?.(cell) })
    button.addEventListener('keydown', event => {
      const horizontal = yearly ? 7 : 1, vertical = yearly ? 1 : 24
      const keys = { ArrowLeft: index - horizontal, ArrowRight: index + horizontal, ArrowUp: index - vertical, ArrowDown: index + vertical, Home: 0, End: cells.length - 1 }
      if (!Object.hasOwn(keys, event.key)) return
      event.preventDefault()
      if ((!yearly && (event.key === 'ArrowLeft' && column === 0 || event.key === 'ArrowRight' && column === 23))
        || (yearly && (event.key === 'ArrowUp' && day === 0 || event.key === 'ArrowDown' && day === 6))) return
      inspect(keys[event.key], true)
    })
    buttons.push(button)
    grid.append(button)
  })
  root.replaceChildren(grid)
  if (yearly) root.scrollLeft = firstDraw || yearAtEnd ? root.scrollWidth : scrollLeft
  inspect(selected)
  if (focusId) byId(focusId)?.focus({ preventScroll: true })
}
