(() => {
  const { t, text: localText } = window.usageHubLocale
  const byId = id => document.getElementById(id)
  const config = window.usageHubConfig
  const host = window.usageHubHost
  const { facts, failureMessage, formatTime, request, sourceStatus, syncIndicator, textElement } = usageHubSources
  const form = byId('source-form')
  const feedback = byId('source-feedback')
  const enabledOff = byId('source-enabled-off')
  const fields = { name: byId('source-name'), enabled: byId('source-enabled') }
  const newSource = { name: '', enabled: true }
  const success = { create: 'Device registered. Waiting for it to connect.', update: 'Source settings saved.',
    rebuild: 'Rebuild confirmed for this source. New data will be published when it completes.' }
  const sourceButtons = new Map()
  const back = host.backSearch()
  const pollNotice = () => t('Could not update sync status. Showing the last known status.')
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
  let refreshFeedback

  function message(id, text, tone) {
    const node = byId(id)
    localText(node, text)
    node.toggleAttribute('data-poll-error', text === pollNotice)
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
        fields.enabled.dispatchEvent(new Event('change', { bubbles: true }))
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
    localText(byId('source-title'), () => source.id
      ? t('{kind} · {name}', { kind: t(source.transport === 'local' ? 'Source' : 'Edit source'), name: source.transport === 'local' ? t('Local hub') : source.name }) : t('Add device'))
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
    byId('local-collection').textContent = snapshot?.localEnabled ? t('Pause local collection') : t('Enable local collection')
    byId('refresh-sources').disabled = busy
    byId('refresh-editor').disabled = busy || discardPending
    byId('management-reentry').hidden = !managementExpired
    byId('resume-management').disabled = busy
    byId('sources-section').setAttribute('aria-busy', String(busy))
    byId('source-connection-group').hidden = !editable
    byId('source-form-heading').hidden = !editing
    form.setAttribute('aria-busy', String(busy))
    byId('source-fields').disabled = busy || !snapshot || !editable || discardPending
    byId('save-source').disabled = blocked || !editable || adding && !snapshot?.accepting || editing && !Object.keys(changed).length
    byId('save-source').textContent = adding ? t('Register source') : t('Save settings')
    byId('source-enabled-row').hidden = adding
    byId('source-guide').hidden = !editable
    byId('enrollment-instructions').textContent = latest?.id
      ? t('Copy the enrollment code and share it securely with the source.')
      : t('The enrollment code can be copied after registering the device.')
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
    byId('latest-source').textContent = latest ? t('Status of “{name}”: {status}.', { name: latest.transport === 'local' ? t('Local hub') : latest.name, status: sourceStatus(latest).text })
      : base.id ? t('This source is unavailable. Return to the source list.') : t('The source list changed. Review it and submit again.')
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
    const button = textElement('button', source.transport === 'push' ? t('Edit') : t('View source'), 'quiet')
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
    const identity = textElement('div', '', 'source-list-name')
    identity.append(textElement('strong', source.transport === 'local' ? t('Local hub') : source.name), textElement('small', source.transport === 'push' ? t('Remote reporting') : t('Local collection')))
    const recent = textElement('div', '', 'source-list-time')
    const last = source.lastSyncedAt || source.lastSeenAt
    if (last) recent.append(textElement('small', source.lastSyncedAt ? t('Last sync') : t('Last contact')))
    recent.append(textElement('span', formatTime(last) || t('Never synced')))
    row.append(identity, status, recent, actions)
    sourceButtons.set(source.id, button)
    return row
  }

  function present(next) {
    const focusedSource = [...sourceButtons].find(([, button]) => button === document.activeElement)?.[0]
    snapshot = next
    byId('sources-card').hidden = false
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

  function receiverNotice(next) {
    const failure = failureMessage(next.ledgerIssue)
    byId('source-settings-link').hidden = next.accepting && !failure
    byId('sources-empty-hint').hidden = !next.accepting
    message('sources-notice', failure ?? (next.receiverStatus === 'unavailable'
      ? () => t('The reporting listener is unavailable. Retrying the saved port.') : next.accepting ? '' : () => t('Enable source reporting in Hub settings.')),
      failure || next.receiverStatus === 'unavailable' ? 'error' : undefined)
  }

  async function loadSources(finishLoading) {
    const next = await request(config)
    await finishLoading?.()
    const hash = config.sourceHash()
    const differentRoute = sourceRoute !== hash
    const first = !snapshot || differentRoute
    const preserve = snapshot && (hasDraft() || needsReview)
    if (differentRoute && preserve) setSourceFragment(sourceRoute)
    else sourceRoute = hash
    stale = false
    managementExpired = false
    const changed = !snapshot || JSON.stringify(next) !== JSON.stringify(snapshot)
    if (changed) present(next)
    receiverNotice(next)
    const route = new URLSearchParams(sourceRoute.slice(1))
    const pendingId = creationId || usageHubOptions.revision(route.get('add'))
    const recovered = pendingId && next.sources.find(source => source.id === pendingId && source.transport === 'push')
    if (recovered) { openSaved(recovered, () => t('Device registration confirmed.')); return }
    if (preserve) return
    if (first) {
      adding = route.has('add') && next.accepting
      if (route.has('add') && !adding) setSourceFragment('')
      creationId = adding ? pendingId : ''
      returnId = route.get('source') || ''
      const source = next.sources.find(item => item.id === returnId)
      showEditor(source)
      if (returnId && !source) {
        setSourceFragment('')
        message('sources-notice', () => t('This source is unavailable. Check the source list.'), 'error')
      } else if (adding || source) focusSourceTitle()
      if (creationId) message('source-notice', () => t('The previous registration was not found. Re-enter the settings and submit them manually.'), 'pending')
    } else if (changed) showEditor(selected())
  }

  function expireManagement() {
    stale = true
    managementExpired = true
    message('sources-notice', hasDraft() ? () => t('The management session expired. Reopen it and re-enter your draft.') : () => t('The management session expired. Reopen Sources.'), 'error')
    localText(byId('resume-management'), () => t(hasDraft() ? 'Discard draft and reopen' : 'Reopen Sources'))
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
      if (byId('sources-notice').hasAttribute('data-poll-error')) message('sources-notice', '')
      if (JSON.stringify(next) !== JSON.stringify(previous)) {
        present(next)
        if (next.receiverStatus !== previous.receiverStatus || next.accepting !== previous.accepting || next.ledgerIssue !== previous.ledgerIssue) receiverNotice(next)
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
    const first = !snapshot
    const controller = new AbortController()
    refreshFeedback = controller
    const finishLoading = usageHubOptions.deferLoading(controller.signal, () => {
      byId('refresh-sources').classList.add('reading')
      byId('refresh-editor').classList.add('reading')
      if (first) {
        byId('sources-card').hidden = false
        message('sources-notice', () => t('Loading sources…'), 'pending')
      }
    })
    try {
      if (readFailed) void config.reconnect()
      await config.waitForService()
      await loadSources(() => finishLoading(first))
      readFailed = false
    } catch (error) {
      byId('sources-card').hidden = false
      stale = true
      const status = error?.cause?.status
      readFailed = ![403, 404].includes(status)
      if (error?.cause?.code === 'admin_token_invalid') expireManagement()
      else if (status === 404) message('sources-notice', () => t('Source management is unavailable. Check collection in Hub settings.'), 'error')
      else message('sources-notice', snapshot ? () => t('Refresh failed. Showing the last known sources. You can try again.') : () => t('Could not read sources. Refresh and try again.'), 'error')
    } finally {
      void finishLoading()
      refreshFeedback = undefined
      byId('refresh-sources').classList.remove('reading')
      byId('refresh-editor').classList.remove('reading')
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
    message(notice, () => t('Saving…'), 'pending')
    try {
      const next = await request(config, { ...body, revision: body.revision ?? snapshot.revision })
      present(next)
      const source = next.sources.find(item => item.id === (next.createdId ?? body.id))
      if (body.action === 'create' && source) openSaved(source, success.create)
      else if (base.id && source) {
        showEditor(source)
        if (body.action !== 'update') restore(previousDraft)
        message(notice, () => t(success[body.action] ?? 'Saved.'), 'success')
      } else {
        baseRevision = next.revision
        message(notice, body.enabled === false ? () => t('Local collection paused.') : () => t('Local collection enabled.'), 'success')
      }
    } catch (error) {
      const code = error?.cause?.code
      if (code === 'admin_token_invalid') expireManagement()
      else if (!failureMessage(code)) {
        stale = true
        needsReview = true
        await reconcile()
        if (body.action === 'create' && base.id === body.id) return
        message(notice, stale ? () => t('The save result is unconfirmed. Refresh the list to check.') : () => t('Check the latest status and submit again.'), 'error')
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

  window.addEventListener('usage-locale-change', () => {
    if (snapshot) present(snapshot)
    controls()
  })

  const dialog = byId('action-confirmation')
  function confirm(body, title, text, buttonText = () => t('Confirm')) {
    confirmation = body
    dialog.returnValue = 'cancel'
    localText(byId('confirmation-title'), title)
    localText(byId('confirmation-text'), text)
    localText(byId('confirm-action'), buttonText)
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
      confirm({ action: 'confirm_create', id, revision: nextRevision, confirmation: token }, () => t('Create the hub usage database'),
        () => t('This action ({action}) creates the hub database for usage records, sources, and sync progress.', { action: id === 'local' ? t('Enable local collection') : t('Approve “{name}”', { name: source?.name ?? '' }) }), () => t('Confirm creation'))
    } catch (error) {
      message(id === 'local' ? 'sources-notice' : 'source-notice', failureMessage(error?.cause?.code) ?? (() => t('Could not start database confirmation. Refresh and try again.')), 'error')
    } finally { busy = false; controls() }
  }

  form.addEventListener('submit', event => {
    event.preventDefault()
    if (byId('save-source').disabled) return
    const name = fields.name.value.trim()
    if (!name || [...name].length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) return invalid('name', () => t('Enter a valid source name of 1 to 80 characters.'))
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
    confirm({ action: 'rebuild', id: base.id }, () => t('Rebuild this source'), () => t('The source sends its readable history again. The dashboard switches to the new data after the rebuild.'))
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
      message('enrollment-copy-status', copied ? () => t('Enrollment code copied.') : () => t('Copy the selected enrollment code.'), copied ? 'success' : undefined)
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
      else message('source-notice', failureMessage(error?.cause?.code) ?? (() => t('Could not generate an enrollment code. Refresh and try again.')), 'error')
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
    config.reopenSources()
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
    message('source-notice', () => t('Latest revision loaded. Review your draft.'))
    controls()
    fields.name.focus()
  })
  byId('refresh-sources').addEventListener('click', refresh)
  byId('refresh-editor').addEventListener('click', refresh)
  document.addEventListener('visibilitychange', updatePolling)
  window.addEventListener('usage-host-visibility', updatePolling)
  config.register('sources', {
    enter() { updatePolling(); void refresh() },
    leave() {
      stopPolling()
      refreshFeedback?.abort()
      byId('refresh-sources').classList.remove('reading')
      byId('refresh-editor').classList.remove('reading')
    },
  })
})()
