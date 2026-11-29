window.usageHubFormat = (() => {
  function compactCount(value) {
    const { chineseUnits, lang } = window.usageHubHost.usageDisplay
    if (chineseUnits && (lang === 'zh' || lang === 'zh-TW')) {
      if (value >= 1e8) return `${Number((value / 1e8).toFixed(2))} ${lang === 'zh-TW' ? '億' : '亿'}`
      if (value >= 1e4) return `${Number((value / 1e4).toFixed(1))} ${lang === 'zh-TW' ? '萬' : '万'}`
      return String(value)
    }
    if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
    if (value >= 1e7) return `${Math.round(value / 1e6)}M`
    if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
    if (value >= 1e5) return `${Math.round(value / 1e3)}K`
    if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
    return String(value)
  }

  function cost(value, unpriced = 0, axis = false) {
    if (value === null || (value === 0 && unpriced)) return '—'
    const { rate } = window.usageHubHost.usageDisplay
    const amount = value * (rate || 1)
    const sign = rate ? '¥' : '$'
    if (axis) return sign + amount.toFixed(amount >= 10 ? 0 : amount >= 1 ? 1 : 2)
    const digits = amount >= 1 ? 2 : amount > 0 && amount < 1e-3 ? 1 - Math.floor(Math.log10(amount)) : 3
    const text = digits > 100 ? amount.toExponential(1) : amount.toFixed(digits)
    return sign + text
  }

  function duration(value) {
    if (!Number.isFinite(value) || value <= 0) return '—'
    const milliseconds = Math.round(value)
    return milliseconds < 1000 ? `${milliseconds} 毫秒` : `${(milliseconds / 1000).toFixed(milliseconds < 10_000 ? 1 : 0)} 秒`
  }

  function createTimeFormats(timeZone) {
    const format = options => new Intl.DateTimeFormat('zh-CN', { timeZone, ...options })
    const day = { month: 'short', day: 'numeric' }
    const clock = { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }
    return {
      day: format(day), date: format({ ...day, year: 'numeric' }), year: format({ year: 'numeric' }),
      clock: format(clock), full: format({ ...clock, year: 'numeric', month: 'numeric', day: 'numeric' }),
    }
  }

  return { compactCount, cost, duration, createTimeFormats }
})()
