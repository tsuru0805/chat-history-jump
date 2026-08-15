// The history page state machine — docs/client-algorithm.md typed out.
// Framework-free: no React in here. `useHistoryStore` (useHistoryStore.ts) is a thin
// useSyncExternalStore binding; tests drive this class directly with a fake Api/Platform.
//
// Section map (docs/client-algorithm.md):
//   §1 state          → HistoryState / SearchState / DaysState
//   §2 operations     → open / jumpTo / loadOlder / loadNewer / setQuery / loadMoreHits / loadDays
//   §3 generations    → this.gen, search.gen, days.gen — captured per request, checked on arrival
//   §4 anchor landing → pendingAnchor + onLayoutChanged() + settle timer (QUIET_MS)
//   §5 replace/merge  → jumpTo assigns; loadOlder/loadNewer concat+dedupe at the ends
//   §6 keep viewport  → Platform.keepViewport wraps the prepend commit
//   §7 day headers    → not here; see time.ts (dayKey) + the stream component

import type {
  Api,
  Conversation,
  ContextResponse,
  Day,
  Message,
  SearchHit,
} from './types'

export const PAGE = 40
export const DEBOUNCE_MS = 300
export const QUIET_MS = 160
export const SEARCH_LIMIT = 20

export type AnchorMode = 'center' | 'top' | 'bottom'

export interface PendingAnchor {
  seq: number
  gen: number
  mode: AnchorMode
}

export interface SearchState {
  query: string
  hits: SearchHit[]
  hasMore: boolean
  cursor: number | null
  gen: number
  loading: boolean
  error: string | null
}

export interface DaysState {
  list: Day[]
  gen: number
  loading: boolean
}

export interface HistoryState {
  cid: string | null
  gen: number
  messages: Message[] // sorted by seq ascending, unique by seq
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  loadingOlder: boolean
  loadingNewer: boolean
  /** true between open/jumpTo issuing a request and its (non-stale) response */
  loadingStream: boolean
  pendingAnchor: PendingAnchor | null
  /** optional highlight after a jump; nonce lets the UI restart the animation */
  flash: { seq: number; nonce: number } | null
  search: SearchState
  days: DaysState
  tz: string
  dayStartHour: number
  conversations: Conversation[]
  error: string | null
}

/**
 * The only platform-specific pieces (docs §4 / §6).
 *  - scrollTo(seq, mode): 'center' → row mid-viewport, 'top' → row at top, 'bottom' → end of list.
 *  - keepViewport(apply): `apply` commits a prepend; the platform must make sure what the user
 *    is looking at does not move once the new rows are laid out (web: scrollTop += Δheight).
 */
export interface Platform {
  scrollTo(seq: number, mode: AnchorMode): void
  keepViewport(apply: () => void): void
}

export interface StoreOptions {
  page?: number
  debounceMs?: number
  quietMs?: number
  searchLimit?: number
}

type Listener = () => void

const emptySearch = (gen: number): SearchState => ({
  query: '',
  hits: [],
  hasMore: false,
  cursor: null,
  gen,
  loading: false,
  error: null,
})

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

export class HistoryStore {
  private state: HistoryState
  private listeners = new Set<Listener>()

  // Generation counters live on the instance so async closures read the *current* value.
  private gen = 0
  private searchGen = 0
  private daysGen = 0
  private flashNonce = 0

  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private settleGen = -1
  private debounceTimer: ReturnType<typeof setTimeout> | null = null

  readonly page: number
  readonly debounceMs: number
  readonly quietMs: number
  readonly searchLimit: number

  private api: Api
  private platform: Platform

  constructor(api: Api, platform: Platform, opts: StoreOptions = {}) {
    this.api = api
    this.platform = platform
    this.page = opts.page ?? PAGE
    this.debounceMs = opts.debounceMs ?? DEBOUNCE_MS
    this.quietMs = opts.quietMs ?? QUIET_MS
    this.searchLimit = opts.searchLimit ?? SEARCH_LIMIT
    this.state = {
      cid: null,
      gen: 0,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
      loadingOlder: false,
      loadingNewer: false,
      loadingStream: false,
      pendingAnchor: null,
      flash: null,
      search: emptySearch(0),
      days: { list: [], gen: 0, loading: false },
      tz: 'UTC',
      dayStartHour: 0,
      conversations: [],
      error: null,
    }
  }

  // ---- store plumbing -------------------------------------------------------------

  getState = (): HistoryState => this.state

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  private set(patch: Partial<HistoryState>): void {
    this.state = { ...this.state, ...patch }
    for (const l of Array.from(this.listeners)) l()
  }

  private setSearch(patch: Partial<SearchState>): void {
    this.set({ search: { ...this.state.search, ...patch } })
  }

