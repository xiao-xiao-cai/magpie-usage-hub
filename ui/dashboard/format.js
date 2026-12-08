window.usageHubFormat = (() => {
  const locale = window.usageHubLocale
  const { t, number, date } = locale
  function compactCount(value) {
    const { chineseUnits } = window.usageHubHost.usageDisplay
    const lang = locale.language
    if (chineseUnits && (lang === 'zh' || lang === 'zh-TW')) {
      if (value >= 1e8) return `${Number((value / 1e8).toFixed(2))} ${lang === 'zh-TW' ? '億' : '亿'}`
      if (value >= 1e4) return `${Number((value / 1e4).toFixed(1))} ${lang === 'zh-TW' ? '萬' : '万'}`
      return String(value)
    }
    if (value >= 1e9) return `${decimal(value / 1e9, 2)}B`
    if (value >= 1e7) return `${Math.round(value / 1e6)}M`
    if (value >= 1e6) return `${decimal(value / 1e6, 1)}M`
    if (value >= 1e5) return `${Math.round(value / 1e3)}K`
    if (value >= 1e3) return `${decimal(value / 1e3, 1)}K`
    return String(value)
  }

  function decimal(value, digits) {
    return number({ useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
  }

  function cost(value, axis = false) {
    if (value === null) return '—'
    const { rate } = window.usageHubHost.usageDisplay
    const amount = value * (rate || 1)
    const sign = rate ? '¥' : '$'
    if (axis) return sign + decimal(amount, amount >= 10 ? 0 : amount >= 1 ? 1 : 2)
    const digits = amount >= 1 ? 2 : amount > 0 && amount < 1e-3 ? 1 - Math.floor(Math.log10(amount)) : 3
    const text = digits > 100 ? amount.toExponential(1) : decimal(amount, digits)
    return sign + text
  }

  function summaryAmount({ cost, priced, unpriced }) {
    return priced === 0 && unpriced > 0 ? null : cost
  }

  function duration(value) {
    if (!Number.isFinite(value) || value < 0) return '—'
    const milliseconds = Math.round(value)
    return milliseconds < 1000 ? t('{value} ms', { value: number().format(milliseconds) }) : t('{value} s', { value: decimal(milliseconds / 1000, milliseconds < 10_000 ? 1 : 0) })
  }

  function bytes(value) {
    if (!Number.isFinite(value)) return '—'
    const units = ['B', 'KB', 'MB', 'GB', 'TB']
    let unit = 0
    while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++ }
    return `${decimal(value, unit && value < 10 ? 1 : 0)} ${units[unit]}`
  }

  function activeTime(seconds) {
    if (!Number.isFinite(seconds)) return '—'
    const hours = Math.floor(seconds / 3600)
    const minutes = Math.floor(seconds / 60) % 60
    return hours ? t('{hours} h {minutes} min', { hours: number().format(hours), minutes })
      : minutes ? t('{value} min', { value: minutes }) : t('{value} s', { value: Math.round(seconds) })
  }

  function cacheRate(totals) {
    const knownInput = totals.input + totals.cacheRead + totals.cacheWrite - totals.cacheUnknownInput
    return knownInput > 0 ? Math.min(1, totals.cacheRead / knownInput) : null
  }

  function createTimeFormats(timeZone) {
    const format = options => date({ timeZone, ...options })
    const day = { month: 'short', day: 'numeric' }
    const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
    return {
      day: format(day), date: format({ ...day, year: 'numeric' }), year: format({ year: 'numeric' }),
      clock: format(clock), full: format({ ...clock, year: 'numeric', month: 'numeric', day: 'numeric' }),
    }
  }

  function createRangeClock(timeZone) {
    const offsetFormat = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
    const offset = instant => {
      const name = offsetFormat.formatToParts(instant).find(part => part.type === 'timeZoneName').value
      if (name === 'GMT') return 0
      const [hours, minutes, seconds = 0] = name.slice(4).split(':').map(Number)
      return (name[3] === '-' ? -1 : 1) * (hours * 3600 + minutes * 60 + seconds) * 1000
    }
    const wall = instant => instant + offset(instant)
    function instant(wallTime, dayBoundary) {
      // Probe both sides of a transition and choose the first occurrence of a repeated time.
      const day = 86_400_000
      const offsets = new Set([offset(wallTime - day), offset(wallTime), offset(wallTime + day)])
      const candidates = [...offsets].map(value => wallTime - value).sort((left, right) => left - right)
      const exact = candidates.find(value => wall(value) === wallTime)
      if (exact !== undefined || !dayBoundary) return exact

      // A whole day starts at the transition if the clocks skip its midnight.
      let lower = candidates[0]
      let upper = candidates.at(-1)
      while (upper - lower > 1) {
        const middle = lower + Math.floor((upper - lower) / 2)
        if (wall(middle) < wallTime) lower = middle
        else upper = middle
      }
      return upper
    }
    return { wall, instant }
  }

  return { compactCount, cost, summaryAmount, duration, bytes, activeTime, cacheRate, createTimeFormats, createRangeClock }
})()
