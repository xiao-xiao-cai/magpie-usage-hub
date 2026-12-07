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
  const setup = setupService || !config && new URL(location.href).searchParams.get('setup') === '1'
  const setupBack = element('center-setup-back')
  setupBack.hidden = !setup
  if (setupService) setupBack.href = '../../index.html?role=choose'
  const usesPageService = config || setupService
  const listenerFields = ['ingestHost', 'ingestPort', 'sourceAllowedCidrs', 'reportUrl']
  const testButton = element('test-listener')
  const listenerResult = element('listener-result')
  const reportAddress = element('report-address')
  const reportHint = element('report-address-hint')
  const reportAdvanced = element('report-advanced')
  const adminToken = document.querySelector?.('meta[name="usage-admin-token"]')?.content
  const testUrl = usesPageService && /^[0-9a-f]{64}$/u.test(adminToken ?? '')
    && (config?.url('api/center-listener/test') ?? new URL('api/center-listener/test', location.href).href)
  const changeRole = element('change-role')
  if (config) {
    changeRole.href = config.url('../../index.html?role=choose')
    element('local-collection-link').hidden = false
  }
  changeRole.hidden = setup
  element('center-setup-actions').hidden = !setup && !config
  const form = element('settings-form')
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
  let queued
  let saving
  let toastTimer
  let nextWriteAt = 0
  let listenerProbe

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
          await window.magpie.ready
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
      }
    } catch (error) {
      if (error instanceof options.FieldError) inputs[error.field].setAttribute('aria-invalid', 'true')
      listenerMessage(() => t('Enter a valid private IP address and listen port for the hub.'), 'error')
    }
  }

  function hasDraft(values) {
    return Object.entries(options.settingsView(saved)).some(([name, value]) => (values ? values[name] : inputValue(name)) !== value)
  }

  function renderSettings(newSaved, baseline = options.settingsView(saved ?? {})) {
    const previous = listenerDraft()
    for (const [name, value] of Object.entries(options.settingsView(newSaved))) {
      if (saved && inputValue(name) !== baseline[name]) continue
      if (inputs[name].value !== value) inputs[name].value = value
    }
    if (!saved && inputValue('reportUrl')) reportAdvanced.open = true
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
    retry.hidden = !(unsaved && (['write_failed', 'preflight_failed', 'rebased'].includes(result) || result === 'confirmed' && !queued))
    element('settings-recovery').hidden = retry.hidden && reload.hidden && rebase.hidden
    element('settings-fields').disabled = !saved || pending
    form.setAttribute('aria-busy', String(busy))
    const differenceList = element('options-difference')
    differenceList.hidden = !differences
    differenceList.replaceChildren(...(differences ?? []).map(label => {
      const item = document.createElement('li')
      localText(item, () => t(label))
      return item
    }))

    if (Object.hasOwn(failures, result)) message(() => t(failures[result]), true)
    if (result === 'loading') message(() => t('Reading saved settings…'), false, true)
    if (result === 'writing') {
      localText(savedToast, '')
      message(() => t('Saving…'), false, true)
    }
    if (result === 'loaded') message(unsaved ? () => t('Settings refreshed. Your draft is still available.') : '')
    if (result === 'rebased') message(unsaved ? () => t('Latest settings loaded. Review your draft.') : () => t('Latest settings loaded.'))
    if (result === 'confirmed') {
      if (setup) { location.replace(setupService ? '../../index.html' : 'index.html'); return }
      config?.saved(options.revision(saved?.configRevision))
      resetListenerResult()
      message(unsaved ? () => t('You have unsaved changes.') : '')
      if (!unsaved) {
        localText(savedToast, () => t('Saved'))
        clearTimeout(toastTimer)
        toastTimer = setTimeout(() => { localText(savedToast, '') }, 1500)
      }
    }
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

  async function saveQueued() {
    while (queued) {
      if (!setup && !hasDraft(queued.values)) {
        queued = undefined
        message(hasDraft() ? () => t('You have unsaved changes.') : '')
        continue
      }
      const delay = Math.ceil(nextWriteAt - performance.now())
      if (delay > 0) {
        form.setAttribute('aria-busy', 'true')
        message(() => t('Saving…'), false, true)
        await new Promise(resolve => setTimeout(resolve, delay))
        continue
      }
      const { values, requestTimeoutSec } = queued
      let { ingestPort } = queued
      queued = undefined
      try {
        const listener = options.listenerSettings(values.ingestHost, ingestPort)
        const stored = options.settingsView(saved)
        const changed = setup || values.ingestHost !== stored.ingestHost || values.ingestPort !== stored.ingestPort
        if (listener.ingestHost && changed && testUrl) {
          if (values.ingestHost !== inputValue('ingestHost') || values.ingestPort !== inputValue('ingestPort')) continue
          form.setAttribute('aria-busy', 'true')
          const port = await probeListener(listener)
          if (port === undefined) continue
          if (values.ingestHost !== inputValue('ingestHost') || values.ingestPort !== inputValue('ingestPort')) continue
          if (ingestPort === undefined) {
            ingestPort = port
            values.ingestPort = String(port)
            inputs.ingestPort.value = values.ingestPort
            renderAddress()
          }
        }
        const patch = options.settingsPatch({ ...values, requestTimeoutSec, ingestPort })
        if (!setup && !hasDraft(options.settingsView(patch))) {
          renderSettings(saved, values)
          message(hasDraft() ? () => t('You have unsaved changes.') : '')
          continue
        }
        submitted = values
        await session.submit(patch)
        if (snapshot.result === 'confirmed') continue
      } catch (error) {
        if (error instanceof options.FieldError) {
          if (error.field === 'reportUrl') reportAdvanced.open = true
          element(error.field).setAttribute('aria-invalid', 'true')
          message(() => t(error.message), true)
        } else message(() => t('Could not save. Try again.'), true)
      }
      queued = undefined
    }
  }

  function dispatchSubmit() {
    form.dispatchEvent(new Event('submit', { cancelable: true }))
  }

  reload.addEventListener('click', () => void session.refresh())
  rebase.addEventListener('click', session.adoptLatest)
  retry.addEventListener('click', dispatchSubmit)
  resetListenerResult()
  testButton.addEventListener('click', testListener)
  if (setup || config) element('center-setup-actions').querySelector('button').addEventListener('click', event => {
    event.preventDefault()
    dispatchSubmit()
  })
  for (const [id] of config ? [['back-dashboard']] : destinations) {
    const link = element(id)
    link.addEventListener('click', async event => {
      if (!saving || config && (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return
      event.preventDefault()
      await saving
      if (snapshot.result === 'confirmed' && !hasDraft()) {
        await config?.waitForService()
        window.location.assign(link.href)
      }
    }, true)
  }
  for (const [name, input] of Object.entries(inputs)) {
    input.addEventListener('input', () => {
      input.removeAttribute('aria-invalid')
      if (name === 'ingestHost' || name === 'ingestPort') resetListenerResult()
      if (name === 'ingestHost' || name === 'ingestPort' || name === 'reportUrl') renderAddress()
      if (saved && !saving && !snapshot.differences && !snapshot.pending) message(hasDraft() ? () => t('You have unsaved changes.') : '')
    })
    if (!setup) input.addEventListener('change', () => {
      if (!saved) return
      const stored = options.settingsView(saved)
      if (config && listenerFields.some(field => inputValue(field) !== stored[field])) return
      dispatchSubmit()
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
    if (!saved || snapshot.refreshing || snapshot.pending || snapshot.differences) return
    queued = {
      values: Object.fromEntries(Object.keys(inputs).map(name => [name, inputValue(name)])),
      requestTimeoutSec: inputs.requestTimeoutSec.valueAsNumber, ingestPort: inputPort(),
    }
    if (!saving) saving = saveQueued().finally(() => {
      saving = undefined
      form.setAttribute('aria-busy', String(snapshot.writing || snapshot.refreshing))
    })
  })
  if (config) {
    config.register('settings', { enter() {
      if (!saving && !snapshot?.refreshing && !snapshot?.differences && (!saved || !hasDraft() || snapshot.pending)) void session.refresh()
    } })
  } else void session.refresh()
})()
