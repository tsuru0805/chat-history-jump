// The history page state machine — docs/client-algorithm.md typed out.
// Framework-free: no React in here. `useHistoryStore` (useHistoryStore.ts) is a thin
// useSyncExternalStore binding; tests drive this class directly with a fake Api/Platform.
//
// Section map (docs/client-algorithm.md):
//   §1 state          → HistoryState
//   §2 operations     → open / jumpTo / loadOlder / loadNewer / setQuery / loadMoreHits / loadDays
//   §3 generations    → gen / search.gen / searchAll.gen / days.gen / daysAll.gen —
//                       captured per request, checked on arrival, stale answers dropped
//   §4 anchor landing → pendingAnchor + onLayoutChanged() + settle timer (QUIET_MS)
//   §5 replace/merge  → jumpTo assigns; loadOlder/loadNewer concat+dedupe at the ends
//   §6 keep viewport  → Platform.keepViewport wraps the prepend commit
//   §7 day headers    → not here; see time.ts (dayKey) + the stream component
//   §8 many convs     → scope + four independent boxes (search.conv/search.all,
//                       days.conv/days.all) and jumpTo(conversationId, …)
//
// §8 rule 5 ("only the owning request clears `loading`") is why every stale-generation
// early return below returns *without* touching a loading flag: a dead request must never
// unlock a live one. The flags belong to a generation, and open()/jumpTo() reset them.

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

/** search.conv — the cursor is an int `seq` (`before_seq`). */
export interface SearchState {
  query: string
  hits: SearchHit[]
  hasMore: boolean
  beforeSeq: number | null
  gen: number
  loading: boolean
  error: string | null
}

/** search.all — the cursor is an opaque string (`next_cursor`). Separate state, separate
 *  generation: a scope switch can never send one cursor to the other endpoint (§8 rule 2). */
export interface GlobalSearchState {
  query: string
  hits: SearchHit[]
  hasMore: boolean
  cursor: string | null
  gen: number
  loading: boolean
  error: string | null
}

/** days.conv — tied to a `cid` (§8 rule 3). */
export interface DaysState {
  list: Day[]
  cid: string | null
  gen: number
  loading: boolean
}

/** days.all — conversation-independent; survives a conversation switch. */
export interface GlobalDaysState {
  list: GlobalDay[]
  gen: number
  loading: boolean
}

export interface HistoryState {
  // stream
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
  // search + calendar, four independent boxes (§8)
  scope: Scope
  search: SearchState
  searchAll: GlobalSearchState
  days: DaysState
  daysAll: GlobalDaysState
  // from GET /health
  tz: string
  dayStartHour: number
  prefilter: string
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
  beforeSeq: null,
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
      gen: 0,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
      loadingOlder: false,
      loadingNewer: false,
      loadingStream: false,
      pendingAnchor: null,
      flash: null,
      scope: 'conversation',
      search: emptySearch(0),
      searchAll: emptyGlobalSearch(0),
      days: { list: [], cid: null, gen: 0, loading: false },
      daysAll: { list: [], gen: 0, loading: false },
      tz: 'UTC',
      dayStartHour: 0,
      prefilter: 'like',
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
      this.set({ tz: h.tz, dayStartHour: h.day_start_hour, prefilter: h.prefilter })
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
    // A conversation switch bumps days.conv.gen and drops its list (§8 rule 3).
    // days.all and the global hit list are conversation-independent and stay.
    this.daysGen += 1
    // open() is the user saying "show me this chat": the per-conversation search is re-run
    // against the new cid. (A *jump* never touches a hit list — §8 rule 4 — because the user
    // is walking a result list; here they left it.) The gen bump makes A's answer harmless.
    this.searchGen += 1
    const query = this.state.search.query
    this.set({
      cid,
      gen: g,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
      loadingOlder: false, // the new generation owns its flags (§8 rule 5)
      loadingNewer: false,
      loadingStream: true,
      pendingAnchor: null,
      flash: null,
      error: null,
      days: { list: [], cid, gen: this.daysGen, loading: false },
      search: emptySearch(this.searchGen, query),
    })
    if (this.state.scope === 'conversation' && query.trim() !== '') {
      // no debounce: nothing is being typed
      this.setSearch({ loading: true })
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
   * From a search hit ('center') or a calendar day ('top'). `conversationId` comes from the
   * hit / day entry itself, read at tap time (§8 rule 4) — never "the conversation currently
   * open", because a hit list outlives the stream it was made in.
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
      loadingOlder: false, // this generation's flags start clean (§8 rule 5)
      loadingNewer: false,
      pendingAnchor: null,
      error: null,
    }
    if (switching) {
      // ONLY the per-conversation calendar belonged to the old cid (§8 rule 3);
      // days.all and both hit lists stay exactly as they are.
      this.daysGen += 1
      patch.cid = conversationId
      patch.messages = [] // never show A's rows under B's header; the response replaces them anyway
      patch.hasMoreBefore = false
      patch.hasMoreAfter = false
      patch.flash = null
      patch.days = { list: [], cid: conversationId, gen: this.daysGen, loading: false }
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

  /** Jump inside the conversation that is already open (hit / day in 'conversation' scope). */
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
    let resp: ContextResponse
    try {
      resp = await this.api.context(cid, { anchor_seq: oldest, before: this.page, after: 0 })
    } catch (e) {
      if (g !== this.gen) return // stale: loadingOlder is not ours any more (§8 rule 5)
      this.set({ loadingOlder: false, error: `context: ${errMsg(e)}` })
      return
    }
    if (g !== this.gen) return // stale: return WITHOUT touching loadingOlder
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
  }

