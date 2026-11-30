const usageHubOptions = (() => {
  const fieldLabels = {
    schema: '配置版本', role: '设备角色', enabled: '启停', center: '中心设置', source: '来源配置', configRevision: '保存修订',
    servicePort: '页面服务端口',
  }
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  const enrollmentName = /^[0-9a-f]{64}\.json$/u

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

  function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

  function hasCurrentRole(saved) { return saved?.schema === 2 && ['center', 'source'].includes(saved.role) }

  function roleOf(saved) { return hasCurrentRole(saved) && saved.enabled === true ? saved.role : null }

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

  function pageServiceLink(service, current) {
    if (typeof service !== 'string' || !service) return ''
    try {
      const url = new URL(service, current)
      if (url.origin !== new URL(current).origin || url.username || url.password || !url.pathname.endsWith('/_magpie/service/')) return ''
      url.search = ''
      url.hash = ''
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
    const center = hasCurrentRole(saved) && isRecord(saved.center) ? saved.center : {}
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

  function sourcePatch(enrollmentFile, requestTimeoutSec) {
    if (typeof enrollmentFile !== 'string' || !enrollmentName.test(enrollmentFile)) {
      throw new Error('enrollment_storage_unavailable')
    }
    const source = { enrollmentFile }
    if (isTimeout(requestTimeoutSec)) source.requestTimeoutSec = requestTimeoutSec
    return { schema: 2, role: 'source', enabled: true, source }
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
    const invalid = () => new FieldError(field, field === 'ingestHost' ? '请输入中心私网 IP。' : '请输入私网 CIDR 范围，例如 192.168.1.101/32。')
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

  function isPort(value) { return Number.isInteger(value) && value >= 1 && value <= 65535 }

  function isTimeout(value) { return Number.isInteger(value) && value >= 1 && value <= 120 }

  function readIngestHost(value) {
    const host = value.trim()
    if (host) sourceCidrs(`${host}/${host.includes(':') ? 128 : 32}`, 'ingestHost')
    return host
  }

  function listenerSettings(ingestHost, ingestPort) {
    const host = readIngestHost(ingestHost)
    if (!isPort(ingestPort)) {
      throw new FieldError('ingestPort', '请输入 1 至 65535 的整数。')
    }
    return { ingestHost: host, ingestPort }
  }

  function readReportUrl(ingestHost, value) {
    const address = value.trim()
    if (!address) return null
    try {
      const url = new URL(address)
      const ip = url.hostname.replace(/^\[|\]$/g, '')
      if (!ingestHost || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(address)) throw new Error()
      sourceCidrs(`${ip}/${ip.includes(':') ? 128 : 32}`, 'reportUrl')
      return url
    } catch { throw new FieldError('reportUrl', '请填写来源可访问的私网 HTTP(S) 根地址。') }
  }

  function reportAddress({ ingestHost, ingestPort, reportUrl }) {
    const listener = listenerSettings(ingestHost, ingestPort)
    const host = listener.ingestHost
    if (!host) return ''
    const url = readReportUrl(host, reportUrl) ?? new URL(`http://${host.includes(':') ? `[${host}]` : host}:${ingestPort}`)
    const port = url.port || (url.protocol === 'https:' ? '443' : '80')
    return `${url.protocol}//${url.hostname}:${port}`
  }

  function settingsPatch(draft) {
    const { requestTimeoutSec } = draft
    if (!isTimeout(requestTimeoutSec)) {
      throw new FieldError('requestTimeoutSec', '请输入 1 至 120 的整数。')
    }
    const address = draft.centerGatewayUrl.trim()
    const centerGatewayUrl = gatewayUrl(address)
    const timeZone = draft.timeZone.trim()
    const { ingestHost, ingestPort } = listenerSettings(draft.ingestHost, draft.ingestPort)
    const sourceAllowedCidrs = sourceCidrs(draft.sourceAllowedCidrs)
    if (address && !centerGatewayUrl) throw new FieldError('centerGatewayUrl', '请输入有效的 HTTP(S) 回环网关根地址。')
    if (!isTimeZone(timeZone)) throw new FieldError('timeZone', '请输入有效的 IANA 时区，例如 Asia/Shanghai。')
    if (ingestHost && !sourceAllowedCidrs) throw new FieldError('sourceAllowedCidrs', '启用监听时请填写允许上报的来源网段。')
    const reportUrl = readReportUrl(ingestHost, draft.reportUrl)?.href
    return { schema: 2, role: 'center', enabled: true, center: { sourceAllowedCidrs, ingestHost, ingestPort,
      requestTimeoutSec, ...(centerGatewayUrl ? { centerGatewayUrl } : {}), ...(reportUrl ? { reportUrl } : {}), timeZone } }
  }

  function currentCenter(value) {
    const center = {}
    if (gatewayUrl(value.centerGatewayUrl)) center.centerGatewayUrl = value.centerGatewayUrl
    if (isTimeout(value.requestTimeoutSec)) center.requestTimeoutSec = value.requestTimeoutSec
    if (typeof value.timeZone === 'string' && isTimeZone(value.timeZone)) center.timeZone = value.timeZone
    if (isPort(value.ingestPort)) center.ingestPort = value.ingestPort
    if (typeof value.ingestHost === 'string' && value.ingestHost.trim() === value.ingestHost) {
      try { center.ingestHost = readIngestHost(value.ingestHost) } catch {}
    }
    if (typeof value.sourceAllowedCidrs === 'string') {
      try {
        sourceCidrs(value.sourceAllowedCidrs)
        center.sourceAllowedCidrs = value.sourceAllowedCidrs
      } catch {}
    }
    if (typeof value.reportUrl === 'string' && value.reportUrl.trim() === value.reportUrl) {
      try {
        readReportUrl(center.ingestHost, value.reportUrl)
        center.reportUrl = value.reportUrl
      } catch {}
    }
    return center
  }

  function currentOptions(value) {
    const saved = {}
    const rawPort = value.servicePort
    const servicePort = typeof rawPort === 'string' && /^[+-]?\d+$/u.test(rawPort.trim()) ? Number(rawPort) : rawPort
    if (isPort(servicePort)) saved.servicePort = rawPort
    if (!hasCurrentRole(value)) return saved
    saved.schema = 2
    saved.role = value.role
    if (typeof value.enabled === 'boolean') saved.enabled = value.enabled
    const configRevision = revision(value.configRevision)
    if (configRevision) saved.configRevision = configRevision
    if (isRecord(value.center)) saved.center = currentCenter(value.center)
    if (isRecord(value.source)) {
      const source = {}
      if (isTimeout(value.source.requestTimeoutSec)) source.requestTimeoutSec = value.source.requestTimeoutSec
      const file = value.source.enrollmentFile
      if (typeof file === 'string' && enrollmentName.test(file)) source.enrollmentFile = file
      saved.source = source
    }
    return saved
  }

  function fieldDifferences(expected, actual) {
    return Object.keys(fieldLabels).filter(field => {
      const left = expected[field]
      const right = actual[field]
      if ((field !== 'center' && field !== 'source') || !left || !right) return !Object.is(left, right)
      const keys = new Set([...Object.keys(left), ...Object.keys(right)])
      return [...keys].some(key => !Object.is(left[key], right[key]))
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
      if (!isRecord(value)) throw new Error('invalid_options')
      return currentOptions(value)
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
          const expected = currentOptions({ ...latest, ...patch, configRevision: createId() })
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
    sourceFragment, settingsView, settingsPatch, listenerSettings, reportAddress, sourcePatch, roleOf, serviceStatus, createSession }
})()
if (typeof window !== 'undefined') window.usageHubOptions = usageHubOptions
