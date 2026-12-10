const requestMetrics = { tokens: 'Tokens', cost: 'Cost', calls: 'Requests', speed: 'Speed', ttft: 'First token', flow: 'Traffic' }
const chartColors = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)', 'var(--c7)']
const bytes = window.usageHubFormat.bytes
const cacheRate = window.usageHubFormat.cacheRate

function speedText(value, lower = false) {
  return Number.isFinite(value) ? `${lower ? '≥' : ''}${t('{value} tok/s', { value: number.format(Math.round(value)) })}` : '—'
}

function speedParts(speed) {
  const parts = [
    { value: speed.tps, samples: speed.speedSamples, lower: false },
    { value: speed.floorTps, samples: speed.floorSamples, lower: true },
  ].filter(part => part.samples > 0 && Number.isFinite(part.value)).sort((a, b) => b.samples - a.samples)
  return parts
}

function measuredSpeed(speed) { return speedParts(speed)[0]?.value ?? null }

function sampleText(count) { return t('Samples {count}', { count: number.format(count) }, count) }

function metricValue(item, metric) {
  const { totals, speed } = item
  if (metric === 'cost') return summaryAmount(totals)
  if (metric === 'calls') return totals.calls
  if (metric === 'speed') return measuredSpeed(speed)
  if (metric === 'ttft') return speed.meanTtftMs
  if (metric === 'flow') return totals.upBytes + totals.downBytes
  return tokens(totals)
}

function metricFormat(metric, value, axis = false) {
  if (!Number.isFinite(value)) return '—'
  if (metric === 'cost') return cost(value, axis)
  if (metric === 'speed') return speedText(value)
  if (metric === 'ttft') return duration(value)
  if (metric === 'flow') return bytes(value)
  return countText(Math.round(value))
}

function metricDetail(item, metric) {
  const { totals, speed } = item
  if (metric === 'speed') return speedParts(speed).map(part => `${speedText(part.value, part.lower)} · ${sampleText(part.samples)}`).join(' · ') || '—'
  if (metric === 'ttft') return speed.ttftSamples ? `${duration(speed.meanTtftMs)} · ${sampleText(speed.ttftSamples)}` : '—'
  if (metric === 'cost') return [summaryAmount(totals) === null ? t('No priced cost') : t('{cost} priced', { cost: cost(totals.cost) }),
    totals.unpriced ? unpricedText(totals.unpriced) : ''].filter(Boolean).join(' · ')
  if (metric === 'flow') return `${bytes(totals.upBytes + totals.downBytes)} · ↑ ${bytes(totals.upBytes)} · ↓ ${bytes(totals.downBytes)}`
  if (metric === 'calls') return t('{count} requests', { count: number.format(totals.calls) }, totals.calls)
  return tokenText(tokens(totals))
}

function tableHead(table, headers) {
  const head = element('thead')
  const row = element('tr')
  for (const value of headers) {
    const th = element('th')
    th.scope = 'col'
    if (typeof value === 'string') th.textContent = t(value)
    else th.append(value)
    row.append(th)
  }
  head.append(row)
  table.append(head)
  return row
}

function appendCells(row, values) {
  for (const value of values) {
    const td = element('td')
    if (typeof value === 'string') td.textContent = value
    else td.append(value)
    row.append(td)
  }
}