  private setDays(patch: Partial<DaysState>): void {
    this.set({ days: { ...this.state.days, ...patch } })
  }

  dispose(): void {
    this.cancelSettle()
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = null
    this.listeners.clear()
  }

  // ---- bootstrap ------------------------------------------------------------------

  async loadHealth(): Promise<void> {
    try {
      const h = await this.api.health()
      this.set({ tz: h.tz, dayStartHour: h.day_start_hour })
    } catch (e) {
      this.set({ error: `health: ${errMsg(e)}` })
    }
  }

  async loadConversations(): Promise<Conversation[]> {
    try {
      const list = await this.api.conversations()
      this.set({ conversations: list })
      return list
    } catch (e) {
      this.set({ error: `conversations: ${errMsg(e)}` })
      return []
    }
  }

  // ---- §2 open(cid) ---------------------------------------------------------------

  async open(cid: string): Promise<void> {
    this.gen += 1
    const g = this.gen
    this.cancelSettle()
    // A conversation switch bumps days.gen (§3) and, for the same reason, search.gen —
    // a hit list or day list from the old conversation must never land in the new one.
    this.daysGen += 1
    this.searchGen += 1
    const query = this.state.search.query
    this.set({
      cid,
      gen: g,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
      loadingOlder: false,
      loadingNewer: false,
      loadingStream: true,
      pendingAnchor: null,
      flash: null,
      error: null,
      days: { list: [], gen: this.daysGen, loading: false },
      search: { ...emptySearch(this.searchGen), query },
    })
    // Re-run the current query against the new conversation (no debounce: nothing typed).
    if (query.trim() !== '') void this.runSearch(query, this.searchGen)

    let resp: ContextResponse
    try {
      resp = await this.api.context(cid, { before: this.page, after: 0 })
    } catch (e) {
      if (g !== this.gen) return
      this.set({ loadingStream: false, error: `context: ${errMsg(e)}` })
      return
    }
    if (g !== this.gen) return // user already moved on
    this.set({
      messages: resp.messages,
      hasMoreBefore: resp.has_more_before,
      hasMoreAfter: resp.has_more_after,
      loadingStream: false,
      pendingAnchor: { seq: resp.anchor_seq, gen: g, mode: 'bottom' },
    })
  }

  // ---- §2 jumpTo(seq, mode) -------------------------------------------------------

  async jumpTo(seq: number, mode: 'center' | 'top'): Promise<void> {
    const cid = this.state.cid
    if (cid === null) return
    this.gen += 1
    const g = this.gen
    this.cancelSettle() // rule 4: a stale timer from jump A must not clear jump B's anchor
    const before = mode === 'top' ? 0 : Math.floor(this.page / 2)
    const after = mode === 'top' ? this.page : Math.floor(this.page / 2)
    this.set({ gen: g, loadingStream: true, pendingAnchor: null, error: null })

    let resp: ContextResponse
    try {
      resp = await this.api.context(cid, { anchor_seq: seq, before, after })
    } catch (e) {
      if (g !== this.gen) return
      this.set({ loadingStream: false, error: `context: ${errMsg(e)}` })
      return
    }
    if (g !== this.gen) return
    this.flashNonce += 1
    this.set({
      messages: resp.messages, // REPLACE, don't merge (§5)
      hasMoreBefore: resp.has_more_before,
      hasMoreAfter: resp.has_more_after,
      loadingStream: false,
      pendingAnchor: { seq: resp.anchor_seq, gen: g, mode }, // server may have snapped
      flash: { seq: resp.anchor_seq, nonce: this.flashNonce },
    })
  }

  // ---- §2 loadOlder / loadNewer ---------------------------------------------------

  async loadOlder(): Promise<void> {
    const s = this.state
    if (s.loadingOlder || !s.hasMoreBefore || s.cid === null || s.messages.length === 0) return
    const cid = s.cid
    const g = this.gen
    // Paging yields the anchor at *entry* (§4 rule 3), and re-entrancy guard on.
    this.cancelSettle()
    this.set({ loadingOlder: true, pendingAnchor: null })
    const oldest = s.messages[0].seq
    try {
      const resp = await this.api.context(cid, { anchor_seq: oldest, before: this.page, after: 0 })
      if (g === this.gen) {
        const cur = this.state.messages
        const have = new Set(cur.map((m) => m.seq))
        const incoming = resp.messages.filter((m) => !have.has(m.seq)) // anchor row comes back; drop it
        this.platform.keepViewport(() => {
          this.set({
            messages: incoming.concat(cur), // both sorted → concat is enough
            hasMoreBefore: resp.has_more_before,
            loadingOlder: false,
          })
        })
        return
      }
    } catch (e) {
      if (g === this.gen) this.set({ error: `context: ${errMsg(e)}` })
    }
    this.set({ loadingOlder: false }) // even if g != gen
  }

