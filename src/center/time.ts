const minuteMs = 60_000
const hourMs = 60 * minuteMs
const dayMs = 24 * hourMs

export type Range = { from: number; to: number }
export type Bucket = 'hour' | 'day' | 'week'
export type Period = 'today' | '24h' | '7d' | '30d' | '90d' | 'all' | 'custom'

export function readTimeZone(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z][\w+-]*(?:\/[\w+-]+)*$/u.test(value)) return null
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return null
  }
}

function offsetAt(formatter: Intl.DateTimeFormat, instant: number): number {
  const offset = formatter.formatToParts(instant).find(part => part.type === 'timeZoneName')?.value
  if (offset === 'GMT') return 0
  const match = offset?.match(/^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u)
  if (!match) throw new Error('invalid_time_zone_offset')
  const [, sign, hours, minutes, seconds] = match
  return (sign === '-' ? -1 : 1) * (Number(hours) * hourMs + Number(minutes) * minuteMs + Number(seconds ?? 0) * 1_000)
}

function newOffsetAt(formatter: Intl.DateTimeFormat, lower: number, upper: number, offset: number): number {
  while (upper - lower > 1) {
    const midpoint = lower + Math.floor((upper - lower) / 2)
    if (offsetAt(formatter, midpoint) === offset) lower = midpoint
    else upper = midpoint
  }
  return upper
}

function nextBoundary(formatter: Intl.DateTimeFormat, start: number, grain: Bucket): number {
  const unit = grain === 'hour' ? hourMs : grain === 'day' ? dayMs : 7 * dayMs
  // The Unix epoch falls on a Thursday.
  const shift = grain === 'week' ? 3 * dayMs : 0
  let instant = start
  for (;;) {
    const offset = offsetAt(formatter, instant)
    const wallBucket = Math.floor((instant + offset + shift) / unit)
    const boundary = (wallBucket + 1) * unit - offset - shift
    if (offsetAt(formatter, boundary) === offset) return boundary

    const change = newOffsetAt(formatter, instant, boundary, offset)
    if (grain === 'hour' || Math.floor((change + offsetAt(formatter, change) + shift) / unit) !== wallBucket) return change
    instant = change
  }
}

export function createCalendar(timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en', { timeZone, timeZoneName: 'longOffset' })
  const wallTime = (instant: number) => instant + offsetAt(formatter, instant)
  const hourStart = (instant: number): number => {
    const offset = offsetAt(formatter, instant)
    const boundary = Math.floor((instant + offset) / hourMs) * hourMs - offset
    return offsetAt(formatter, boundary) === offset ? boundary : newOffsetAt(formatter, boundary, instant, offsetAt(formatter, boundary))
  }
  const dayNumber = (instant: number) => Math.floor(wallTime(instant) / dayMs)
  function dayStart(day: number): number {
    let from = (day - 2) * dayMs
    while (dayNumber(from) < day) from = nextBoundary(formatter, from, 'day')
    return from
  }
  function split(range: Range, bucket: Bucket): Range[] {
    const intervals: Range[] = []
    for (let from = range.from; from < range.to;) {
      const to = Math.min(nextBoundary(formatter, from, bucket), range.to)
      intervals.push({ from, to })
      from = to
    }
    return intervals
  }

  return {
    isHourBoundary(instant: number): boolean {
      return wallTime(instant) % hourMs === 0
    },
    hourStart,
    period(period: Exclude<Period, 'custom'>, now: number, firstHour?: number | null): Range {
      // Include the current bucket even at an exact hour boundary.
      const to = Math.max(now, hourStart(now) + 1)
      if (period === '24h') {
        let from = hourStart(now)
        for (let index = 0; index < 23; index++) from = hourStart(from - 1)
        return { from, to }
      }
      if (period === 'all' && firstHour != null && firstHour < to) return { from: firstHour, to }
      const days = period === '7d' ? 7 : period === '30d' ? 30 : period === '90d' ? 90 : 1
      return { from: dayStart(dayNumber(now) - (days - 1)), to }
    },
    buckets(range: Range, bucket: Bucket): Range[] | null {
      const maxDays = bucket === 'hour' ? 31 : bucket === 'day' ? 366 : 100 * 366
      if (range.to - range.from > (maxDays + 2) * dayMs || wallTime(range.to) - wallTime(range.from) > maxDays * dayMs) {
        return null
      }
      return split(range, bucket)
    },
    heatmap(now: number) {
      const today = dayNumber(now)
      const weekday = (new Date(wallTime(now)).getUTCDay() + 6) % 7
      const range = { from: dayStart(today - weekday - 52 * 7), to: Math.max(now, hourStart(now) + 1) }
      return { range, days: split(range, 'day') }
    },
    date(instant: number): string {
      return new Date(wallTime(instant)).toISOString().slice(0, 10)
    },
    weekHour(instant: number) {
      const local = new Date(wallTime(instant))
      const weekday = (local.getUTCDay() + 6) % 7
      return { slot: weekday * 24 + local.getUTCHours(), end: nextBoundary(formatter, instant, 'hour') }
    },
    format(instant: number): string {
      const offset = offsetAt(formatter, instant)
      if (offset === 0 || offset % minuteMs !== 0) return new Date(instant).toISOString()
      const minutes = Math.abs(offset) / minuteMs
      const hoursText = String(Math.floor(minutes / 60)).padStart(2, '0')
      const minutesText = String(minutes % 60).padStart(2, '0')
      return `${new Date(instant + offset).toISOString().slice(0, -1)}${offset < 0 ? '-' : '+'}${hoursText}:${minutesText}`
    },
  }
}
