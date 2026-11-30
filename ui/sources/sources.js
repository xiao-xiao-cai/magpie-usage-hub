(() => {
  const byId = id => document.getElementById(id)
  const config = window.usageHubConfig
  const host = window.usageHubHost
  const { facts, failureMessage, formatTime, request, sourceStatus, syncIndicator, textElement } = usageHubSources
  const form = byId('source-form')
  const feedback = byId('source-feedback')
  const enabledOff = byId('source-enabled-off')
  const fields = { name: byId('source-name'), enabled: byId('source-enabled') }
  const newSource = { name: '', enabled: true }
  const success = { create: '设备已登记，等待来源连接。', update: '来源设置已保存。',
    rebuild: '已确认同源重建。完成后发布新快照。' }
  const sourceButtons = new Map()
  const back = host.backSearch()
  const pollNotice = '同步状态更新失败，当前显示上次读取的状态。'
  let snapshot
  let base = newSource
  let baseRevision = ''
  let busy = false
  let stale = false
  let needsReview = false
  let managementExpired = false
  let creationId = ''
  let adding = false
  let confirmation
  let discardPending = false
  let returnId = ''
  let sourceRoute
  let refreshQueued = false
  let readFailed = false
  let poll
  let progressRequest

  function message(id, text, tone) {
    const node = byId(id)
    node.textContent = text
    if (tone) node.setAttribute('data-tone', tone)
    else node.removeAttribute('data-tone')
  }

  function setSourceFragment(fragment) {
    config.setSourceHash(fragment)
    sourceRoute = config.sourceHash()
  }

  function draft() {
    const name = fields.name.value.trim()
    return {
      ...(name !== base.name ? { name } : {}),
      ...(fields.enabled.checked !== base.enabled ? { enabled: fields.enabled.checked } : {}),
    }
  }

  function restore(values) {
    for (const [field, value] of Object.entries(values)) {
      if (field === 'enabled') {
        fields.enabled.checked = value
        enabledOff.checked = !value
      } else fields[field].value = value
    }
  }

  function selected() { return snapshot?.sources.find(source => source.id === base.id) }
  function hasDraft() { return Object.keys(draft()).length > 0 }
  function conflict() { return Boolean(snapshot && (baseRevision !== snapshot.revision || needsReview)) }

  function focusSourceTitle() {
    if (config.isActive('sources') && !document.activeElement?.closest?.('#config-nav')) byId('source-title').focus()
  }

  function showEditor(source = newSource) {
    base = source
    baseRevision = snapshot.revision
    needsReview = false
    confirmation = undefined
    byId('source-title').textContent = source.id ? `${source.transport === 'local' ? '来源' : '编辑来源'} · ${source.name}` : '添加设备'
    restore({ name: source.name, enabled: source.enabled })
    for (const field of Object.values(fields)) field.removeAttribute('aria-invalid')
    message('source-notice', '')
    byId('source-facts').replaceChildren(...(source.id ? facts(source) : []))
  }

  function controls() {
    const latest = selected()
    const local = latest?.transport === 'local'
    const remote = latest?.transport === 'push'
    const editable = adding || remote
    const inEditor = adding || Boolean(base.id)
    const blocked = busy || stale || !snapshot || conflict() || discardPending
    const editing = Boolean(remote)
    const changed = draft()
    byId('editor').hidden = !inEditor
    byId('sources-section').hidden = inEditor
    const availability = byId('source-availability')
    const availabilityParent = byId(inEditor ? 'editor-availability' : 'sources-card')
    if (availability.parentElement !== availabilityParent) availabilityParent.prepend(availability)
    byId('leave-confirmation').hidden = !discardPending
    byId('add-source').disabled = busy || stale || !snapshot?.accepting
    byId('local-collection').disabled = busy || stale || !snapshot
    byId('local-collection').textContent = snapshot?.localEnabled ? '暂停中心本机采集' : '启用中心本机采集'
    byId('refresh-sources').disabled = busy
    byId('refresh-editor').disabled = busy || discardPending
    byId('management-reentry').hidden = !managementExpired
    byId('resume-management').disabled = busy
    byId('sources-section').setAttribute('aria-busy', String(busy))
    byId('source-connection-group').hidden = !editable
    byId('source-form-heading').hidden = !editing
    form.setAttribute('aria-busy', String(busy))
    byId('source-fields').disabled = busy || !snapshot || !editable || discardPending
    byId('save-source').disabled = blocked || !editable || editing && !Object.keys(changed).length
    byId('save-source').textContent = adding ? '登记来源' : '保存设置'
    byId('source-enabled-row').hidden = adding
    byId('source-guide').hidden = !editable
    byId('enrollment-instructions').textContent = latest?.id
      ? '复制接入码并安全转交给该来源。'
      : '登记设备后即可复制接入码。'
    byId('source-overview-group').hidden = !latest
    byId('local-source-hint').hidden = !local
    byId('source-usage').hidden = !latest || ['awaiting_contact', 'pending_approval'].includes(latest.phase)
    if (latest) {
      const search = new URLSearchParams(back)
      search.set('sourceId', latest.id)
      search.set('view', 'overview')
      byId('source-usage').href = config.url(`dashboard/${usageHubOptions.dashboardSearch(`?${search}`)}`)
    }
    byId('approve-source').hidden = latest?.phase !== 'pending_approval' || !latest.enabled
    byId('approve-source').disabled = blocked
    byId('issue-enrollment').hidden = !remote
    byId('issue-enrollment').disabled = blocked || !snapshot?.accepting || !latest?.enabled
    byId('rebuild-source').hidden = latest?.rebuildAllowed !== true
    byId('rebuild-source').disabled = blocked || !latest?.enabled
    byId('reset-source').disabled = busy || discardPending
    byId('revision-review').hidden = stale || !conflict() || !inEditor
    byId('review-latest').disabled = busy || Boolean(base.id && !latest)
    byId('latest-source').textContent = latest ? `「${latest.name}」当前为${sourceStatus(latest).text}。`
      : base.id ? '该来源已不可用，请返回来源列表。' : '来源列表已更新。核对后可再次提交。'
    const feedbackCard = editable ? form : byId('source-overview')
    if (feedback.parentElement !== feedbackCard) feedbackCard.append(feedback)
    if (refreshQueued && !busy && config.isActive('sources')) {
      refreshQueued = false
      void refresh()
    }
  }

  function rowFor(source) {
    const row = textElement('li', '', 'source-list-row')
    const status = textElement('span', '', 'source-list-status')
    status.append(syncIndicator(source))
    const actions = textElement('span', '', 'source-list-action')
    const button = textElement('button', source.transport === 'push' ? '编辑' : '查看', 'quiet')
    button.type = 'button'
    button.setAttribute('aria-label', `${button.textContent} ${source.name}`)
    button.addEventListener('click', () => {
      if (busy) return
      returnId = source.id
      setSourceFragment(`#source=${source.id}`)
      showEditor(source)
      controls()
      focusSourceTitle()
    })
    actions.append(button)
    row.append(textElement('span', source.name, 'source-list-name'), status,
      textElement('span', formatTime(source.lastSyncedAt || source.lastSeenAt) || '暂无同步', 'source-list-time'), actions)
    sourceButtons.set(source.id, button)
    return row
  }

  function present(next) {
    const focusedSource = [...sourceButtons].find(([, button]) => button === document.activeElement)?.[0]
    snapshot = next
    sourceButtons.clear()
    byId('sources-rows').replaceChildren(...next.sources.map(rowFor))
    byId('sources-rows').hidden = !next.sources.length
    byId('sources-empty').hidden = next.sources.length > 0
    byId('source-facts').replaceChildren(...(selected() ? facts(selected()) : []))
    if (focusedSource && config.isActive('sources')) sourceButtons.get(focusedSource)?.focus()
  }

  function openSaved(source, text = '') {
    adding = false
    creationId = ''
    returnId = source.id
    setSourceFragment(`#source=${source.id}`)
    showEditor(source)
    message('source-notice', text, text ? 'success' : undefined)
    controls()
    focusSourceTitle()
  }

  async function loadSources() {
    const next = await request(config)
    const hash = config.sourceHash()
    const differentRoute = sourceRoute !== hash
    const first = !snapshot || differentRoute
    const preserve = snapshot && (hasDraft() || needsReview)
    if (differentRoute && preserve) setSourceFragment(sourceRoute)
    else sourceRoute = hash
    stale = false
    managementExpired = false
    present(next)
    message('sources-notice', failureMessage(next.ledgerIssue) ?? (next.accepting ? '' : '可在中心设置开启来源接收。'))
    const route = new URLSearchParams(sourceRoute.slice(1))
    const pendingId = creationId || usageHubOptions.revision(route.get('add'))
    const recovered = pendingId && next.sources.find(source => source.id === pendingId && source.transport === 'push')
    if (recovered) { openSaved(recovered, '已确认设备登记成功。'); return }
    if (preserve) return
    if (first) {
      adding = route.has('add')
      creationId = pendingId
      returnId = route.get('source') || ''
      const source = next.sources.find(item => item.id === returnId)
      showEditor(source)
      if (returnId && !source) {
        setSourceFragment('')
        message('sources-notice', '此来源已不可用，请核对来源列表。', 'error')
      } else if (adding || source) focusSourceTitle()
      if (creationId) message('source-notice', '当前未查到原登记，请重新填写设置后手动提交。', 'pending')
    } else showEditor(selected())
  }

  function expireManagement() {
    stale = true
    managementExpired = true
    message('sources-notice', hasDraft() ? '管理会话已失效。重新打开后请重新填写草稿。' : '管理会话已失效，请重新打开来源管理。', 'error')
    byId('resume-management').textContent = hasDraft() ? '放弃当前草稿并重新打开' : '重新打开来源管理'
  }

  function stopPolling() {
    clearInterval(poll)
    poll = undefined
    progressRequest?.abort()
    progressRequest = undefined
  }

  async function refreshProgress() {
    if (!poll || progressRequest || !snapshot || busy || stale || confirmation) return
    const current = new AbortController()
    const previous = snapshot
    progressRequest = current
    const stillCurrent = () => progressRequest === current && !busy && !stale && snapshot === previous
    try {
      const next = await request(config, undefined, AbortSignal.any([current.signal, AbortSignal.timeout(6_000)]))
      if (!stillCurrent()) return
      if (byId('sources-notice').textContent === pollNotice) message('sources-notice', '')
      if (JSON.stringify(next) !== JSON.stringify(previous)) {
        present(next)
        controls()
      }
    } catch (error) {
      if (!stillCurrent()) return
      if (error?.cause?.code === 'admin_token_invalid') {
        expireManagement()
        controls()
      } else if (!byId('sources-notice').textContent) message('sources-notice', pollNotice, 'error')
    } finally {
      if (progressRequest === current) progressRequest = undefined
    }
  }

  function updatePolling() {
    if (!config.isActive('sources') || document.hidden || !host.visible) { stopPolling(); return }
    poll ??= setInterval(() => { void refreshProgress() }, 5_000)
  }

  async function refresh() {
    if (busy) { refreshQueued = true; return }
    refreshQueued = false
    confirmation = undefined
    busy = true
    controls()
    if (!snapshot) message('sources-notice', '正在读取来源…', 'pending')
    try {
      if (readFailed) void config.reconnect()
      await config.waitForService()
      await loadSources()
      readFailed = false
    } catch (error) {
      stale = true
      const status = error?.cause?.status
      readFailed = ![403, 404].includes(status)
      if (error?.cause?.code === 'admin_token_invalid') expireManagement()
      else if (status === 404) message('sources-notice', '来源管理暂不可用，请在中心设置核对采集状态。', 'error')
      else message('sources-notice', snapshot ? '刷新失败。当前显示上次读取的来源，可重试。' : '暂时无法读取来源，请刷新重试。', 'error')
    } finally {
      busy = false
      controls()
    }
  }

  async function reconcile() {
    try { await loadSources() } catch (error) {
      if (error?.cause?.code === 'admin_token_invalid') expireManagement()
    }
  }

  async function perform(body) {
    if (busy || stale || !snapshot || (body.action !== 'local' && body.id !== 'local' && conflict())) return
    const previousDraft = draft()
    confirmation = undefined
    busy = true
    controls()
    const notice = adding || base.id ? 'source-notice' : 'sources-notice'
    message(notice, '正在保存…', 'pending')
    try {
      const next = await request(config, { ...body, revision: body.revision ?? snapshot.revision })
      present(next)
      const source = next.sources.find(item => item.id === (next.createdId ?? body.id))
      if (body.action === 'create' && source) openSaved(source, success.create)
      else if (base.id && source) {
        showEditor(source)
        if (body.action !== 'update') restore(previousDraft)
        message(notice, success[body.action] ?? '已保存。', 'success')
      } else {
        baseRevision = next.revision
        message(notice, body.enabled === false ? '已暂停中心本机采集。' : '已启用中心本机采集。', 'success')
      }
    } catch (error) {
      const code = error?.cause?.code
      if (code === 'admin_token_invalid') expireManagement()
      else if (!failureMessage(code)) {
        stale = true
        needsReview = true
        await reconcile()
        if (body.action === 'create' && base.id === body.id) return
        message(notice, stale ? '提交结果待确认。请刷新列表核对。' : '请核对最新状态后重新提交。', 'error')
      } else message(notice, failureMessage(code), 'error')
    } finally {
      busy = false
      controls()
    }
  }

  function invalid(field, text) {
    message('source-notice', text, 'error')
    fields[field].setAttribute('aria-invalid', 'true')
    fields[field].focus()
  }

  const dialog = byId('action-confirmation')
  function confirm(body, title, text, buttonText = '确认') {
    confirmation = body
    dialog.returnValue = 'cancel'
    byId('confirmation-title').textContent = title
    byId('confirmation-text').textContent = text
    byId('confirm-action').textContent = buttonText
    dialog.showModal()
  }

  async function prepareCreate(id) {
    if (busy || stale || !snapshot) return
    busy = true
    controls()
    const nextRevision = snapshot.revision
    try {
      const { confirmation: token } = await request(config, { action: 'prepare_create', revision: nextRevision, id })
      const source = snapshot.sources.find(item => item.id === id)
      confirm({ action: 'confirm_create', id, revision: nextRevision, confirmation: token }, '创建中心用量数据库',
        `${id === 'local' ? '启用中心本机采集' : `批准「${source?.name ?? ''}」接入`}会创建中心用量数据库，用于保存用量记录、来源与同步进度。`, '确认创建')
    } catch (error) {
      message(id === 'local' ? 'sources-notice' : 'source-notice', failureMessage(error?.cause?.code) ?? '暂时无法发起建库确认，请刷新重试。', 'error')
    } finally { busy = false; controls() }
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    if (byId('save-source').disabled) return
    const name = fields.name.value.trim()
    if (!name || [...name].length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) return invalid('name', '请填写 1 至 80 个字符的有效来源名称。')
    if (adding) {
      creationId ||= usageHubOptions.createId()
      setSourceFragment(`#add=${creationId}`)
      void perform({ action: 'create', id: creationId, name })
    } else void perform({ action: 'update', id: base.id, ...draft() })
  })
  byId('save-source').addEventListener('click', event => {
    event.preventDefault()
    form.dispatchEvent(new Event('submit', { cancelable: true }))
  })
  fields.name.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault()
      form.dispatchEvent(new Event('submit', { cancelable: true }))
    }
  })
  byId('local-collection').addEventListener('click', () => {
    if (snapshot?.ledger === 'ready') void perform({ action: 'local', id: 'local', enabled: !snapshot.localEnabled })
    else void prepareCreate('local')
  })
  byId('approve-source').addEventListener('click', () => void prepareCreate(base.id))
  byId('rebuild-source').addEventListener('click', () => {
    confirm({ action: 'rebuild', id: base.id }, '同源重建', '来源将重新上报当前可读历史。重建完成后，看板会切换到新数据。')
  })
  const enrollmentDialog = byId('enrollment-dialog')
  const enrollmentInput = byId('issued-enrollment')
  async function copyEnrollment() {
    const code = enrollmentInput.value
    enrollmentInput.focus()
    enrollmentInput.select()
    let copied = false
    try { copied = document.execCommand('copy') } catch {}
    if (!copied) {
      try { await navigator.clipboard.writeText(code); copied = true } catch {}
    }
    if (enrollmentDialog.open && enrollmentInput.value === code) {
      message('enrollment-copy-status', copied ? '接入码已复制。' : '请复制已选中的接入码。', copied ? 'success' : undefined)
    }
  }

  byId('issue-enrollment').addEventListener('click', async () => {
    if (byId('issue-enrollment').disabled) return
    busy = true
    controls()
    message('source-notice', '')
    try {
      const { code } = await request(config, { action: 'invite', id: base.id, revision: snapshot.revision })
      enrollmentInput.value = code
      enrollmentDialog.showModal()
      void copyEnrollment()
    } catch (error) {
      if (error?.cause?.code === 'admin_token_invalid') expireManagement()
      else message('source-notice', failureMessage(error?.cause?.code) ?? '暂时无法生成接入码，请刷新后重试。', 'error')
    } finally { busy = false; controls() }
  })
  byId('copy-enrollment').addEventListener('click', () => void copyEnrollment())
  byId('close-enrollment').addEventListener('click', () => enrollmentDialog.close())
  enrollmentDialog.addEventListener('close', () => {
    enrollmentInput.value = ''
    message('enrollment-copy-status', '')
    byId('issue-enrollment').focus()
  })
  dialog.addEventListener('close', () => {
    const body = confirmation
    confirmation = undefined
    if (body && dialog.returnValue === 'confirm') void perform(body)
  })
  byId('cancel-action').addEventListener('click', () => dialog.close('cancel'))
  byId('confirm-action').addEventListener('click', () => dialog.close('confirm'))
  for (const field of [...Object.values(fields), enabledOff]) field.addEventListener('input', () => {
    confirmation = undefined
    field.removeAttribute('aria-invalid')
    message('source-notice', '')
    controls()
  })
  byId('resume-management').addEventListener('click', () => {
    const target = new URL(config.url(''), window.location.href)
    target.searchParams.set('to', 'sources')
    if (back) target.searchParams.set('back', back)
    target.hash = config.sourceHash()
    window.location.assign(target.href)
  })
  byId('add-source').addEventListener('click', () => {
    if (byId('add-source').disabled) return
    adding = true
    creationId = ''
    setSourceFragment('#add')
    showEditor()
    controls()
    focusSourceTitle()
  })

  function returnToSources() {
    if (busy || !snapshot) return
    adding = false
    creationId = ''
    discardPending = false
    setSourceFragment('')
    showEditor()
    controls()
    const trigger = sourceButtons.get(returnId) || byId('add-source')
    trigger.focus()
    returnId = ''
  }
  byId('reset-source').addEventListener('click', () => {
    if (busy || !snapshot) return
    if (!hasDraft()) { returnToSources(); return }
    discardPending = true
    controls()
    byId('keep-editing').focus()
  })
  byId('discard-source').addEventListener('click', returnToSources)
  byId('keep-editing').addEventListener('click', () => {
    discardPending = false
    controls()
    byId('reset-source').focus()
  })
  byId('review-latest').addEventListener('click', () => {
    if (busy || stale || !conflict() || byId('review-latest').disabled) return
    const previousDraft = draft()
    showEditor(selected())
    restore(previousDraft)
    message('source-notice', '已载入最新修订，请核对保留的草稿。')
    controls()
    fields.name.focus()
  })
  byId('refresh-sources').addEventListener('click', refresh)
  byId('refresh-editor').addEventListener('click', refresh)
  document.addEventListener('visibilitychange', updatePolling)
  window.addEventListener('usage-host-visibility', updatePolling)
  config.register('sources', {
    enter() { updatePolling(); void refresh() },
    leave: stopPolling,
  })
})()
