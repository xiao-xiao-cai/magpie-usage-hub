const usageHubSources = (() => {
  const recoveryText = new Map([
    ['cursor_expired', '原生游标已过期'], ['cursor_reset', '原生游标已重置'],
    ['cursor_filter_changed', '原生读取范围已变更'], ['cursor_invalid', '原生游标无效'],
  ])
  const failures = new Map([
    ['invalid_source', '请核对来源设置。'],
    ['source_endpoint_invalid', '请核对私网网关根地址及中心设置中的允许范围。'],
    ['source_endpoint_in_use', '该网关地址已登记，请核对来源列表。'],
    ['source_key_invalid', '网关密钥无效。请核对来源设备中启用的只读密钥。'],
    ['unauthorized', '网关密钥无效。请核对来源设备中启用的只读密钥。'],
    ['scope_limited', '网关密钥的读取范围受限。请使用无预算、模型或账号限制的只读密钥。'],
    ['key_not_read_only', '请在来源 Magpie 中将专用网关密钥设为只读。'],
    ['forbidden', '来源网关拒绝访问。请核对局域网共享、允许的地址和密钥权限。'],
    ['unavailable', '无法连接来源网关。请核对设备是否在线、网络、网关监听和防火墙。'],
    ['connection_refused', '来源网关拒绝了连接。请核对来源的网关监听和防火墙。'],
    ['network_unreachable', '到来源网关的网络不可达。请核对私网路由和隧道状态。'],
    ['timeout', '连接来源网关超时。请核对设备是否在线、网络和防火墙。'],
    ['tls_failed', '无法验证来源网关的 TLS 证书。请核对地址、证书和信任链。'],
    ['redirect', '来源网关返回重定向。请填写可直接访问的网关根地址。'],
    ['rate_limited', '来源网关限制了请求频率，可稍后重试。'],
    ['source_error', '来源服务响应异常。请核对来源 Magpie 的运行状态。'],
    ['incompatible_response', '来源网关的用量接口或游标响应不兼容。请核对 Magpie 版本。'],
    ['response_too_large', '来源网关响应超过读取上限，请核对 Magpie 版本。'],
    ['ledger_write_failed', '中心入库失败。请核对中心状态目录及写入权限。'],
    ['checkpoint_conflict', '同步进度已变化。中心会从已确认的位置重试。'],
    ['source_paused', '该来源已暂停，请先启用此来源。'],
    ['source_recovery_required', '请核对来源并确认同源重建。'],
    ['source_request_cancelled', '本次连接验证已取消，可重试。'],
    ['source_rebuild_not_required', '来源的重建状态已变化。请刷新后核对。'],
    ['source_save_failed', '来源设置保存失败，可重试。'],
    ['source_management_unavailable', '来源管理暂不可用，请稍后重试。'],
  ])
  const clock = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
  const count = new Intl.NumberFormat('zh-CN')

  function formatTime(value) {
    const time = typeof value === 'string' ? Date.parse(value) : NaN
    return Number.isFinite(time) ? clock.format(time) : ''
  }

  function failureMessage(code) { return failures.get(code) }

  function sourceStatus(source) {
    if (!source.enabled || source.phase === 'paused') return { text: '已暂停' }
    if (source.phase === 'recovery_required') return { text: '待确认重建', tone: 'pending' }
    if (source.syncError) return source.syncing ? { text: '正在重试', tone: 'pending' }
      : { text: source.nextAttemptAt ? '等待重试' : '同步异常', tone: 'error' }
    if (source.phase === 'rebuilding') return { text: '重建中', tone: 'pending' }
    if (source.phase === 'backfill' && (source.lastAttemptAt || source.lastPageAt)) return { text: '正在补齐历史', tone: 'pending' }
    if (source.phase === 'backfill' || !source.lastSeenAt && !source.lastSyncedAt) return { text: '等待首次同步', tone: 'pending' }
    if (source.hasMore) return { text: '正在追赶', tone: 'pending' }
    if (source.syncing) return { text: '正在检查新用量', tone: 'pending' }
    return { text: '已同步', tone: 'success' }
  }

  function coverageLabel(source) {
    const { coverage } = source
    if (!Number.isSafeInteger(coverage?.count) || coverage.count < 0) {
      return source.lastSyncedAt && source.phase === 'sync' ? '当前可读范围无记录' : '暂无已发布记录'
    }
    if (coverage.count === 0) return '当前可读范围无记录'
    const from = formatTime(coverage.from)
    const to = formatTime(coverage.to)
    return `${count.format(coverage.count)} 条${from && to ? ` · ${from} 至 ${to}` : ''}`
  }

  function textElement(tag, text, className = '') {
    const element = document.createElement(tag)
    element.className = className
    element.textContent = text
    return element
  }

  function syncIndicator(source) {
    const { text, tone } = sourceStatus(source)
    const indicator = textElement('span', '', 'source-sync-indicator')
    const label = textElement('span', text, 'status-text')
    if (tone) label.setAttribute('data-tone', tone)
    const track = textElement('span', '', 'source-sync-track')
    const active = tone === 'pending' && source.phase !== 'recovery_required'
      && (source.syncing || source.hasMore || source.phase === 'rebuilding')
    indicator.dataset.progress = active ? 'active' : tone === 'success' ? 'done' : tone === 'error' ? 'error' : 'waiting'
    indicator.append(label, track)
    const hasStagedRows = Number.isSafeInteger(source.stagedRows) && source.stagedRows >= 0
    if (hasStagedRows) {
      indicator.append(textElement('span', `已读取 ${count.format(source.stagedRows)} 条`, 'source-sync-count'))
    } else if (source.coverage?.count > 0 && Number.isSafeInteger(source.coverage.count)) {
      indicator.append(textElement('span', `已发布 ${count.format(source.coverage.count)} 条`, 'source-sync-count'))
    }
    const hasTotal = Number.isSafeInteger(source.totalRows) && source.totalRows > 0
    const percent = tone === 'success' ? 100 : hasStagedRows && hasTotal
      ? Math.min(99, Math.floor(source.stagedRows / source.totalRows * 100)) : null
    if (percent === null) track.setAttribute('aria-hidden', 'true')
    else {
      const formatted = percent === 100 ? '100%' : `约 ${percent}%`
      track.className += ' has-value'
      track.style.setProperty('--sync-percent', `${percent}%`)
      track.setAttribute('role', 'progressbar')
      track.setAttribute('aria-label', '同步进度')
      track.setAttribute('aria-valuenow', String(percent))
      track.setAttribute('aria-valuetext', formatted)
      indicator.append(textElement('span', formatted, 'source-sync-percent'))
    }
    return indicator
  }

  function facts(source) {
    const entries = [['状态', syncIndicator(source)]]
    if (source.transport === 'native') entries.push(['Magpie 网关', source.endpoint || '暂无'], ['只读密钥', source.keyConfigured ? '已配置' : '未配置'])
    if (source.lastAttemptAt) entries.push(['最近尝试', formatTime(source.lastAttemptAt) || '暂无'])
    entries.push(['最近成功读取', formatTime(source.lastSeenAt || source.lastPageAt) || '暂无'],
      ['最近追平', formatTime(source.lastSyncedAt) || '暂无'], ['已读记录区间', coverageLabel(source)])
    if (source.syncError) entries.push(['同步异常', failureMessage(source.syncError) ?? '暂时无法同步，可在来源管理重试。', 'error'])
    if (source.syncError && source.nextAttemptAt) entries.push(['下次重试', formatTime(source.nextAttemptAt) || '暂无'])
    if (recoveryText.has(source.recoveryReason)) entries.push(['恢复原因', recoveryText.get(source.recoveryReason)])
    if (source.gap?.missingRows > 0 && Number.isSafeInteger(source.gap.missingRows)) {
      entries.push(['重建结果', `${count.format(source.gap.missingRows)} 条旧记录在新账本中不再可见`])
    }
    return entries.map(([label, value, status]) => {
      const row = textElement('div', '', 'config-row')
      const description = textElement('dd', typeof value === 'string' ? value : '', status ? 'status-text' : '')
      if (typeof value !== 'string') description.append(value)
      if (status) description.setAttribute('data-tone', status)
      row.append(textElement('dt', label), description)
      return row
    })
  }

  function endpointUrl(value) {
    if (typeof value !== 'string' || !/^https?:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:.]+\])(?::[1-9]\d{0,4})?\/?$/i.test(value)) return ''
    try {
      const url = new URL(value)
      const originalHost = value.slice(value.indexOf('//') + 2).split(/[/:]/u)[0]
      return url.hostname.startsWith('[') || originalHost === url.hostname ? url.href : ''
    } catch { return '' }
  }

  function readSnapshot(value) {
    if (!usageHubOptions.revision(value?.revision) || !Array.isArray(value.sources)) throw new Error('invalid_source_snapshot')
    for (const source of value.sources) {
      if ((source?.id !== 'local' && !usageHubOptions.revision(source?.id)) || typeof source.name !== 'string'
        || typeof source.enabled !== 'boolean' || !['local', 'native'].includes(source.transport)
        || (source.transport === 'native' && (!endpointUrl(source.endpoint) || typeof source.keyConfigured !== 'boolean'))) {
        throw new Error('invalid_source_snapshot')
      }
    }
    return value
  }

  async function request(config, body, signal) {
    const adminToken = document.querySelector('meta[name="usage-admin-token"]')?.content
    if (!/^[0-9a-f]{64}$/.test(adminToken ?? '')) throw new Error('invalid_admin_token')
    const headers = { 'X-Magpie-Usage-Admin': adminToken }
    if (body) headers['Content-Type'] = 'application/json'
    const response = await fetch(config.url('api/sources'), {
      headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store', credentials: 'omit', redirect: 'error',
      signal: signal ?? AbortSignal.timeout(body ? 125_000 : 10_000),
    })
    const payload = await response.json().catch(() => null)
    if (!response.ok) throw new Error('source_request_failed', { cause: { status: response.status, code: payload?.error?.code } })
    if (body?.action !== 'test') return readSnapshot(payload)
    if (payload?.ok !== true) throw new Error('invalid_source_test')
  }

  return { coverageLabel, endpointUrl, facts, failureMessage, formatTime, request, sourceStatus, syncIndicator, textElement }
})()
