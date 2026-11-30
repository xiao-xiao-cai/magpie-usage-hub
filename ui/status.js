(() => {
const byId = id => document.getElementById(id)
const config = window.usageHubConfig
const host = window.usageHubHost
const { facts, request: requestSources, sourceStatus, textElement } = usageHubSources
const phases = new Map([
  ['starting', '正在启动'], ['disabled', '已停用'], ['migration_required', '需要迁移配置'],
  ['waiting_lock', '等待上一宿主交接'], ['retrying', '等待重试'], ['blocked', '已阻塞'], ['ready', '后台已就绪'],
])
const syncPhases = new Map([
  ['backfill', '正在回填历史'], ['sync', '已同步'], ['rebuilding', '重建中'],
  ['recovery_required', '待确认重建'], ['paused', '已暂停'],
])
const failureText = new Map([
  ['invalid_centerGatewayUrl', '请核对配置页的中心本机网关根地址。'],
  ['gateway_not_loopback', '请填写此宿主的回环网关地址。'],
  ['invalid_requestTimeoutSec', '请填写 1 至 120 秒的网关请求超时。'],
  ['invalid_sourceAllowedCidrs', '请核对中心设置中的允许上报的私网范围。'],
  ['invalid_report_url', '请核对接入码中的中心地址。'],
  ['receiver_unavailable', '上报监听未启动，请核对中心监听 IP 和端口。'],
  ['ledger_missing', '中心数据库已缺失。可在来源管理重新接入。'],
  ['ledger_version_unsupported', '发现开发期旧版账本，请按部署指南切换。'],
  ['invalid_timeZone', '请填写有效的 IANA 时区。'],
  ['center_owner_unavailable', '请核对回环网关是否属于当前 Magpie 实例。'],
  ['center_owner_mismatch', '请核对回环网关是否属于当前 Magpie 实例。'],
  ['state_directory_unavailable', '请核对中心的状态卷及写入权限。'],
  ['center_store_unavailable', '请核对中心的状态卷及写入权限。'],
  ['ledger_write_failed', '中心入库失败。请核对中心状态卷及写入权限。'],
  ['timeout', '请求超时。请核对中心本机网关。'],
  ['unavailable', '连接暂不可用。请核对中心本机网关。'],
  ['incompatible_response', '中心本机网关响应无法识别。请核对版本和配置。'],
])
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
let savedRevision = ''
let lastStatus
let request
let poll
let readFailed = false
let lastSources

function statusText(id, text, tone) {
  const node = byId(id)
  node.textContent = text
  if (tone) node.setAttribute('data-tone', tone)
  else node.removeAttribute('data-tone')
}

function phaseTone(phase) {
  if (phase === 'blocked') return 'error'
  if (phase === 'ready') return 'success'
  if (phases.has(phase) && phase !== 'disabled') return 'pending'
}

function showStatus(status) {
  const matches = !savedRevision || status.loadedRevision === savedRevision
  const applied = !savedRevision || status.appliedRevision === savedRevision
  byId('status').hidden = !matches
  byId('source-diagnostics').hidden = !matches || status.phase !== 'ready' || status.role !== 'center'
  if (!matches) {
    byId('collector').hidden = true
    statusText('notice', '等待宿主读取保存的修订。可刷新，或返回配置页核对设置。', 'pending')
    return
  }
  byId('runtime-heading').textContent = status.role === 'center' ? '中心服务' : '插件宿主'
  statusText('phase', phases.get(status.phase) ?? '状态未知', phaseTone(status.phase))
  byId('loaded-revision').textContent = usageHubOptions.revision(status.loadedRevision) || '暂无修订号'
  byId('applied-revision').textContent = usageHubOptions.revision(status.appliedRevision) || '暂无采用记录'
  showTime('retry', Boolean(status.retryAt), status.retryAt, '')
  showFailure('failure', status.failure, '服务暂不可用。请刷新或检查插件日志。')
  showCollector(status)
  const phaseNotice = ({
    migration_required: '请返回配置页，核对中心设置并保存。',
    disabled: '请选择此设备的角色并保存配置。',
  })[status.phase]
  statusText('notice', phaseNotice ?? (applied ? '' : '宿主已读取设置，正在等待后台采用。'), status.phase === 'migration_required' || !applied ? 'pending' : undefined)
}

function showCollector(status) {
  const active = status.role === 'center' && phases.has(status.collectorPhase)
  byId('collector').hidden = !active
  if (!active) return
  const syncPhase = status.syncPhase === 'sync' && status.hasMore ? '追赶中' : syncPhases.get(status.syncPhase)
  statusText('collector-phase', status.collectorPhase === 'ready' ? syncPhase ?? '等待首次采集' : phases.get(status.collectorPhase),
    status.collectorPhase === 'ready' && (status.syncPhase !== 'sync' || status.hasMore) ? 'pending' : phaseTone(status.collectorPhase))
  showTime('last-sync', true, status.lastSyncedAt, '暂无')
  showTime('last-page', true, status.lastPageAt, '暂无')
  showTime('collector-retry', Boolean(status.collectorRetryAt), status.collectorRetryAt, '')
  byId('collector-details').hidden = !status.collectorFailure
  showFailure('collector-failure', status.collectorFailure, '本机采集暂不可用。请刷新或检查插件日志。')
}

function showFailure(id, failure, fallback) {
  byId(`${id}-label`).hidden = !failure
  byId(id).hidden = !failure
  byId(id).textContent = failure ? failureText.get(failure.code) ?? fallback : ''
}

function showTime(id, visible, value, empty) {
  byId(`${id}-row`).hidden = !visible
  const time = Date.parse(value)
  byId(id).textContent = Number.isFinite(time) ? dateTime.format(time) : empty
}

function showSources(sources) {
  const list = byId('source-diagnostics-list')
  const expanded = new Set([...list.children].filter(item => item.open).map(item => item.dataset.sourceId))
  const focused = document.activeElement?.closest?.('[data-source-id]')?.dataset.sourceId
  let focusTarget
  list.replaceChildren(...sources.map(source => {
    const details = textElement('details', '', 'panel config-card diagnostic-source')
    details.dataset.sourceId = source.id
    details.open = expanded.has(source.id)
    const summary = textElement('summary', '', 'disclosure')
    const { text, tone } = sourceStatus(source)
    const state = textElement('span', text, 'diagnostic-source-state status-text')
    if (tone) state.setAttribute('data-tone', tone)
    summary.append(textElement('span', source.name, 'diagnostic-source-name'), state)
    const report = textElement('dl', '', 'config-rows')
    report.append(...facts(source))
    details.append(summary, report)
    if (focused === source.id) focusTarget = summary
    return details
  }))
  if (focusTarget && config.isActive('status')) focusTarget.focus({ preventScroll: true })
  statusText('source-diagnostics-notice', sources.length ? '' : '尚无已登记的远端来源。')
}

async function refreshSources(current) {
  if (!lastSources) statusText('source-diagnostics-notice', '正在读取来源同步状态…', 'pending')
  try {
    const snapshot = await requestSources(config, undefined, AbortSignal.any([current.signal, AbortSignal.timeout(6_000)]))
    if (request === current) {
      lastSources = snapshot.sources.filter(source => source.transport === 'push')
      showSources(lastSources)
    }
  } catch (error) {
    if (request !== current) return
    statusText('source-diagnostics-notice', error?.cause?.code === 'admin_token_invalid' ? '管理会话已失效，请重新打开配置页。'
      : lastSources ? '刷新失败。当前显示上次读取的来源状态，可重试。' : '暂时无法读取来源状态，请刷新重试。', 'error')
  }
}

async function refresh() {
  if (!poll) return
  request?.abort()
  const current = new AbortController()
  request = current
  if (!lastStatus) statusText('notice', '正在读取后台状态…', 'pending')
  try {
    await config.waitForService()
    if (current.signal.aborted) return
    const response = await fetch(config.url('api/status'), {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([current.signal, AbortSignal.timeout(6_000)]),
    })
    if (!response.ok) throw new Error()
    const status = await response.json()
    if (status?.schema !== 'magpie-usage-hub/status-v1') throw new Error()
    if (request === current) {
      readFailed = false
      lastStatus = status
      showStatus(status)
      if (!byId('source-diagnostics').hidden) await refreshSources(current)
    }
  } catch {
    if (request === current) {
      readFailed = true
      statusText('notice', lastStatus ? '刷新失败。当前显示上次读取的状态，可重试。'
        : '暂时无法读取后台状态。请刷新，或检查 Magpie 插件日志。', 'error')
    }
  } finally {
    if (request === current) request = undefined
  }
}

function stop() {
  clearInterval(poll)
  poll = undefined
  request?.abort()
  request = undefined
}

function updatePolling() {
  if (!config.isActive('status') || document.hidden || !host.visible) { stop(); return }
  if (!poll) {
    poll = setInterval(() => { if (!request) void refresh() }, 10_000)
    void refresh()
  }
}

byId('refresh').addEventListener('click', () => {
  if (readFailed) void config.reconnect()
  void refresh()
})
document.addEventListener('visibilitychange', updatePolling)
window.addEventListener('usage-host-visibility', updatePolling)
config.register('status', {
  enter({ revision }) {
    const wasPolling = Boolean(poll)
    savedRevision = revision
    if (lastStatus) showStatus(lastStatus)
    updatePolling()
    if (wasPolling) void refresh()
  },
  leave: stop,
})
})()
