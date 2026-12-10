import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const localization = [readFileSync(new URL('../../page/messages.js', import.meta.url), 'utf8'), readFileSync(new URL('../../page/i18n.js', import.meta.url), 'utf8')].join('\n;')
const navigator = { language: 'zh-CN', languages: ['zh-CN'] }
const scripts = ['../../page/options.js', '../../ui/sources/onboarding.js']
  .map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n')
const sourceScript = readFileSync(new URL('../../ui/sources/sources.js', import.meta.url), 'utf8')
const statusScript = readFileSync(new URL('../../ui/status.js', import.meta.url), 'utf8')
const adminToken = 'b'.repeat(64)
const revisionOne = '11111111-1111-4111-8111-111111111111'
const revisionTwo = '22222222-2222-4222-8222-222222222222'
const revisionThree = '33333333-3333-4333-8333-333333333333'
const source = { id: 'b49664b2-d102-4e01-93b0-a67d696bd618', name: '合成来源', enabled: true, transport: 'push',
  phase: 'backfill', hasMore: true, lastSeenAt: null, lastPageAt: null, lastSyncedAt: null, recoveryReason: null,
  rebuildAllowed: true, gap: null, credentialConfigured: true, coverage: null, reportingIssue: null,
}
const local = { ...source, id: 'local', name: '中心本机', credentialConfigured: false, transport: 'local' }

class Control extends EventTarget {
  checked = false
  disabled = false
  hidden = false
  open = false
  returnValue = ""
  showModal() { this.open = true }
  parentElement?: Control
  href = ''
  value = ''
  textContent = ''
  children: Control[] = []
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  classes = new Set<string>()
  classList = { add: (name: string) => this.classes.add(name), remove: (name: string) => this.classes.delete(name), contains: (name: string) => this.classes.has(name) }
  style = { setProperty() {} }
  append(...children: Control[]) { this.children.push(...children); for (const child of children) child.parentElement = this }
  prepend(child: Control) { this.children.unshift(child); child.parentElement = this }
  replaceChildren(...children: Control[]) { this.children = []; this.append(...children) }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  hasAttribute(name: string) { return this.attributes.has(name) }
  toggleAttribute(name: string, on: boolean) { if (on) this.setAttribute(name, ''); else this.removeAttribute(name) }
  removeAttribute(name: string) { this.attributes.delete(name) }
  focus() {}
  select() {}
  close() { this.open = false; this.dispatchEvent(new Event('close')) }
}

