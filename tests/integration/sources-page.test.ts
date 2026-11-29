import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const scripts = ['../../page/options.js', '../../ui/sources/onboarding.js']
  .map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n')
const sourceScript = readFileSync(new URL('../../ui/sources/sources.js', import.meta.url), 'utf8')
const statusScript = readFileSync(new URL('../../ui/status.js', import.meta.url), 'utf8')
const adminToken = 'b'.repeat(64)
const key = 'mk_synthetic_fixture'
const revisionOne = '11111111-1111-4111-8111-111111111111'
const revisionTwo = '22222222-2222-4222-8222-222222222222'
const revisionThree = '33333333-3333-4333-8333-333333333333'
const endpoint = 'http://10.0.0.5:3425/'
const source = { id: 'b49664b2-d102-4e01-93b0-a67d696bd618', name: '合成来源', enabled: true, transport: 'native',
  phase: 'backfill', hasMore: true, lastSeenAt: null, lastPageAt: null, lastSyncedAt: null, recoveryReason: null,
  rebuildAllowed: true, gap: null, endpoint, keyConfigured: true, coverage: null, syncError: null,
  nextAttemptAt: null, lastAttemptAt: null,
}
const local = { ...source, id: 'local', name: '中心本机', endpoint: null, keyConfigured: false, transport: 'local' }

class Control extends EventTarget {
  checked = false
  disabled = false
  hidden = false
  open = false
  parentElement?: Control
  href = ''
  value = ''
  textContent = ''
  children: Control[] = []
  attributes = new Map<string, string>()
  dataset: Record<string, string> = {}
  style = { setProperty() {} }
  append(...children: Control[]) { this.children.push(...children); for (const child of children) child.parentElement = this }
  prepend(child: Control) { this.children.unshift(child); child.parentElement = this }
  replaceChildren(...children: Control[]) { this.children = []; this.append(...children) }
  setAttribute(name: string, value: string) { this.attributes.set(name, value) }
  removeAttribute(name: string) { this.attributes.delete(name) }
  focus() {}
}

