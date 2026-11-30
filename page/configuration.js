(function setup() {
  if (!document.getElementById('settings-form')) {
    document.addEventListener('DOMContentLoaded', setup, { once: true })
    return
  }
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
    read_failed: '暂时无法读取设置。请重试，或重新打开插件页。',
    preflight_failed: '提交前无法读取最新设置。草稿已保留，请重试。',
    write_failed: '提交失败。草稿已保留，请重试。',
    readback_failed: '提交结果待确认。请重新读取设置。',
    readback_mismatch: '读回值与本次提交不一致。请核对更新项，草稿已保留。',
    conflict: '其他会话已更新设置。请核对更新项，草稿已保留。',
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
    settingsMessage.textContent = text
    settingsMessage.toggleAttribute('data-alert', alert)
    if (pending) settingsMessage.setAttribute('data-tone', 'pending')
    else settingsMessage.removeAttribute('data-tone')
    if (alert) savedToast.textContent = ''
  }

  function inputValue(name) {
    return inputs[name].value
  }

  function listenerDraft() {
    return { ingestHost: inputValue('ingestHost'), ingestPort: inputs.ingestPort.valueAsNumber, reportUrl: inputValue('reportUrl') }
  }

  function renderAddress() {
    const draft = listenerDraft()
    let address = ''
    let hint = ''
    try { address = options.reportAddress(draft) }
    catch { hint = '请核对监听 IP、端口和覆盖地址。' }
    reportAddress.textContent = address || '—'
    reportHint.textContent = address ? '保存后用于生成接入码。' : hint
    reportHint.hidden = !reportHint.textContent
  }

  function listenerMessage(text, tone) {
    listenerResult.textContent = text
    if (tone) listenerResult.setAttribute('data-tone', tone)
    else listenerResult.removeAttribute('data-tone')
  }

  function resetListenerResult() {
    listenerProbe?.abort()
    listenerProbe = undefined
    testButton.disabled = !testUrl
    listenerMessage(testUrl ? '' : '请在 Magpie Web 中测试端口。')
  }

  async function testListener() {
    if (!testUrl || listenerProbe || !saved) return
    const draft = listenerDraft()
    let listener
    try {
      listener = options.listenerSettings(draft.ingestHost, draft.ingestPort)
      if (!listener.ingestHost) throw new options.FieldError('ingestHost', '请先填写中心的私网 IP。')
    } catch (error) {
      if (error instanceof options.FieldError) inputs[error.field].setAttribute('aria-invalid', 'true')
      listenerMessage('请输入有效的中心私网 IP 和监听端口。', 'error')
      return
    }

    const probe = new AbortController()
    listenerProbe = probe
    testButton.disabled = true
    listenerMessage('正在测试端口…', 'pending')
    const results = {
      available: ['端口可用。中心可以监听此地址。', 'success'],
      active: ['此地址和端口已由本插件监听。', 'success'],
      occupied: ['此地址的端口已被占用。请换一个端口。', 'error'],
      address_unavailable: ['中心设备没有这个监听 IP。请核对中心的私网 IP。', 'error'],
      permission_denied: ['中心服务没有权限监听此端口。请换一个端口。', 'error'],
    }
    const unavailable = '暂时无法测试端口。请重试或重新打开插件页。'
    try {
      const response = await fetch(testUrl, { method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Magpie-Usage-Admin': adminToken }, body: JSON.stringify(listener),
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.any([probe.signal, AbortSignal.timeout(5000)]),
      })
      if (!response.ok) throw new Error('listener_test_unavailable')
      const result = await response.json()
      if (listenerProbe === probe) listenerMessage(...(Object.hasOwn(results, result?.status) ? results[result.status] : [unavailable, 'error']))
    } catch {
      if (listenerProbe === probe) listenerMessage(unavailable, 'error')
    } finally {
      if (listenerProbe === probe) {
        listenerProbe = undefined
        testButton.disabled = false
      }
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
    if (previous.ingestHost !== inputValue('ingestHost') || !Object.is(previous.ingestPort, inputs.ingestPort.valueAsNumber)) resetListenerResult()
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
      item.textContent = label
      return item
    }))

    if (Object.hasOwn(failures, result)) message(failures[result], true)
    if (result === 'loading') message('正在读取已保存设置…', false, true)
    if (result === 'writing') {
      savedToast.textContent = ''
      message('正在保存…', false, true)
    }
    if (result === 'loaded') message(unsaved ? '设置已刷新。草稿已保留。' : '')
    if (result === 'rebased') message(unsaved ? '已读取最新设置。请核对保留的草稿。' : '已读取最新设置。')
    if (result === 'confirmed') {
      if (setup) { location.replace(setupService ? '../../index.html' : 'index.html'); return }
      config?.saved(options.revision(saved?.configRevision))
      resetListenerResult()
      message(unsaved ? '有未保存的更改。' : '')
      if (!unsaved) {
        savedToast.textContent = '已保存'
        clearTimeout(toastTimer)
        toastTimer = setTimeout(() => { savedToast.textContent = '' }, 1500)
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
        message(hasDraft() ? '有未保存的更改。' : '')
        continue
      }
      const delay = Math.ceil(nextWriteAt - performance.now())
      if (delay > 0) {
        form.setAttribute('aria-busy', 'true')
        message('正在保存…', false, true)
        await new Promise(resolve => setTimeout(resolve, delay))
        continue
      }
      const { values, requestTimeoutSec, ingestPort } = queued
      queued = undefined
      try {
        const patch = options.settingsPatch({ ...values, requestTimeoutSec, ingestPort })
        if (!setup && !hasDraft(options.settingsView(patch))) {
          renderSettings(saved, values)
          message(hasDraft() ? '有未保存的更改。' : '')
          continue
        }
        submitted = values
        await session.submit(patch)
        if (snapshot.result === 'confirmed') continue
      } catch (error) {
        if (error instanceof options.FieldError) {
          if (error.field === 'reportUrl') reportAdvanced.open = true
          element(error.field).setAttribute('aria-invalid', 'true')
          message(error.message, true)
        } else message('暂时无法保存，请重试。', true)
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
      if (saved && !saving && !snapshot.differences && !snapshot.pending) message(hasDraft() ? '有未保存的更改。' : '')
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
      requestTimeoutSec: inputs.requestTimeoutSec.valueAsNumber, ingestPort: inputs.ingestPort.valueAsNumber,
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
