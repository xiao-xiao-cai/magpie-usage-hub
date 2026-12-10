const sessionMetrics = { tokens: 'Tokens', output: 'Output tokens', calls: 'Requests', count: 'Sessions', cost: 'Cost' }

const sessionsPage = (() => {
  function renderStrip(summary) {
    const { totals, count, activity } = summary
    const applicable = state.agent === null && !['24h', 'custom'].includes(state.period)
    const coverage = !applicable ? t('Available for preset periods and all agents')
      : activity.coveredSources ? t('{covered} of {total} devices sampled', { covered: number.format(activity.coveredSources), total: number.format(activity.totalSources) })
      : t('No activity sample')
    const sample = applicable && activity.sampledAt ? t('Sampled at {time}', { time: timeFormats.full.format(Date.parse(activity.sampledAt)) }) : ''
    const active = applicable && activity.coveredSources > 0 ? activity.activeSeconds : null
    const projects = applicable && activity.coveredSources > 0 ? activity.projectCount : null
    const average = count ? t('Average {average} · Max {max} tokens', { average: compactCount(Math.round(tokens(totals) / count)), max: compactCount(tokens(summary.top.tokens[0].totals)) }) : ''
    const rate = cacheRate(totals)
    byId('session-strip').replaceChildren(
      tile('Session count', countNode('strong', count, 'Session count'), [average, t('{count} requests', { count: number.format(totals.calls) }, totals.calls)]),
      tile('Tokens (incl. cache)', countNode('strong', tokens(totals), 'Tokens'), tokenParts(totals)),
      tile('Cost', feeNode(totals), [t('Priced {priced} · Unpriced {unpriced}', { priced: number.format(totals.priced), unpriced: number.format(totals.unpriced) })]),
      tile('Cache read', countNode('strong', totals.cacheRead, 'Cache read'), [rate === null ? '' : t('Cache hit {percent}', { percent: percentage(rate) }),
        totals.cacheUnknownCalls ? t('{count} records with unknown cache', { count: number.format(totals.cacheUnknownCalls) }, totals.cacheUnknownCalls) : '']),
      tile('Active time', window.usageHubFormat.activeTime(active), [coverage, sample]),
      tile('Projects', countNode('strong', projects, 'Projects'), [coverage, projects !== null ? t('Sum of device project counts') : '']),
    )
  }

  function sessionValue(bucket, metric) {
    if (metric === 'count') return bucket.count
    if (metric === 'output') return bucket.totals.output
    return metricValue(bucket, metric)
  }

  function renderSessionTrend(summary) {
    const metric = state.metric
    setPressed('session-metric', Object.keys(sessionMetrics), metric)
    byId('session-grain-note').textContent = t(metric === 'count'
      ? 'Each session is counted at its last active hour, if that hour falls within the selected range.'
      : 'Session usage is counted when it occurred.')
    renderTrend('session-trend', {
      points: summary.buckets, grain: summary.grain, label: sessionMetrics[metric],
      value: bucket => sessionValue(bucket, metric), format: (value, axis) => metricFormat(metric, value, axis),
      detail: bucket => metric === 'count' ? t('{count} sessions', { count: number.format(bucket.count) }, bucket.count)
        : metric === 'output' ? tokenText(bucket.totals.output) : metricDetail(bucket, metric),
    })
  }

  function groupRows(items, type) {
    if (!items.length) return [element('li', t('No sessions in this period'), 'section-empty')]
    const agent = type === 'agent'
    const field = `${type}s`
    const max = Math.max(0, ...items.map(item => agent ? item.count : tokens(item.totals)))
    return [...items].sort((a, b) => agent ? b.count - a.count : tokens(b.totals) - tokens(a.totals)).map(item => {
      const key = item[type]
      const [name, icon] = groupIdentity(field, key)
      const row = element('li', undefined, 'group-row')
      const link = requestLink(undefined, agent ? { agent: key, model: null } : { model: key }, `session-${type}-${encodeURIComponent(key)}`)
      link.className = 'group-link'
      const identity = element('div', undefined, 'stat-identity')
      identity.append(element('strong', name, 'stat-name'), element('small', agent
        ? tokenText(tokens(item.totals), true) : t('{count} requests', { count: number.format(item.totals.calls) }, item.totals.calls)))
      const value = countNode('strong', agent ? item.count : tokens(item.totals), agent ? 'Session count' : 'Tokens', undefined, false)
      link.append(brandIcon(icon), identity, value, feeNode(item.totals, false), track(max ? (agent ? item.count : tokens(item.totals)) / max : 0))
      row.append(link)
      return row
    })
  }

  function sessionRow(item, facets, top = false) {
    const row = element('li', undefined, top ? 'session-row top-row' : 'session-row')
    const { totals } = item
    const device = facets.sources.find(source => source.id === item.sourceId)
    const [agent, icon] = groupIdentity('agents', item.agent)
    const identity = element('div', undefined, 'stat-identity')
    const models = item.models.map(model => groupIdentity('models', model)[0])
    const title = element('strong', item.title || t('Untitled session'), 'stat-name')
    if (item.title) title.title = item.title
    identity.append(title, element('small', [device ? sourceName(device) : '', agent, ...models].filter(Boolean).join(' · ')))
    const times = item.first === item.last ? timeFormats.full.format(Date.parse(item.last)) : formatRange(item.first, item.last)
    identity.append(element('small', times))
    row.append(brandIcon(icon), identity)
    if (!top || state.top === 'tokens') {
      const count = element('div', undefined, 'session-tokens')
      count.append(countNode('strong', tokens(totals), 'Tokens'), element('small', t('{count} requests', { count: number.format(totals.calls) }, totals.calls)))
      row.append(count)
    }
    row.append(feeNode(totals))
    return row
  }

  function renderWeek(data) {
    const metric = state.week
    const slots = new Map(data.summary.heatmap.map(item => [item.slot, item[metric]]))
    byId('week-zone').textContent = data.range.timeZone
    setPressed('week', ['tokens', 'calls'], metric)
    const cells = Array.from({ length: 168 }, (_, slot) => {
      const value = slots.get(slot) ?? 0
      const hour = `${String(slot % 24).padStart(2, '0')}:00`
      const amount = metric === 'calls' ? t('{count} requests', { count: number.format(value) }, value) : tokenText(value)
      return { key: String(slot), value, label: `${t(weekdays[Math.floor(slot / 24)])} ${hour} · ${amount}` }
    })
    renderHeatmap('week', cells, false)
  }

  function render(data) {
    const { summary, facets } = data
    renderStrip(summary)
    renderSessionTrend(summary)
    byId('session-agent-rows').replaceChildren(...groupRows(summary.agents, 'agent'))
    byId('session-model-rows').replaceChildren(...groupRows(summary.models, 'model'))
    renderWeek(data)
    setPressed('session-top', ['tokens', 'cost'], state.top)
    const top = summary.top[state.top]
    byId('session-top-rows').replaceChildren(...(top.length ? top.map(item => sessionRow(item, facets, true))
      : [element('li', t(state.top === 'cost' && summary.count ? 'No priced cost' : 'No sessions in this period'), 'section-empty')]))
  }

  function renderRows(rows, facets) {
    byId('rows-table').hidden = false
    byId('detail-rows').replaceChildren(...(rows.length ? rows.map(item => sessionRow(item, facets))
      : [element('li', t('No sessions in this period'), 'section-empty')]))
  }

  function renderLoading() {
    byId('session-strip').replaceChildren(...Array.from({ length: 6 }, () => {
      const tile = element('div', undefined, 'kpi loading-kpi')
      tile.append(skeleton('sk-number'), skeleton('sk-label'))
      return tile
    }))
    byId('rows-table').hidden = false
    byId('detail-rows').replaceChildren(...Array.from({ length: 4 }, () => {
      const row = element('li', undefined, 'sess-sk')
      row.append(skeleton('sk-title'), skeleton('sk-line short'))
      return row
    }))
  }

  return { render, renderLoading, renderRows }
})()