  async loadNewer(): Promise<void> {
    const s = this.state
    if (s.loadingNewer || !s.hasMoreAfter || s.cid === null || s.messages.length === 0) return
    const cid = s.cid
    const g = this.gen
    this.cancelSettle()
    this.set({ loadingNewer: true, pendingAnchor: null })
    const newest = s.messages[s.messages.length - 1].seq
    let resp: ContextResponse
    try {
      resp = await this.api.context(cid, { anchor_seq: newest, before: 0, after: this.page })
    } catch (e) {
      if (g !== this.gen) return
      this.set({ loadingNewer: false, error: `context: ${errMsg(e)}` })
      return
    }
    if (g !== this.gen) return // stale: leave loadingNewer to its owner
    const cur = this.state.messages
    const have = new Set(cur.map((m) => m.seq))
    const incoming = resp.messages.filter((m) => !have.has(m.seq))
    this.set({
      messages: cur.concat(incoming),
      hasMoreAfter: resp.has_more_after,
      loadingNewer: false,
    })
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

  /** Which box the UI is showing right now. */
  activeSearch(): SearchState | GlobalSearchState {
    return this.state.scope === 'all' ? this.state.searchAll : this.state.search
  }

  /**
   * Switching scope only changes which box is displayed (§8 rule 2). Each box keeps its own
   * generation, so an in-flight answer from the other scope is dropped on arrival; we still
   * reset the box we are about to show and re-run the query in it, so the two cursors can
   * never be confused and the panel is never showing another scope's page.
   */
  setScope(scope: Scope): void {
    if (this.state.scope === scope) return
    this.cancelDebounce()
    const query = this.state.scope === 'all' ? this.state.searchAll.query : this.state.search.query
    if (scope === 'all') {
      this.searchAllGen += 1
      const sag = this.searchAllGen
      this.set({ scope, searchAll: emptyGlobalSearch(sag, query) })
      if (query.trim() === '') return
      this.setSearchAll({ loading: true }) // the user clicked a control; no debounce
      void this.runSearchAll(query, sag)
    } else {
      this.searchGen += 1
      const sg = this.searchGen
      this.set({ scope, search: emptySearch(sg, query) })
      if (query.trim() === '' || this.state.cid === null) return
      this.setSearch({ loading: true })
      void this.runSearch(query, sg)
    }
  }

  /**
   * One entry point for the (uncontrolled) input; it feeds whichever box the scope shows.
   * Both boxes are reset on every query change — §2: keeping old hits with a new query lets
   * loadMore() page the new query with the old query's cursor.
   */
  setQuery(q: string): void {
    this.searchGen += 1
    this.searchAllGen += 1
    const sg = this.searchGen
    const sag = this.searchAllGen
    const scope = this.state.scope
    this.cancelDebounce()
    if (q.trim() === '') {
      this.set({ search: emptySearch(sg, q), searchAll: emptyGlobalSearch(sag, q) })
      return
    }
    // `loading` covers the debounce window too, so the panel never flashes "no matches"
    // between keystroke and request; it is still cleared only by the request that owns it.
    this.set({
      search: { ...emptySearch(sg, q), loading: scope === 'conversation' },
      searchAll: { ...emptyGlobalSearch(sag, q), loading: scope === 'all' },
    })
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (scope === 'all') void this.runSearchAll(q, sag)
      else void this.runSearch(q, sg)
    }, this.debounceMs)
  }

  private async runSearch(q: string, sg: number): Promise<void> {
    const cid = this.state.cid
    if (cid === null) {
      // nothing open yet: release the flag we own so the panel does not sit on "Searching…"
      if (sg === this.searchGen) this.setSearch({ loading: false })
      return
    }
    if (sg === this.searchGen) this.setSearch({ loading: true, error: null })
    try {
      const resp = await this.api.search(cid, { q, limit: this.searchLimit })
      if (sg !== this.searchGen) return // stale: query / scope / conversation moved on
      this.setSearch({
        hits: resp.hits, // server order, never re-sorted
        hasMore: resp.has_more,
        beforeSeq: resp.next_before_seq,
        loading: false,
      })
    } catch (e) {
      if (sg !== this.searchGen) return
      this.setSearch({ loading: false, error: `search: ${errMsg(e)}` })
    }
  }

  private async runSearchAll(q: string, sag: number): Promise<void> {
    if (sag === this.searchAllGen) this.setSearchAll({ loading: true, error: null })
    try {
      const resp = await this.api.searchAll({ q, limit: this.searchLimit })
      if (sag !== this.searchAllGen) return
      this.setSearchAll({
        hits: resp.hits, // (created_at, id) order from the server — never re-sort (§8 rule 1)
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
    if (s.loading || !s.hasMore || s.beforeSeq === null || cid === null) return
    const sg = this.searchGen
    this.setSearch({ loading: true })
    try {
      const resp = await this.api.search(cid, {
        q: s.query,
        limit: this.searchLimit,
        before_seq: s.beforeSeq, // int cursor — per-conversation endpoint only
      })
      if (sg !== this.searchGen) return // stale: leave `loading` to its owner (§8 rule 5)
      this.setSearch({
        hits: this.state.search.hits.concat(resp.hits), // append in server order
        hasMore: resp.has_more,
        beforeSeq: resp.next_before_seq,
        loading: false,
      })
    } catch (e) {
      if (sg !== this.searchGen) return
      this.setSearch({ loading: false, error: `search: ${errMsg(e)}` })
    }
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
      if (sag !== this.searchAllGen) return
      this.setSearchAll({
        hits: this.state.searchAll.hits.concat(resp.hits), // append in server order, never re-sort
        hasMore: resp.has_more,
        cursor: resp.next_cursor,
        loading: false,
      })
    } catch (e) {
      if (sag !== this.searchAllGen) return
      this.setSearchAll({ loading: false, error: `search: ${errMsg(e)}` })
    }
  }

  // ---- §2 / §8 days ----------------------------------------------------------------

  /** Loads the calendar for the current scope. */
  async loadDays(): Promise<void> {
    if (this.state.scope === 'all') return this.loadDaysAll()
    const cid = this.state.cid
    if (cid === null) return
    this.daysGen += 1
    const dg = this.daysGen
    this.setDays({ cid, gen: dg, loading: true })
    try {
      const list = await this.api.days(cid)
      if (dg !== this.daysGen) return // stale: another conversation owns days.conv now
      this.setDays({ list, loading: false })
    } catch (e) {
      if (dg !== this.daysGen) return
      this.setDays({ loading: false })
      this.set({ error: `days: ${errMsg(e)}` })
    }
  }

  private async loadDaysAll(): Promise<void> {
    this.daysAllGen += 1
    const dg = this.daysAllGen
    this.setDaysAll({ gen: dg, loading: true })
    try {
      const list = await this.api.daysAll()
      if (dg !== this.daysAllGen) return
      this.setDaysAll({ list, loading: false })
    } catch (e) {
      if (dg !== this.daysAllGen) return
      this.setDaysAll({ loading: false })
      this.set({ error: `days: ${errMsg(e)}` })
    }
  }
}
