// Day / time labels. Only the *label* is derived client-side (docs/client-algorithm.md §7);
// which days exist and where they start always comes from GET /days.

const dayFormatters = new Map<string, Intl.DateTimeFormat>()
const timeFormatters = new Map<string, Intl.DateTimeFormat>()
const labelFormatters = new Map<string, Intl.DateTimeFormat>()

function safeTz(tz: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return 'UTC'
  }
}

/**
 * dayKey(created_at) = date( (created_at - dayStartHour*3600) in tz )  — docs §7.
 * Returns YYYY-MM-DD, the same string shape the server puts in /days.
 */
export function dayKey(createdAt: number, tz: string, dayStartHour: number): string {
  const z = safeTz(tz)
  let fmt = dayFormatters.get(z)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: z,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    dayFormatters.set(z, fmt)
  }
  const shiftedMs = (createdAt - dayStartHour * 3600) * 1000
  const parts = fmt.formatToParts(new Date(shiftedMs))
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}`
}

/**
 * Human label for a day divider, e.g. "Wed, Jul 15, 2026". Input is a YYYY-MM-DD key.
 * Defaults to en-US so the reference client reads the same everywhere; pass a locale
 * (or `navigator.language`) if you want the viewer's own formatting.
 */
export function dayLabel(key: string, locale = 'en-US'): string {
  const [y, m, d] = key.split('-').map(Number)
  if (!y || !m || !d) return key
  const k = locale
  let fmt = labelFormatters.get(k)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
    labelFormatters.set(k, fmt)
  }
  // Format the calendar date at UTC noon so no zone can shift it to another day.
  return fmt.format(new Date(Date.UTC(y, m - 1, d, 12)))
}

/** HH:MM in the server's zone (so it agrees with the day dividers). */
export function timeLabel(createdAt: number, tz: string): string {
  const z = safeTz(tz)
  let fmt = timeFormatters.get(z)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: z,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    timeFormatters.set(z, fmt)
  }
  return fmt.format(new Date(createdAt * 1000))
}
