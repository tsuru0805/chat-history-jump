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
//   §8 many convs     → scope + searchAll/daysAll (separate state, separate cursor type)
//                       + jumpTo(conversationId, …) bumping gen on a conversation switch

import type {
  Api,
  Conversation,
  ContextResponse,
  Day,
  GlobalDay,
  Message,
  SearchHit,
} from './types'

export const PAGE = 40
export const DEBOUNCE_MS = 300
export const QUIET_MS = 160
export const SEARCH_LIMIT = 20

export type AnchorMode = 'center' | 'top' | 'bottom'

/** Which search / calendar the UI is showing (§8). */
export type Scope = 'conversation' | 'all'

export interface PendingAnchor {
  seq: number
  gen: number
  mode: AnchorMode
}

/** Per-conversation search: the cursor is an int `seq` (`before_seq`). */
export interface SearchState {
  query: string
  hits: SearchHit[]
  hasMore: boolean
  cursor: number | null
  gen: number
  loading: boolean
  error: string | null
}

/** Cross-conversation search: the cursor is an opaque string (`next_cursor`).
 *  Kept in its own state so a scope switch can never send one to the other endpoint (§8 rule 2). */
export interface GlobalSearchState {
  query: string
  hits: SearchHit[]
  hasMore: boolean
  cursor: string | null
  gen: number
  loading: boolean
  error: string | null
}

export interface DaysState {
  list: Day[]
  gen: number
  loading: boolean
}

export interface GlobalDaysState {
  list: GlobalDay[]
  gen: number
  loading: boolean
}

