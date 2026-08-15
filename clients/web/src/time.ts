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

const pad = (n: number, w = 2) => String(n).padStart(w, '0')

/**
 * docs §7:
 *
 *     local  = created_at converted to tz          -- convert FIRST
 *     dayKey = date( local - dayStartHour hours of WALL CLOCK )
 *
 * Subtracting `dayStartHour * 3600` from the epoch before converting is wrong on DST days
 * (they are 23 or 25 hours long) — that is the same trap as server-side pitfall #5. So we
 * read the wall clock in `tz` and move the *calendar date* back one day when the local hour
 * is before the day start; that is exactly a wall-clock shift, with no epoch arithmetic.
 *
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
      hour: '2-digit',
      hourCycle: 'h23', // 00..23, never "24"
    })
    dayFormatters.set(z, fmt)
  }
  const parts = fmt.formatToParts(new Date(createdAt * 1000))
  const get = (t: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === t)?.value ?? '0')
  const y = get('year')
  const m = get('month')
  const d = get('day')
  const h = get('hour')
  if (h >= dayStartHour) return `${pad(y, 4)}-${pad(m)}-${pad(d)}`
  // Before the day start → the previous calendar day. Date.UTC normalises month/year rollover;
  // no time zone is involved, it is pure calendar arithmetic on the local date.
  const prev = new Date(Date.UTC(y, m - 1, d - 1))
  return `${pad(prev.getUTCFullYear(), 4)}-${pad(prev.getUTCMonth() + 1)}-${pad(prev.getUTCDate())}`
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
      hourCycle: 'h23',
    })
    timeFormatters.set(z, fmt)
  }
  return fmt.format(new Date(createdAt * 1000))
}
