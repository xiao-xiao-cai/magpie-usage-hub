(() => {
const { t, text: localText, date } = window.usageHubLocale
const byId = id => document.getElementById(id)
const config = window.usageHubConfig
const host = window.usageHubHost
const { facts, failureMessage, request: requestSources, sourceStatus, textElement } = usageHubSources
const phases = new Map([
  ['starting', 'Starting'], ['disabled', 'Disabled'],
  ['waiting_lock', 'Waiting for the previous host to hand over'], ['retrying', 'Waiting to retry'], ['blocked', 'Blocked'], ['ready', 'Background worker ready'],
])
const syncPhases = new Map([
  ['backfill', 'Backfilling historical data'], ['sync', 'Synced'], ['rebuilding', 'Rebuilding'],
  ['recovery_required', 'Waiting for rebuild confirmation'], ['paused', 'Paused'],
])
const failureText = new Map([
  ['invalid_centerGatewayUrl', 'Check the hub\'s local gateway base URL in the settings.'],
  ['gateway_not_loopback', 'Enter this host\'s loopback gateway address.'],
  ['invalid_requestTimeoutSec', 'Set the gateway request timeout to 1–120 seconds.'],
  ['invalid_sourceAllowedCidrs', 'Check the allowed private networks in Hub settings.'],
  ['invalid_ingest_port', 'Choose a listen port in Magpie Web.'],
  ['invalid_report_url', 'Check the enrollment address under Advanced settings.'],
  ['receiver_unavailable', 'The reporting listener did not start. Check the hub\'s listen IP and port.'],
  ['ledger_missing', 'The hub database is missing. Re-enroll from Sources.'],
  ['ledger_timezone_mismatch', 'Restore the reporting time zone used when the database was created.'],
  ['invalid_timeZone', 'Enter a valid IANA time zone.'],
  ['center_owner_unavailable', 'Check that the loopback gateway belongs to this Magpie instance.'],
  ['center_owner_mismatch', 'Check that the loopback gateway belongs to this Magpie instance.'],
  ['state_directory_unavailable', 'Check the hub state volume and its write permissions.'],
  ['state_directory_unprotected', 'Keep the existing settings and data. Check the plugin state directory and its permissions.'],
  ['state_read_failed', 'Keep the existing settings and data. Check the plugin state directory and its permissions.'],
  ['state_write_failed', 'Keep the existing settings and data. Check the plugin state directory and its permissions.'],
  ['state_invalid', 'Keep the existing settings and data. Check the plugin state directory and its permissions.'],
  ['center_store_unavailable', 'Check the hub state volume and its write permissions.'],
  ['ledger_write_failed', 'The hub could not write to the database. Check its state volume and write permissions.'],
  ['aggregate_unprotected', 'Keep the existing data and check the local summary database, plugin version, and state directory permissions.'],
  ['aggregate_version_unsupported', 'Keep the existing data and check the local summary database, plugin version, and state directory permissions.'],
  ['aggregate_invalid', 'Keep the existing data and check the local summary database, plugin version, and state directory permissions.'],
  ['aggregate_rebuild_failed', 'Keep the existing data and check the local summary database, plugin version, and state directory permissions.'],
  ['timeout', 'The request timed out. Check the hub\'s local gateway.'],
  ['unavailable', 'The connection is unavailable. Check the hub\'s local gateway.'],
  ['incompatible_response', 'The hub received an unrecognized gateway response. Check the version and settings.'],
])
let savedRevision = ''
let lastStatus
let request
let poll
let readFailed = false
let lastSources

function statusText(id, text, tone) {
  const node = byId(id)
  localText(node, text)
  if (tone) node.setAttribute('data-tone', tone)
  else node.removeAttribute('data-tone')
}

function phaseTone(phase) {
  if (phase === 'blocked') return 'error'
  if (phase === 'ready') return 'success'
  if (phases.has(phase) && phase !== 'disabled') return 'pending'
}

function showStatus(status) {
  byId('runtime-card').hidden = false
  const matches = !savedRevision || status.loadedRevision === savedRevision
  const applied = !savedRevision || status.appliedRevision === savedRevision
  byId('status').hidden = !matches
  byId('source-diagnostics').hidden = !matches || status.phase !== 'ready' || status.role !== 'center'
  byId('runtime-details').hidden = false
  byId('saved-revision-row').hidden = !savedRevision
  byId('saved-revision').textContent = savedRevision
  localText(byId('loaded-revision'), () => usageHubOptions.revision(status.loadedRevision) || t('No revision yet'))
  localText(byId('applied-revision'), () => usageHubOptions.revision(status.appliedRevision) || t('No revision applied'))
  showFailure('failure', matches && status.failure, () => t('Service unavailable. Refresh or check the plugin logs.'))
  if (!matches) {
    byId('collector').hidden = true
    statusText('notice', () => t('Waiting for the host to read the saved revision. Refresh or return to Configuration to check the settings.'), 'pending')
    return
  }
  localText(byId('runtime-heading'), () => t(status.role === 'center' ? 'Hub service' : 'Plugin host'))
  statusText('phase', () => t(phases.get(status.phase) ?? 'Unknown status'), phaseTone(status.phase))
  byId('receiver-row').hidden = status.role !== 'center' || !status.receiverStatus
  if (!byId('receiver-row').hidden) {
    const receiver = status.receiverStatus
    statusText('receiver-status', () => t(receiver === 'listening' ? 'Listening' : receiver === 'unavailable' ? 'The reporting listener is unavailable. Retrying the saved port.' : 'Disabled'),
      receiver === 'unavailable' ? 'error' : receiver === 'listening' ? 'success' : undefined)
  }
  showTime('retry', Boolean(status.retryAt), status.retryAt, '')
  showCollector(status)
  const phaseNotice = status.phase === 'disabled' ? 'Choose a role for this device and save the settings.' : ''
  const notice = phaseNotice || (applied ? '' : 'The host read the settings. Waiting for the background worker to apply them.')
  statusText('notice', notice ? () => t(notice) : '', !applied ? 'pending' : undefined)
}

function showCollector(status) {
  const active = status.role === 'center' && phases.has(status.collectorPhase)
  byId('collector').hidden = !active
  if (!active) return
  const syncPhase = status.syncPhase === 'sync' && status.hasMore ? 'Syncing backlog' : syncPhases.get(status.syncPhase)
  statusText('collector-phase', () => t(status.collectorPhase === 'ready' ? syncPhase ?? 'Waiting for the first collection' : phases.get(status.collectorPhase)),
    status.collectorPhase === 'ready' && (status.syncPhase !== 'sync' || status.hasMore) ? 'pending' : phaseTone(status.collectorPhase))
  showTime('last-sync', true, status.lastSyncedAt, 'None yet')
  showTime('last-page', true, status.lastPageAt, 'None yet')
  showTime('collector-retry', Boolean(status.collectorRetryAt), status.collectorRetryAt, '')
  byId('collector-details').hidden = !status.collectorFailure
  showFailure('collector-failure', status.collectorFailure, () => t('Local collection unavailable. Refresh or check the plugin logs.'))
}

function showFailure(id, failure, fallback) {
  byId(`${id}-label`).hidden = !failure
  byId(id).hidden = !failure
  const key = failure && failureText.get(failure.code)
  localText(byId(id), failure ? (key ? () => t(key) : failureMessage(failure.code) ?? fallback) : '')
}

function showTime(id, visible, value, empty) {
  byId(`${id}-row`).hidden = !visible
  const time = Date.parse(value)
  localText(byId(id), () => Number.isFinite(time) ? date({ dateStyle: 'medium', timeStyle: 'medium' }).format(time) : t(empty))
}

function showSources(sources, refreshNotice = true) {
  const list = byId('source-diagnostics-list')
  list.hidden = !sources.length
  const expanded = new Set([...list.children].filter(item => item.open).map(item => item.dataset.sourceId))
  const focused = document.activeElement?.closest?.('[data-source-id]')?.dataset.sourceId
  let focusTarget
  list.replaceChildren(...sources.map(source => {
    const details = textElement('details', '', 'diagnostic-source')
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
  if (refreshNotice) statusText('source-diagnostics-notice', sources.length ? '' : () => t('No remote sources are registered.'))
}

async function refreshSources(current) {
  const first = !lastSources
  const finishLoading = usageHubOptions.deferLoading(current.signal, () => {
    byId('refresh').classList.add('reading')
    if (first) statusText('source-diagnostics-notice', () => t('Loading source sync status…'), 'pending')
  })
  try {
    const snapshot = await requestSources(config, undefined, AbortSignal.any([current.signal, AbortSignal.timeout(6_000)]))
    await finishLoading(first)
    if (request === current) {
      const sources = snapshot.sources.filter(source => source.transport === 'push')
      if (!lastSources || JSON.stringify(sources) !== JSON.stringify(lastSources)) {
        lastSources = sources
        showSources(sources)
      } else statusText('source-diagnostics-notice', sources.length ? '' : () => t('No remote sources are registered.'))
    }
  } catch (error) {
    if (request !== current) return
    statusText('source-diagnostics-notice', error?.cause?.code === 'admin_token_invalid' ? () => t('The management session expired. Reopen Configuration.')
      : lastSources ? () => t('Refresh failed. Showing the last source status. You can try again.') : () => t('Could not load source status. Refresh and try again.'), 'error')
  } finally { void finishLoading() }
}

async function refresh() {
  if (!poll) return
  request?.abort()
  const current = new AbortController()
  request = current
  const first = !lastStatus
  if (first) byId('runtime-card').hidden = true
  const finishLoading = usageHubOptions.deferLoading(current.signal, () => {
    byId('refresh').classList.add('reading')
    if (first) {
      byId('runtime-card').hidden = false
      statusText('notice', () => t('Loading background status…'), 'pending')
    }
  })
  try {
    await config.waitForService()
    if (current.signal.aborted) return
    const response = await fetch(config.url('api/status'), {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([current.signal, AbortSignal.timeout(6_000)]),
    })
    if (!response.ok) throw new Error()
    const status = await response.json()
    if (status?.schema !== 'magpie-usage-hub/status-v1') throw new Error()
    await finishLoading(first)
    if (request === current) {
      if (readFailed || !lastStatus || JSON.stringify(status) !== JSON.stringify(lastStatus)) showStatus(status)
      readFailed = false
      lastStatus = status
      if (!byId('source-diagnostics').hidden) await refreshSources(current)
    }
  } catch {
    if (request === current) {
      readFailed = true
      byId('runtime-card').hidden = false
      statusText('notice', lastStatus ? () => t('Refresh failed. Showing the last known status. You can try again.')
        : () => t('Could not load background status. Refresh or check the Magpie plugin logs.'), 'error')
    }
  } finally {
    void finishLoading()
    if (request === current) {
      request = undefined
      byId('refresh').classList.remove('reading')
    }
  }
}

function stop() {
  clearInterval(poll)
  poll = undefined
  request?.abort()
  request = undefined
  byId('refresh').classList.remove('reading')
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
window.addEventListener('usage-locale-change', () => { if (lastSources) showSources(lastSources, false) })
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
