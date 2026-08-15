// The history state machine from docs/client-algorithm.md, framework-free.
//
// Section map:
//   §1 State            -> HistoryState below
//   §2 Operations       -> open / jumpTo / loadOlder / loadNewer / setQuery / searchLoadMore / loadDays
//   §3 Generations      -> `gen`, `search.gen`, `days.gen`; every response is checked on arrival
//   §4 Anchor landing   -> pendingAnchor + onLayoutChanged() + settle timer (QUIET_MS)
//   §5 Replace vs merge -> jumpTo replaces; loadOlder/loadNewer merge at the ends (mergeMessages)
//   §6 Viewport keeping -> platform-specific, lives in the FlatList (maintainVisibleContentPosition)
//   §8 Many conversations -> `scope`, `globalSearch` (opaque cursor), `globalDays`,
//                            jumpTo(conversationId, seq, mode)
//
// The only platform hook is `setScroller(fn)`: the view registers how to scroll a seq into
// view; the store decides *when* (on every layout change while an anchor is pending, and once
// more when the quiet period elapses).

import type {
  Api,
  ConversationInfo,
  DayInfo,
  GlobalDayInfo,
  Message,
  SearchHit,
} from './types';

export const PAGE = 40;
export const DEBOUNCE_MS = 300;
export const QUIET_MS = 160;
export const SEARCH_LIMIT = 20;
export const FLASH_MS = 2000;

export type AnchorMode = 'center' | 'top' | 'bottom';

export interface PendingAnchor {
  seq: number;
  gen: number;
  mode: AnchorMode;
}

/** Which search / calendar the UI is showing (docs §8). */
export type Scope = 'conversation' | 'all';

/**
 * Per-conversation search. `cursor` is a `before_seq` **integer**.
 * The global search lives in its own slice (GlobalSearchState) precisely so that a scope
 * switch can never send a seq to `/search`, which wants an opaque string (docs §8 rule 2).
 */
export interface SearchState {
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
  cursor: number | null;
  gen: number;
  loading: boolean;
  error: string | null;
}

/** Cross-conversation search. `cursor` is the server's opaque `next_cursor` string. */
export interface GlobalSearchState {
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
  cursor: string | null;
  gen: number;
  loading: boolean;
  error: string | null;
}

export interface DaysState {
  list: DayInfo[];
  gen: number;
  loading: boolean;
}

export interface GlobalDaysState {
  list: GlobalDayInfo[];
  gen: number;
  loading: boolean;
}

export interface HistoryState {
  cid: string | null;
  scope: Scope;
  gen: number;
  messages: Message[]; // sorted by seq ascending, unique by seq
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  loadingOlder: boolean;
  loadingNewer: boolean;
  /** open()/jumpTo() request in flight. */
  loading: boolean;
  error: string | null;
  pendingAnchor: PendingAnchor | null;
  /** Row to highlight after a jump; cleared after FLASH_MS. */
  flash: { seq: number; gen: number } | null;
  search: SearchState;
  globalSearch: GlobalSearchState;
  days: DaysState;
  globalDays: GlobalDaysState;
  tz: string;
  dayStartHour: number;
  conversations: ConversationInfo[];
}

/** What the search UI renders in the current scope (hits are shaped the same in both). */
export function activeSearch(s: HistoryState): {
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
  loading: boolean;
  error: string | null;
} {
  return s.scope === 'all' ? s.globalSearch : s.search;
}

export type ScrollTo = (seq: number, mode: AnchorMode) => void;

export interface StoreDeps {
  api: Api;
}

const emptySearch = (gen: number, query = ''): SearchState => ({
  query,
  hits: [],
  hasMore: false,
  cursor: null,
  gen,
  loading: false,
  error: null,
});

const emptyGlobalSearch = (gen: number, query = ''): GlobalSearchState => ({
  query,
  hits: [],
  hasMore: false,
  cursor: null,
  gen,
  loading: false,
  error: null,
});

