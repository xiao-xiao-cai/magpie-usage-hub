(() => {
  const byId = id => document.getElementById(id)
  const config = window.usageHubConfig
  const host = window.usageHubHost
  const { endpointUrl, facts, failureMessage, formatTime, request, sourceStatus, syncIndicator, textElement } = usageHubSources
  const form = byId('source-form')
  const feedback = byId('source-feedback')
  const enabledOff = byId('source-enabled-off')
  const fields = { name: byId('source-name'), endpoint: byId('source-endpoint'), key: byId('source-key'), enabled: byId('source-enabled') }
  const newSource = { name: '', endpoint: '', enabled: true }
  const success = { create: '设备已登记，正在等待首次同步。', update: '来源设置已保存。',
    rebuild: '已确认同源重建。完成后发布新快照。', retry: '已安排重新检测和同步。' }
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
    const endpoint = fields.endpoint.value.trim()
    return {
      ...(name !== base.name ? { name } : {}),
      ...((endpointUrl(endpoint) || endpoint) !== (endpointUrl(base.endpoint) || '') ? { endpoint } : {}),
      ...(fields.key.value ? { key: fields.key.value } : {}),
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
    restore({ name: source.name, endpoint: source.endpoint ?? '', enabled: source.enabled, key: '' })
    fields.key.placeholder = source.keyConfigured ? '已配置 · 填写以更换' : ''
    for (const field of Object.values(fields)) field.removeAttribute('aria-invalid')
    message('source-notice', '')
    byId('source-facts').replaceChildren(...(source.id ? facts(source) : []))
  }

  function controls() {
    const latest = selected()
    const local = latest?.transport === 'local'
    const native = latest?.transport === 'native'
    const editable = adding || native
    const inEditor = adding || Boolean(base.id)
    const blocked = busy || stale || !snapshot || conflict() || discardPending
    const editing = Boolean(native)
    const changed = draft()
    byId('editor').hidden = !inEditor
    byId('sources-section').hidden = inEditor
    const availability = byId('source-availability')
    const availabilityParent = byId(inEditor ? 'editor-availability' : 'sources-card')
    if (availability.parentElement !== availabilityParent) availabilityParent.prepend(availability)
    byId('leave-confirmation').hidden = !discardPending
    byId('add-source').disabled = busy || stale || !snapshot
    byId('refresh-sources').disabled = busy
    byId('refresh-editor').disabled = busy || discardPending
    byId('management-reentry').hidden = !managementExpired
    byId('resume-management').disabled = busy
    byId('sources-section').setAttribute('aria-busy', String(busy))
    byId('source-connection-group').hidden = !editable
    byId('source-form-heading').hidden = !editing
    form.setAttribute('aria-busy', String(busy))
    byId('source-fields').disabled = busy || !snapshot || !editable || discardPending
    const savedConnection = editing && !changed.key && changed.endpoint === undefined
    byId('test-source').disabled = blocked || Boolean(confirmation) || !editable
      || savedConnection && (!latest.enabled || latest.phase === 'recovery_required')
    byId('test-source').textContent = savedConnection ? '重新检测并同步' : '测试连接'
    byId('save-source').disabled = blocked || Boolean(confirmation) || !editable || (editing && !Object.keys(changed).length)
    byId('save-source').textContent = adding ? '保存并同步' : '保存设置'
    byId('source-guide').hidden = !editable
    byId('source-overview-group').hidden = !latest
    byId('local-source-hint').hidden = !local
    byId('source-usage').hidden = !latest
    if (latest) {
      const search = new URLSearchParams(back)
      search.set('sourceId', latest.id)
      search.set('view', 'overview')
      byId('source-usage').href = config.url(`dashboard/${usageHubOptions.dashboardSearch(`?${search}`)}`)
    }
    byId('retry-source').hidden = !native || !latest.enabled || !latest.syncError || latest.phase === 'recovery_required'
    byId('retry-source').disabled = blocked || Boolean(confirmation)
    byId('rebuild-source').hidden = latest?.rebuildAllowed !== true
    byId('rebuild-source').disabled = blocked || Boolean(confirmation) || !latest?.enabled
    byId('action-confirmation').hidden = !confirmation
    byId('confirm-action').disabled = blocked
    byId('cancel-action').disabled = busy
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
    const button = textElement('button', source.transport === 'native' ? '编辑' : '查看', 'quiet')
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
    message('sources-notice', '')
    const route = new URLSearchParams(sourceRoute.slice(1))
    const pendingId = creationId || usageHubOptions.revision(route.get('add'))
    const recovered = pendingId && next.sources.find(source => source.id === pendingId && source.transport === 'native')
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
    if (!poll || progressRequest || !snapshot || busy || stale) return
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
    if (busy || stale || !snapshot || conflict()) return
    const testing = body.action === 'test'
    const previousDraft = draft()
    confirmation = undefined
    busy = true
    controls()
    message('source-notice', testing ? '中心正在测试连接…' : '正在提交来源变更…', 'pending')
    try {
      const next = await request(config, testing ? body : { ...body, revision: baseRevision })
      if (testing) message('source-notice', '连接测试通过。启用并保存后开始读取用量。', 'success')
      else {
        const source = next.sources.find(item => item.id === body.id)
        if (!source || next.revision === baseRevision) throw new Error('source_receipt_missing')
        present(next)
        if (body.action === 'create') openSaved(source, source.enabled ? success.create : '设备已登记，当前已暂停。')
        else {
          const messageText = body.action === 'update' && body.enabled === false ? '已暂停此来源。' : success[body.action]
          showEditor(source)
          if (body.action !== 'update') restore(previousDraft)
          message('source-notice', messageText, 'success')
        }
      }
    } catch (error) {
      const code = error?.cause?.code
      if (code === 'admin_token_invalid') {
        expireManagement()
        message('source-notice', '请重新打开来源管理。', 'error')
      } else if (!testing && (['source_revision_conflict', 'source_not_found', 'source_id_in_use'].includes(code) || !failureMessage(code))) {
        stale = true
        needsReview = true
        await reconcile()
        if (body.action === 'create' && base.id === body.id) return
        message('source-notice', stale ? '提交结果待确认。请刷新列表并核对，草稿已保留。'
          : '请核对最新来源列表，草稿已保留。', 'error')
      } else message('source-notice', failureMessage(code) ?? '暂时无法完成连接测试，请重试。', 'error')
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

  function connection() {
    const endpoint = endpointUrl(fields.endpoint.value.trim())
    const key = fields.key.value.trim()
    if (!endpoint) return invalid('endpoint', '请填写使用私网 IP 的 HTTP(S) 网关根地址。')
    if (!/^[\x21-\x7e]{1,512}$/u.test(key)) return invalid('key', '请填写来源的专用只读密钥。')
    return { endpoint, key }
  }

  function confirm(body, text, trigger) {
    confirmation = { body, trigger }
    byId('confirmation-text').textContent = text
    byId(body.action === 'rebuild' ? 'source-overview' : 'source-form').append(byId('action-confirmation'))
    controls()
    byId('cancel-action').focus()
  }

  function submitSource() {
    form.dispatchEvent(new Event('submit', { cancelable: true }))
  }

  byId('save-source').addEventListener('click', submitSource)
  for (const field of [fields.name, fields.endpoint, fields.key]) field.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing) return
    event.preventDefault()
    submitSource()
  })
  form.addEventListener('submit', event => {
    event.preventDefault()
    const trigger = byId('save-source')
    if (trigger.disabled) return
    const name = fields.name.value.trim()
    if (!name || [...name].length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) return invalid('name', '请填写 1 至 80 个字符的有效来源名称。')
    const enabled = fields.enabled.checked
    if (adding) {
      const remote = connection()
      if (!remote) return
      creationId ||= usageHubOptions.createId()
      setSourceFragment(`#add=${creationId}`)
      void perform({ action: 'create', id: creationId, name, enabled, ...remote })
    } else {
      const { endpoint, key, ...changed } = draft()
      const body = { action: 'update', id: base.id, ...changed }
      if (endpoint === undefined && !key) { void perform(body); return }
      const remote = connection()
      if (remote) confirm({ ...body, ...remote }, '请确认此网关仍对应同一台设备。更换设备请添加新的来源。保存后中心会补齐可读历史，完成后发布新快照。', trigger)
    }
  })

  byId('test-source').addEventListener('click', () => {
    if (byId('test-source').disabled) return
    const changed = draft()
    if (base.id && changed.endpoint === undefined && !changed.key) { void perform({ action: 'retry', id: base.id }); return }
    const remote = connection()
    if (remote) void perform({ action: 'test', ...remote })
  })
  byId('retry-source').addEventListener('click', () => {
    if (!byId('retry-source').disabled && !byId('retry-source').hidden) void perform({ action: 'retry', id: base.id })
  })
  byId('rebuild-source').addEventListener('click', () => {
    const trigger = byId('rebuild-source')
    if (trigger.hidden || trigger.disabled) return
    confirm({ action: 'rebuild', id: base.id }, '请确认仍是同一台设备。中心将从可读历史重建，完成后切换看板数据。', trigger)
  })
  byId('cancel-action').addEventListener('click', () => {
    const trigger = confirmation?.trigger
    confirmation = undefined
    controls()
    trigger?.focus()
  })
  byId('confirm-action').addEventListener('click', () => {
    if (confirmation && !byId('confirm-action').disabled) void perform(confirmation.body)
  })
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
