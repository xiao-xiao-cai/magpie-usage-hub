const usageHubSources = (() => {
  const recoveryText = new Map([
    ['cursor_expired', '原生游标已过期'], ['cursor_reset', '原生游标已重置'],
    ['cursor_filter_changed', '原生读取范围已变更'], ['cursor_invalid', '原生游标无效'],
  ])
  const failures = new Map([
    ['invalid_source', '请核对来源设置。'],
    ['receiver_disabled', '请先在中心设置中配置来源上报监听。'],
    ['source_not_waiting', '该来源尚未连接，或已暂停。'],
    ['creation_confirmation_expired', '建库确认已失效，请重新发起。'],
    ['creation_confirmation_busy', '请稍后再发起建库。'],
    ['ledger_version_unsupported', '发现旧版中心账本，请按部署指南完成开发期切换。'],
    ['ledger_initialization_incomplete', '发现未完成初始化的账本，请核对中心状态目录。'],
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
    if (source.phase === 'pending_approval') return { text: '等待批准接入', tone: 'pending' }
    if (source.phase === 'awaiting_contact') return { text: '等待来源连接', tone: 'pending' }
    if (source.lastSeenAt && Date.now() - Date.parse(source.lastSeenAt) > 180_000) return { text: '来源暂未联系', tone: 'pending' }
    if (source.phase === 'rebuilding') return { text: '重建中', tone: 'pending' }
    if (source.phase === 'backfill' && source.lastPageAt) return { text: '正在补齐历史', tone: 'pending' }
    if (source.phase === 'backfill' || !source.lastSeenAt && !source.lastSyncedAt) return { text: '等待首次同步', tone: 'pending' }
    if (source.hasMore) return { text: '正在追赶', tone: 'pending' }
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
      && (source.hasMore || source.phase === 'rebuilding')
    indicator.dataset.progress = active ? 'active' : tone === 'success' ? 'done' : tone === 'error' ? 'error' : 'waiting'
    indicator.append(label, track)
    const hasStagedRows = Number.isSafeInteger(source.stagedRows) && source.stagedRows >= 0
    if (hasStagedRows) {
      indicator.append(textElement('span', `已读取 ${count.format(source.stagedRows)} 条`, 'source-sync-count'))
    } else if (source.coverage?.count > 0 && Number.isSafeInteger(source.coverage.count)) {
      indicator.append(textElement('span', `已发布 ${count.format(source.coverage.count)} 条`, 'source-sync-count'))
    }
    const percent = tone === 'success' ? 100 : null
    if (percent === null) track.setAttribute('aria-hidden', 'true')
    else {
      const formatted = percent === 100 ? '100%' : `${percent}%`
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
    if (source.transport === 'push') entries.push(['上报凭据', source.credentialConfigured ? '已配置' : '未配置'])
    entries.push(['最近联系', formatTime(source.lastSeenAt) || '暂无'],
      ['最近入库', formatTime(source.lastPageAt) || '暂无'], ['最近追平', formatTime(source.lastSyncedAt) || '暂无'],
      ['已发布记录区间', coverageLabel(source)])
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

  function readSnapshot(value) {
    if (!usageHubOptions.revision(value?.revision) || !Array.isArray(value.sources)) throw new Error('invalid_source_snapshot')
    for (const source of value.sources) {
      if ((source?.id !== 'local' && !usageHubOptions.revision(source?.id)) || typeof source.name !== 'string'
        || typeof source.enabled !== 'boolean' || !['local', 'push'].includes(source.transport)
        || (source.transport === 'push' && typeof source.credentialConfigured !== 'boolean')) {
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
    if (body?.action === 'prepare_create') {
      if (!usageHubOptions.revision(payload?.confirmation)) throw new Error('invalid_creation_confirmation')
      return payload
    }
    if (body?.action === 'invite') {
      if (typeof payload?.code !== 'string' || payload.code.length > 1024 || !/^muh1\.[\w-]+$/.test(payload.code)) {
        throw new Error('invalid_enrollment_invitation')
      }
      return { code: payload.code }
    }
    return readSnapshot(payload)
  }

  return { coverageLabel, facts, failureMessage, formatTime, request, sourceStatus, syncIndicator, textElement }
})()
