import { useMemo, useState } from 'react'
import type { Day } from './types'

interface Props {
  days: Day[] // from GET /days — the only source of "which days exist"
  loading: boolean
  onPickDay: (day: Day) => void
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
export function Calendar({ days, loading, onPickDay, onClose }: Props) {
  const byDay = useMemo(() => {
    const map = new Map<string, Day>()
    for (const d of days) map.set(d.day, d)
    return map
  }, [days])
  const maxCount = useMemo(() => days.reduce((a, d) => Math.max(a, d.count), 0), [days])

  // Start on the month of the latest day that has messages (or the current month).
  const latest = days.length ? days[days.length - 1].day : null
  const initial = latest ? ym(latest) : { y: new Date().getFullYear(), m: new Date().getMonth() + 1 }
  const [cursor, setCursor] = useState(initial)
  const [seeded, setSeeded] = useState(latest)
  if (latest !== seeded) {
    // days arrived after mount (or changed conversation): re-seed the visible month once
    setSeeded(latest)
    setCursor(latest ? ym(latest) : cursor)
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
          const d = byDay.get(c.key)
          const intensity = d && maxCount > 0 ? 0.35 + 0.65 * (d.count / maxCount) : 0
          return (
            <button
              key={c.key}
              type="button"
              className={`cal-cell${d ? ' has' : ''}`}
              disabled={!d}
              title={d ? `${c.key} · ${d.count} message${d.count === 1 ? '' : 's'}` : c.key}
              onClick={() => d && onPickDay(d)}
            >
              <span className="cal-num">{c.dom}</span>
              {d && <span className="cal-dot" style={{ opacity: intensity }} />}
            </button>
          )
        })}
      </div>
      <div className="cal-foot">
        {loading ? 'Loading days…' : `${days.length} day${days.length === 1 ? '' : 's'} with messages`}
      </div>
    </div>
  )
}
