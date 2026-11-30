(function setup() {
  if (!document.getElementById('source-form')) {
    document.addEventListener('DOMContentLoaded', setup, { once: true })
    return
  }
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
  const entryPage = servicePage ? '../../index.html' : 'index.html'
  // The role save may have happened in the previous iframe document less than a second ago.
  const firstSourceWriteAt = performance.now() + 1000
  const enrollmentMessages = {
    enrollment_invalid: '接入码格式不正确，请完整复制后粘贴。',
    enrollment_expired: '接入码已过期或已使用。请在中心重新复制接入码。',
    enrollment_forbidden: '中心拒绝接入。请核对来源是否启用，以及中心允许的来源网段。',
    enrollment_center_unreachable: '暂时无法连接中心，请核对中心接收地址和来源的网络。',
    enrollment_session_expired: '页面连接已过期，请重新打开来源配置后重试。',
    enrollment_busy: '正在处理另一笔接入，请稍后重试。',
    enrollment_storage_unavailable: '暂时无法保存本机接入配置，请核对 Magpie 配置目录权限。',
  }
  let saved
  let service
  let read = 0
  let previewRead = 0
  let previewTimer
  let statusExpired = false
  let warningPending = false
  let sessionBusy = true
  let savePending = false

  function updateControls() {
    save.disabled = sessionBusy || warningPending || savePending
    continueRole.disabled = !saved || sessionBusy || warningPending
    continueRole.textContent = savePending ? '重新读取' : '继续'
    for (const radio of roleChoices) {
      radio.disabled = sessionBusy || warningPending || savePending
    }
    input.readOnly = warningPending
    refresh.disabled = sessionBusy || warningPending
  }

  function text(id, value) {
    const node = element(id)
    if (node.textContent !== value) node.textContent = value
  }

  function message(id, value) {
    text(id, value)
    element(id).hidden = !value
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
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : '—'
  }

  function showReportState(status) {
    const issue = status.failure?.code
    if (issue === 'source_pending_approval') return report('等待中心批准', 'pending', '请在中心的来源管理中批准接入。')
    if (issue === 'source_paused' || (!issue && status.syncPhase === 'paused')) return report('中心已暂停', '', '可在中心的来源管理中恢复上报。')
    if (issue === 'source_recovery_required' || (!issue && status.syncPhase === 'recovery_required')) {
      return report('需要恢复', 'error', '请在中心的来源详情中查看恢复选项。')
    }
    if (issue === 'enrollment_invalid') return report('接入配置不可用', 'error', '请使用中心重新生成的接入码。')
    if (['report_key_invalid', 'source_binding_mismatch', 'source_mismatch'].includes(issue)) {
      return report('上报凭据不可用', 'error', '请在中心为此来源重新生成接入码。')
    }
    if (issue === 'source_address_forbidden') return report('中心拒绝连接', 'error', '请核对中心允许上报的来源网段。')
    if (issue && status.failure.stage === 'source') {
      return report('本机读取失败', 'error', '请核对本机 Magpie 网关和用量接口。后台会继续检查。')
    }
    if (issue && status.failure.stage === 'center' && ['unavailable', 'timeout'].includes(issue)) {
      return report('等待重试', 'pending', '暂时无法连接中心。请核对上报地址、中心监听和网络。')
    }
    if (issue) {
      if (status.collectorPhase === 'retrying') return report('等待重试', 'pending', '上报暂未完成，后台将重试。')
      return report('上报暂不可用', 'error', '请核对来源和中心的运行状态。')
    }
    if (status.collectorPhase === null) return report('未配置', '', '请粘贴中心提供的接入码。')
    if (status.collectorPhase !== 'ready') return report('正在连接…', 'pending')
    if (status.hasMore || ['backfill', 'rebuilding'].includes(status.syncPhase)) return report('正在补传', 'pending')
    if (status.lastSyncedAt) return report('已同步', 'success')
    report('正在上报…', 'pending')
  }

  async function showStatus() {
    if (!servicePage || sourcePanel.hidden || options.roleOf(saved) !== 'source') return
    const current = ++read
    try {
      const status = await sourceRequest('source-status', 3500)
      if (current !== read || sourcePanel.hidden) return
      statusExpired = false
      text('source-report-address', status.centerAddress ?? '—')
      text('source-report-attempt', displayTime(status.lastAttemptAt))
      text('source-report-synced', displayTime(status.lastSyncedAt))
      const cleanup = status.cleanupState === 'scheduled' ? `中心数据库预计于 ${displayTime(status.cleanupAt)} 删除。`
        : status.cleanupState === 'deleted' ? '已删除中心数据库。' : status.cleanupState === 'retrying' ? '中心数据库清理待重试。'
          : status.cleanupState === 'identity_changed' ? '中心数据库已更换，请核对清理状态。' : ''
      message('source-report-cleanup', cleanup)
      if (status.role !== 'source' || status.appliedRevision !== saved.configRevision) {
        if (status.loadedRevision === saved.configRevision && ['blocked', 'retrying'].includes(status.phase)) {
          if (status.failure?.stage === 'source') showReportState(status)
          else report('后台暂未就绪', 'error', '请查看插件日志。')
        } else {
          report('等待配置生效', 'pending', status.centerAddress ? '地址和时间来自后台仍在使用的配置。' : '')
        }
        return
      }
      showReportState(status)
    } catch (error) {
      if (current !== read || sourcePanel.hidden) return
      statusExpired = error.message === 'enrollment_session_expired'
      report('状态暂不可用', 'error', statusExpired && input.value
        ? '页面连接已过期。请保留接入码，重新打开插件页。'
        : element('source-report-address').textContent !== '—' ? '当前显示上次读到的地址和时间。请刷新状态。' : '请刷新状态。')
    }
  }

  function previewAddress() {
    clearTimeout(previewTimer)
    const current = ++previewRead
    const code = input.value.trim()
    element('source-preview').hidden = !code
    text('source-preview-address', code ? '正在读取…' : '—')
    if (!code) return
    previewTimer = setTimeout(async () => {
      try {
        const { centerAddress } = await sourceRequest('source-enrollment/preview', 3500, code)
        if (current === previewRead) text('source-preview-address', centerAddress)
      } catch (error) {
        if (current !== previewRead) return
        text('source-preview-address', error.message === 'enrollment_invalid' ? '请核对接入码' : '暂时无法预览')
      }
    }, 200)
  }

  const session = options.createSession({
    get: () => servicePage ? window.usageHubHost.getOptions() : window.magpie.options.get(),
    set: candidate => servicePage ? window.usageHubHost.setOptions(candidate) : window.magpie.options.set(candidate),
  }, state => {
    if (state.saved) saved = state.saved
    sessionBusy = state.writing || state.refreshing || Boolean(state.differences)
    savePending = state.pending
    updateControls()
    const choosing = !rolePanel.hidden
    const feedback = choosing ? 'role-feedback' : 'source-feedback'
    if (state.result === 'writing') message(feedback, choosing ? '正在保存角色…' : '正在保存配置…')
    if (state.result === 'confirmed') {
      location.replace(servicePage ? new URL('?view=source', service).href : 'index.html')
      return
    }
    if (state.result === 'readback_failed') message(feedback, choosing ? '角色保存结果待确认，请点击「重新读取」。' : '配置保存结果待确认，请刷新状态。')
    if (state.result === 'conflict' || state.result === 'readback_mismatch') {
      session.adoptLatest()
      message(feedback, '配置已在另一个窗口更新。请核对角色后重新保存。')
    }
    if (state.result === 'write_failed' || state.result === 'preflight_failed') {
      message(feedback, choosing ? '未能保存角色，请重试。' : '未能保存本机接入配置。请用此接入码重试，过期后请重新获取。')
    }
    if (state.result === 'read_failed') {
      message(choosing ? feedback : sourcePanel.hidden ? 'loading-message' : feedback, '配置暂不可用，请刷新后重试。')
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
    const requestedChoice = ['choose', 'source'].includes(params.get('role'))
    const choosing = !role || requestedChoice
    if (!servicePage && service && choosing && role === 'center') {
      location.replace(new URL('?view=source&role=choose', service).href)
      return
    }
    if (servicePage && !requestedChoice && role !== 'source') {
      location.replace(params.get('setup') === '1' ? `${entryPage}?role=choose` : entryPage)
      return
    }
    if (!choosing && !servicePage && service && role === 'source') {
      location.replace(new URL('?view=source', service).href)
      return
    }
    const showSource = !choosing && role === 'source'
    rolePanel.hidden = !choosing
    sourcePanel.hidden = !showSource
    element('cancel-role').hidden = !role
    element('source-role-link').textContent = '更改设备角色'
    element('loading-message').hidden = choosing || showSource
    if (choosing || showSource) {
      element(choosing ? 'role-title' : 'source-title').focus()
      if (showSource) {
        for (const id of ['source-report-card', 'source-enrollment-title', 'source-enrollment-row', 'source-enrollment-actions']) {
          element(id).hidden = !servicePage
        }
        if (servicePage) void observeAdoption()
        else message('source-feedback', '请在来源设备的 Magpie Web 配置接入或查看上报状态。')
      }
      return
    }
    if (service) {
      const target = new URL(service)
      target.searchParams.set('revision', saved.configRevision)
      location.replace(target.href)
    }
    else {
      element('loading-message').textContent = '请在中心 Magpie Web 打开用量概览。'
      element('settings-link').hidden = false
    }
  }

  async function observeAdoption() {
    for (const delay of [0, 600, 1200, 2000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay))
      if (sourcePanel.hidden) return
      await showStatus()
    }
  }

  async function confirmCenterSwitch() {
    let hasLedger
    if (servicePage) {
      message('role-feedback', '正在核对中心账本…')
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
    if (selection === 'center') { location.assign(servicePage ? '../../settings.html?setup=1' : 'settings.html?setup=1'); return }
    if (selection !== 'source') return
    if (options.roleOf(saved) === 'source') { location.replace(entryPage); return }
    warningPending = true
    updateControls()
    try {
      if (options.centerEnabled(saved) && !await confirmCenterSwitch()) return
      await session.submit({ schema: 2, role: 'source', enabled: true, source: saved.schema === 2 ? saved.source ?? {} : {} })
    } finally {
      warningPending = false
      updateControls()
    }
  })
  window.addEventListener('popstate', () => { if (saved) show() })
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
      message('source-feedback', enrollmentMessages.enrollment_invalid)
      input.focus()
      return
    }
    warningPending = true
    updateControls()
    try {
      message('source-feedback', '正在连接中心…')
      const enrollment = await sourceRequest('source-enrollment', 15_000, code)
      const wait = firstSourceWriteAt - performance.now()
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, Math.ceil(wait)))
      await session.submit(options.sourcePatch(enrollment.enrollmentFile))
    } catch (error) {
      const code = error.message
      message('source-feedback', Object.hasOwn(enrollmentMessages, code)
        ? enrollmentMessages[code] : '暂时无法保存接入设置，请重试。')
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
    if (servicePage && window.usageHubHost.visible && document.visibilityState !== 'hidden') void showStatus()
  }, 15_000)

  void (async () => {
    try {
      if (servicePage) {
        service = new URL('./', location.href)
        element('source-role-link').href = `${entryPage}?role=choose`
        element('cancel-role').href = entryPage
      } else {
        await window.magpie.ready
        const url = new URL(window.magpie.service ?? '', location.href)
        if (url.origin === location.origin && url.pathname.endsWith('/_magpie/service/')) service = url
      }
      await session.refresh()
    } catch { element('loading-message').textContent = '宿主尚未响应，请重新打开插件页。' }
  })()
})()
