const usageHubSources = (() => {
  const { t, date, number } = window.usageHubLocale
  const recoveryText = new Map([
    ['cursor_expired', 'Native cursor expired'], ['cursor_reset', 'Native cursor reset'],
    ['cursor_filter_changed', 'Native read scope changed'], ['cursor_invalid', 'Native cursor is invalid'],
    ['source_state_lost', 'Source summaries need rebuilding'],
  ])
  const failures = new Map([
    ['invalid_source', 'Check the source settings.'],
    ['receiver_disabled', 'Configure the reporting listener in Hub settings first.'],
    ['source_not_waiting', 'This source has not connected or is paused.'],
    ['creation_confirmation_expired', 'Database creation confirmation has expired. Start again.'],
    ['creation_confirmation_busy', 'Try creating the database again shortly.'],
    ['ledger_initialization_incomplete', 'An incompletely initialized ledger was found. Check the hub state directory.'],
    ['ledger_timezone_mismatch', 'Restore the reporting time zone used when the database was created.'],
    ['ledger_version_unsupported', 'The hub database is unavailable. Keep the existing data and check the plugin version and state directory permissions.'],
    ['ledger_invalid', 'The hub database is unavailable. Keep the existing data and check the plugin version and state directory permissions.'],
    ['ledger_file_unprotected', 'The hub database is unavailable. Keep the existing data and check the plugin version and state directory permissions.'],
    ['state_directory_unprotected', 'Keep the existing settings and data. Check the plugin state directory and its permissions.'],
    ['source_update_required', 'The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on the source device.'],
    ['center_update_required', 'The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on the hub.'],
    ['source_rebuild_not_required', 'The source\'s rebuild state has changed. Refresh and review it.'],
    ['source_save_failed', 'Could not save the source settings. You can try again.'],
    ['source_management_unavailable', 'Source management is unavailable. Try again shortly.'],
  ])
  const upgradeLabels = new Map([
    ['source_update_required', 'Source plugin update required'],
    ['center_update_required', 'Hub plugin update required'],
  ])

  function formatTime(value) {
    const time = typeof value === 'string' ? Date.parse(value) : NaN
    return Number.isFinite(time) ? date({ dateStyle: 'medium', timeStyle: 'medium' }).format(time) : ''
  }

  function failureMessage(code) {
    const key = failures.get(code)
    return key ? () => t(key) : undefined
  }

  function sourceStatus(source) {
    if (!source.enabled || source.phase === 'paused') return { text: t('Paused') }
    const upgrade = upgradeLabels.get(source.reportingIssue)
    if (upgrade) return { text: t(upgrade), tone: 'error', hint: t(failures.get(source.reportingIssue)) }
    if (source.phase === 'recovery_required') return { text: t('Waiting for rebuild confirmation'), tone: 'pending' }
    if (source.phase === 'pending_approval') return { text: t('Waiting for enrollment approval'), tone: 'pending' }
    if (source.phase === 'awaiting_contact') return { text: t('Waiting for the source to connect'), tone: 'pending' }
    if (source.lastSeenAt && Date.now() - Date.parse(source.lastSeenAt) > 180_000) return { text: t('No recent contact from the source'), tone: 'pending' }
    if (source.phase === 'rebuilding') return { text: t('Rebuilding'), tone: 'pending' }
    if (source.phase === 'backfill' && source.lastPageAt) return { text: t('Backfilling history'), tone: 'pending' }
    if (source.phase === 'backfill' || !source.lastSeenAt && !source.lastSyncedAt) return { text: t('Waiting for the first sync'), tone: 'pending' }
    if (source.hasMore) return { text: t('Syncing recent data'), tone: 'pending' }
    return { text: t('Synced'), tone: 'success' }
  }

  function coverageLabel(source) {
    const { coverage } = source
    if (!Number.isSafeInteger(coverage?.count) || coverage.count < 0) {
      return source.lastSyncedAt && source.phase === 'sync' ? t('No records in the readable range') : t('No published records yet')
    }
    if (coverage.count === 0) return t('No records in the readable range')
    const from = formatTime(coverage.from)
    const to = formatTime(coverage.to)
    return t('{count} groups{range}', { count: number().format(coverage.count), range: from && to ? t(' · {from} to {to}', { from: from, to: to }) : '' }, coverage.count)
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
      indicator.append(textElement('span', t('{count} groups aggregated', { count: number().format(source.stagedRows) }, source.stagedRows), 'source-sync-count'))
    } else if (source.coverage?.count > 0 && Number.isSafeInteger(source.coverage.count)) {
      indicator.append(textElement('span', t('{count} groups published', { count: number().format(source.coverage.count) }, source.coverage.count), 'source-sync-count'))
    }
    const percent = tone === 'success' ? 100 : null
    if (percent === null) track.setAttribute('aria-hidden', 'true')
    else {
      const formatted = percent === 100 ? '100%' : `${percent}%`
      track.className += ' has-value'
      track.style.setProperty('--sync-percent', `${percent}%`)
      track.setAttribute('role', 'progressbar')
      track.setAttribute('aria-label', t('Sync progress'))
      track.setAttribute('aria-valuenow', String(percent))
      track.setAttribute('aria-valuetext', formatted)
      indicator.append(textElement('span', formatted, 'source-sync-percent'))
    }
    return indicator
  }

  function facts(source) {
    const entries = [[t('Status'), syncIndicator(source)]]
    const { hint } = sourceStatus(source)
    if (hint) entries.push([t('Details'), hint])
    if (source.transport === 'push') entries.push([t('Reporting credentials'), source.credentialConfigured ? t('Configured') : t('Not configured')])
    entries.push([t('Last contact'), formatTime(source.lastSeenAt) || t('None yet')],
      [t('Last ledger write'), formatTime(source.lastPageAt) || t('None yet')], [t('Last caught up'), formatTime(source.lastSyncedAt) || t('None yet')],
      [t('Published record range'), coverageLabel(source)])
    if (recoveryText.has(source.recoveryReason)) entries.push([t('Recovery reason'), t(recoveryText.get(source.recoveryReason))])
    if (source.gap?.missingRows > 0 && Number.isSafeInteger(source.gap.missingRows)) {
      entries.push([t('Rebuild result'), t('{count} summary groups are missing from the new ledger', { count: number().format(source.gap.missingRows) }, source.gap.missingRows)])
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
