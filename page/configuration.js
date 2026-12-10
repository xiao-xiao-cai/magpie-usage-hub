(function setup() {
  if (!document.getElementById('settings-form')) {
    document.addEventListener('DOMContentLoaded', setup, { once: true })
    return
  }
  const { t, text: localText } = window.usageHubLocale
  const options = usageHubOptions
  const config = window.usageHubConfig
  const element = id => document.getElementById(id)
  const inputs = Object.fromEntries(Object.keys(options.settingsView({})).map(name => [name, element(name)]))
  const setupService = document.body?.hasAttribute('data-center-setup-service')
  const desktopPage = setupService && document.body?.hasAttribute('data-desktop-service')
  const setup = setupService || !config && new URL(location.href).searchParams.get('setup') === '1'
  const setupBack = element('center-setup-back')
  setupBack.hidden = !setup
  if (setupService) setupBack.href = options.servicePageLink(location.href, 'source', true)
  const usesPageService = config || setupService
  const service = usesPageService ? new URL(config?.url('./') ?? './', location.href) : null
  const testButton = element('test-listener')
  const listenerResult = element('listener-result')
  const reportAddress = element('report-address')
  const reportHint = element('report-address-hint')
  const reportAdvanced = element('report-advanced')
  const adminToken = document.querySelector?.('meta[name="usage-admin-token"]')?.content
  const testUrl = usesPageService && /^[0-9a-f]{64}$/u.test(adminToken ?? '')
    && (config?.url('api/center-listener/test') ?? new URL('api/center-listener/test', location.href).href)
  const changeRole = element('change-role')
  if (usesPageService) changeRole.href = options.servicePageLink(location.href, 'source', true)
  const form = element('settings-form')
  const saveButton = element('save-settings')
  const continueLink = element('continue-to-sources')
  const leaveDialog = element('settings-leave-dialog')
  const retry = element('retry-save')
  const reload = element('reload-options')
  const rebase = element('rebase-options')
  const settingsMessage = element('settings-message')
  const savedToast = element('settings-saved')
  if (config) element('configuration-workspace').append(savedToast)
  const destinations = [['return-dashboard', 'dashboard'], ['sources-link', 'sources'], ['diagnostic-link', 'status']]
  const optionsWriteIntervalMs = 1000
  let saved
  let snapshot
  let submitted
  let saving
  let toastTimer
  let nextWriteAt = 0
  let listenerProbe
  let runtime
  let statusRequest
  let statusFailures = 0
  let statusTimer
  let leaving

  const failures = {
    read_failed: 'Could not read settings. Try again or reopen the plugin page.',
    preflight_failed: 'Could not read the latest settings before saving. Your draft is still available. Try again.',
    write_failed: 'Could not save. Your draft is still available. Try again.',
    readback_failed: 'The save result is unconfirmed. Read the settings again.',
    readback_mismatch: 'The saved values differ from this submission. Review the changes. Your draft is still available.',
    conflict: 'Another session changed the settings. Review the changes. Your draft is still available.',
  }

  async function readOptions() {
    let timer
    try {
      return await Promise.race([
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('bridge_timeout')), 12_000) }),
        Promise.resolve().then(async () => {
          if (usesPageService) return window.usageHubHost.getOptions()
          if (!await window.usageHubLocale.nativeReady) {
            window.usageHubLocale.showHostFailure()
            throw new Error('host_unavailable')
          }
          return window.magpie.options.get()
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function message(text, alert = false, pending = false) {
    localText(settingsMessage, text)
    settingsMessage.toggleAttribute('data-alert', alert)
    if (pending) settingsMessage.setAttribute('data-tone', 'pending')
    else settingsMessage.removeAttribute('data-tone')
    if (alert) localText(savedToast, '')
  }

  function inputValue(name) {
    return inputs[name].value
  }

  function inputPort() {
    return inputValue('ingestPort') === '' && !inputs.ingestPort.validity?.badInput ? undefined : inputs.ingestPort.valueAsNumber
  }

  function listenerDraft() {
    return { ingestHost: inputValue('ingestHost'), ingestPort: inputPort(), reportUrl: inputValue('reportUrl') }
  }

  function renderAddress() {
    const draft = listenerDraft()
    let address = ''
    let hint = ''
    try { address = options.reportAddress(draft) }
    catch { hint = 'Check the listen IP, port, and override address.' }
    reportAddress.textContent = address || '—'
    localText(reportHint, address ? () => t('Used to generate enrollment codes after saving.') : hint ? () => t(hint) : '')
    reportHint.hidden = !reportHint.textContent
  }

  function listenerMessage(text, tone) {
    localText(listenerResult, text)
    if (tone) listenerResult.setAttribute('data-tone', tone)
    else listenerResult.removeAttribute('data-tone')
  }

  function resetListenerResult() {
    listenerProbe?.abort()
    listenerProbe = undefined
    testButton.disabled = !testUrl
    listenerMessage(testUrl ? '' : () => t('Test the port in Magpie Web.'))
  }

  async function probeListener(listener) {
    listenerProbe?.abort()
    const probe = new AbortController()
    listenerProbe = probe
    testButton.disabled = true
    listenerMessage(() => t('Testing the port…'), 'pending')
    const results = {
      available: ['The port is available. The hub can listen on this address.', 'success'],
      active: ['This plugin is already listening on this address and port.', 'success'],
      occupied: ['The port is in use on this address. Choose another port.', 'error'],
      address_unavailable: ['This IP is not assigned to the hub device. Check the hub\'s private IP.', 'error'],
      permission_denied: ['The hub cannot listen on this port. Choose another port.', 'error'],
      no_available_port: ['No available port was found. Enter a listen port manually.', 'error'],
    }
    const unavailable = 'Could not test the port. Try again or reopen the plugin page.'
    try {
      const response = await fetch(testUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Magpie-Usage-Admin': adminToken }, body: JSON.stringify(listener),
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([probe.signal, AbortSignal.timeout(5000)]),
      })
      if (!response.ok) throw new Error('listener_test_unavailable')
      const result = await response.json()
      if (listenerProbe === probe) {
        const [notice, tone] = Object.hasOwn(results, result?.status) ? results[result.status] : [unavailable, 'error']
        listenerMessage(() => t(notice), tone)
        if (tone === 'success') {
          const port = listener.ingestPort ?? result.port
          if (Number.isInteger(port) && port >= 1 && port <= 65535) return port
          listenerMessage(() => t(unavailable), 'error')
        }
      }
    } catch {
      if (listenerProbe === probe) listenerMessage(() => t(unavailable), 'error')
    } finally {
      if (listenerProbe === probe) {
        listenerProbe = undefined
        testButton.disabled = false
      }
    }
  }

  async function testListener() {
    if (!testUrl || listenerProbe || saving || !saved) return
    const draft = listenerDraft()
    try {
      const listener = options.listenerSettings(draft.ingestHost, draft.ingestPort)
      if (!listener.ingestHost) throw new options.FieldError('ingestHost', 'Enter the hub\'s private IP address first.')
      const port = await probeListener(listener)
      if (port !== undefined && listener.ingestPort === undefined) {
        inputs.ingestPort.value = String(port)
        renderAddress()
        message(() => t('You have unsaved changes.'))
        updateActions()
      }
    } catch (error) {
      if (error instanceof options.FieldError) inputs[error.field].setAttribute('aria-invalid', 'true')
      listenerMessage(() => t('Enter a valid private IP address and listen port for the hub.'), 'error')
    }
  }

  function hasDraft(values) {
    return Object.entries(options.settingsView(saved)).some(([name, value]) => (values ? values[name] : inputValue(name)) !== value)
  }

  function applied() {
    return options.centerEnabled(saved) && runtime?.schema === 'magpie-usage-hub/status-v1'
      && runtime.role === 'center' && runtime.ready === true && runtime.phase === 'ready'
      && runtime.appliedRevision === saved.configRevision
  }

  function updateActions() {
    const dirty = saved && hasDraft()
    const busy = saving || snapshot?.writing || snapshot?.refreshing
    const uncertain = snapshot?.pending || snapshot?.differences || snapshot?.result === 'read_failed'
    const ready = !uncertain && applied()
    const savedCenter = options.centerEnabled(saved) && options.revision(saved?.configRevision)
    if (desktopPage) {
      const roleVisible = Boolean(savedCenter && runtime?.loadedRevision === saved.configRevision)
      setupBack.hidden = roleVisible
      element('device-role-group').hidden = !roleVisible
      element('desktop-center-hint').hidden = !savedCenter
    }
    saveButton.disabled = !saved || Boolean(busy || uncertain) || !dirty && Boolean(savedCenter)
    continueLink.hidden = !config || !ready || Boolean(dirty || busy)
    element('settings-fields').disabled = !saved || Boolean(saving || snapshot?.pending)
    const status = element('settings-runtime')
    const showStatus = service && savedCenter && !uncertain && !dirty
    const statusUnavailable = statusFailures >= 3 || runtime?.loadedRevision === saved?.configRevision && runtime?.phase === 'blocked'
    localText(status, showStatus ? () => t(ready ? 'Settings applied' : statusUnavailable ? 'Status unavailable' : 'Waiting for settings to take effect') : '')
    if (showStatus) status.setAttribute('data-tone', ready ? 'success' : statusUnavailable ? 'error' : 'pending')
    else status.removeAttribute('data-tone')
    element('receiver-status-row').hidden = !ready
    const listener = element('settings-receiver-status')
    const state = runtime?.receiverStatus
    localText(listener, () => state === 'listening' ? t('Listening') : state === 'disabled' ? t('Disabled') : state === 'unavailable' ? t('The reporting listener is unavailable. Retrying the saved port.') : '—')
    if (state === 'listening' || state === 'unavailable') listener.setAttribute('data-tone', state === 'listening' ? 'success' : 'error')
    else listener.removeAttribute('data-tone')
  }

  async function checkAdoption() {
    const revision = options.revision(saved?.configRevision)
    if (!service || !options.centerEnabled(saved) || !revision || config && !config.isActive('settings')) return false
    if (statusRequest?.revision === revision) return statusRequest.promise
    const request = { revision }
    statusRequest = request
    request.promise = (async () => {
      try {
        const status = await options.serviceStatus(service)
        if (statusRequest !== request || saved?.configRevision !== revision) return false
        runtime = status
        statusFailures = 0
      } catch {
        if (statusRequest !== request || saved?.configRevision !== revision) return false
        runtime = undefined
        statusFailures++
      } finally {
        if (statusRequest === request) statusRequest = undefined
      }
      updateActions()
      if (applied() && setupService && !desktopPage && !hasDraft() && !snapshot.pending && !snapshot.differences && !leaving) {
        location.replace(new URL('configuration/#view=settings', service).href)
      }
      return applied()
    })()
    return request.promise
  }

  async function waitForAdoption() {
    if (!service) return true
    for (const delay of [0, 400, 800, 1600, 2400]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      if (await checkAdoption()) return true
    }
    return false
  }

  function startStatus() {
    if (!service) return
    statusTimer ??= setInterval(() => { if (!document.hidden && window.usageHubHost.connected && window.usageHubHost.visible) void checkAdoption() }, 2000)
  }

  function renderSettings(newSaved, baseline = options.settingsView(saved ?? {})) {
    const previous = listenerDraft()
    for (const [name, value] of Object.entries(options.settingsView(newSaved))) {
      if (saved && inputValue(name) !== baseline[name]) continue
      if (inputs[name].value !== value) inputs[name].value = value
    }
    if (!saved && inputValue('reportUrl')) reportAdvanced.open = true
    if (saved?.configRevision !== newSaved.configRevision) {
      runtime = undefined
      statusFailures = 0
    }
    saved = newSaved
    renderAddress()
    if (previous.ingestHost !== inputValue('ingestHost') || !Object.is(previous.ingestPort, inputPort())) resetListenerResult()
  }

  function updateDiagnosticLink() {
    const revision = options.revision(saved?.configRevision)
    if (config) {
      if (saved) config.setRevision(revision)
      return
    }
    if (setup) return
    const href = saved && options.pageServiceLink(window.magpie?.service, window.location.href)
    if (!href) return
    const back = options.dashboardSearch(new URL(window.location.href).searchParams.get('back'))
    for (const [id, view] of destinations) {
      const url = new URL(view === 'dashboard' ? './' : 'configuration/', href)
      if (back) url.searchParams.set('back', back)
      if (view === 'dashboard' && revision) url.searchParams.set('revision', revision)
      if (view !== 'dashboard') {
        const fragment = new URLSearchParams({ view })
        if (view === 'status' && revision) fragment.set('revision', revision)
        url.hash = fragment.toString()
      }
      element(id).href = url.href
      element(id).hidden = false
    }
  }

  function render(state) {
    snapshot = state
    const { result, differences, refreshing, writing, pending } = state
    if (result === 'confirmed') {
      renderSettings(state.saved, submitted)
      submitted = undefined
    } else if (state.saved && state.saved !== saved) renderSettings(state.saved)
    if (!desktopPage) element('device-role-group').hidden = setup || !options.centerEnabled(saved)
    updateDiagnosticLink()
    const busy = writing || refreshing
    if (saved && setup && !setupService) {
      const href = options.pageServiceLink(window.magpie?.service, location.href)
      if (href) { location.replace(new URL('?view=center-setup', href).href); return }
    }
    if (saved && !config && !setup && !options.centerEnabled(saved)) { location.replace('index.html'); return }
    reload.hidden = result !== 'read_failed' && result !== 'readback_failed'
    rebase.hidden = !differences
    rebase.disabled = busy
    const unsaved = saved && hasDraft()
    retry.hidden = !(unsaved && ['write_failed', 'preflight_failed', 'rebased'].includes(result))
    element('settings-recovery').hidden = retry.hidden && reload.hidden && rebase.hidden
    element('settings-fields').hidden = !saved && refreshing
    element('center-guide').hidden = element('settings-fields').hidden
    element('settings-loading').hidden = !refreshing || !state.slowReading || Boolean(saved)
    form.setAttribute('aria-busy', String(busy))
    const differenceList = element('options-difference')
    differenceList.hidden = !differences
    differenceList.replaceChildren(...(differences ?? []).map(label => {
      const item = document.createElement('li')
      localText(item, () => t(label))
      return item
    }))

    if (Object.hasOwn(failures, result)) message(() => t(failures[result]), true)
    if (result === 'writing') {
      localText(savedToast, '')
      message(() => t('Saving…'), false, true)
    }
    if (result === 'loaded') message(unsaved ? () => t('Settings refreshed. Your draft is still available.') : '')
    if (result === 'rebased') message(unsaved ? () => t('Latest settings loaded. Review your draft.') : () => t('Latest settings loaded.'))
    if (result === 'confirmed') {
      if (setup && !setupService) { location.replace('index.html'); return }
      config?.saved(options.revision(saved?.configRevision))
      resetListenerResult()
      message(unsaved ? () => t('You have unsaved changes.') : '')
      if (!unsaved) {
        localText(savedToast, () => t('Saved'))
        clearTimeout(toastTimer)
        toastTimer = setTimeout(() => { localText(savedToast, '') }, 1500)
      }
    }
    updateActions()
    if (['loaded', 'confirmed', 'rebased'].includes(result)) void checkAdoption()
  }

  const session = options.createSession({
    get: readOptions,
    submit: config?.submitOptions,
    async set(candidate) {
      try {
        if (usesPageService) await window.usageHubHost.setOptions(candidate)
        else await window.magpie.options.set(candidate)
      } finally {
        if (!usesPageService) nextWriteAt = performance.now() + optionsWriteIntervalMs
      }
    },
  }, render)

  function saveDraft() {
    if (saving) return saving
    if (!saved || snapshot.refreshing || snapshot.pending || snapshot.differences || snapshot.result === 'read_failed') return Promise.resolve(false)
    if (saveButton.disabled) return Promise.resolve(!hasDraft() && options.centerEnabled(saved))
    const values = Object.fromEntries(Object.keys(inputs).map(name => [name, inputValue(name)]))
    const requestTimeoutSec = inputs.requestTimeoutSec.valueAsNumber
    let ingestPort = inputPort()
    saving = (async () => {
      const delay = Math.ceil(nextWriteAt - performance.now())
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      try {
        const listener = options.listenerSettings(values.ingestHost, ingestPort)
        const stored = options.settingsView(saved)
        const changed = !options.centerEnabled(saved) || values.ingestHost !== stored.ingestHost || values.ingestPort !== stored.ingestPort
        if (listener.ingestHost && changed && testUrl) {
          const port = await probeListener(listener)
          if (port === undefined) return false
          if (ingestPort === undefined) {
            ingestPort = port
            values.ingestPort = String(port)
            inputs.ingestPort.value = values.ingestPort
            renderAddress()
          }
        }
        const patch = options.settingsPatch({ ...values, requestTimeoutSec, ingestPort })
        if (!setup && options.centerEnabled(saved) && options.revision(saved?.configRevision) && !hasDraft(options.settingsView(patch))) {
          renderSettings(saved, values)
          message(hasDraft() ? () => t('You have unsaved changes.') : '')
          return !hasDraft()
        }
        submitted = values
        await session.submit(patch)
        return snapshot.result === 'confirmed' && !hasDraft()
      } catch (error) {
        if (error instanceof options.FieldError) {
          if (error.field === 'reportUrl') reportAdvanced.open = true
          element(error.field).setAttribute('aria-invalid', 'true')
          message(() => t(error.message), true)
        } else message(() => t('Could not save. Try again.'), true)
      }
      return false
    })().finally(() => {
      saving = undefined
      form.setAttribute('aria-busy', String(snapshot.writing || snapshot.refreshing))
      updateActions()
    })
    form.setAttribute('aria-busy', 'true')
    updateActions()
    return saving
  }

  function dispatchSubmit() {
    form.dispatchEvent(new Event('submit', { cancelable: true }))
  }

  reload.addEventListener('click', () => void session.refresh())
  rebase.addEventListener('click', session.adoptLatest)
  retry.addEventListener('click', dispatchSubmit)
  resetListenerResult()
  testButton.addEventListener('click', testListener)
  saveButton.addEventListener('click', event => {
    event.preventDefault()
    dispatchSubmit()
  })
  function needsLeave() {
    return Boolean(saving || saved && (hasDraft() || snapshot.pending || snapshot.differences))
  }

  function confirmLeave() {
    leaving ??= (async () => {
      if (saving && await saving && !needsLeave()) return waitForAdoption()
      if (snapshot.pending) { reload.focus(); return false }
      if (!needsLeave()) return true
      leaveDialog.returnValue = 'cancel'
      leaveDialog.showModal()
      await new Promise(resolve => leaveDialog.addEventListener('close', resolve, { once: true }))
      if (leaveDialog.returnValue === 'save') return await saveDraft() && await waitForAdoption()
      if (leaveDialog.returnValue !== 'discard') return false
      if (snapshot.differences) session.adoptLatest()
      for (const [name, value] of Object.entries(options.settingsView(saved))) {
        inputs[name].value = value
        inputs[name].removeAttribute('aria-invalid')
      }
      renderAddress()
      resetListenerResult()
      message('')
      updateActions()
      return true
    })().finally(() => { leaving = undefined })
    return leaving
  }

  for (const [id, value] of [['settings-keep-editing', 'cancel'], ['settings-discard', 'discard'], ['settings-save-leave', 'save']]) {
    element(id).addEventListener('click', () => leaveDialog.close(value))
  }

  const navigationIds = config ? ['sources-link', 'status-link', 'back-dashboard'] : destinations.map(([id]) => id)
  for (const id of [...navigationIds, 'change-role', 'center-setup-back']) {
    const link = element(id)
    link.addEventListener('click', async event => {
      if (config && !config.isActive('settings') || !needsLeave() || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      if (leaving) return
      if (await confirmLeave()) window.location.assign(link.href)
    }, true)
  }
  for (const [name, input] of Object.entries(inputs)) {
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid')
      if (name === 'ingestHost' || name === 'ingestPort') resetListenerResult()
      if (name === 'ingestHost' || name === 'ingestPort' || name === 'reportUrl') renderAddress()
      if (saved && !saving && !snapshot.differences && !snapshot.pending) message(hasDraft() ? () => t('You have unsaved changes.') : '')
      updateActions()
    })
  }
  form.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.target.tagName === 'INPUT'
      && event.target.type !== 'radio') {
      event.preventDefault()
      dispatchSubmit()
    }
  })
  form.addEventListener('submit', event => {
    event.preventDefault()
    void saveDraft()
  })
  if (config) {
    config.register('settings', {
      enter() {
        startStatus()
        if (!saving && !snapshot?.refreshing && !snapshot?.differences && (!saved || !hasDraft() || snapshot.pending)) void session.refresh()
      },
      leave() { clearInterval(statusTimer); statusTimer = undefined; statusRequest = undefined },
      needsLeave, confirmLeave,
    })
  } else { startStatus(); void session.refresh() }
})()