function harness(sources: object[] = [source], hash = '', mode = 'sources') {
  const controls = new Map<string, Control>()
  const requests: { path: string; init: RequestInit }[] = []
  const replies: (() => Promise<Response>)[] = []
  const location = new URL(`https://magpie.example/plugin/_magpie/service/${mode}/${hash}`)
  const navigations: string[] = []
  const browserLocation = Object.assign(location, { assign(relative: string) { navigations.push(new URL(relative, location).href) } })
  function control(id: string) {
    if (!controls.has(id)) controls.set(id, new Control())
    return controls.get(id)!
  }
  function reply(payload: unknown, status = 200) {
    replies.push(async () => Response.json(payload, { status }))
  }
  function lastBody() {
    return JSON.parse(String(requests.at(-1)?.init.body)) as Record<string, unknown>
  }
  function replyCreate() {
    replies.push(async () => Response.json({ revision: revisionTwo, sources: [...sources, { ...source, id: lastBody().id }] }, { status: 201 }))
  }
  let enter: ((route: { revision: string }) => void) | undefined
  let leave: (() => void) | undefined
  let onPoll: (() => void) | undefined
  const navigation = {
    register(_view: string, panel: { enter: (route: { revision: string }) => void; leave?: () => void }) { enter = panel.enter; leave = panel.leave },
    isActive: () => true,
    sourceHash: () => location.hash,
    setSourceHash(fragment: string) { location.hash = fragment },
    url: (path: string) => `../${path}`,
    async reconnect() {},
    waitForService() {},
  }
  const runtime = { schema: 'magpie-usage-hub/status-v1', role: 'center', phase: 'ready', collectorPhase: 'ready' }
  reply({ revision: revisionOne, sources })
  const document = Object.assign(new EventTarget(), { getElementById: control, querySelector: () => ({ content: adminToken }),
    createElement: () => new Control(), hidden: false,
  })
  const window = Object.assign(new EventTarget(), { usageHubHost: { visible: true, backSearch: () => '?period=30d&via=conversation' },
    usageHubConfig: navigation, location: browserLocation,
  })
  runInNewContext(`${scripts}\n;${mode === 'status' ? statusScript : sourceScript}`, {
    window, document,
    async fetch(path: string, init: RequestInit) {
      requests.push({ path, init })
      if (path === '../api/status') return Response.json(runtime)
      const next = replies.shift()
      if (!next) throw new Error('fixture_response_missing')
      return next()
    },
    AbortController, AbortSignal, Event, Intl, URL, URLSearchParams, crypto,
    setInterval(callback: () => void) { onPoll = callback; return 1 },
    clearInterval(timer?: number) { if (timer) onPoll = undefined },
  })
  const enterPage = () => enter?.({ revision: '' })
  enterPage()
  return { control, requests, replies, reply, replyCreate, lastBody, location, navigations, enter: enterPage, leave: () => leave?.(),
    poll() { onPoll?.() },
    click(id: string) { control(id).dispatchEvent(new Event('click', { cancelable: true })) },
    submit() { control('save-source').dispatchEvent(new Event('click', { cancelable: true })) },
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
  ui.input('source-endpoint', endpoint.slice(0, -1))
  ui.input('source-key', key)
}

function facts(control: Control) {
  return Object.fromEntries(control.children.map(({ children: [term, description] }) =>
    [term.textContent, description.children[0]?.children[0].textContent ?? description.textContent]))
}

describe('native source management page', () => {
  test('tests the connection without registration, then saves once and clears the key', async () => {
    const ui = harness([])
    await Bun.sleep(0)
    ui.click('add-source')
    expect(ui.location.hash).toBe('#add')
    expect(ui.control('editor').hidden).toBe(false)
    expect(ui.control('source-form-heading').hidden).toBe(true)
    fillDevice(ui)
    ui.reply({ ok: true })
    ui.click('test-source')
    expect(ui.lastBody()).toEqual({ action: 'test', endpoint, key })
    await Bun.sleep(0)
    expect(ui.control('source-notice').textContent).toContain('连接测试通过')
    expect(ui.control('source-key').value).toBe(key)
    const gate = Promise.withResolvers<Response>()
    ui.replies.push(() => gate.promise)
    ui.enterField('source-name', true)
    expect(ui.requests).toHaveLength(2)
    ui.submit()
    ui.enterField('source-key')
    expect(ui.requests).toHaveLength(3)
    expect(ui.requests.at(-1)).toMatchObject({ path: '../api/sources', init: { method: 'POST', credentials: 'omit',
      headers: { 'X-Magpie-Usage-Admin': adminToken, 'Content-Type': 'application/json' },
    } })
    const id = String(ui.lastBody().id)
    expect(id).toMatch(/^[0-9a-f-]{36}$/u)
    expect(ui.lastBody()).toEqual({ revision: revisionOne, action: 'create', id, name: source.name, endpoint, key, enabled: true })
    expect(ui.location.hash).toBe(`#add=${id}`)
    gate.resolve(Response.json({ revision: revisionTwo, sources: [{ ...source, id }] }, { status: 201 }))
    await Bun.sleep(0)
    expect(ui.location.hash).toBe(`#source=${id}`)
    expect(ui.control('source-form-heading').hidden).toBe(false)
    expect(ui.control('source-key').value).toBe('')
    expect(ui.control('source-notice').textContent).toContain('等待首次同步')
    expect(facts(ui.control('source-facts'))['只读密钥']).toBe('已配置')
    expect(facts(ui.control('source-facts'))['状态']).toBe('等待首次同步')
  })

  test('keeps drafts after a rejected test, rejects malformed addresses locally, and leaves private range checks to the center', async () => {
    const ui = harness([], '#add')
    await Bun.sleep(0)
    fillDevice(ui)
    for (const invalid of ['file://10.0.0.5', 'http://name.test:3425', 'http://10.0.0.5/admin', 'http://user@10.0.0.5',
      'http://10.0.0.5/?key=fixture', 'http://10.0.0.5/#fragment', 'http://010.0.0.5', 'http://10.0.0.5:0']) {
      ui.input('source-endpoint', invalid)
      ui.click('test-source')
      expect(ui.control('source-endpoint').attributes.get('aria-invalid')).toBe('true')
    }
    expect(ui.requests).toHaveLength(1)
    ui.input('source-endpoint', endpoint)
    ui.reply({ error: { code: 'scope_limited', detail: 'private fixture' } }, 502)
    ui.click('test-source')
    await Bun.sleep(0)
    expect(ui.control('source-notice').textContent).toContain('读取范围受限')
    expect(ui.control('source-notice').textContent).not.toContain('private fixture')
    expect(ui.control('source-key').value).toBe(key)
    expect(ui.control('source-endpoint').value).toBe(endpoint)
    expect(ui.location.hash).toBe('#add')
  })

  test('reconciles a lost creation receipt by source ID despite a duplicate name', async () => {
    const ui = harness([source], '#add')
    await Bun.sleep(0)
    fillDevice(ui)
    const response = Promise.withResolvers<Response>()
    ui.replies.push(() => response.promise)
    ui.enterField('source-key')
    const id = String(ui.lastBody().id)
    const fragment = ui.location.hash
    expect(fragment).toBe(`#add=${id}`)
    ui.reply({ revision: revisionTwo, sources: [source, { ...source, id }] })
    response.reject(new Error('lost receipt'))
    await Bun.sleep(0)
    expect(ui.location.hash).toBe(`#source=${id}`)
    expect(ui.control('source-notice').textContent).toContain('已确认设备登记成功')
    expect(ui.control('source-key').value).toBe('')

    const reopened = harness([source, { ...source, id }], fragment)
    await Bun.sleep(0)
    expect(reopened.location.hash).toBe(`#source=${id}`)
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
    expect(ui.control('source-key').value).toBe(key)
    expect(ui.control('save-source').disabled).toBe(true)
    expect(ui.requests.map(request => request.init.method)).toEqual(['GET', 'POST', 'GET'])
    ui.click('review-latest')
    ui.replyCreate()
    ui.submit()
    expect(ui.lastBody().id).toBe(id)
    await Bun.sleep(0)
    expect(ui.location.hash).toBe(`#source=${id}`)
  })

  test('confirms device identity before changing address and restores drafts after cancelled confirmation', async () => {
    const ui = harness()
    await Bun.sleep(0)
    ui.editFirst()
    ui.input('source-endpoint', 'https://10.0.0.6:3425')
    ui.submit()
    expect(ui.control('source-key').attributes.get('aria-invalid')).toBe('true')
    ui.input('source-key', key)
    ui.submit()
    expect(ui.control('confirmation-text').textContent).toContain('同一台设备')
    expect(ui.requests).toHaveLength(1)
    ui.click('cancel-action')
    expect(ui.control('source-key').value).toBe(key)
    ui.submit()
    const replacement = { ...source, endpoint: 'https://10.0.0.6:3425/', phase: 'rebuilding' }
    ui.reply({ revision: revisionTwo, sources: [replacement] })
    ui.click('confirm-action')
    expect(ui.lastBody()).toEqual({ action: 'update', id: source.id, revision: revisionOne, endpoint: replacement.endpoint, key })
    await Bun.sleep(0)
    expect(ui.control('source-key').value).toBe('')
    expect(facts(ui.control('source-facts'))['状态']).toBe('重建中')
    ui.input('source-enabled', false)
    ui.reply({ revision: revisionThree, sources: [{ ...replacement, enabled: false, phase: 'paused' }] })
    ui.submit()
    expect(ui.lastBody()).toEqual({ action: 'update', id: source.id, revision: revisionTwo, enabled: false })
    await Bun.sleep(0)
    expect(facts(ui.control('source-facts'))['状态']).toBe('已暂停')
  })

  test('shows source failure and progress separately, including the authorized empty result', async () => {
    const first = '2026-11-27T00:00:00Z'
    const later = '2026-11-27T06:00:00Z'
    const failed = { ...source, phase: 'sync', hasMore: false, lastSeenAt: first, lastPageAt: first, lastSyncedAt: first,
      syncError: 'ledger_write_failed', nextAttemptAt: later, coverage: { count: 1, from: first, to: first } }
    const ui = harness([failed], `#source=${source.id}`)
    await Bun.sleep(0)
    expect(facts(ui.control('source-facts'))['同步异常']).toContain('中心入库失败')
    expect(facts(ui.control('source-facts'))['下次重试']).toBeTruthy()
    expect(facts(ui.control('source-facts'))['已读记录区间']).toContain('1 条')
    ui.reply({ revision: revisionTwo, sources: [{ ...failed, syncError: null, coverage: null }] })
    ui.click('retry-source')
    expect(ui.lastBody()).toEqual({ action: 'retry', id: source.id, revision: revisionOne })
    await Bun.sleep(0)
    expect(facts(ui.control('source-facts'))['已读记录区间']).toBe('当前可读范围无记录')
    expect(facts(ui.control('source-facts'))['下次重试']).toBeUndefined()
  })

  test('polls staged and published source progress without replacing an edit draft', async () => {
    const time = '2026-11-29T00:15:00Z'
    const active = { ...source, syncing: true, lastAttemptAt: time, stagedRows: 350, totalRows: 500 }
    const ui = harness([source], `#source=${source.id}`)
    await Bun.sleep(0)
    ui.input('source-name', '保留修改')
    ui.input('source-key', key)
    const progress = () => ui.control('source-facts').children[0].children[1].children[0]
    expect(progress().children[1].attributes.get('aria-valuenow')).toBeUndefined()
    ui.reply({ revision: revisionOne, sources: [active] })
    ui.poll()
    await Bun.sleep(0)
    expect(progress().dataset.progress).toBe('active')
    expect(progress().children[0].textContent).toBe('正在补齐历史')
    expect(progress().children[2].textContent).toBe('已读取 350 条')
    expect(progress().children[1].attributes.get('aria-valuenow')).toBe('70')
    expect(progress().children[3].textContent).toBe('约 70%')
    expect(ui.control('source-name').value).toBe('保留修改')
    expect(ui.control('source-key').value).toBe(key)
    ui.reply({ error: { code: 'source_management_unavailable' } }, 503)
    ui.poll()
    await Bun.sleep(0)
    expect(ui.control('sources-notice').textContent).toContain('上次读取')
    expect(progress().children[2].textContent).toBe('已读取 350 条')
    ui.reply({ revision: revisionOne, sources: [{ ...active, stagedRows: 501 }] })
    ui.poll()
    await Bun.sleep(0)
    expect(progress().children[1].attributes.get('aria-valuenow')).toBe('99')
    const complete = { ...active, phase: 'sync', hasMore: false, syncing: false, stagedRows: null, lastSyncedAt: time,
      coverage: { count: 500, from: time, to: time } }
    ui.reply({ revision: revisionOne, sources: [complete] })
    ui.poll()
    await Bun.sleep(0)
    expect(ui.control('sources-notice').textContent).toBe('')
    expect(progress().dataset.progress).toBe('done')
    expect(progress().children[0].textContent).toBe('已同步')
    expect(progress().children[2].textContent).toBe('已发布 500 条')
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
    expect(target.pathname).toBe('/plugin/_magpie/service/')
    expect(target.searchParams.get('to')).toBe('sources')
    expect(target.searchParams.get('back')).toBe('?period=30d&via=conversation')
    expect(target.hash).toBe(`#add=${String(ui.lastBody().id)}`)
    expect(target.href).not.toContain(key)
    expect(target.href).not.toContain(adminToken)
  })

  test('groups source diagnostics and preserves the last read after a refresh failure', async () => {
    const ui = harness([local, { ...source, syncError: 'tls_failed' }], '', 'status')
    await Bun.sleep(0)
    expect(ui.requests.map(request => request.path)).toEqual(['../api/status', '../api/sources'])
    const list = ui.control('source-diagnostics-list')
    expect(list.children).toHaveLength(1)
    expect(facts(list.children[0].children[1])['同步异常']).toContain('TLS 证书')
    expect(ui.control('source-diagnostics').hidden).toBe(false)
    ui.reply({ error: { code: 'source_save_failed' } }, 503)
    ui.click('refresh')
    await Bun.sleep(0)
    expect(list.children).toHaveLength(1)
    expect(ui.control('source-diagnostics-notice').textContent).toContain('上次读取')
    expect(ui.control('phase').textContent).toBe('后台已就绪')
    ui.leave()
  })
})
