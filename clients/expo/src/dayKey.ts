// Day headers in the stream (docs/client-algorithm.md §7).
//
//   dayKey(created_at) = date( (created_at - dayStartHour*3600) in tz )
//
// Only the *label* is derived here. Which days exist and where they start (`first_seq`)
// always comes from GET /days — the client never re-derives those (pitfalls #5).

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

/** `YYYY-MM-DD` of the local day the message belongs to, per the server's rule. */
export function dayKey(createdAt: number, tz: string, dayStartHour: number): string {
  const shifted = new Date((createdAt - dayStartHour * 3600) * 1000);
  const f = formatterFor(tz);
  if (f) {
    let y = '',
      m = '',
      d = '';
    for (const p of f.formatToParts(shifted)) {
      if (p.type === 'year') y = p.value;
      else if (p.type === 'month') m = p.value;
      else if (p.type === 'day') d = p.value;
    }
    if (y && m && d) return `${y.padStart(4, '0')}-${m}-${d}`;
  }
  // Fallback: UTC. Wrong for non-UTC zones, but never throws.
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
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
