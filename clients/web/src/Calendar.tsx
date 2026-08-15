import { useMemo, useState } from 'react'
import type { Day, DayConversation, GlobalDay } from './types'

interface Props {
  /** 'conversation' → GET /conversations/{cid}/days, 'all' → GET /days (§8). */
  mode: 'conversation' | 'all'
  days: Day[] // used when mode === 'conversation'
  globalDays: GlobalDay[] // used when mode === 'all'
  loading: boolean
  /** This box's own failure (§2 "When a request fails"): shown here, never as "no days". */
  error: string | null
  /** mode 'conversation': tapping a day → jumpTo(cid, day.first_seq, 'top') */
  onPickDay: (day: Day) => void
  /** mode 'all': tapping a conversation inside a day → jumpTo(c.conversation_id, c.first_seq, 'top') */
  onPickDayConversation: (day: string, c: DayConversation) => void
  onClose: () => void
}

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

function ym(key: string): { y: number; m: number } {
  const [y, m] = key.split('-').map(Number)
  return { y, m }
}

/** Small hand-written month grid; marks the days present in /days. */
export function Calendar({
  mode,
  days,
  globalDays,
  loading,
  error,
  onPickDay,
  onPickDayConversation,
  onClose,
}: Props) {
  const global = mode === 'all'
  // The day strings come from the server (§7): we only render them, never re-derive them.
  const keys = useMemo(
    () => (global ? globalDays.map((d) => d.day) : days.map((d) => d.day)),
    [global, globalDays, days],
  )
  const counts = useMemo(() => {
    const map = new Map<string, number>()
    if (global) for (const d of globalDays) map.set(d.day, d.count)
    else for (const d of days) map.set(d.day, d.count)
    return map
  }, [global, globalDays, days])
  const maxCount = useMemo(() => {
    let max = 0
    for (const c of counts.values()) max = Math.max(max, c)
    return max
  }, [counts])

  // Start on the month of the latest day that has messages (or the current month).
  const latest = keys.length ? keys[keys.length - 1] : null
  const initial = latest ? ym(latest) : { y: new Date().getFullYear(), m: new Date().getMonth() + 1 }
  const [cursor, setCursor] = useState(initial)
  const [seeded, setSeeded] = useState(latest)
  const [openDay, setOpenDay] = useState<string | null>(null)
  if (latest !== seeded) {
    // days arrived after mount (or the scope/conversation changed): re-seed the month once
    setSeeded(latest)
    setCursor(latest ? ym(latest) : cursor)
    setOpenDay(null)
  }

  const { y, m } = cursor
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay()
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const cells: Array<{ key: string; dom: number } | null> = []
  for (let i = 0; i < firstDow; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ key: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, dom: d })
  }
  while (cells.length % 7 !== 0) cells.push(null)

  const prev = () => setCursor(m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 })
  const next = () => setCursor(m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 })

  const pick = (key: string) => {
    if (global) {
      setOpenDay((cur) => (cur === key ? null : key))
      return
    }
    const d = days.find((x) => x.day === key)
    if (d) onPickDay(d)
  }

  const openDayEntry = openDay === null ? null : globalDays.find((d) => d.day === openDay) ?? null

  return (
    <div className="calendar" role="dialog" aria-label="Calendar">
      <div className="cal-head">
        <button type="button" onClick={prev} aria-label="Previous month">‹</button>
        <div className="cal-title">
          {MONTHS[m - 1]} {y}
        </div>
        <button type="button" onClick={next} aria-label="Next month">›</button>
        <button type="button" className="cal-close" onClick={onClose} aria-label="Close calendar">×</button>
      </div>
      <div className="cal-grid">
        {WEEKDAYS.map((w) => (
          <div key={w} className="cal-dow">{w}</div>
        ))}
        {cells.map((c, i) => {
          if (!c) return <div key={`e${i}`} className="cal-cell empty" />
          const count = counts.get(c.key)
          const has = count !== undefined
          const intensity = has && maxCount > 0 ? 0.35 + 0.65 * (count / maxCount) : 0
          return (
            <button
              key={c.key}
              type="button"
              data-day={c.key}
              className={`cal-cell${has ? ' has' : ''}${openDay === c.key ? ' selected' : ''}`}
              disabled={!has}
              aria-pressed={global && has ? openDay === c.key : undefined}
              title={has ? `${c.key} · ${count} message${count === 1 ? '' : 's'}` : c.key}
              onClick={() => pick(c.key)}
            >
              <span className="cal-num">{c.dom}</span>
              {has && <span className="cal-dot" style={{ opacity: intensity }} />}
            </button>
          )
        })}
      </div>

      {/* §8: a global day is a list of conversations; tapping one jumps into it. */}
      {openDayEntry && (
        <div className="cal-day-convs">
          <div className="cal-day-title">{openDayEntry.day}</div>
          <ul>
            {openDayEntry.conversations.map((c) => (
              <li key={c.conversation_id}>
                <button
                  type="button"
                  className="cal-conv"
                  onClick={() => onPickDayConversation(openDayEntry.day, c)}
                >
                  <span className="cal-conv-id">{c.conversation_id}</span>
                  <span className="cal-conv-count">
                    {c.count} msg{c.count === 1 ? '' : 's'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && (
        <div className="cal-error" role="alert">
          {error}
        </div>
      )}

      <div className="cal-foot">
        {loading
          ? 'Loading days…'
          : error
            ? `Could not load days${keys.length ? ' — showing what loaded earlier' : ''}`
            : `${keys.length} day${keys.length === 1 ? '' : 's'} with messages${
                global ? ' (all chats)' : ''
              }`}
      </div>
    </div>
  )
}
