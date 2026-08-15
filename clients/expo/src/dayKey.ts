// Day headers in the stream (docs/client-algorithm.md §7).
//
//   local  = created_at converted to tz          -- convert FIRST
//   dayKey = date( local - dayStartHour hours of WALL CLOCK )
//
// Order matters: subtracting `dayStartHour * 3600` from the *epoch* before converting is
// wrong on DST days, which are 23 or 25 hours long (same trap as server pitfall #5). We read
// the local calendar fields with Intl, then do the hour shift on those fields.
//
// Only the *label* is derived here. Which days exist and where they start (`first_seq`)
// always comes from GET /days — the client never re-derives those.

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(tz: string): Intl.DateTimeFormat | null {
  if (formatters.has(tz)) return formatters.get(tz) ?? null;
  let f: Intl.DateTimeFormat | null = null;
  try {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    f = null; // unknown zone / no Intl: fall back to UTC below
  }
  formatters.set(tz, f);
  return f;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

interface LocalParts {
  y: number;
  m: number; // 1..12
  d: number;
  h: number; // 0..23
}

/** The wall-clock fields of `createdAt` in `tz`; null if the zone / Intl is unavailable. */
function localParts(createdAt: number, tz: string): LocalParts | null {
  const f = formatterFor(tz);
  if (!f) return null;
  let y = '',
    m = '',
    d = '',
    h = '';
  for (const p of f.formatToParts(new Date(createdAt * 1000))) {
    if (p.type === 'year') y = p.value;
    else if (p.type === 'month') m = p.value;
    else if (p.type === 'day') d = p.value;
    else if (p.type === 'hour') h = p.value;
  }
  if (!y || !m || !d || !h) return null;
  // Some ICU builds render midnight as "24" with hour12:false.
  const hour = Number(h) % 24;
  return { y: Number(y), m: Number(m), d: Number(d), h: hour };
}

/**
 * `YYYY-MM-DD` of the local day the message belongs to, derived exactly the way the server
 * derives it: convert to `tz`, then move the **wall clock** back by `dayStartHour`.
 */
export function dayKey(createdAt: number, tz: string, dayStartHour: number): string {
  const p = localParts(createdAt, tz);
  if (p) {
    // Calendar arithmetic on the local fields (never on the epoch): anchor them in UTC,
    // where an hour is always an hour, and subtract there.
    const shifted = new Date(Date.UTC(p.y, p.m - 1, p.d, p.h) - dayStartHour * 3600 * 1000);
    return `${String(shifted.getUTCFullYear()).padStart(4, '0')}-${pad2(
      shifted.getUTCMonth() + 1,
    )}-${pad2(shifted.getUTCDate())}`;
  }
  // Fallback: UTC, which has no DST, so the epoch shift is safe there.
  const utc = new Date((createdAt - dayStartHour * 3600) * 1000);
  return `${utc.getUTCFullYear()}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Human label for a `YYYY-MM-DD` key, e.g. `2026-07-15 · Wed`. */
export function dayLabel(key: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return key;
  const wd = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay();
  return `${key} · ${WEEKDAYS[wd]}`;
}

const timeFormatters = new Map<string, Intl.DateTimeFormat | null>();

/** `HH:mm` in the server's zone, for the small timestamp under a bubble. */
export function timeLabel(createdAt: number, tz: string): string {
  let f = timeFormatters.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    } catch {
      f = null;
    }
    timeFormatters.set(tz, f);
  }
  const d = new Date(createdAt * 1000);
  if (f) return f.format(d);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}
