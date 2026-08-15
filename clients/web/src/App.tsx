import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createApi } from './api'
import { Calendar } from './Calendar'
import { HistoryStore, type AnchorMode, type Platform, type Scope } from './historyStore'
import { dayKey, dayLabel, timeLabel } from './time'
import type { Day, DayConversation, Message, SearchHit } from './types'
import { useHistoryStore } from './useHistoryStore'

const EDGE_PX = 200 // "near top / near bottom" threshold for paging

export default function App() {
  const listRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  // Height captured by keepViewport() before a prepend commit; restored in a layout effect (§6).
  const restoreRef = useRef<{ scrollHeight: number } | null>(null)

  const store = useMemo(() => {
    const platform: Platform = {
      scrollTo(seq: number, mode: AnchorMode) {
        const el = listRef.current
        if (!el) return
        if (mode === 'bottom') {
          el.scrollTop = el.scrollHeight
          return
        }
        const row = el.querySelector<HTMLElement>(`[data-seq="${seq}"]`)
        row?.scrollIntoView({ block: mode === 'center' ? 'center' : 'start' })
      },
      keepViewport(apply) {
        const el = listRef.current
        restoreRef.current = { scrollHeight: el ? el.scrollHeight : 0 }
        apply()
      },
    }
    return new HistoryStore(createApi(), platform)
  }, [])
  useEffect(() => () => store.dispose(), [store])
  // Dev-only handle: lets the browser console (and the §9 verification run) read the state
  // machine directly. Stripped from production builds by `import.meta.env.DEV`.
  useEffect(() => {
    if (import.meta.env.DEV) {
      ;(window as unknown as { __historyStore?: HistoryStore }).__historyStore = store
    }
  }, [store])

  const state = useHistoryStore(store)
  const [calendarOpen, setCalendarOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  // §8: which search / calendar the UI shows. The two live in separate state (different
  // cursor types); this only picks the one to render.
  const scope = state.scope
  const search = scope === 'all' ? state.searchAll : state.search

  // Bootstrap: /health (tz + dayStartHour), /conversations, open the first one.
  useEffect(() => {
    void store.loadHealth()
    void store.loadConversations().then((list) => {
      if (list.length && store.getState().cid === null) void store.open(list[0].conversation_id)
    })
  }, [store])

  // §6 restore viewport after a prepend (runs after the DOM update, before paint).
  useLayoutEffect(() => {
    const r = restoreRef.current
    const el = listRef.current
    if (r && el) {
      el.scrollTop += el.scrollHeight - r.scrollHeight
      restoreRef.current = null
    }
  }, [state.messages])

  // §4 onLayoutChanged: ResizeObserver on the content element + every messages commit.
  useLayoutEffect(() => {
    store.onLayoutChanged()
  }, [store, state.messages])
  useEffect(() => {
    const el = contentRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => store.onLayoutChanged())
    ro.observe(el)
    return () => ro.disconnect()
  }, [store])

  // Paging trigger. Web note: browsers fire `scroll` for programmatic scrolls and for the
  // clamp that happens when the list is replaced, so we do not page while an anchor is
  // pending (its position is meaningless until it lands) and re-check once after it settles —
  // otherwise a jump whose row lands at the very top could never load older rows.
  const maybePage = useCallback(() => {
    const el = listRef.current
    if (!el || store.getState().pendingAnchor !== null) return
    if (el.scrollTop < EDGE_PX) void store.loadOlder()
    if (el.scrollHeight - el.scrollTop - el.clientHeight < EDGE_PX) void store.loadNewer()
  }, [store])
  useEffect(() => {
    if (state.pendingAnchor === null) maybePage()
  }, [state.pendingAnchor, maybePage])

  // Calendar: load days when it opens, and again when the conversation or the scope changes
  // while it is open. In 'all' scope the calendar is conversation-independent.
  useEffect(() => {
    if (!calendarOpen) return
    if (scope === 'conversation' && state.cid === null) return
    void store.loadDays()
  }, [calendarOpen, scope, state.cid, store])

  const onPickDay = useCallback(
    (d: Day) => {
      setCalendarOpen(false)
      void store.jumpHere(d.first_seq, 'top')
    },
    [store],
  )
  const onPickDayConversation = useCallback(
    (_day: string, c: DayConversation) => {
      setCalendarOpen(false)
      // conversation_id read at tap time (§8 rule 4)
      void store.jumpTo(c.conversation_id, c.first_seq, 'top')
    },
    [store],
  )
  const onPickHit = useCallback(
    (h: SearchHit) => {
      // The hit carries its own conversation — in 'all' scope this switches conversation.
      void store.jumpTo(h.conversation_id, h.seq, 'center')
      if (window.matchMedia('(max-width: 860px)').matches) setSearchOpen(false)
    },
    [store],
  )

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setSearchOpen(false)
      e.currentTarget.blur()
    }
  }, [])

  const clearSearch = useCallback(() => {
    if (searchInputRef.current) searchInputRef.current.value = ''
    store.setQuery('')
    setSearchOpen(false)
  }, [store])

  const setScope = useCallback(
    (s: Scope) => {
      store.setScope(s)
      const st = store.getState()
      const q = s === 'all' ? st.searchAll.query : st.search.query
      if (q.trim() !== '') setSearchOpen(true)
    },
    [store],
  )

  const multi = state.conversations.length > 1
  const hasQuery = search.query.trim() !== ''
  const showPanel = searchOpen && hasQuery

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">Chat History Jump</div>
        <select
          className="conv-picker"
          aria-label="Conversation"
          value={state.cid ?? ''}
          onChange={(e) => {
            setCalendarOpen(false)
            void store.open(e.target.value)
          }}
        >
          {state.conversations.map((c) => (
            <option key={c.conversation_id} value={c.conversation_id}>
              {c.conversation_id} ({c.count})
            </option>
          ))}
        </select>
        <div className="search-wrap">
          {/* Uncontrolled on purpose (pitfall #13): IME composition survives; the request is debounced. */}
          <input
            ref={searchInputRef}
            className="search-input"
            type="search"
            placeholder="Search messages…"
            defaultValue=""
            autoComplete="off"
            aria-label="Search messages"
            onInput={(e) => {
              store.setQuery(e.currentTarget.value)
              setSearchOpen(true)
            }}
            onFocus={() => setSearchOpen(true)}
            onKeyDown={onKeyDown}
          />
          {hasQuery && (
            <button type="button" className="clear-btn" onClick={clearSearch} aria-label="Clear search">
              ×
            </button>
          )}
        </div>
        {/* §8: scope of search *and* calendar. Hidden when the backend has one conversation. */}
        {multi && (
          <div className="segmented" role="group" aria-label="Search scope">
            <button
              type="button"
              className={scope === 'conversation' ? 'seg on' : 'seg'}
              aria-pressed={scope === 'conversation'}
              onClick={() => setScope('conversation')}
            >
              This chat
            </button>
            <button
              type="button"
              className={scope === 'all' ? 'seg on' : 'seg'}
              aria-pressed={scope === 'all'}
              onClick={() => setScope('all')}
            >
              All chats
            </button>
          </div>
        )}
        <button
          type="button"
          className={`icon-btn${calendarOpen ? ' active' : ''}`}
          onClick={() => setCalendarOpen((v) => !v)}
          aria-label="Calendar"
          aria-expanded={calendarOpen}
          title="Jump to a day"
        >
          <CalendarIcon />
        </button>
        {calendarOpen && (
          <div className="calendar-pop">
            <Calendar
              mode={scope}
              days={state.days.list}
              globalDays={state.daysAll.list}
              loading={scope === 'all' ? state.daysAll.loading : state.days.loading}
              onPickDay={onPickDay}
              onPickDayConversation={onPickDayConversation}
              onClose={() => setCalendarOpen(false)}
            />
          </div>
        )}
      </header>

      {state.error && (
        <div className="banner" role="alert">
          {state.error}
        </div>
      )}

      <div className={`body${showPanel ? ' with-panel' : ''}`}>
        <div className="stream" ref={listRef} onScroll={maybePage}>
          <div className="stream-content" ref={contentRef}>
            {state.loadingStream && state.messages.length === 0 && (
              <div className="stream-note">Loading…</div>
            )}
            {!state.loadingStream && state.cid !== null && state.messages.length === 0 && (
              <div className="stream-note">No messages.</div>
            )}
            {state.hasMoreBefore && (
              <div className="stream-note">{state.loadingOlder ? 'Loading older…' : ' '}</div>
            )}
            {!state.hasMoreBefore && state.messages.length > 0 && (
              <div className="stream-note muted">Beginning of conversation</div>
            )}
            <Rows
              messages={state.messages}
              tz={state.tz}
              dayStartHour={state.dayStartHour}
              flash={state.flash}
            />
            {state.hasMoreAfter && (
              <div className="stream-note">{state.loadingNewer ? 'Loading newer…' : ' '}</div>
            )}
          </div>
        </div>

        {showPanel && (
          <aside className="panel" aria-label="Search results">
            <div className="panel-head">
              <span>
                {search.loading && search.hits.length === 0
                  ? 'Searching…'
                  : `${search.hits.length}${search.hasMore ? '+' : ''} result${
                      search.hits.length === 1 ? '' : 's'
                    } · ${scope === 'all' ? 'all chats' : 'this chat'}`}
              </span>
              <button type="button" className="link-btn" onClick={() => setSearchOpen(false)}>
                Hide
              </button>
            </div>
            {search.error && <div className="panel-error">{search.error}</div>}
            <ul className="hits">
              {search.hits.map((h) => (
                <li key={`${h.conversation_id}:${h.seq}`}>
                  <button type="button" className="hit" onClick={() => onPickHit(h)}>
                    <span className="hit-meta">
                      {scope === 'all' && <span className="conv-tag">{h.conversation_id}</span>}
                      <span className={`role-tag ${h.role}`}>{h.role}</span>
                      <span className="hit-time">
                        {dayKey(h.created_at, state.tz, state.dayStartHour)} {timeLabel(h.created_at, state.tz)}
                      </span>
                      {h.archived && <span className="archived-tag">archived</span>}
                    </span>
                    <span className="hit-snippet">
                      <span className="run-before">{oneLine(h.snippet_before)}</span>
                      <mark className="run-match">{oneLine(h.snippet_match)}</mark>
                      <span className="run-after">{oneLine(h.snippet_after)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {!search.loading && search.hits.length === 0 && !search.error && (
              <div className="panel-empty">No matches.</div>
            )}
            {search.hasMore && (
              <button
                type="button"
                className="more-btn"
                disabled={search.loading}
                onClick={() => void store.loadMoreHits()}
              >
                {search.loading ? 'Loading…' : 'Load more'}
              </button>
            )}
          </aside>
        )}
      </div>
    </div>
  )
}

/** Collapse newlines for the one-line preview; the runs themselves are rendered as-is. */
function oneLine(s: string): string {
  return s.replace(/\r?\n/g, ' ')
}

interface RowsProps {
  messages: Message[]
  tz: string
  dayStartHour: number
  flash: { seq: number; nonce: number } | null
}

function Rows({ messages, tz, dayStartHour, flash }: RowsProps) {
  const out: React.ReactNode[] = []
  let prevDay: string | null = null
  let prevArchived: boolean | null = null
  for (const m of messages) {
    const dk = dayKey(m.created_at, tz, dayStartHour)
    if (dk !== prevDay) {
      out.push(
        <div key={`day-${dk}-${m.seq}`} className="day-divider" data-day={dk}>
          <span>{dayLabel(dk)}</span>
        </div>,
      )
      prevDay = dk
    }
    // Purely informational (pitfall #7): the stream never pages differently because of it.
    if (prevArchived === true && !m.archived) {
      out.push(
        <div key={`arch-${m.seq}`} className="archive-divider" data-archive-boundary>
          <span>end of archive</span>
        </div>,
      )
    }
    prevArchived = m.archived
    const flashing = flash !== null && flash.seq === m.seq
    out.push(
      <div key={m.seq} className={`row ${m.role}`} data-seq={m.seq}>
        <div className={`bubble${m.text === '' ? ' empty' : ''}`}>
          {flashing && <span key={flash.nonce} className="flash-overlay" aria-hidden />}
          <div className="bubble-meta">
            <span className="role">{m.role}</span>
            <span className="time" title={new Date(m.created_at * 1000).toISOString()}>
              {timeLabel(m.created_at, tz)}
            </span>
            <span className="seq">#{m.seq}</span>
            {m.archived && <span className="archived-tag">archived</span>}
          </div>
          <div className="text">{m.text === '' ? <em className="muted">(no visible text)</em> : m.text}</div>
        </div>
      </div>,
    )
  }
  return <>{out}</>
}

function CalendarIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden>
      <rect x="3" y="5" width="18" height="16" rx="2" />
      <path d="M3 10h18M8 3v4M16 3v4" />
    </svg>
  )
}