const requestsPage = (() => {
  let speedSort = { key: 'rankTps', descending: true }

  function renderStrip(data) {
    const { totals, speed } = data
    const published = data.sources.some(source => source.hasPublishedData)
    const count = (value, label) => countNode('strong', published ? value : null, label)
    const rate = cacheRate(totals)
    const settled = totals.calls - totals.canceled
    const quality = published ? [element('small', t('{count} failed', { count: number.format(totals.errors) }), totals.errors ? 'quality-error' : ''),
      settled > 0 ? t('{percent} succeeded', { percent: percentage((settled - totals.errors) / settled) }) : '',
      totals.retried ? t('{count} succeeded on retry', { count: number.format(totals.retried) }) : '',
      totals.canceled ? t('{count} canceled', { count: number.format(totals.canceled) }) : '',
      totals.fallbacks ? t('{count} handed off', { count: number.format(totals.fallbacks) }) : ''] : []
    const traffic = published && totals.upBytes + totals.downBytes > 0 ? `↑ ${bytes(totals.upBytes)} · ↓ ${bytes(totals.downBytes)}` : ''
    const speedValues = speedParts(speed)
    const speedNote = part => `${speedText(part.value, part.lower)} · ${sampleText(part.samples)}`
    const rateTile = tile('Cache hit rate', published ? percentage(rate) : '—', [totals.cacheUnknownCalls ? t('{count} records with unknown cache', { count: number.format(totals.cacheUnknownCalls) }, totals.cacheUnknownCalls) : ''], true)
    if (published && rate !== null) rateTile.append(track(rate, 'cache-meter'))
    byId('request-strip').replaceChildren(
      tile('Tokens (incl. cache)', count(tokens(totals), 'Tokens'), published ? tokenParts(totals) : [], true),
      tile('Requests', count(totals.calls, 'Requests'), [...quality, traffic], true),
      tile('Cost', published ? feeNode(totals) : '—', published ? [t('Priced {priced} · Unpriced {unpriced}', { priced: number.format(totals.priced), unpriced: number.format(totals.unpriced) })] : [], true),
      rateTile,
      tile('Output speed', speedValues[0] ? speedText(speedValues[0].value, speedValues[0].lower) : '—', [
        speedValues[0] ? sampleText(speedValues[0].samples) : '', speedValues[1] ? speedNote(speedValues[1]) : '',
        speed.ttftSamples ? t('First token {duration} · {count} samples', { duration: duration(speed.meanTtftMs), count: number.format(speed.ttftSamples) }, speed.ttftSamples) : t('No first-token samples'),
      ], true),
    )
  }

  function groups(data, split) {
    if (split === 'device') return data.sources.filter(source => source.hasPublishedData).map(source => ({ ...source, key: source.id, label: sourceName(source) }))
    const field = split === 'model' ? 'models' : 'agents'
    const key = split === 'model' ? 'model' : 'name'
    return data[field].map(item => ({ ...item, key: item[key], label: groupIdentity(field, item[key])[0] }))
  }

  function renderTrendAndRank(data) {
    const { metric, split, chart } = state
    setPressed('metric', Object.keys(requestMetrics), metric)
    setPressed('split', ['model', 'agent', 'device'], split)
    setPressed('chart', ['bars', 'line'], chart)
    byId('grain').textContent = t({ hour: 'Hourly', day: 'Daily', week: 'Weekly' }[data.grain] ?? '')
    const value = item => metricValue(item, metric)
    const ranked = groups(data, split).sort((a, b) => (value(b) ?? -Infinity) - (value(a) ?? -Infinity)
      || b.totals.calls - a.totals.calls || collator({ numeric: true }).compare(a.label, b.label))
    const additive = metric !== 'speed' && metric !== 'ttft'
    const series = ranked.slice(0, 6).map((item, index) => {
      const points = split === 'device' ? new Map(item.buckets.map(bucket => [bucket.from, bucket])) : null
      const values = data.buckets.map(bucket => {
        const group = points ? points.get(bucket.from) : split === 'model' ? bucket.models.find(group => group.model === item.key) : bucket.agents.find(group => group.name === item.key)
        return group ? value(group) : additive ? 0 : null
      })
      return { key: item.key, color: chartColors[index], values }
    })
    const groupedRest = additive && ranked.length > series.length
    if (groupedRest) series.push({ label: t('Other'), color: chartColors[6], values: data.buckets.map((bucket, index) => {
      const total = value(bucket)
      return total === null ? null : Math.max(0, total - series.reduce((sum, item) => sum + (item.values[index] ?? 0), 0))
    }) })
    const max = Math.max(0, ...ranked.map(item => value(item) ?? 0))
    const dimension = split === 'device' ? 'sourceId' : split
    const rankRows = ranked.map((item, index) => {
      const button = element('button', undefined, 'rank-row')
      button.type = 'button'
      button.id = `request-rank-${split}-${encodeURIComponent(item.key)}`
      button.setAttribute('aria-pressed', String(state[dimension] === item.key))
      const head = element('span', undefined, 'rank-head')
      const swatch = element('i', undefined, 'rank-swatch')
      const color = index < 6 ? chartColors[index] : groupedRest ? chartColors[6] : 'var(--faint)'
      swatch.style.backgroundColor = color
      if (index >= 6 && !groupedRest) swatch.style.visibility = 'hidden'
      swatch.setAttribute('aria-hidden', 'true')
      const label = element('span', item.label, 'rank-name')
      label.title = item.label
      const amount = metric === 'speed' ? speedText(value(item), speedParts(item.speed)[0]?.lower) : metricFormat(metric, value(item))
      head.append(swatch, label, element('strong', amount, 'rank-value'))
      const bar = track(max ? (value(item) ?? 0) / max : 0)
      bar.children[0].style.backgroundColor = color
      const note = metric === 'speed' || metric === 'ttft' || metric === 'flow' || metric === 'cost' ? metricDetail(item, metric)
        : t('{count} requests', { count: number.format(item.totals.calls) }, item.totals.calls)
      button.append(head, bar, element('small', note, 'rank-note'))
      button.addEventListener('click', () => {
        byId(split === 'device' ? 'source' : split).focus({ preventScroll: true })
        changeState({ [dimension]: state[dimension] === item.key ? split === 'device' ? '' : null : item.key })
      })
      const row = element('div')
      row.setAttribute('role', 'listitem')
      row.append(button)
      return row
    })
    byId('request-rank').replaceChildren(...(rankRows.length ? rankRows : [sectionEmpty('No usage in this period')]))
    if (!data.sources.some(source => source.hasPublishedData)) {
      byId('request-trend').replaceChildren(sectionEmpty('Preparing usage data'))
      return
    }
    renderTrend('request-trend', { points: data.buckets, grain: data.grain, label: requestMetrics[metric], value,
      format: (value, axis) => metricFormat(metric, value, axis), detail: bucket => metricDetail(bucket, metric),
      chart, series, additive, drill: drillPeriod })
  }

  function renderSpeedTable(data) {
    const box = byId('speed-table')
    const models = data.models.filter(item => item.speed.rankRequests > 0)
    if (!models.length) { box.replaceChildren(sectionEmpty('No model speed samples')); return }
    const columns = [['model', 'Model'], ['rankTps', 'Median speed'], ['rankTtftMs', 'Median first token'],
      ['rankRequests', 'Requests'], ['rankSpeedSamples', 'Speed samples']]
    const table = element('table', undefined, 'data-table speed-table')
    table.setAttribute('aria-label', t('Model speed'))
    const header = tableHead(table, columns.map(([key, label]) => {
      const button = element('button', t(label), 'table-sort')
      button.type = 'button'
      button.id = `speed-sort-${key}`
      button.addEventListener('click', () => {
        speedSort = { key, descending: speedSort.key === key ? !speedSort.descending : key !== 'model' }
        renderSpeedTable(data)
        byId(button.id)?.focus({ preventScroll: true })
      })
      return button
    }))
    header.children[columns.findIndex(([key]) => key === speedSort.key)].setAttribute('aria-sort', speedSort.descending ? 'descending' : 'ascending')
    const body = element('tbody')
    const { key, descending } = speedSort
    const direction = descending ? -1 : 1
    const names = (a, b) => collator({ numeric: true }).compare(a.model, b.model)
    models.sort((a, b) => {
      if (key === 'model') return direction * names(a, b)
      const left = a.speed[key], right = b.speed[key]
      return Number(left === null) - Number(right === null) || direction * ((left ?? 0) - (right ?? 0)) || names(a, b)
    })
    for (const model of models) {
      const row = element('tr')
      const name = element('span', groupIdentity('models', model.model)[0])
      name.title = name.textContent
      appendCells(row, [name, speedText(model.speed.rankTps), duration(model.speed.rankTtftMs), number.format(model.speed.rankRequests), number.format(model.speed.rankSpeedSamples)])
      body.append(row)
    }
    table.append(body)
    box.replaceChildren(table)
  }

  function renderYear(data) {
    setPressed('heat', ['tokens', 'calls', 'cost'], state.heat)
    const cells = data.days.map(day => ({ key: day.date, day,
      value: state.heat === 'cost' ? summaryAmount(day.totals) : day[state.heat],
      label: `${date({ timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }).format(Date.parse(`${day.date}T00:00:00Z`))} · ${metricDetail({ totals: day.totals }, state.heat)}`,
    }))
    if (!cells.length) {
      byId('year-heatmap').replaceChildren(sectionEmpty('No usage in this period'))
      byId('year-point').textContent = ''
      return
    }
    renderHeatmap('year', cells, true, cell => drillPeriod(cell.day))
  }

  function renderHours(rows, facets) {
    const box = byId('hours-table')
    if (!rows) {
      box.replaceChildren(...Array.from({ length: 5 }, () => {
        const row = element('div', undefined, 'led-sk')
        row.append(skeleton('sk-line'))
        return row
      }))
      box.hidden = false
      return
    }
    if (!rows.length) { box.replaceChildren(sectionEmpty('No hourly totals in this period')); box.hidden = false; return }
    const table = element('table', undefined, 'data-table hours-table')
    table.setAttribute('aria-label', t('Hourly totals'))
    tableHead(table, ['Time', 'Device', 'Agent', 'Model', 'Requests', 'Tokens', 'Cost', 'Cache hit rate', 'Speed', 'First token', 'Traffic'])
    const names = new Map(facets.sources.map(source => [source.id, sourceName(source)]))
    const body = element('tbody')
    for (const row of rows) {
      const tr = element('tr')
      const speed = speedParts(row.speed)[0]
      appendCells(tr, [formatRange(row.from, row.to), names.get(row.sourceId) ?? '—', groupIdentity('agents', row.agent)[0], groupIdentity('models', row.model)[0],
        number.format(row.totals.calls), countNode('span', tokens(row.totals), 'Tokens'), feeNode(row.totals), percentage(cacheRate(row.totals)),
        speed ? speedText(speed.value, speed.lower) : '—', duration(row.speed.meanTtftMs), bytes(row.totals.upBytes + row.totals.downBytes)])
      body.append(tr)
    }
    table.append(body)
    box.replaceChildren(table)
    box.hidden = false
  }

  function render(data) {
    renderStrip(data)
    renderTrendAndRank(data)
    renderSpeedTable(data)
    setPressed('heat', ['tokens', 'calls', 'cost'], state.heat)
  }

  function renderLoading() { renderHours() }

  return { render, renderLoading, renderYear, renderHours }
})()
