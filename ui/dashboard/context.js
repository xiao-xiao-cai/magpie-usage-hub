const contextPage = (() => {
  function fact(label, value, notes = []) {
    const block = element('div', undefined, 'context-fact')
    block.append(element('h3', t(label)), typeof value === 'string' ? element('strong', value) : value)
    for (const note of notes.filter(Boolean)) block.append(element('small', note))
    return block
  }

  function agentTrend(points, agent, grain) {
    const block = element('div', undefined, 'context-trend')
    block.append(element('h3', t('Input and output trend')))
    const totals = points.map(point => point.agents.find(group => group.name === agent)?.totals)
    if (!totals.length) { block.append(sectionEmpty('Trend unavailable for this period')); return block }
    const prompt = totals.map(total => total ? total.input + total.cacheRead + total.cacheWrite : 0)
    const output = totals.map(total => total?.output ?? 0)
    const max = Math.max(0, ...prompt, ...output)
    const chart = svgElement('svg', { viewBox: '0 0 300 44', preserveAspectRatio: 'none', class: 'context-spark', role: 'img',
      'aria-label': `${t('Input and output trend')} · ${t('Input peak {input} · Output peak {output}', { input: number.format(Math.max(...prompt)), output: number.format(Math.max(...output)) })}` })
    chart.append(svgElement('path', { class: 'trend-line', stroke: 'var(--c1)', d: chartPath(prompt, max, 300, 44) }),
      svgElement('path', { class: 'trend-line', stroke: 'var(--c3)', d: chartPath(output, max, 300, 44) }))
    const legend = element('div', undefined, 'context-legend')
    for (const [label, color] of [['Prompt tokens', 'var(--c1)'], ['Output tokens', 'var(--c3)']]) {
      const item = element('span', undefined, 'context-key')
      const dot = element('i')
      dot.style.backgroundColor = color
      dot.setAttribute('aria-hidden', 'true')
      item.append(dot, element('span', t(label)))
      legend.append(item)
    }
    block.append(chart, trendAxis(points, grain), legend)
    return block
  }

  function card(agent, points, grain) {
    const { totals } = agent
    const [name, icon] = groupIdentity('agents', agent.name)
    const node = element('article', undefined, 'context-card')
    const head = element('div', undefined, 'context-head')
    const title = element('h2', name)
    title.title = name
    head.append(brandIcon(icon), title, element('span', t('{count} requests', { count: number.format(totals.calls) }, totals.calls), 'muted'))
    node.append(head)

    const prompt = totals.input + totals.cacheRead + totals.cacheWrite
    const hit = cacheRate(totals)
    const ratio = totals.output > 0 ? `${locale.number({ maximumFractionDigits: 1 }).format(prompt / totals.output)}×` : '—'
    const input = fact('Prompt tokens', countNode('strong', prompt, 'Prompt tokens'), [t('Input {count}', { count: compactCount(totals.input) })])
    const cache = fact('Cache hit rate', percentage(hit), [t('Cache read {count}', { count: compactCount(totals.cacheRead) }),
      t('Cache writes {count}', { count: compactCount(totals.cacheWrite) }), totals.cacheUnknownCalls ? t('{count} records with unknown cache', { count: number.format(totals.cacheUnknownCalls) }, totals.cacheUnknownCalls) : ''])
    if (hit !== null) cache.append(track(hit, 'cache-meter'))
    const facts = element('div', undefined, 'context-facts')
    facts.append(input, cache, fact('Output tokens', countNode('strong', totals.output, 'Output tokens')),
      fact('Input / output ratio', ratio), fact('Reasoning tokens', countNode('strong', totals.reasoning, 'Reasoning tokens'), [
        totals.output > 0 ? t('{percent} of output', { percent: percentage(totals.reasoning / totals.output) }) : '',
        t('Included in output tokens'),
      ]))
    const sampled = totals.compactionSamples
    const compact = fact('Compactions', countNode('strong', sampled > 0 ? totals.compactions : null, 'Compactions'), [
      sampled ? t('{count} of {total} requests sampled', { count: number.format(sampled), total: number.format(totals.calls) }, totals.calls) : t('No compaction samples'),
    ])
    if (sampled > 0 && totals.calls > 0) compact.append(track(sampled / totals.calls, 'coverage-meter'))
    facts.append(compact)
    node.append(facts, agentTrend(points, agent.name, grain))
    return node
  }

  function render(data) {
    const agents = [...data.agents].sort((a, b) => tokens(b.totals) - tokens(a.totals))
    byId('context-empty').hidden = agents.length > 0
    byId('context-cards').replaceChildren(...agents.map(agent => card(agent, data.buckets, data.grain)))
  }

  function renderLoading() {
    byId('context-empty').hidden = true
    byId('context-cards').replaceChildren(element('p', t('Reading context statistics…'), 'usage-note muted'))
  }

  return { render, renderLoading }
})()