function harness(sources: object[] = [source], hash = '', mode = 'sources', initialRead?: Promise<void>, accepting = true) {
  const controls = new Map<string, Control>()
  const requests: { path: string; init: RequestInit }[] = []
  const replies: (() => Promise<Response>)[] = []
  const location = new URL('https://magpie.example/plugin/_magpie/service/configuration/')
  const back = '?view=sessions&period=30d&agent=codex'
  location.searchParams.set('back', back)
  let sourceHash = hash
  function setSourceHash(fragment: string) {
    sourceHash = fragment
    const params = new URLSearchParams({ view: mode })
    for (const [key, value] of new URLSearchParams(fragment.slice(1))) params.set(key, value)
    location.hash = params.toString()
  }
  setSourceHash(hash)
  const navigations: string[] = []
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control())
    return controls.get(id)!
  }
  function reply(payload: unknown, status = 200) {
    replies.push(async () => Response.json(typeof payload === 'object' && payload && 'sources' in payload ? { ledger: 'ready', accepting: true, ...payload } : payload, { status }))
  }
  function lastBody() {
    return JSON.parse(String(requests.at(-1)?.init.body)) as Record<string, unknown>
  }
  function replyCreate() {
    replies.push(async () => Response.json({ accepting: true, ledger: 'ready', revision: revisionTwo, sources: [...sources, { ...source, id: lastBody().id }] }, { status: 201 }))
  }
  let enter: ((route: { revision: string }) => void) | undefined
  let leave: (() => void) | undefined
  let onPoll: (() => void) | undefined
  const navigation = {
    register(_view: string, panel: { enter: (route: { revision: string }) => void; leave?: () => void }) { enter = panel.enter; leave = panel.leave },
    isActive: () => true,
    sourceHash: () => sourceHash,
    setSourceHash,
    url: (path: string) => `../${path}`,
    reopenSources() { navigations.push(location.href) },
    async reconnect() {},
    waitForService() {},
  }
  const runtime = { schema: 'magpie-usage-hub/status-v1', role: 'center', phase: 'ready', collectorPhase: 'ready' }
  control('sources-card').hidden = true
  replies.push(async () => {
    await initialRead
    return Response.json({ ledger: 'ready', accepting, ...(!accepting ? { receiverStatus: 'disabled' } : {}), revision: revisionOne, sources })
  })
  const document = Object.assign(new EventTarget(), { documentElement: {}, getElementById: control, querySelector: () => ({ content: adminToken }),
    execCommand: (command: string) => command === 'copy',
    createElement: () => new Control(), hidden: false,
  })
  const window = Object.assign(new EventTarget(), { usageHubHost: { visible: true, backSearch: () => back },
    usageHubConfig: navigation, location,
  })
  runInNewContext(`${localization}\n;${scripts}\n;${mode === 'status' ? statusScript : sourceScript}`, {
    window, document, navigator,
    async fetch(path: string, init: RequestInit) {
      requests.push({ path, init })
      if (path === '../api/status') return Response.json(runtime)
      const next = replies.shift()
      if (!next) throw new Error('fixture_response_missing')
      return next()
    },
    AbortController, AbortSignal, Event, Intl, URL, URLSearchParams, crypto, performance, setTimeout, clearTimeout,
    setInterval(callback: () => void) { onPoll = callback; return 1 },
    clearInterval(timer?: number) { if (timer) onPoll = undefined },
  })
  const enterPage = () => enter?.({ revision: '' })
  enterPage()
  return { control, requests, replies, reply, replyCreate, lastBody, location, navigations, enter: enterPage, leave: () => leave?.(),
    poll() { onPoll?.() },
    click(id: string) { control(id).dispatchEvent(new Event('click', { cancelable: true })) },
    submit() { control('source-form').dispatchEvent(new Event('submit', { cancelable: true })) },
    close(value: string) {
      const dialog = control('action-confirmation')
      dialog.returnValue = value
      dialog.open = false
      dialog.dispatchEvent(new Event('close'))
    },
    enterField(id: string, isComposing = false) {
      control(id).dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing }))
    },
    input(id: string, value: string | boolean) {
      const input = control(id)
      if (typeof value === 'boolean') input.checked = value
      else input.value = value
      input.dispatchEvent(new Event('input'))
    },
    editFirst() { control('sources-rows').children[0].children.at(-1)!.children[0].dispatchEvent(new Event('click')) },
  }
}

function fillDevice(ui: ReturnType<typeof harness>) {
  ui.input('source-name', ` ${source.name} `)
}

function facts(control: Control) {
  return Object.fromEntries(control.children.map(({ children: [term, description] }) =>
    [term.textContent, description.children[0]?.children[0].textContent ?? description.textContent]))
}