export function initialState(): HistoryState {
  return {
    cid: null,
    scope: 'conversation',
    gen: 0,
    messages: [],
    hasMoreBefore: false,
    hasMoreAfter: false,
    loadingOlder: false,
    loadingNewer: false,
    loading: false,
    error: null,
    pendingAnchor: null,
    flash: null,
    search: emptySearch(0),
    globalSearch: emptyGlobalSearch(0),
    days: { list: [], gen: 0, loading: false },
    globalDays: { list: [], gen: 0, loading: false },
    tz: 'UTC',
    dayStartHour: 0,
    conversations: [],
  };
}

/**
 * Merge a page into the loaded list (docs §5): both inputs are sorted by seq, the page is
 * adjacent to one end, and the anchor row comes back with the page. Concat + sort + dedupe
 * by seq is therefore correct and cheap; existing rows win on duplicate seq.
 */
export function mergeMessages(existing: Message[], incoming: Message[]): Message[] {
  if (incoming.length === 0) return existing;
  const seen = new Set<number>();
  const out: Message[] = [];
  for (const m of existing) {
    if (!seen.has(m.seq)) {
      seen.add(m.seq);
      out.push(m);
    }
  }
  let appendedInOrder = true;
  for (const m of incoming) {
    if (seen.has(m.seq)) continue;
    seen.add(m.seq);
    if (out.length && m.seq < out[out.length - 1].seq) appendedInOrder = false;
    out.push(m);
  }
  if (!appendedInOrder) out.sort((a, b) => a.seq - b.seq);
  return out;
}

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return String(e);
}

type Listener = () => void;

export class HistoryStore {
  private state: HistoryState = initialState();
  private readonly listeners = new Set<Listener>();
  private readonly api: Api;
  private scroller: ScrollTo | null = null;