  async loadNewer(): Promise<void> {
    const s = this.state
    if (s.loadingNewer || !s.hasMoreAfter || s.cid === null || s.messages.length === 0) return
    const cid = s.cid
    const g = this.gen
    this.cancelSettle()
    this.set({ loadingNewer: true, pendingAnchor: null })
    const newest = s.messages[s.messages.length - 1].seq
    try {
      const resp = await this.api.context(cid, { anchor_seq: newest, before: 0, after: this.page })
      if (g === this.gen) {
        const cur = this.state.messages
        const have = new Set(cur.map((m) => m.seq))
        const incoming = resp.messages.filter((m) => !have.has(m.seq))
        this.set({
          messages: cur.concat(incoming),
          hasMoreAfter: resp.has_more_after,
          loadingNewer: false,
        })
        return
      }
    } catch (e) {
      if (g === this.gen) this.set({ error: `context: ${errMsg(e)}` })
    }
    this.set({ loadingNewer: false })
  }

  // ---- §4 anchor landing ----------------------------------------------------------

  /** Call on every layout change of the list content (web: ResizeObserver callback). */
  onLayoutChanged(): void {
    const pa = this.state.pendingAnchor
    if (pa === null || pa.gen !== this.gen) return
    this.platform.scrollTo(pa.seq, pa.mode) // idempotent; do it every time
    this.restartSettle(pa.gen)
  }

  private restartSettle(gen: number): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer)
    this.settleGen = gen
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      this.settleFired(gen)
    }, this.quietMs)
  }

  private settleFired(gen: number): void {
    const pa = this.state.pendingAnchor
    // The timer belongs to a generation (rule 4); an old timer must not touch a newer anchor.
    if (gen !== this.gen || pa === null || pa.gen !== this.gen) return
    this.platform.scrollTo(pa.seq, pa.mode) // final correction
    this.set({ pendingAnchor: null })
  }

  private cancelSettle(): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer)
    this.settleTimer = null
    this.settleGen = -1
  }

  /** For tests/debugging: which generation the armed settle timer belongs to (-1 = none). */
  get armedSettleGen(): number {
    return this.settleTimer === null ? -1 : this.settleGen
  }

  // ---- §2 search ------------------------------------------------------------------

  setQuery(q: string): void {
    this.searchGen += 1
    const sg = this.searchGen
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = null
    if (q.trim() === '') {
      this.setSearch({ query: q, hits: [], hasMore: false, cursor: null, gen: sg, loading: false, error: null })
      return
    }
    this.setSearch({ query: q, gen: sg })
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.runSearch(q, sg)
    }, this.debounceMs)
  }

  private async runSearch(q: string, sg: number): Promise<void> {
    const cid = this.state.cid
    if (cid === null) return
    this.setSearch({ loading: true, error: null })
    try {
      const resp = await this.api.search(cid, { q, limit: this.searchLimit })
      if (sg !== this.searchGen) return // query changed while in flight
      this.setSearch({
        hits: resp.hits,
        hasMore: resp.has_more,
        cursor: resp.next_before_seq,
        loading: false,
      })
    } catch (e) {
      if (sg !== this.searchGen) return
      this.setSearch({ loading: false, error: `search: ${errMsg(e)}` })
    }
  }

  async loadMoreHits(): Promise<void> {
    const s = this.state.search
    const cid = this.state.cid
    if (s.loading || !s.hasMore || s.cursor === null || cid === null) return
    const sg = this.searchGen
    this.setSearch({ loading: true })
    try {
      const resp = await this.api.search(cid, {
        q: s.query,
        limit: this.searchLimit,
        before_seq: s.cursor,
      })
      if (sg === this.searchGen) {
        this.setSearch({
          hits: this.state.search.hits.concat(resp.hits),
          hasMore: resp.has_more,
          cursor: resp.next_before_seq,
          loading: false,
        })
        return
      }
    } catch (e) {
      if (sg === this.searchGen) this.setSearch({ error: `search: ${errMsg(e)}` })
    }
    if (sg === this.searchGen) this.setSearch({ loading: false })
  }

  // ---- §2 days ----------------------------------------------------------------------

  async loadDays(): Promise<void> {
    const cid = this.state.cid
    if (cid === null) return
    this.daysGen += 1
    const dg = this.daysGen
    this.setDays({ gen: dg, loading: true })
    try {
      const list = await this.api.days(cid)
      if (dg === this.daysGen) this.setDays({ list, loading: false })
    } catch (e) {
      if (dg === this.daysGen) {
        this.setDays({ loading: false })
        this.set({ error: `days: ${errMsg(e)}` })
      }
    }
  }
}
