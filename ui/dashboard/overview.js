const overviewPage = (() => {
  const statusLabels = { current: 'Connected', new: 'Waiting for the first sync', catching_up: 'Catching up', rebuilding: 'Rebuilding…',
    recovery_required: 'Waiting for rebuild confirmation', offline: 'Offline', stalled: 'Sync on hold', paused: 'Paused',
    source_update_required: 'Source plugin update required', center_update_required: 'Hub plugin update required' }
  const upgradeStates = ['source_update_required', 'center_update_required']

  function statusFor(source) {
    return source.freshness !== 'paused' && upgradeStates.includes(source.reportingIssue) ? source.reportingIssue : source.freshness
  }

  function fact(label, value) {
    const node = element('div', undefined, 'device-fact')
    node.append(element('span', t(label)), countNode('strong', value, label))
    return node
  }

  function card(source, range) {
    const node = element('article', undefined, 'panel device-card')
    const name = sourceName(source)
    const head = element('div', undefined, 'device-head')
    const title = element('h2', name, 'device-name')
    title.title = name
    const state = statusFor(source)
    const status = element('span', t(statusLabels[state] ?? 'Status unavailable'), 'device-status')
    status.dataset.status = state
    head.append(title, status)
    node.append(head)

    const runtime = source.runtime
    const capacity = element('div', undefined, 'device-capacity')
    capacity.append(fact('In progress', runtime?.capacity?.requests), fact('Queued', runtime?.capacity?.waiting),
      fact('Available models', runtime?.modelCount), fact('Available providers', runtime?.providerCount))
    node.append(capacity)
    const sample = element('p', runtime?.sampledAt ? t('Sampled at {time}', { time: timeFormats.full.format(Date.parse(runtime.sampledAt)) }) : t('No runtime sample'), 'device-meta')

    const usage = element('div', undefined, 'device-usage')
    const info = element('div', undefined, 'device-usage-info')
    const values = element('div', undefined, 'device-usage-values')
    info.append(sample, values)
    usage.append(info)
    if (source.hasPublishedData) {
      const requests = countNode('strong', source.totals.calls, 'Requests')
      const detail = element('span', t('Requests'), 'muted')
      values.append(requests, detail)
      const secondary = element('div', undefined, 'device-usage-secondary')
      secondary.append(countNode('span', tokens(source.totals), 'Tokens (incl. cache)'), element('span', t('Tokens'), 'muted'), feeNode(source.totals))
      values.append(secondary)
      if (source.buckets.length) {
        const peak = Math.max(0, ...source.buckets.map(bucket => bucket.totals.calls))
        const trend = element('div', undefined, 'device-usage-chart')
        trend.append(sparkline(source.buckets.map(bucket => bucket.totals.calls), t('Request trend · Peak {value}', { value: number.format(peak) })))
        usage.append(trend)
      }
    } else {
      values.append(element('div', t(upgradeStates.includes(state) ? 'No published records yet' : 'Preparing usage data'), 'muted'))
    }
    node.append(usage)

    const footer = element('div', undefined, 'device-footer')
    const times = element('div', undefined, 'device-meta')
    if (source.lastSyncedAt) times.append(element('p', t('Last sync {time}', { time: timeFormats.full.format(Date.parse(source.lastSyncedAt)) })))
    if (source.coverage) {
      const coverage = element('p', t('Coverage {range}', { range: formatRange(source.coverage.from, source.coverage.to) }))
      if (Date.parse(source.coverage.from) > Date.parse(range.from)) coverage.classList.add('coverage-partial')
      times.append(coverage)
    } else if (source.hasPublishedData) times.append(element('p', t('No usage recorded')))
    if (source.gap?.missingRows > 0) times.append(element('p', t('{count} summary groups are missing from the new ledger', {
      count: number.format(source.gap.missingRows),
    }, source.gap.missingRows), 'coverage-partial'))
    footer.append(times, requestLink(t('Requests'), { sourceId: source.id, agent: null, model: null }, `device-requests-${source.id}`))
    node.append(footer)
    return node
  }

  function render(data) {
    const current = data.sources.filter(source => ['current', 'catching_up'].includes(statusFor(source))).length
    byId('device-summary').textContent = data.sources.length ? t('{connected} of {total} connected', {
      connected: number.format(current), total: number.format(data.sources.length),
    }) : ''
    byId('device-empty').hidden = data.sources.length > 0
    byId('device-cards').replaceChildren(...data.sources.map(source => card(source, data.range)))
  }

  function renderLoading() {
    byId('device-empty').hidden = true
    byId('device-summary').textContent = ''
    byId('device-cards').replaceChildren(...Array.from({ length: state.sourceId ? 1 : 2 }, () => {
      const card = element('article', undefined, 'panel device-card skeleton-card')
      card.append(skeleton('sk-title'), skeleton('sk-line'), skeleton('sk-line short'))
      return card
    }))
  }

  return { render, renderLoading }
})()