describe('native source management page', () => {
  test('an add-device deep link waits for an active receiver while local management stays available', async () => {
    const ui = harness([source], '#add', 'sources', undefined, false)
    await Bun.sleep(0)
    expect(ui.control('editor').hidden).toBe(true)
    expect(ui.control('add-source').disabled).toBe(true)
    expect(ui.control('local-collection').disabled).toBe(false)
    expect(ui.control('source-settings-link').hidden).toBe(false)
    expect(ui.location.hash).toBe('#view=sources')
    ui.reply({ revision: revisionOne, sources: [source], accepting: true, receiverStatus: 'listening' })
    ui.click('refresh-sources')
    await Bun.sleep(0)
    expect(ui.control('add-source').disabled).toBe(false)
    ui.click('add-source')
    fillDevice(ui)
    ui.reply({ revision: revisionOne, sources: [source], accepting: false, receiverStatus: 'unavailable' })
    ui.click('refresh-editor')
    await Bun.sleep(0)
    expect(ui.control('source-name').value.trim()).toBe(source.name)
    expect(ui.control('save-source').disabled).toBe(true)
  })
  test('delays first source loading and keeps the same rows during refresh', async () => {
    const first = Promise.withResolvers<void>()
    const ui = harness([source], '', 'sources', first.promise)
    expect(ui.control('sources-card').hidden).toBe(true)
    expect(ui.control('sources-notice').textContent).toBe('')
    await Bun.sleep(220)
    expect(ui.control('sources-card').hidden).toBe(false)
    expect(ui.control('refresh-sources').classList.contains('reading')).toBe(true)
    first.resolve()
    await Bun.sleep(160)
    const row = ui.control('sources-rows').children[0]
    expect(row).toBeDefined()
    expect(ui.control('sources-notice').textContent).toBe('')
    ui.reply({ revision: revisionOne, sources: [source] })
    ui.click('refresh-sources')
    await Bun.sleep(0)
    expect(ui.control('sources-rows').children[0]).toBe(row)
    expect(ui.control('refresh-sources').classList.contains('reading')).toBe(false)
  })

  test('registers a named source and copies a one-time enrollment code', async () => {
    const ui = harness([])
    await Bun.sleep(0)
    ui.click('add-source')
    expect(ui.location.hash).toBe('#view=sources&add=')
    fillDevice(ui)
    ui.replyCreate()
    ui.submit()
    const id = String(ui.lastBody().id)
    expect(ui.lastBody()).toEqual({ revision: revisionOne, action: 'create', id, name: source.name })
    await Bun.sleep(0)
    expect(ui.location.hash).toBe(`#view=sources&source=${id}`)
    expect(ui.control('enrollment-instructions').textContent).toContain('复制接入码')
    expect(facts(ui.control('source-facts'))['上报凭据']).toBe('已配置')
    ui.reply({ code: 'muh1.synthetic' })
    ui.click('issue-enrollment')
    expect(ui.lastBody()).toEqual({ revision: revisionTwo, action: 'invite', id })
    await Bun.sleep(0)
    expect(ui.control('enrollment-dialog').open).toBe(true)
    expect(ui.control('issued-enrollment').value).toBe('muh1.synthetic')
    expect(ui.control('enrollment-copy-status').textContent).toContain('已复制')
    ui.click('close-enrollment')
    expect(ui.control('issued-enrollment').value).toBe('')
  })

  test('reconciles a lost creation receipt by source ID despite a duplicate name', async () => {
    const ui = harness([source], '#add')
    await Bun.sleep(0)
    fillDevice(ui)
    const response = Promise.withResolvers<Response>()
    ui.replies.push(() => response.promise)
    ui.submit()
    const id = String(ui.lastBody().id)
    expect(ui.location.hash).toBe(`#view=sources&add=${id}`)
    ui.reply({ revision: revisionTwo, sources: [source, { ...source, id }] })
    response.reject(new Error('lost receipt'))
    await Bun.sleep(0)
    expect(ui.location.hash).toBe(`#view=sources&source=${id}`)
    expect(ui.control('source-notice').textContent).toContain('已确认设备登记成功')

    const reopened = harness([source, { ...source, id }], `#add=${id}`)
    await Bun.sleep(0)
    expect(reopened.location.hash).toBe(`#view=sources&source=${id}`)
    expect(reopened.requests.map(request => request.init.method)).toEqual(['GET'])
  })

  test('waits for explicit retry when the previous write result cannot be confirmed', async () => {
    const ui = harness([source], '#add')
    await Bun.sleep(0)
    fillDevice(ui)
    ui.replies.push(async () => { throw new Error('lost response') })
    ui.reply({ revision: revisionOne, sources: [source] })
    ui.submit()
    const id = String(ui.lastBody().id)
    await Bun.sleep(0)
    expect(ui.control('save-source').disabled).toBe(true)
    expect(ui.requests.map(request => request.init.method)).toEqual(['GET', 'POST', 'GET'])
    ui.click('review-latest')
    ui.replyCreate()
    ui.submit()
    expect(ui.lastBody().id).toBe(id)
    await Bun.sleep(0)
    expect(ui.location.hash).toBe(`#view=sources&source=${id}`)
  })

  test('requires an explicit database confirmation and lets the administrator cancel and try again', async () => {
    const ui = harness([{ ...source, phase: 'pending_approval' }], `#source=${source.id}`)
    await Bun.sleep(0)
    ui.reply({ confirmation: revisionThree })
    ui.click('approve-source')
    await Bun.sleep(0)
    expect(ui.control('action-confirmation').open).toBe(true)
    expect(ui.control('confirmation-title').textContent).toBe('创建中心用量数据库')
    expect(ui.lastBody()).toEqual({ action: 'prepare_create', id: source.id, revision: revisionOne })
    ui.close('cancel')
    expect(ui.requests).toHaveLength(2)
    ui.reply({ confirmation: revisionThree })
    ui.click('approve-source')
    await Bun.sleep(0)
    ui.reply({ revision: revisionTwo, sources: [source] })
    ui.close('confirm')
    expect(ui.lastBody()).toEqual({ action: 'confirm_create', id: source.id, revision: revisionOne, confirmation: revisionThree })
    await Bun.sleep(0)
    expect(ui.control('approve-source').hidden).toBe(true)
  })

  test('polls staged and published source progress without replacing an edit draft', async () => {
    const time = new Date().toISOString()
    const active = { ...source, lastPageAt: time, lastSeenAt: time, stagedRows: 350 }
    const ui = harness([source], `#source=${source.id}`)
    await Bun.sleep(0)
    ui.input('source-name', '保留修改')
    const progress = () => ui.control('source-facts').children[0].children[1].children[0]
    expect(progress().children[1].attributes.get('aria-valuenow')).toBeUndefined()
    ui.reply({ revision: revisionOne, sources: [active] })
    ui.poll()
    await Bun.sleep(0)
    expect(progress().dataset.progress).toBe('active')
    expect(progress().children[0].textContent).toBe('正在补齐历史')
    expect(progress().children[2].textContent).toBe('已汇总 350 组')
    expect(progress().children[1].attributes.get('aria-valuenow')).toBeUndefined()
    expect(ui.control('source-name').value).toBe('保留修改')
    ui.reply({ error: { code: 'source_management_unavailable' } }, 503)
    ui.poll()
    await Bun.sleep(0)
    expect(ui.control('sources-notice').textContent).toContain('上次读取')
    expect(progress().children[2].textContent).toBe('已汇总 350 组')
    ui.reply({ revision: revisionOne, sources: [{ ...active, stagedRows: 501 }] })
    ui.poll()
    await Bun.sleep(0)
    expect(progress().children[1].attributes.get('aria-valuenow')).toBeUndefined()
    const complete = { ...active, phase: 'sync', hasMore: false, syncing: false, stagedRows: null, lastSyncedAt: time,
      coverage: { count: 500, from: time, to: time } }
    ui.reply({ revision: revisionOne, sources: [complete] })
    ui.poll()
    await Bun.sleep(0)
    expect(ui.control('sources-notice').textContent).toBe('')
    expect(progress().dataset.progress).toBe('done')
    expect(progress().children[0].textContent).toBe('已同步')
    expect(progress().children[2].textContent).toBe('已发布 500 组')
    expect(progress().children[3].textContent).toBe('100%')
    const gate = Promise.withResolvers<Response>()
    ui.replies.push(() => gate.promise)
    ui.poll()
    ui.leave()
    expect(ui.requests.at(-1)?.init.signal?.aborted).toBe(true)
    gate.resolve(Response.json({ revision: revisionOne, sources: [active] }))
    await Bun.sleep(0)
    expect(progress().dataset.progress).toBe('done')
  })

  test('retains drafts across refresh and revision conflicts and requires explicit discard', async () => {
    const ui = harness()
    await Bun.sleep(0)
    ui.editFirst()
    ui.input('source-name', '我的草稿')
    ui.reply({ revision: revisionTwo, sources: [{ ...source, name: '新名称' }] })
    ui.click('refresh-editor')
    await Bun.sleep(0)
    expect(ui.control('source-name').value).toBe('我的草稿')
    expect(ui.control('save-source').disabled).toBe(true)
    expect(ui.control('latest-source').textContent).toContain('新名称')
    ui.click('review-latest')
    expect(ui.control('save-source').disabled).toBe(false)
    expect(ui.control('source-name').value).toBe('我的草稿')
    ui.click('reset-source')
    expect(ui.control('leave-confirmation').hidden).toBe(false)
    ui.click('discard-source')
    expect(ui.control('editor').hidden).toBe(true)
  })

  test('shows each source upgrade requirement and resumes the normal status without changing its draft', async () => {
    const time = new Date().toISOString()
    const complete = { ...source, phase: 'sync', hasMore: false, lastSeenAt: time, lastSyncedAt: time, lastPageAt: time,
      coverage: { count: 25, from: time, to: time } }
    const sourceUpgrade = { ...complete, reportingIssue: 'source_update_required' }
    const hubUpgrade = { ...complete, id: revisionThree, reportingIssue: 'center_update_required' }
    const ui = harness([sourceUpgrade, hubUpgrade])
    await Bun.sleep(0)
    const listProgress = () => ui.control('sources-rows').children.map(row => row.children[1].children[0])
    expect(listProgress().map(progress => progress.children[0].textContent)).toEqual(['来源插件需要升级', '中心插件需要升级'])
    for (const progress of listProgress()) {
      expect(progress.dataset.progress).toBe('error')
      expect(progress.children[0].attributes.get('data-tone')).toBe('error')
      expect(progress.children[1].attributes.get('aria-valuenow')).toBeUndefined()
    }
    ui.editFirst()
    expect(facts(ui.control('source-facts'))['详细信息']).toContain('保留现有配置，升级来源设备')
    expect(facts(ui.control('source-facts'))['上报凭据']).toBe('已配置')
    ui.input('source-name', '保留修改')
    ui.reply({ revision: revisionOne, sources: [complete, hubUpgrade] })
    ui.poll()
    await Bun.sleep(0)
    expect(facts(ui.control('source-facts'))['状态']).toBe('已同步')
    expect(facts(ui.control('source-facts'))['详细信息']).toBeUndefined()
    expect(listProgress().map(progress => progress.dataset.progress)).toEqual(['done', 'error'])
    expect(ui.control('source-name').value).toBe('保留修改')
    expect(ui.control('save-source').disabled).toBe(false)
    expect(ui.requests.map(request => request.init.method)).toEqual(['GET', 'GET'])
  })

  test('updates the database issue notice when the reporting listener is unchanged', async () => {
    const ui = harness()
    await Bun.sleep(0)
    ui.reply({ revision: revisionOne, sources: [source], ledgerIssue: 'ledger_version_unsupported' })
    ui.poll()
    await Bun.sleep(0)
    expect(ui.control('sources-notice').textContent).toContain('中心数据库不可用，请保留现有数据')
    expect(ui.control('sources-notice').attributes.get('data-tone')).toBe('error')
    ui.reply({ revision: revisionOne, sources: [source], ledgerIssue: null })
    ui.poll()
    await Bun.sleep(0)
    expect(ui.control('sources-notice').textContent).toBe('')
  })

  test('reopens an expired management session with the dashboard filters and no key in its URL', async () => {
    const ui = harness([], '#add')
    await Bun.sleep(0)
    fillDevice(ui)
    ui.reply({ error: { code: 'admin_token_invalid' } }, 403)
    ui.submit()
    await Bun.sleep(0)
    expect(ui.control('management-reentry').hidden).toBe(false)
    ui.click('resume-management')
    const target = new URL(ui.navigations[0])
    expect(target.pathname).toBe('/plugin/_magpie/service/configuration/')
    expect(target.searchParams.get('back')).toBe('?view=sessions&period=30d&agent=codex')
    expect(target.hash).toBe(`#view=sources&add=${String(ui.lastBody().id)}`)
    expect(target.href).not.toContain(adminToken)
  })

  test('groups source diagnostics and preserves the last read after a refresh failure', async () => {
    const ui = harness([local, { ...source, phase: 'pending_approval' }], '', 'status')
    await Bun.sleep(0)
    expect(ui.requests.map(request => request.path)).toEqual(['../api/status', '../api/sources'])
    const list = ui.control('source-diagnostics-list')
    expect(list.children).toHaveLength(1)
    expect(facts(list.children[0].children[1])['状态']).toContain('等待批准接入')
    expect(ui.control('source-diagnostics').hidden).toBe(false)
    ui.reply({ revision: revisionOne, sources: [local, { ...source, reportingIssue: 'source_update_required' },
      { ...source, id: revisionThree, reportingIssue: 'center_update_required' }] })
    ui.click('refresh')
    await Bun.sleep(0)
    expect(list.children.map(item => item.children[0].children[1].textContent)).toEqual(['来源插件需要升级', '中心插件需要升级'])
    expect(facts(list.children[1].children[1])['详细信息']).toContain('升级中心设备')
    ui.reply({ error: { code: 'source_save_failed' } }, 503)
    ui.click('refresh')
    await Bun.sleep(0)
    expect(list.children).toHaveLength(2)
    expect(ui.control('source-diagnostics-notice').textContent).toContain('上次读取')
    expect(ui.control('phase').textContent).toBe('后台已就绪')
    ui.leave()
  })
})
