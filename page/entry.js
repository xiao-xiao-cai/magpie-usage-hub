(function setup() {
  if (!document.getElementById('source-form')) {
    document.addEventListener('DOMContentLoaded', setup, { once: true })
    return
  }
  const { t, text: localText, date } = window.usageHubLocale
  const options = window.usageHubOptions
  const element = id => document.getElementById(id)
  const input = element('enrollment-code')
  const save = element('save-source')
  const rolePanel = element('role-panel')
  const roleChoices = rolePanel.querySelectorAll('input[name="device-role"]')
  const continueRole = element('continue-role')
  const sourcePanel = element('source-panel')
  const refresh = element('refresh-source-config')
  const reportState = element('source-report-state')
  const servicePage = document.body.hasAttribute('data-source-service')
  const pageToken = document.querySelector('meta[name="usage-enrollment-token"]')?.content
  const entryPage = servicePage ? options.servicePageLink(location.href, 'source') : 'index.html'
  const centerPage = servicePage ? options.servicePageLink(location.href, 'center-setup') : ''
  const roleChoicePage = servicePage ? options.servicePageLink(location.href, 'source', true) : `${entryPage}?role=choose`
  // The role save may have happened in the previous iframe document less than a second ago.
  const firstSourceWriteAt = performance.now() + 1000
  const enrollmentMessages = {
    enrollment_invalid: 'The enrollment code is invalid. Copy and paste the full code.',
    enrollment_expired: 'The enrollment code has expired or was already used. Copy a new code from the hub.',
    enrollment_forbidden: 'The hub rejected enrollment. Check that the source is enabled and its network is allowed.',
    enrollment_center_unreachable: 'Could not connect to the hub. Check its receiving address and the source network.',
    enrollment_session_expired: 'The page connection has expired. Reopen source setup and try again.',
    source_starting: 'Waiting for settings to take effect',
    enrollment_busy: 'Another enrollment is in progress. Try again shortly.',
    enrollment_storage_unavailable: 'Could not save local enrollment settings. Check permissions for the Magpie configuration directory.',
    source_update_required: 'The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on the source device.',
    center_update_required: 'The reporting protocol is incompatible. Keep the existing settings and update Usage Hub on the hub.',
  }
  const upgradeLabels = new Map([
    ['source_update_required', 'Source plugin update required'],
    ['center_update_required', 'Hub plugin update required'],
  ])
  const aggregateFailures = new Set(['aggregate_unprotected', 'aggregate_version_unsupported', 'aggregate_invalid', 'aggregate_rebuild_failed'])
  const stateFailures = new Set(['state_read_failed', 'state_write_failed', 'state_invalid', 'state_directory_unavailable', 'state_directory_unprotected'])
  let saved
  let service
  let read = 0
  let previewRead = 0
  let previewTimer
  let statusFeedback
  let previewFeedback
  let statusReading = false
  let settingsReading = false
  let statusExpired = false
  let sourceConfigReady = false
  let nextStatusAt = 0
  let warningPending = false
  let sessionBusy = true
  let savePending = false
  let waitingForRoleAdoption = false

  function updateControls() {
    save.disabled = !sourceConfigReady || sessionBusy || warningPending || savePending
    continueRole.disabled = !saved || sessionBusy || warningPending
    localText(continueRole, () => t(savePending ? 'Read again' : 'Continue'))
    for (const radio of roleChoices) {
      radio.disabled = sessionBusy || warningPending || savePending
    }
    input.readOnly = warningPending || savePending
    refresh.disabled = sessionBusy || warningPending
    refresh.classList.toggle('reading', statusReading || settingsReading)
  }

  function text(id, value) {
    localText(element(id), value)
  }

  function message(id, value) {
    text(id, value)
    element(id).hidden = !value
  }

  function setSourceReady(ready) {
    if (sourceConfigReady === ready) return
    sourceConfigReady = ready
    previewAddress()
    updateControls()
  }

  async function sourceRequest(path, timeout, code) {
    if (!pageToken) throw new Error('enrollment_session_expired')
    const headers = { 'X-Magpie-Usage-Enrollment': pageToken }
    if (code !== undefined) headers['Content-Type'] = 'application/json'
    const response = await fetch(new URL(`api/${path}`, service), {
      method: code === undefined ? 'GET' : 'POST', headers,
      body: code === undefined ? undefined : JSON.stringify({ code }),
      cache: 'no-store', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(timeout),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result) throw new Error(result?.error?.code)
    return result
  }

  function report(label, tone, hint = '') {
    text('source-report-state', label)
    if (tone) reportState.dataset.tone = tone
    else delete reportState.dataset.tone
    message('source-report-hint', hint)
  }

  function displayTime(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? date({ dateStyle: 'medium', timeStyle: 'medium' }).format(Date.parse(value)) : '—'
  }

  function showReportState(status) {
    const issue = status.failure?.code
    if (upgradeLabels.has(issue)) return report(() => t(upgradeLabels.get(issue)), 'error', () => t(enrollmentMessages[issue]))
    if (aggregateFailures.has(issue)) return report(() => t('Local summary database unavailable'), 'error',
      () => t('Keep the existing data and check the local summary database, plugin version, and state directory permissions.'))
    if (stateFailures.has(issue)) return report(() => t('Local state unavailable'), 'error',
      () => t('Keep the existing settings and data. Check the plugin state directory and its permissions.'))
    if (issue === 'source_pending_approval') return report(() => t('Waiting for hub approval'), 'pending', () => t('Approve enrollment in Sources on the hub.'))
    if (issue === 'source_paused' || (!issue && status.syncPhase === 'paused')) return report(() => t('Paused by the hub'), '', () => t('Resume reporting in Sources on the hub.'))
    if (issue === 'source_recovery_required' || (!issue && status.syncPhase === 'recovery_required')) {
      return report(() => t('Recovery required'), 'error', () => t('Open the source details on the hub to see recovery options.'))
    }
    if (issue === 'enrollment_invalid') return report(() => t('Enrollment settings unavailable'), 'error', () => t('Use a new enrollment code from the hub.'))
    if (['report_key_invalid', 'source_binding_mismatch', 'source_mismatch'].includes(issue)) {
      return report(() => t('Reporting credentials unavailable'), 'error', () => t('Generate a new enrollment code for this source on the hub.'))
    }
    if (issue === 'source_address_forbidden') return report(() => t('The hub refused the connection'), 'error', () => t('Check which source networks the hub allows.'))
    if (issue && status.failure.stage === 'source') {
      return report(() => t('Could not read local usage'), 'error', () => t('Check the local Magpie gateway and usage API. The background worker will keep checking.'))
    }
    if (issue && status.failure.stage === 'center' && ['unavailable', 'timeout'].includes(issue)) {
      return report(() => t('Waiting to retry'), 'pending', () => t('Could not connect to the hub. Check the reporting address, the hub listener, and the network.'))
    }
    if (issue) {
      if (status.collectorPhase === 'retrying') return report(() => t('Waiting to retry'), 'pending', () => t('Reporting is incomplete. The background worker will try again.'))
      return report(() => t('Reporting unavailable'), 'error', () => t('Check the status of the source and hub.'))
    }
    if (status.collectorPhase === null) return report(() => t('Not configured'), '', () => t('Paste the enrollment code from the hub.'))
    if (status.collectorPhase !== 'ready') return report(() => t('Connecting…'), 'pending')
    if (status.hasMore || ['backfill', 'rebuilding'].includes(status.syncPhase)) return report(() => t('Sending missed data'), 'pending')
    if (status.lastSyncedAt) return report(() => t('Synced'), 'success')
    report(() => t('Reporting…'), 'pending')
  }

  async function showStatus(waitingForAdoption = false) {
    if (!servicePage || sourcePanel.hidden || options.roleOf(saved) !== 'source') return
    const current = ++read
    statusFeedback?.abort()
    const controller = new AbortController()
    statusFeedback = controller
    const card = element('source-report-card')
    const first = card.hidden
    const finishLoading = options.deferLoading(controller.signal, () => {
      statusReading = true
      updateControls()
      if (first) {
        card.hidden = false
        report(() => t('Loading…'), 'pending')
      }
    })
    try {
      const status = await sourceRequest('source-status', 3500)
      await finishLoading(first)
      if (current !== read || sourcePanel.hidden) return
      card.hidden = false
      statusExpired = false
      const currentSource = status.role === 'source' && status.loadedRevision === (saved.configRevision ?? null)
      const applied = currentSource && Boolean(saved.configRevision) && status.appliedRevision === saved.configRevision
      const repairable = status.phase === 'disabled' || (status.phase === 'blocked' && status.failure?.stage === 'options')
      setSourceReady(applied || (currentSource && repairable))
      text('source-report-address', status.centerAddress ?? '—')
      text('source-report-attempt', () => displayTime(status.lastAttemptAt))
      text('source-report-synced', () => displayTime(status.lastSyncedAt))
      const cleanup = status.cleanupState === 'scheduled' ? () => t('The hub database is scheduled for deletion at {time}.', { time: displayTime(status.cleanupAt) })
        : status.cleanupState === 'deleted' ? () => t('The hub database was deleted.') : status.cleanupState === 'retrying' ? () => t('Hub database cleanup is waiting to retry.')
          : status.cleanupState === 'identity_changed' ? () => t('The hub database was replaced. Check the cleanup status.') : ''
      message('source-report-cleanup', cleanup)
      if (!applied) {
        if (currentSource && status.phase === 'starting') {
          report(() => t('Starting'), 'pending')
        } else if (currentSource && status.phase === 'waiting_lock') {
          report(() => t('Waiting for the previous host to hand over'), 'pending')
        } else if (currentSource && status.phase === 'retrying') {
          report(() => t('Waiting for the local Magpie gateway'), 'pending')
        } else if (currentSource && status.phase === 'blocked') {
          const issue = status.failure?.code
          if (status.failure?.stage === 'source' || upgradeLabels.has(issue) || aggregateFailures.has(issue) || stateFailures.has(issue)) showReportState(status)
          else report(() => t('The background worker is not ready'), 'error', () => t('Check the plugin logs.'))
        } else {
          report(() => t('Waiting for settings to take effect'), 'pending', status.centerAddress ? () => t('The address and times reflect the settings still in use.') : '')
        }
        return
      }
      showReportState(status)
    } catch (error) {
      if (current !== read || sourcePanel.hidden) return
      setSourceReady(false)
      statusExpired = error.message === 'enrollment_session_expired'
      if (waitingForAdoption && !statusExpired) return
      card.hidden = false
      report(() => t('Status unavailable'), 'error', statusExpired && input.value
        ? () => t('The page connection has expired. Keep the enrollment code and reopen the plugin page.')
        : element('source-report-address').textContent !== '—' ? () => t('Showing the last known address and times. Refresh the status.') : () => t('Refresh the status.'))
    } finally {
      void finishLoading()
      if (current === read) {
        statusFeedback = undefined
        statusReading = false
        nextStatusAt = performance.now() + (sourceConfigReady ? 15_000 : 2_000)
        updateControls()
      }
    }
  }

  function previewAddress() {
    clearTimeout(previewTimer)
    previewFeedback?.abort()
    const current = ++previewRead
    const code = input.value.trim()
    const preview = element('source-preview')
    preview.hidden = true
    if (!code || !sourceConfigReady) return
    previewTimer = setTimeout(async () => {
      const controller = new AbortController()
      previewFeedback = controller
      const finishLoading = options.deferLoading(controller.signal, () => {
        preview.hidden = false
        text('source-preview-address', () => t('Loading…'))
      })
      try {
        const { centerAddress } = await sourceRequest('source-enrollment/preview', 3500, code)
        await finishLoading(true)
        if (current === previewRead) {
          preview.hidden = false
          text('source-preview-address', centerAddress)
        }
      } catch (error) {
        if (current !== previewRead) return
        preview.hidden = false
        text('source-preview-address', () => t(upgradeLabels.get(error.message) ?? (error.message === 'enrollment_invalid' ? 'Check the enrollment code' : 'Preview unavailable')))
      } finally { void finishLoading() }
    }, 200)
  }

  const session = options.createSession({
    async get() {
      if (servicePage) return window.usageHubHost.getOptions()
      if (!await window.usageHubLocale.nativeReady) {
        window.usageHubLocale.showHostFailure()
        throw new Error('host_unavailable')
      }
      const href = options.pageServiceLink(window.magpie.service, location.href)
      if (href) service = new URL(href)
      return window.magpie.options.get()
    },
    set: candidate => servicePage ? window.usageHubHost.setOptions(candidate) : window.magpie.options.set(candidate),
  }, state => {
    if (state.saved) saved = state.saved
    sessionBusy = state.writing || state.refreshing || Boolean(state.differences)
    settingsReading = state.refreshing && state.slowReading
    if (state.result === 'loading' && !saved) element('loading-message').hidden = !state.slowReading
    savePending = state.pending
    updateControls()
    const choosing = !rolePanel.hidden
    const feedback = choosing ? 'role-feedback' : 'source-feedback'
    if (state.result === 'writing') message(feedback, choosing ? () => t('Saving the role…') : () => t('Saving settings…'))
    if (state.result === 'confirmed') {
      if (servicePage && options.roleOf(saved) === 'source') {
        input.value = ''
        setSourceReady(false)
        message('source-feedback', '')
        report(() => t('Waiting for settings to take effect'), 'pending')
        if (choosing) {
          waitingForRoleAdoption = true
          message('role-feedback', '')
          location.replace(entryPage)
        } else void observeAdoption(true)
        return
      }
      location.replace(entryPage)
      return
    }
    if (state.result === 'readback_failed') message(feedback, choosing ? () => t('Role save unconfirmed. Select Read again.') : () => t('Settings save unconfirmed. Refresh the status.'))
    if (state.result === 'conflict' || state.result === 'readback_mismatch') {
      session.adoptLatest()
      message(feedback, () => t('Another window updated the settings. Check the role and save again.'))
    }
    if (state.result === 'write_failed' || state.result === 'preflight_failed') {
      message(feedback, choosing ? () => t('Could not save the role. Try again.') : () => t('Could not save local enrollment. Retry with this code, or get a new one if it expires.'))
    }
    if (state.result === 'read_failed') {
      message(choosing ? feedback : sourcePanel.hidden ? 'loading-message' : feedback, () => t('Settings are unavailable. Refresh and try again.'))
    }
    if (state.result === 'loaded' && saved) {
      if (!servicePage || options.roleOf(saved) !== 'source' || sourcePanel.hidden) show()
      else void showStatus()
    }
    if (state.result === 'rebased') {
      if (servicePage && options.roleOf(saved) !== 'source') show()
      else void showStatus()
    }
  })

  function show() {
    const role = options.roleOf(saved)
    const params = new URL(location.href).searchParams
    const requestedChoice = params.get('role') === 'choose' || new URLSearchParams(location.hash.slice(1)).get('role') === 'choose'
    const choosing = !role || requestedChoice
    const nativeService = !servicePage && (service?.href || options.desktopSourceLink(location.href, saved.servicePort))
    if (nativeService && choosing && role) {
      const choice = options.servicePageLink(nativeService, 'source', true)
      if (choice) {
        location.replace(choice)
        return
      }
    }
    if (servicePage && !requestedChoice && role === 'center') {
      location.replace(centerPage)
      return
    }
    if (!choosing && !servicePage && role === 'source') {
      const target = nativeService && options.servicePageLink(nativeService, 'source')
      if (target) {
        location.replace(target)
        return
      }
    }
    const showSource = !choosing && role === 'source'
    rolePanel.hidden = !choosing
    sourcePanel.hidden = !showSource
    if (!showSource) setSourceReady(false)
    element('cancel-role').hidden = !role
    if (servicePage) element('cancel-role').href = role === 'center' ? centerPage : entryPage
    text('source-role-link', () => t('Change device role'))
    element('loading-message').hidden = true
    if (choosing || showSource) {
      element(choosing ? 'role-title' : 'source-title').focus()
      if (showSource) {
        for (const id of ['source-report-group', 'source-enrollment-heading', 'source-enrollment-row', 'source-enrollment-actions']) {
          element(id).hidden = !servicePage
        }
        if (servicePage) {
          void observeAdoption(waitingForRoleAdoption)
          waitingForRoleAdoption = false
        }
        else message('source-feedback', () => t('Source setup is unavailable. Reopen the plugin page.'))
      }
      return
    }
    if (service) {
      const target = new URL(service)
      if (saved.configRevision) target.searchParams.set('revision', saved.configRevision)
      location.replace(target.href)
    }
    else {
      message('loading-message', () => t('Open the usage overview in Magpie Web on the hub.'))
      const target = nativeService && options.servicePageLink(nativeService, 'center-setup')
      if (target) element('settings-link').href = target
      element('settings-link').hidden = false
    }
  }

  async function observeAdoption(waitingForAdoption = false) {
    for (const delay of [0, 600, 1200, 2000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      if (sourcePanel.hidden) return
      await showStatus(waitingForAdoption && delay !== 2000)
    }
  }

  async function confirmCenterSwitch() {
    let hasLedger
    if (servicePage) {
      message('role-feedback', () => t('Checking the hub ledger…'))
      try {
        const status = await options.serviceStatus(service)
        if (status.schema === 'magpie-usage-hub/status-v1' && status.role === 'center'
          && status.appliedRevision === saved.configRevision && status.ready === true && status.phase === 'ready') {
          if (status.ledgerPresent === true) hasLedger = true
          else if (status.ledgerPresent === false && status.failure === null) hasLedger = false
        }
      } catch {}
      message('role-feedback', '')
    }
    if (hasLedger === false) return true

    const dialog = element('switch-confirm')
    element('switch-ledger-present').hidden = hasLedger !== true
    element('switch-ledger-unknown').hidden = hasLedger !== undefined
    dialog.returnValue = 'cancel'
    dialog.showModal()
    await new Promise(resolve => dialog.addEventListener('close', resolve, { once: true }))
    return dialog.returnValue === 'confirm'
  }

  element('role-form').addEventListener('submit', async event => {
    event.preventDefault()
    if (continueRole.disabled || !saved) return
    if (savePending) { await session.refresh(); return }
    const selection = new FormData(event.currentTarget).get('device-role')
    if (selection === 'center') {
      const target = servicePage ? centerPage : options.servicePageLink(service?.href || options.desktopSourceLink(location.href, saved.servicePort), 'center-setup')
      location.assign(target || 'settings.html?setup=1')
      return
    }
    if (selection !== 'source') return
    if (options.roleOf(saved) === 'source') { location.replace(entryPage); return }
    warningPending = true
    updateControls()
    try {
      if (options.centerEnabled(saved) && !await confirmCenterSwitch()) return
      await session.submit({ schema: 2, role: 'source', enabled: true, source: saved.source ?? {} })
    } finally {
      warningPending = false
      updateControls()
    }
  })
  window.addEventListener('hashchange', () => { if (saved) show() })
  input.addEventListener('input', () => {
    input.removeAttribute('aria-invalid')
    if (!savePending) message('source-feedback', '')
    previewAddress()
  })
  refresh.addEventListener('click', () => {
    if (statusExpired && !input.value && !savePending) location.reload()
    else void session.refresh()
  })
  element('source-form').addEventListener('submit', async event => {
    event.preventDefault()
    if (!servicePage || save.disabled || options.roleOf(saved) !== 'source') return
    const code = input.value.trim()
    if (!/^muh1\.[\w-]+$/.test(code)) {
      input.setAttribute('aria-invalid', 'true')
      message('source-feedback', () => t(enrollmentMessages.enrollment_invalid))
      input.focus()
      return
    }
    warningPending = true
    updateControls()
    try {
      message('source-feedback', () => t('Connecting to the hub…'))
      const enrollment = await sourceRequest('source-enrollment', 15_000, code)
      const wait = firstSourceWriteAt - performance.now()
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)))
      await session.submit(options.sourcePatch(enrollment.enrollmentFile, saved.source?.requestTimeoutSec))
    } catch (error) {
      const code = error.message
      if (code === 'source_starting') {
        setSourceReady(false)
        void observeAdoption(true)
      }
      message('source-feedback', Object.hasOwn(enrollmentMessages, code)
        ? () => t(enrollmentMessages[code]) : () => t('Could not save enrollment settings. Try again.'))
      if (code === 'enrollment_invalid' || code === 'enrollment_expired') input.setAttribute('aria-invalid', 'true')
    } finally {
      warningPending = false
      updateControls()
    }
  })
  for (const id of ['role-form', 'source-form']) {
    const form = element(id)
    const submit = () => { if (form.reportValidity()) form.dispatchEvent(new Event('submit', { cancelable: true })) }
    form.querySelector('button[type="submit"]').addEventListener('click', event => { event.preventDefault(); submit() })
    form.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.target.tagName === 'INPUT') {
        event.preventDefault()
        if (!form.querySelector('button[type="submit"]').disabled) submit()
      }
    })
  }
  for (const button of element('switch-confirm').querySelectorAll('button')) {
    button.addEventListener('click', () => element('switch-confirm').close(button.value))
  }
  setInterval(() => {
    if (servicePage && window.usageHubHost.connected && window.usageHubHost.visible && document.visibilityState !== 'hidden'
      && !statusFeedback && performance.now() >= nextStatusAt) void showStatus()
  }, 1_000)

  void (async () => {
    try {
      if (servicePage) {
        service = new URL('./', location.href)
        element('source-role-link').href = roleChoicePage
        element('cancel-role').href = entryPage
      }
      await session.refresh()
    } catch { message('loading-message', () => t('The host has not responded. Reopen the plugin page.')) }
  })()
})()