export interface HistoryState {
  cid: string | null
  scope: Scope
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
  search: SearchState // scope 'conversation'
  searchAll: GlobalSearchState // scope 'all'
  days: DaysState // scope 'conversation' — belongs to `cid`
  daysAll: GlobalDaysState // scope 'all' — conversation-independent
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

const emptySearch = (gen: number, query = ''): SearchState => ({
  query,
  hits: [],
  hasMore: false,
  cursor: null,
  gen,
  loading: false,
  error: null,
})

const emptyGlobalSearch = (gen: number, query = ''): GlobalSearchState => ({
  query,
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
  private searchAllGen = 0
  private daysGen = 0
  private daysAllGen = 0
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
      scope: 'conversation',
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
      searchAll: emptyGlobalSearch(0),
      days: { list: [], gen: 0, loading: false },
      daysAll: { list: [], gen: 0, loading: false },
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

  private setSearchAll(patch: Partial<GlobalSearchState>): void {
    this.set({ searchAll: { ...this.state.searchAll, ...patch } })
  }

  private setDays(patch: Partial<DaysState>): void {
    this.set({ days: { ...this.state.days, ...patch } })
  }

  private setDaysAll(patch: Partial<GlobalDaysState>): void {
    this.set({ daysAll: { ...this.state.daysAll, ...patch } })
  }

  dispose(): void {
    this.cancelSettle()
    this.cancelDebounce()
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
    this.cancelDebounce()
    // A conversation switch bumps days.gen (§3/§8 rule 3) and, for the same reason,
    // search.gen — a per-conversation hit list or day list from the old conversation must
    // never land in the new one. The *global* search / calendar are conversation-independent,
    // so their generations and their results stay (§8 rule 4).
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
      search: emptySearch(this.searchGen, query),
    })
    // Re-run the current query against the new conversation (no debounce: nothing typed).
    if (this.state.scope === 'conversation' && query.trim() !== '') {
      void this.runSearch(query, this.searchGen)
    }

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

  // ---- §2 / §8 jumpTo(conversationId, seq, mode) ----------------------------------

  /**
   * From a search hit ('center') or a calendar day ('top'). `conversationId` is read at
   * tap time by the caller (§8 rule 4) — a hit list outlives the stream it was made in, so
   * the hit itself is the authority on which conversation to open.
   */
  async jumpTo(conversationId: string, seq: number, mode: 'center' | 'top'): Promise<void> {
    const switching = conversationId !== this.state.cid
    this.gen += 1 // one bump covers switch + jump (§8)
    const g = this.gen
    this.cancelSettle() // rule 4: a stale timer from jump A must not clear jump B's anchor
    const before = mode === 'top' ? 0 : Math.floor(this.page / 2)
    const after = mode === 'top' ? this.page : Math.floor(this.page / 2)

    const patch: Partial<HistoryState> = {
      gen: g,
      loadingStream: true,
      pendingAnchor: null,
      error: null,
    }
    if (switching) {
      // The per-conversation calendar and hit list belonged to the old cid (§8 rule 3).
      this.daysGen += 1
      this.searchGen += 1
      patch.cid = conversationId
      patch.messages = []
      patch.hasMoreBefore = false
      patch.hasMoreAfter = false
      patch.flash = null
      patch.days = { list: [], gen: this.daysGen, loading: false }
      patch.search = emptySearch(this.searchGen, this.state.search.query)
    }
    this.set(patch)

    let resp: ContextResponse
    try {
      resp = await this.api.context(conversationId, { anchor_seq: seq, before, after })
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

  /** Jump inside the conversation that is already open (search hit / day in 'conversation' scope). */
  jumpHere(seq: number, mode: 'center' | 'top'): Promise<void> {
    const cid = this.state.cid
    if (cid === null) return Promise.resolve()
    return this.jumpTo(cid, seq, mode)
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

  // ---- §2 / §8 search --------------------------------------------------------------

  private cancelDebounce(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = null
  }

  /** Which search state the UI is showing right now. */
  activeSearch(): SearchState | GlobalSearchState {
    return this.state.scope === 'all' ? this.state.searchAll : this.state.search
  }

  /**
   * §8 rule 2: switching scope resets hits + cursor + generation on **both** searches, so a
   * response issued under the other scope can never land and the two cursor types can never
   * be crossed. The typed query survives (the input is uncontrolled) and is re-run at once.
   */
  setScope(scope: Scope): void {
    if (this.state.scope === scope) return
    this.cancelDebounce()
    this.searchGen += 1
    this.searchAllGen += 1
    const query = this.state.search.query || this.state.searchAll.query
    this.set({
      scope,
      search: emptySearch(this.searchGen, query),
      searchAll: emptyGlobalSearch(this.searchAllGen, query),
    })
    if (query.trim() === '') return
    // The user clicked a control; nothing is being typed, so no debounce.
    if (scope === 'all') void this.runSearchAll(query, this.searchAllGen)
    else void this.runSearch(query, this.searchGen)
  }

  setQuery(q: string): void {
    // Bump both generations: whichever scope had a request in flight, its answer is stale now.
    this.searchGen += 1
    this.searchAllGen += 1
    const sg = this.searchGen
    const sag = this.searchAllGen
    const scope = this.state.scope
    this.cancelDebounce()
    if (q.trim() === '') {
      this.set({
        search: emptySearch(sg, q),
        searchAll: emptyGlobalSearch(sag, q),
      })
      return
    }
    this.set({
      search: { ...this.state.search, query: q, gen: sg },
      searchAll: { ...this.state.searchAll, query: q, gen: sag },
    })
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (scope === 'all') void this.runSearchAll(q, sag)
      else void this.runSearch(q, sg)
    }, this.debounceMs)
  }

  private async runSearch(q: string, sg: number): Promise<void> {
    const cid = this.state.cid
    if (cid === null) return
    this.setSearch({ loading: true, error: null })
    try {
      const resp = await this.api.search(cid, { q, limit: this.searchLimit })
      if (sg !== this.searchGen) return // query / scope / conversation changed while in flight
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

  private async runSearchAll(q: string, sag: number): Promise<void> {
    this.setSearchAll({ loading: true, error: null })
    try {
      const resp = await this.api.searchAll({ q, limit: this.searchLimit })
      if (sag !== this.searchAllGen) return
      this.setSearchAll({
        hits: resp.hits,
        hasMore: resp.has_more,
        cursor: resp.next_cursor, // opaque token, stored verbatim
        loading: false,
      })
    } catch (e) {
      if (sag !== this.searchAllGen) return
      this.setSearchAll({ loading: false, error: `search: ${errMsg(e)}` })
    }
  }

  async loadMoreHits(): Promise<void> {
    if (this.state.scope === 'all') return this.loadMoreGlobalHits()
    const s = this.state.search
    const cid = this.state.cid
    if (s.loading || !s.hasMore || s.cursor === null || cid === null) return
    const sg = this.searchGen
    this.setSearch({ loading: true })
    try {
      const resp = await this.api.search(cid, {
        q: s.query,
        limit: this.searchLimit,
        before_seq: s.cursor, // int cursor — per-conversation endpoint only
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

  private async loadMoreGlobalHits(): Promise<void> {
    const s = this.state.searchAll
    if (s.loading || !s.hasMore || s.cursor === null) return
    const sag = this.searchAllGen
    this.setSearchAll({ loading: true })
    try {
      const resp = await this.api.searchAll({
        q: s.query,
        limit: this.searchLimit,
        cursor: s.cursor, // opaque string cursor — global endpoint only
      })
      if (sag === this.searchAllGen) {
        this.setSearchAll({
          hits: this.state.searchAll.hits.concat(resp.hits),
          hasMore: resp.has_more,
          cursor: resp.next_cursor,
          loading: false,
        })
        return
      }
    } catch (e) {
      if (sag === this.searchAllGen) this.setSearchAll({ error: `search: ${errMsg(e)}` })
    }
    if (sag === this.searchAllGen) this.setSearchAll({ loading: false })
  }

  // ---- §2 / §8 days ----------------------------------------------------------------

  /** Loads the calendar for the current scope. */
  async loadDays(): Promise<void> {
    if (this.state.scope === 'all') return this.loadDaysAll()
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

  private async loadDaysAll(): Promise<void> {
    this.daysAllGen += 1
    const dg = this.daysAllGen
    this.setDaysAll({ gen: dg, loading: true })
    try {
      const list = await this.api.daysAll()
      if (dg === this.daysAllGen) this.setDaysAll({ list, loading: false })
    } catch (e) {
      if (dg === this.daysAllGen) {
        this.setDaysAll({ loading: false })
        this.set({ error: `days: ${errMsg(e)}` })
      }
    }
  }
}