  // Timers. `settle` belongs to a generation (docs §4 rule 4).
  private settle: { handle: ReturnType<typeof setTimeout>; gen: number } | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private flashTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: StoreDeps) {
    this.api = deps.api;
  }

  // ---- store plumbing -------------------------------------------------------------

  getState = (): HistoryState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  /** The view registers its platform-specific scrollTo(seq, mode) here. */
  setScroller(fn: ScrollTo | null): void {
    this.scroller = fn;
  }

  private set(patch: Partial<HistoryState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private setSearch(patch: Partial<SearchState>): void {
    this.set({ search: { ...this.state.search, ...patch } });
  }

  private setGlobalSearch(patch: Partial<GlobalSearchState>): void {
    this.set({ globalSearch: { ...this.state.globalSearch, ...patch } });
  }

  private setDays(patch: Partial<DaysState>): void {
    this.set({ days: { ...this.state.days, ...patch } });
  }

  private setGlobalDays(patch: Partial<GlobalDaysState>): void {
    this.set({ globalDays: { ...this.state.globalDays, ...patch } });
  }

  /** Cancel timers; call when the store is thrown away. */
  dispose(): void {
    this.cancelSettle();
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = null;
    this.listeners.clear();
  }

  // ---- bootstrap ---------------------------------------------------------------------

  async loadHealth(): Promise<void> {
    try {
      const h = await this.api.health();
      this.set({ tz: h.tz || 'UTC', dayStartHour: h.day_start_hour ?? 0 });
    } catch (e) {
      this.set({ error: `health: ${errorMessage(e)}` });
    }
  }

  async loadConversations(): Promise<void> {
    try {
      const r = await this.api.conversations();
      this.set({ conversations: r.conversations });
    } catch (e) {
      this.set({ error: `conversations: ${errorMessage(e)}` });
    }
  }

  // ---- §2 open -----------------------------------------------------------------------

  async open(cid: string): Promise<void> {
    const switching = cid !== this.state.cid;
    const gen = this.state.gen + 1;
    const g = gen;
    this.cancelSettle();
    this.set({
      cid,
      gen,
      messages: [],
      hasMoreBefore: false,
      hasMoreAfter: false,
      pendingAnchor: null,
      flash: null,
      loading: true,
      error: null,
      // loadingOlder/loadingNewer are NOT reset here: an in-flight page of the old
      // generation clears its own flag in `finally` (and its response is dropped by gen).
    });
    if (switching) {
      // A conversation switch bumps days.gen too (docs §3 / §8 rule 3): the per-conversation
      // calendar belonged to the old cid. The *global* calendar and the global hit list are
      // conversation-independent and are left alone.
      this.setDays({ list: [], gen: this.state.days.gen + 1, loading: false });
      const q = this.state.search.query;
      this.setSearch({ ...emptySearch(this.state.search.gen + 1, q) });
      // Re-run the visible query against the new conversation (only the per-conversation
      // scope is cid-dependent; a global hit list stays valid).
      if (this.state.scope === 'conversation' && q.trim()) this.setQuery(q);
    }
    try {
      const resp = await this.api.context(cid, { before: PAGE, after: 0 });
      if (g !== this.state.gen) return; // user already moved on
      this.set({
        messages: resp.messages,
        hasMoreBefore: resp.has_more_before,
        hasMoreAfter: resp.has_more_after,
        loading: false,
      });
      this.setAnchor({ seq: resp.anchor_seq, gen: g, mode: 'bottom' });
    } catch (e) {
      if (g !== this.state.gen) return;
      this.set({ loading: false, error: errorMessage(e) });
    }
  }

  // ---- §2 / §8 jumpTo ------------------------------------------------------------------

  /**
   * Jump to `(conversationId, seq)`. Switching conversation is part of the same operation
   * (docs §8): switch `cid` first, drop the per-conversation calendar (it belonged to the
   * old cid), then one `gen` bump covers switch + jump. The hit list is deliberately NOT
   * cleared — the user usually wants the next hit, which may live in yet another
   * conversation (§8 rule 4).
   */
  async jumpTo(conversationId: string, seq: number, mode: 'center' | 'top'): Promise<void> {
    const cid = conversationId;
    if (cid !== this.state.cid) {
      this.set({
        cid,
        days: { list: [], gen: this.state.days.gen + 1, loading: false },
        // The stream is per conversation: drop the old rows now rather than showing
        // conversation A's messages under conversation B's title while the window loads.
        messages: [],
        hasMoreBefore: false,
        hasMoreAfter: false,
        flash: null,
      });
    }
    const gen = this.state.gen + 1;
    const g = gen;
    this.cancelSettle(); // rule 4: a stale timer from jump A must not fire during jump B
    this.set({ gen, pendingAnchor: null, loading: true, error: null });
    const before = mode === 'top' ? 0 : PAGE / 2;
    const after = mode === 'top' ? PAGE : PAGE / 2;
    try {
      const resp = await this.api.context(cid, { anchor_seq: seq, before, after });
      if (g !== this.state.gen) return;
      this.set({
        messages: resp.messages, // REPLACE, don't merge (§5)
        hasMoreBefore: resp.has_more_before,
        hasMoreAfter: resp.has_more_after,
        loading: false,
      });
      // server may have snapped to a neighbour: land on what it returned
      this.setAnchor({ seq: resp.anchor_seq, gen: g, mode });
      this.flashRow(resp.anchor_seq, g);
    } catch (e) {
      if (g !== this.state.gen) return;
      this.set({ loading: false, error: errorMessage(e) });
    }
  }

  // ---- §2 paging ---------------------------------------------------------------------

  async loadOlder(): Promise<void> {
    const s = this.state;
    if (s.loadingOlder || !s.hasMoreBefore || s.messages.length === 0 || s.cid == null) return;
    // rule 3: paging yields the anchor at *entry*, not when the response arrives
    this.cancelSettle();
    this.set({ loadingOlder: true, pendingAnchor: null });
    const g = s.gen;
    const cid = s.cid;
    const oldest = s.messages[0].seq;
    try {
      const resp = await this.api.context(cid, { anchor_seq: oldest, before: PAGE, after: 0 });
      if (g === this.state.gen) {
        this.set({
          messages: mergeMessages(this.state.messages, resp.messages),
          hasMoreBefore: resp.has_more_before,
        });
        // keepViewport(): FlatList maintainVisibleContentPosition (§6)
      }
    } catch (e) {
      if (g === this.state.gen) this.set({ error: errorMessage(e) });
    } finally {
      this.set({ loadingOlder: false }); // even if g != gen
    }
  }

  async loadNewer(): Promise<void> {
    const s = this.state;
    if (s.loadingNewer || !s.hasMoreAfter || s.messages.length === 0 || s.cid == null) return;
    this.cancelSettle();
    this.set({ loadingNewer: true, pendingAnchor: null });
    const g = s.gen;
    const cid = s.cid;
    const newest = s.messages[s.messages.length - 1].seq;
    try {
      const resp = await this.api.context(cid, { anchor_seq: newest, before: 0, after: PAGE });
      if (g === this.state.gen) {
        this.set({
          messages: mergeMessages(this.state.messages, resp.messages),
          hasMoreAfter: resp.has_more_after,
        });
      }
    } catch (e) {
      if (g === this.state.gen) this.set({ error: errorMessage(e) });
    } finally {
      this.set({ loadingNewer: false });
    }
  }

  // ---- §4 anchor landing -------------------------------------------------------------

  private setAnchor(anchor: PendingAnchor | null): void {
    this.set({ pendingAnchor: anchor });
    if (anchor) {
      // Arm the quiet-period timer immediately so a page that never reports a layout
      // change (nothing to lay out) still terminates instead of pending forever.
      this.armSettle(anchor.gen);
    } else {
      this.cancelSettle();
    }
  }

  /**
   * The view calls this on every content-size / layout change. Idempotent: scroll to the
   * pending anchor and restart the settle timer. Termination is a quiet period, never a
   * callback count (rule 2).
   */
  onLayoutChanged(): void {
    const a = this.state.pendingAnchor;
    if (!a || a.gen !== this.state.gen) return;
    this.scroller?.(a.seq, a.mode);
    this.armSettle(a.gen);
  }

  private armSettle(gen: number): void {
    this.cancelSettle();
    const handle = setTimeout(() => {
      this.settle = null;
      const a = this.state.pendingAnchor;
      if (a && a.gen === this.state.gen && gen === this.state.gen) {
        this.scroller?.(a.seq, a.mode); // final correction
        this.set({ pendingAnchor: null });
      }
    }, QUIET_MS);
    this.settle = { handle, gen };
  }

  private cancelSettle(): void {
    if (this.settle) {
      clearTimeout(this.settle.handle);
      this.settle = null;
    }
  }

  private flashRow(seq: number, gen: number): void {
    if (this.flashTimer) clearTimeout(this.flashTimer);
    const flash = { seq, gen };
    this.set({ flash });
    this.flashTimer = setTimeout(() => {
      this.flashTimer = null;
      if (this.state.flash === flash) this.set({ flash: null });
    }, FLASH_MS);
  }

  // ---- §8 scope ------------------------------------------------------------------------

  /**
   * Switch between the per-conversation and the cross-conversation search/calendar.
   * Resets hits + cursor + generation on **both** slices (docs §8 rule 2): the two cursors
   * have different types, so nothing may survive the switch. The typed query does survive,
   * and is re-issued against the new scope.
   */
  setScope(scope: Scope): void {
    if (scope === this.state.scope) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    const q = activeSearch(this.state).query;
    this.set({
      scope,
      search: emptySearch(this.state.search.gen + 1, q),
      globalSearch: emptyGlobalSearch(this.state.globalSearch.gen + 1, q),
    });
    if (q.trim()) this.setQuery(q); // re-run the visible query in the new scope
  }

  // ---- §2 / §8 search --------------------------------------------------------------------

  /**
   * The *request* is debounced, never the input (pitfalls #13 — the field stays uncontrolled).
   * Both generations move even though only one scope is visible: a response for the idle
   * scope must not paint later either.
   */
  setQuery(q: string): void {
    const sg = this.state.search.gen + 1;
    const gg = this.state.globalSearch.gen + 1;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = null;
    if (q.trim() === '') {
      this.set({ search: emptySearch(sg, q), globalSearch: emptyGlobalSearch(gg, q) });
      return;
    }
    this.set({
      search: { ...this.state.search, query: q, gen: sg, error: null },
      globalSearch: { ...this.state.globalSearch, query: q, gen: gg, error: null },
    });
    const scope = this.state.scope;
    const cid = this.state.cid;
    this.debounce = setTimeout(() => {
      this.debounce = null;
      if (scope === 'all') void this.runSearchAll(q, gg);
      else void this.runSearch(cid, q, sg);
    }, DEBOUNCE_MS);
  }

  private async runSearch(cid: string | null, q: string, sg: number): Promise<void> {
    if (sg !== this.state.search.gen) return;
    if (cid == null) return;
    this.setSearch({ loading: true });
    try {
      const resp = await this.api.search(cid, q, SEARCH_LIMIT);
      // query changed while in flight, or the stream moved to another conversation
      if (sg !== this.state.search.gen || cid !== this.state.cid) return;
      this.setSearch({
        hits: resp.hits,
        hasMore: resp.has_more,
        cursor: resp.next_before_seq,
        loading: false,
      });
    } catch (e) {
      if (sg !== this.state.search.gen) return;
      this.setSearch({ loading: false, error: errorMessage(e) });
    }
  }

  private async runSearchAll(q: string, gg: number): Promise<void> {
    if (gg !== this.state.globalSearch.gen) return;
    this.setGlobalSearch({ loading: true });
    try {
      const resp = await this.api.searchAll(q, SEARCH_LIMIT);
      if (gg !== this.state.globalSearch.gen) return;
      this.setGlobalSearch({
        hits: resp.hits,
        hasMore: resp.has_more,
        cursor: resp.next_cursor, // opaque; passed back verbatim
        loading: false,
      });
    } catch (e) {
      if (gg !== this.state.globalSearch.gen) return;
      this.setGlobalSearch({ loading: false, error: errorMessage(e) });
    }
  }

  async searchLoadMore(): Promise<void> {
    if (this.state.scope === 'all') return this.globalSearchLoadMore();
    const s = this.state.search;
    const cid = this.state.cid;
    if (s.loading || !s.hasMore || cid == null) return;
    const sg = s.gen;
    this.setSearch({ loading: true });
    try {
      const resp = await this.api.search(cid, s.query, SEARCH_LIMIT, s.cursor);
      if (sg !== this.state.search.gen || cid !== this.state.cid) return;
      this.setSearch({
        hits: [...this.state.search.hits, ...resp.hits],
        hasMore: resp.has_more,
        cursor: resp.next_before_seq,
        loading: false,
      });
    } catch (e) {
      if (sg !== this.state.search.gen) return;
      this.setSearch({ loading: false, error: errorMessage(e) });
    }
  }

  private async globalSearchLoadMore(): Promise<void> {
    const s = this.state.globalSearch;
    if (s.loading || !s.hasMore) return;
    const gg = s.gen;
    this.setGlobalSearch({ loading: true });
    try {
      const resp = await this.api.searchAll(s.query, SEARCH_LIMIT, s.cursor);
      if (gg !== this.state.globalSearch.gen) return;
      this.setGlobalSearch({
        hits: [...this.state.globalSearch.hits, ...resp.hits],
        hasMore: resp.has_more,
        cursor: resp.next_cursor,
        loading: false,
      });
    } catch (e) {
      if (gg !== this.state.globalSearch.gen) return;
      this.setGlobalSearch({ loading: false, error: errorMessage(e) });
    }
  }

  // ---- §2 / §8 days ----------------------------------------------------------------------

  async loadDays(): Promise<void> {
    if (this.state.scope === 'all') return this.loadGlobalDays();
    const cid = this.state.cid;
    if (cid == null) return;
    const dg = this.state.days.gen + 1;
    this.setDays({ gen: dg, loading: true });
    try {
      const resp = await this.api.days(cid);
      // §8 rule 3: a slow /conversations/A/days must not paint dots over conversation B
      if (dg !== this.state.days.gen) return;
      this.setDays({ list: resp.days, loading: false });
    } catch (e) {
      if (dg !== this.state.days.gen) return;
      this.setDays({ loading: false });
      this.set({ error: `days: ${errorMessage(e)}` });
    }
  }

  private async loadGlobalDays(): Promise<void> {
    const dg = this.state.globalDays.gen + 1;
    this.setGlobalDays({ gen: dg, loading: true });
    try {
      const resp = await this.api.daysAll();
      if (dg !== this.state.globalDays.gen) return;
      this.setGlobalDays({ list: resp.days, loading: false });
    } catch (e) {
      if (dg !== this.state.globalDays.gen) return;
      this.setGlobalDays({ loading: false });
      this.set({ error: `days: ${errorMessage(e)}` });
    }
  }
}
