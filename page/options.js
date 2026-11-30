const usageHubOptions = (() => {
  const fieldLabels = {
    schema: '配置版本', role: '设备角色', enabled: '启停', center: '中心设置', source: '来源配置', configRevision: '保存修订',
  }
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

  class FieldError extends Error {
    constructor(field, message) {
      super(message)
      this.field = field
    }
  }

  function revision(value) {
    return typeof value === 'string' && value.length === 36 && uuidV4.test(value) ? value : ''
  }

  function createId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    bytes[6] = (bytes[6] & 0x0f) | 0x40
    bytes[8] = (bytes[8] & 0x3f) | 0x80
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }

  function roleOf(saved) {
    return saved?.schema === 2 && saved.enabled === true && ['center', 'source'].includes(saved.role) ? saved.role : null
  }

  function centerEnabled(saved) { return roleOf(saved) === 'center' }

  function dashboardTimestamp(value) {
    if (typeof value !== 'string'
      || !/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(value)
      || /\.\d{3}\d*[1-9]\d*(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return NaN
    const date = value.slice(0, 10)
    const midnight = new Date(`${date}T00:00:00Z`)
    return Number.isFinite(midnight.getTime()) && midnight.toISOString().slice(0, 10) === date ? Date.parse(value) : NaN
  }

  function dashboardSearch(raw) {
    const params = new URLSearchParams(typeof raw === 'string' ? raw : '')
    const filters = new URLSearchParams()
    for (const [key, choices] of Object.entries({ view: ['overview', 'details'], period: ['today', '7d', '30d'],
      via: ['through', 'conversation', 'all'], metric: ['tokens', 'calls', 'cost'], bucket: ['hour', 'day'], chart: ['line'],
    })) {
      const value = params.get(key)
      if (choices.includes(value)) filters.set(key, value)
    }
    const from = params.get('from')
    const to = params.get('to')
    if (params.get('period') === 'custom' && dashboardTimestamp(from) < dashboardTimestamp(to)) {
      filters.set('period', 'custom')
      filters.set('from', from)
      filters.set('to', to)
    }
    const detailFrom = params.get('detailFrom')
    const detailTo = params.get('detailTo')
    if (filters.get('view') === 'details' && dashboardTimestamp(detailFrom) < dashboardTimestamp(detailTo)) {
      filters.set('detailFrom', detailFrom)
      filters.set('detailTo', detailTo)
    }
    const sourceId = params.get('sourceId')
    if (sourceId === 'local' || revision(sourceId)) filters.set('sourceId', sourceId)
    const model = params.get('model')
    if (model !== null && model.length <= 512 && !/[\u0000-\u001f\u007f]/u.test(model)) filters.set('model', model)
    return filters.size ? `?${filters}` : ''
  }

  function pageServiceLink(service, current, saved) {
    try {
      const url = new URL(service)
      if (url.origin !== new URL(current).origin || url.username || url.password || !url.pathname.endsWith('/_magpie/service/')) return ''
      const target = new URLSearchParams()
      const selectedRevision = revision(saved?.configRevision)
      if (selectedRevision) target.set('revision', selectedRevision)
      if (centerEnabled(saved)) target.set('view', 'dashboard')
      url.search = ''
      url.hash = target.toString()
      return url.href
    } catch {
      return ''
    }
  }

  function gatewayUrl(value) {
    if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\\\s\u0000-\u001f\u007f]+\/?$/i.test(value)) return ''
    try {
      const url = new URL(value)
      if (url.href !== `${url.origin}/` || !['127.0.0.1', '[::1]'].includes(url.hostname)) return ''
      return url.href
    } catch {
      return ''
    }
  }

  function settingsView(saved) {
    const center = saved.center ?? {}
    return {
      centerGatewayUrl: gatewayUrl(center.centerGatewayUrl),
      ingestHost: typeof center.ingestHost === 'string' ? center.ingestHost : '',
      ingestPort: String(center.ingestPort ?? 3494),
      reportUrl: typeof center.reportUrl === 'string' ? center.reportUrl : '',
      sourceAllowedCidrs: typeof center.sourceAllowedCidrs === 'string' ? center.sourceAllowedCidrs : '',
      timeZone: typeof center.timeZone === 'string' ? center.timeZone : 'Asia/Shanghai',
      requestTimeoutSec: String(center.requestTimeoutSec ?? 30),
    }
  }

  function sourcePatch(enrollmentFile) {
    if (typeof enrollmentFile !== 'string' || !/^[0-9a-f]{64}\.json$/u.test(enrollmentFile)) {
      throw new Error('enrollment_storage_unavailable')
    }
    return { schema: 2, role: 'source', enabled: true, source: { enrollmentFile } }
  }

  function serviceStatus(service) {
    return fetch(new URL('api/status', service), { cache: 'no-store', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(3500) }).then(response => {
      if (!response.ok) throw new Error('status_unavailable')
      return response.json()
    })
  }

  function isListenAddress(value) {
    if (typeof value !== 'string' || /[^\da-f:.]/i.test(value)) return false
    if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)) {
      return value.split('.').every(part => Number(part) <= 255)
    }
    if (!value.includes(':')) return false
    try { return Boolean(new URL(`http://[${value}]/`).hostname) } catch { return false }
  }

  function sourceFragment(rawHash) {
    const params = new URLSearchParams(typeof rawHash === 'string' ? rawHash.replace(/^#/, '') : '')
    const add = params.get('add')
    if (add === '') return '#add'
    if (revision(add)) return `#add=${add}`
    const value = params.get('source')
    return value === 'local' || revision(value) ? `#source=${value}` : ''
  }

  function sourceCidrs(value, field = 'sourceAllowedCidrs') {
    const entries = value.trim() ? value.trim().split(/\s*,\s*|\s+/u) : []
    const invalid = () => new FieldError(field, field === 'ingestHost' ? '请输入中心私网 IP。' : '请输入私网 CIDR 范围，例如 10.0.0.5/32 或 fd00::5/128。')
    if (value.length > 2048) throw invalid()
    for (const entry of entries) {
      const [ip, prefix, extra] = entry.split('/')
      const ipv6 = ip.includes(':')
      const [first, second] = ip.split('.').map(Number)
      const bits = Number(prefix)
      const privateRange = ipv6 ? /^f[cd][0-9a-f]{2}:/i.test(ip) && bits >= 7
        : (first === 10 && bits >= 8) || (first === 172 && second >= 16 && second <= 31 && bits >= 12)
          || (first === 192 && second === 168 && bits >= 16) || (first === 100 && second >= 64 && second <= 127 && bits >= 10)
      if (!isListenAddress(ip) || !/^[1-9]\d{0,2}$/.test(prefix ?? '')
        || !privateRange || bits > (ipv6 ? 128 : 32) || extra !== undefined) throw invalid()
    }
    return [...new Set(entries)].join(',')
  }

  function isTimeZone(value) {
    if (!/^[A-Za-z][\w+/-]*$/.test(value)) return false
    try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: value })) } catch { return false }
  }

  function settingsPatch(draft) {
    const { requestTimeoutSec, ingestPort } = draft
    if (!Number.isInteger(requestTimeoutSec) || requestTimeoutSec < 1 || requestTimeoutSec > 120) {
      throw new FieldError('requestTimeoutSec', '请输入 1 至 120 的整数。')
    }
    const address = draft.centerGatewayUrl.trim()
    const centerGatewayUrl = gatewayUrl(address)
    const timeZone = draft.timeZone.trim()
    const ingestHost = draft.ingestHost.trim()
    const sourceAllowedCidrs = sourceCidrs(draft.sourceAllowedCidrs)
    if (address && !centerGatewayUrl) throw new FieldError('centerGatewayUrl', '请输入有效的 HTTP(S) 回环网关根地址。')
    if (!isTimeZone(timeZone)) throw new FieldError('timeZone', '请输入有效的 IANA 时区，例如 Asia/Shanghai。')
    if (ingestHost && !isListenAddress(ingestHost)) throw new FieldError('ingestHost', '请输入中心私网 IP。')
    if (ingestHost) sourceCidrs(`${ingestHost}/${ingestHost.includes(':') ? 128 : 32}`, 'ingestHost')
    if (ingestHost && !sourceAllowedCidrs) throw new FieldError('sourceAllowedCidrs', '启用监听时请填写允许上报的来源网段。')
    if (!Number.isInteger(ingestPort) || ingestPort < 1 || ingestPort > 65535) {
      throw new FieldError('ingestPort', '请输入 1 至 65535 的整数。')
    }
    const addressForSources = draft.reportUrl.trim()
    let reportUrl = ''
    if (addressForSources) {
      try {
        const url = new URL(addressForSources)
        const ip = url.hostname.replace(/^\[|\]$/g, '')
        if (!ingestHost || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(addressForSources) || !isListenAddress(ip)) throw new Error()
        sourceCidrs(`${ip}/${ip.includes(':') ? 128 : 32}`, 'reportUrl')
        reportUrl = url.href
      } catch { throw new FieldError('reportUrl', '请填写来源可访问的私网 HTTP(S) 根地址。') }
    }
    return { schema: 2, role: 'center', enabled: true, center: { sourceAllowedCidrs, ingestHost, ingestPort,
      requestTimeoutSec, ...(centerGatewayUrl ? { centerGatewayUrl } : {}), ...(reportUrl ? { reportUrl } : {}), timeZone } }
  }

  function fieldDifferences(expected, actual) {
    return Object.keys(fieldLabels).filter(field => {
      const left = expected[field]
      const right = actual[field]
      if (field !== 'center' && field !== 'source') return !Object.is(left, right)
      const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])
      return [...keys].some(key => !Object.is(left?.[key], right?.[key]))
    }).map(field => fieldLabels[field])
  }

  function createSession(bridge, publish) {
    let saved = null
    let pending = null
    let conflict = null
    let sequence = 0
    let writing = false
    let refreshing = false

    function report(result) {
      publish({ result, saved, writing, refreshing, pending: pending !== null, latest: conflict?.latest, differences: conflict?.differences })
    }

    async function read() {
      const value = await bridge.get()
      if (value === undefined || value === null) return {}
      if (typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_options')
      return value
    }

    function acceptRead(latest) {
      const previous = pending ?? saved
      const differences = previous ? fieldDifferences(previous, latest) : []
      const isReadback = pending !== null
      pending = null
      conflict = differences.length ? { latest, differences } : null
      if (conflict) return isReadback ? 'readback_mismatch' : 'conflict'
      saved = latest
      return isReadback ? 'confirmed' : 'loaded'
    }

    async function refresh() {
      if (writing) return
      const request = ++sequence
      refreshing = true
      report('loading')
      let result = pending ? 'readback_failed' : 'read_failed'
      try {
        const latest = await read()
        if (sequence === request) result = acceptRead(latest)
      } catch {}
      if (sequence !== request) return
      refreshing = false
      report(result)
    }

    async function submit(patch) {
      if (!saved || writing || refreshing || pending || conflict) return
      writing = true
      report('writing')
      let result = 'preflight_failed'
      try {
        const write = async () => {
          const latest = await read()
          const differences = fieldDifferences(saved, latest)
          if (differences.length) {
            conflict = { latest, differences }
            return 'conflict'
          }
          const previous = latest.schema === 2 ? latest : latest.servicePort === undefined ? {} : { servicePort: latest.servicePort }
          const expected = { ...previous, ...patch, configRevision: createId() }
          pending = expected
          result = 'readback_failed'
          try {
            await bridge.set(expected)
          } catch {
            const observed = await read()
            if (!fieldDifferences(latest, observed).length) {
              pending = null
              return 'write_failed'
            }
            return acceptRead(observed)
          }
          return acceptRead(await read())
        }
        result = await (bridge.submit ? bridge.submit(write) : write())
      } catch {
      } finally {
        writing = false
        report(result)
      }
    }

    function adoptLatest() {
      if (!conflict || writing || refreshing) return
      saved = conflict.latest
      conflict = null
      report('rebased')
    }

    return { refresh, submit, adoptLatest }
  }

  return { FieldError, revision, createId, centerEnabled, dashboardSearch, dashboardTimestamp, pageServiceLink,
    sourceFragment, settingsView, settingsPatch, sourcePatch, roleOf, serviceStatus, createSession }
})()
if (typeof window !== 'undefined') window.usageHubOptions = usageHubOptions
