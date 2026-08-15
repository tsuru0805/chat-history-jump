import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createApi } from './api'
import { Calendar } from './Calendar'
import { HistoryStore, type AnchorMode, type Platform, type Scope } from './historyStore'
import { ScrollProvenance, type KeyTarget } from './scrollProvenance'
import { dayKey, dayLabel, timeLabel } from './time'
import type { Day, DayConversation, Message, SearchHit } from './types'
import { useHistoryStore } from './useHistoryStore'

export default function App() {
  const listRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  // Height captured by keepViewport() before a prepend commit; restored in a layout effect (§6).
  const restoreRef = useRef<{ scrollHeight: number } | null>(null)

  // §4 "The scroll-provenance gate": one boolean, set by a real gesture and cleared before
  // every programmatic scroll. Without it the landing scroll of open() reports "you are at
  // the top", pages, releases the anchor and the app opens mid-history (pitfall #21).
  const gate = useMemo(() => new ScrollProvenance(), [])
  useEffect(() => () => gate.dispose(), [gate])

  const store = useMemo(() => {
    const platform: Platform = {
      scrollTo(seq: number, mode: AnchorMode) {
        gate.programmaticScroll() // this scroll is ours, whatever the browser reports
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
  }, [gate])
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
      gate.programmaticScroll() // we are moving the list, not the user
      el.scrollTop += el.scrollHeight - r.scrollHeight
      restoreRef.current = null
    }
  }, [gate, state.messages])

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

  // §4 paging trigger. Browsers fire `scroll` identically for our scrolling and the user's,
  // so the position threshold is only consulted when the gate says a real gesture is behind
  // it. Nothing else may call this — in particular not the settle step, which positions the
  // list and nothing else (a landing at the top *is* near the top).
  const evaluatePaging = useCallback(() => {
    const el = listRef.current
    if (!el) return
    gate.maybePage(
      { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight },
      {
        loadOlder: () => void store.loadOlder(),
        loadNewer: () => void store.loadNewer(),
      },
    )
  }, [gate, store])

  const onScroll = useCallback(() => {
    gate.noteScroll() // keep the flag alive while the user's own scrolling still arrives
    evaluatePaging()
  }, [gate, evaluatePaging])

  // A gesture that starts while the list is ALREADY clamped at an edge produces no `scroll`
  // event at all (there is nowhere left to scroll), so evaluating only from `onScroll` would
  // leave the user pulling at the top with nothing happening. Evaluate at gesture start too —
  // the gate has just been armed, so this is a genuine user-driven check, not our own scroll.
  const onGestureStart = useCallback(() => {
    gate.gestureStart()
    evaluatePaging()
  }, [gate, evaluatePaging])

  const onWheel = useCallback(() => {
    gate.wheel()
    evaluatePaging()
  }, [gate, evaluatePaging])

  // Gesture end can happen anywhere (the pointer leaves the list while dragging the
  // scrollbar), so those listeners live on the window — and so does `keydown`: the keys that
  // scroll the list are delivered to whatever holds focus, which is not always the list.
  // `gate.keydown` ignores everything that is not a scrolling key and everything typed into a
  // field, so a search query never arms the gate.
  useEffect(() => {
    const end = () => gate.gestureEnd()
    const key = (e: KeyboardEvent) => {
      // Only evaluate when this key actually armed the gate. Evaluating unconditionally would
      // let a keystroke in the search box page the list whenever the gate happened to still be
      // open from a wheel a moment ago — the scroll position has not changed, so such an
      // evaluation can only ever produce a page the user did not ask for.
      if (gate.keydown(e.key, e.target as KeyTarget | null)) {
        evaluatePaging() // same reason as onGestureStart: at a clamped edge no `scroll` follows
      }
    }
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    window.addEventListener('touchend', end)
    window.addEventListener('touchcancel', end)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      window.removeEventListener('touchend', end)
      window.removeEventListener('touchcancel', end)
      window.removeEventListener('keydown', key)
    }
  }, [gate, evaluatePaging])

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
      store.setScope(s) // §8 rule 2: display only — the store copies, clears and fetches nothing
      // The input is uncontrolled (pitfall #13), so mirror the newly shown box's own query
      // into the DOM. This moves no state between the boxes: each keeps its own query.
      const st = store.getState()
      const q = s === 'all' ? st.searchAll.query : st.search.query
      if (searchInputRef.current) searchInputRef.current.value = q
      setSearchOpen(q.trim() !== '')
    },
    [store],
  )

  const multi = state.conversations.length > 1
  const hasQuery = search.query.trim() !== ''
  const showPanel = searchOpen && hasQuery
  // §8 rule 4: the per-conversation hit list survives a jump into another conversation, but
  // its `beforeSeq` belongs to the conversation it was found in — paging is blocked until the
  // query is re-run here. Same affordance doubles as the retry for a failed search.
  const hitsFromAnotherChat =
    scope === 'conversation' && !search.loading && hasQuery && state.search.cid !== state.cid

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
              // §2: the calendar's failures are the calendar's own — a failed /days must not
              // render as "no days with messages" and must not touch the stream banner.
              error={scope === 'all' ? state.daysAll.error : state.days.error}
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
        <div
          className="stream"
          ref={listRef}
          onScroll={onScroll}
          // §4: the only three things that mean "the user is driving" on the web.
          onPointerDown={onGestureStart}
          onTouchStart={onGestureStart}
          onWheel={onWheel}
        >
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
            {!search.loading && search.hits.length === 0 && !search.error && !hitsFromAnotherChat && (
              <div className="panel-empty">No matches.</div>
            )}
            {hitsFromAnotherChat && (
              <button type="button" className="more-btn" onClick={() => store.rerunSearch()}>
                {search.hits.length > 0
                  ? 'Results are from another chat — search this one'
                  : 'Search this chat'}
              </button>
            )}
            {search.hasMore && !hitsFromAnotherChat && (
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
