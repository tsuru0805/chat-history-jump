// The history state machine from docs/client-algorithm.md, framework-free.
//
// Section map:
//   §1 State            -> HistoryState below
//   §2 Operations       -> open / jumpTo / loadOlder / loadNewer / setQuery / searchLoadMore / loadDays
//   §3 Generations      -> every response is checked against the generation it was issued under
//   §4 Anchor landing   -> pendingAnchor + onLayoutChanged() + settle timer (QUIET_MS)
//   §5 Replace vs merge -> jumpTo replaces; loadOlder/loadNewer merge at the ends (mergeMessages)
//   §6 Viewport keeping -> platform-specific, lives in the FlatList (maintainVisibleContentPosition)
//   §7 Day headers      -> dayKey.ts (tz first, then a wall-clock hour shift)
//   §8 Many conversations
//        four independent boxes: search.conv / search.all / days.conv / days.all,
//        jumpTo(conversationId, seq, mode), and rule 5: only the owning request clears `loading`.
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

/** Which box the search UI and the calendar are showing (docs §8). */
export type Scope = 'conversation' | 'all';

/** `search.conv` — one conversation; the cursor is a `before_seq` **int**. */
export interface ConvSearchState {
  gen: number;
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
  beforeSeq: number | null;
  loading: boolean;
  error: string | null;
  /**
   * The conversation these hits and this `beforeSeq` came from. The hit list survives a
   * conversation switch (§8 rule 4 — every hit carries its own `conversation_id`), but a
   * `before_seq` from conversation A must never be sent to conversation B (§8 rule 1), so
   * paging is blocked until the query is re-issued for the open conversation.
   */
  cid: string | null;
}

/** `search.all` — every conversation; the cursor is the server's **opaque string**. */
export interface AllSearchState {
  gen: number;
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
  cursor: string | null;
  loading: boolean;
  error: string | null;
}

/**
 * `days.conv` — tied to a cid, dropped on every conversation switch (§8 rule 3).
 * `error` is the box's own (§2 "When a request fails", consequence 3): a failed calendar
 * load must be visible *on the calendar*, never as a stream error and never as "this
 * conversation has no days".
 */
export interface ConvDaysState {
  gen: number;
  cid: string | null;
  list: DayInfo[];
  loading: boolean;
  error: string | null;
}

/** `days.all` — conversation-independent, survives every switch. */
export interface AllDaysState {
  gen: number;
  list: GlobalDayInfo[];
  loading: boolean;
  error: string | null;
}

export interface HistoryState {
  // ---- stream
  cid: string | null;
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
  // ---- search / calendar: four independent boxes, one visible at a time
  scope: Scope;
  search: { conv: ConvSearchState; all: AllSearchState };
  days: { conv: ConvDaysState; all: AllDaysState };
  // ---- from GET /health
  tz: string;
  dayStartHour: number;
  prefilter: string | null;
  conversations: ConversationInfo[];
}

export type ScrollTo = (seq: number, mode: AnchorMode) => void;

export interface StoreDeps {
  api: Api;
}

/** What the search UI renders right now. Hits are shaped identically in both boxes. */
export function activeSearch(s: HistoryState): {
  query: string;
  hits: SearchHit[];
  hasMore: boolean;
  loading: boolean;
  error: string | null;
} {
  return s.scope === 'all' ? s.search.all : s.search.conv;
}

const emptyConvSearch = (gen: number, query = ''): ConvSearchState => ({
  gen,
  query,
  hits: [],
  hasMore: false,
  beforeSeq: null,
  loading: false,
  error: null,
  cid: null,
});

const emptyAllSearch = (gen: number, query = ''): AllSearchState => ({
  gen,
  query,
  hits: [],
  hasMore: false,
  cursor: null,
  loading: false,
  error: null,
});

export function initialState(): HistoryState {
  return {
    cid: null,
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
    scope: 'conversation',
    search: { conv: emptyConvSearch(0), all: emptyAllSearch(0) },
    days: {
      conv: { gen: 0, cid: null, list: [], loading: false, error: null },
      all: { gen: 0, list: [], loading: false, error: null },
    },
    tz: 'UTC',
    dayStartHour: 0,
    prefilter: null,
    conversations: [],
  };
}

/**
 * Merge a page into the loaded list (docs §5): both inputs are sorted by seq, the page is
 * adjacent to one end, and the anchor row comes back with the page. Concat + sort + dedupe
 * by seq is therefore correct and cheap; existing rows win on duplicate seq.
 *
 * This is the *stream*. Search hits are never merged and never re-sorted (§8 rules 1 & 4).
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

  // Timers. `settle` belongs to a generation (docs §4 rule 4). One debounce per search box.
  private settle: { handle: ReturnType<typeof setTimeout>; gen: number } | null = null;
  private debounce: { conv: ReturnType<typeof setTimeout> | null; all: ReturnType<typeof setTimeout> | null } = {
    conv: null,
    all: null,
  };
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

  private setConvSearch(patch: Partial<ConvSearchState>): void {
    this.set({ search: { ...this.state.search, conv: { ...this.state.search.conv, ...patch } } });
  }

  private setAllSearch(patch: Partial<AllSearchState>): void {
    this.set({ search: { ...this.state.search, all: { ...this.state.search.all, ...patch } } });
  }

  private setConvDays(patch: Partial<ConvDaysState>): void {
    this.set({ days: { ...this.state.days, conv: { ...this.state.days.conv, ...patch } } });
  }

  private setAllDays(patch: Partial<AllDaysState>): void {
    this.set({ days: { ...this.state.days, all: { ...this.state.days.all, ...patch } } });
  }

  /** Cancel timers; call when the store is thrown away. */
  dispose(): void {
    this.cancelSettle();
    if (this.debounce.conv) clearTimeout(this.debounce.conv);
    if (this.debounce.all) clearTimeout(this.debounce.all);
    this.debounce = { conv: null, all: null };
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = null;
    this.listeners.clear();
  }

  // ---- bootstrap ---------------------------------------------------------------------

  async loadHealth(): Promise<void> {
    try {
      const h = await this.api.health();
      this.set({
        tz: h.tz || 'UTC',
        dayStartHour: h.day_start_hour ?? 0,
        prefilter: h.prefilter ?? null,
      });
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
      // §8 rule 5: the new generation owns its paging flags. An in-flight page of the old
      // generation returns without touching them.
      loadingOlder: false,
      loadingNewer: false,
    });
    if (switching) {
      this.onConversationSwitched(cid);
      this.resetConvSearch(cid);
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

  /**
   * §8 rule 3: the per-conversation calendar belonged to the old cid. `days.all` and
   * `search.all` are conversation-independent and stay exactly as they are. Called by both
   * `open()` and a cross-conversation `jumpTo()`.
   */
  private onConversationSwitched(cid: string): void {
    this.setConvDays({
      gen: this.state.days.conv.gen + 1,
      cid,
      list: [],
      loading: false,
      error: null,
    });
  }

  /**
   * §2: an **explicit** conversation switch (picked from the chat list) also resets
   * `search.conv` — those hits and that `before_seq` were conversation A's. Only a `jumpTo`
   * that happens to change conversation keeps both hit lists, because there the user is
   * working through results (§8 rule 4).
   *
   * The query text stays (it is what the user typed) and is re-issued against the new cid
   * when the box is non-empty **and** the conversation scope is the one on screen; if they
   * are looking at global results, the box is simply empty until they search again.
   * `search.all` is never touched here.
   */
  private resetConvSearch(cid: string): void {
    const prev = this.state.search.conv;
    const sg = prev.gen + 1;
    if (this.debounce.conv) clearTimeout(this.debounce.conv);
    this.debounce.conv = null;
    this.setConvSearch({
      gen: sg, // any in-flight request for the old cid is stale from here on
      hits: [],
      hasMore: false,
      beforeSeq: null,
      error: null,
      cid, // the box belongs to the new conversation now
      // the new generation owns `loading`; the stale request returns without touching it
      loading: false,
    });
    if (prev.query.trim() !== '' && this.state.scope === 'conversation') {
      void this.runSearchConv(cid, prev.query, sg);
    }
  }

  // ---- §2 / §8 jumpTo ------------------------------------------------------------------

  /**
   * Jump to `(conversationId, seq)`. A conversation switch is part of the same operation:
   * switch cid, drop `days.conv`, then one `gen` bump covers switch + jump. The hit lists
   * and `days.all` are untouched — a hit list outlives the stream it launched (§8 rule 4).
   */
  async jumpTo(conversationId: string, seq: number, mode: 'center' | 'top'): Promise<void> {
    const cid = conversationId;
    const switching = cid !== this.state.cid;
    const gen = this.state.gen + 1;
    const g = gen;
    this.cancelSettle(); // rule 4: a stale timer from jump A must not fire during jump B
    this.set({
      cid,
      gen,
      pendingAnchor: null,
      loading: true,
      error: null,
      // this generation owns the paging flags (§8 rule 5)
      loadingOlder: false,
      loadingNewer: false,
      ...(switching
        ? // the stream is per conversation: don't show A's rows under B's title
          { messages: [], hasMoreBefore: false, hasMoreAfter: false, flash: null }
        : null),
    });
    if (switching) this.onConversationSwitched(cid);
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
      // §8 rule 5: stale -> return WITHOUT touching loadingOlder. It belongs to the live
      // generation now (open()/jumpTo() reset it); clearing it here would unlock a page
      // that is already in flight and fire a second request on the same cursor.
      if (g !== this.state.gen) return;
      this.set({
        messages: mergeMessages(this.state.messages, resp.messages),
        hasMoreBefore: resp.has_more_before,
        loadingOlder: false,
        // keepViewport(): FlatList maintainVisibleContentPosition (§6)
      });
    } catch (e) {
      if (g !== this.state.gen) return;
      this.set({ error: errorMessage(e), loadingOlder: false });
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
      if (g !== this.state.gen) return; // stale: leave loadingNewer to its owner
      this.set({
        messages: mergeMessages(this.state.messages, resp.messages),
        hasMoreAfter: resp.has_more_after,
        loadingNewer: false,
      });
    } catch (e) {
      if (g !== this.state.gen) return;
      this.set({ error: errorMessage(e), loadingNewer: false });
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
   * Switching scope changes **only which box is displayed** (docs §8): no state is copied
   * across, no cursor is reused, no generation is reset. Each box keeps its own query,
   * hits, cursor and generation, so a response from the other scope lands in its own box
   * and is simply not on screen.
   */
  setScope(scope: Scope): void {
    if (scope === this.state.scope) return;
    this.set({ scope });
  }

  // ---- §2 / §8 search --------------------------------------------------------------------

  /** Route to the box the UI is showing. The *request* is debounced, never the input (#13). */
  setQuery(q: string): void {
    if (this.state.scope === 'all') this.setQueryAll(q);
    else this.setQueryConv(q);
  }

  /** §2 search.setQuery — per conversation. */
  private setQueryConv(q: string): void {
    const sg = this.state.search.conv.gen + 1;
    if (this.debounce.conv) clearTimeout(this.debounce.conv);
    this.debounce.conv = null;
    // Reset hits + cursor + hasMore on EVERY query change, or loadMore() pages the new
    // query with the old query's cursor.
    this.setConvSearch({
      gen: sg,
      query: q,
      hits: [],
      hasMore: false,
      beforeSeq: null,
      error: null,
      cid: null,
    });
    if (q.trim() === '') {
      this.setConvSearch({ loading: false });
      return;
    }
    const cid = this.state.cid;
    this.debounce.conv = setTimeout(() => {
      this.debounce.conv = null;
      void this.runSearchConv(cid, q, sg);
    }, DEBOUNCE_MS);
  }

  /** §8 searchAll.setQuery — every conversation. */
  private setQueryAll(q: string): void {
    const sg = this.state.search.all.gen + 1;
    if (this.debounce.all) clearTimeout(this.debounce.all);
    this.debounce.all = null;
    this.setAllSearch({ gen: sg, query: q, hits: [], hasMore: false, cursor: null, error: null });
    if (q.trim() === '') {
      this.setAllSearch({ loading: false });
      return;
    }
    this.debounce.all = setTimeout(() => {
      this.debounce.all = null;
      void this.runSearchAll(q, sg);
    }, DEBOUNCE_MS);
  }

  private async runSearchConv(cid: string | null, q: string, sg: number): Promise<void> {
    if (sg !== this.state.search.conv.gen) return;
    if (cid == null) return;
    this.setConvSearch({ loading: true });
    try {
      const resp = await this.api.search(cid, q, SEARCH_LIMIT);
      // Stale (the query changed): return without clearing `loading` — it belongs to
      // whichever request is live now (§8 rule 5).
      if (sg !== this.state.search.conv.gen) return;
      // The stream jumped to another conversation while this was in flight. The hits are the
      // old conversation's, so they are not shown — but this request is still the owner of
      // `loading` (no generation bumped), and an owner that returns without clearing it
      // strands the flag at `true` forever.
      if (cid !== this.state.cid) {
        this.setConvSearch({ loading: false });
        return;
      }
      this.setConvSearch({
        hits: resp.hits, // server order, never re-sorted
        hasMore: resp.has_more,
        beforeSeq: resp.next_before_seq,
        loading: false,
        cid,
      });
    } catch (e) {
      if (sg !== this.state.search.conv.gen) return;
      this.setConvSearch({ loading: false, error: errorMessage(e) });
    }
  }

  private async runSearchAll(q: string, sg: number): Promise<void> {
    if (sg !== this.state.search.all.gen) return;
    this.setAllSearch({ loading: true });
    try {
      const resp = await this.api.searchAll(q, SEARCH_LIMIT);
      if (sg !== this.state.search.all.gen) return; // stale: leave `loading` alone
      this.setAllSearch({
        hits: resp.hits, // (created_at, id) order from the server; never re-sorted (§8 rule 1)
        hasMore: resp.has_more,
        cursor: resp.next_cursor, // opaque; passed back verbatim
        loading: false,
      });
    } catch (e) {
      if (sg !== this.state.search.all.gen) return;
      this.setAllSearch({ loading: false, error: errorMessage(e) });
    }
  }

  searchLoadMore(): Promise<void> {
    return this.state.scope === 'all' ? this.searchAllLoadMore() : this.searchConvLoadMore();
  }

  private async searchConvLoadMore(): Promise<void> {
    const s = this.state.search.conv;
    const cid = this.state.cid;
    if (s.loading || !s.hasMore || s.beforeSeq == null || cid == null) return;
    if (s.cid !== cid) return; // never page conversation B with conversation A's before_seq
    const sg = s.gen;
    this.setConvSearch({ loading: true });
    try {
      const resp = await this.api.search(cid, s.query, SEARCH_LIMIT, s.beforeSeq);
      if (sg !== this.state.search.conv.gen) return; // stale: not our flag any more
      if (cid !== this.state.cid) {
        this.setConvSearch({ loading: false }); // still ours: drop the page, release the flag
        return;
      }
      this.setConvSearch({
        hits: [...this.state.search.conv.hits, ...resp.hits], // append in server order
        hasMore: resp.has_more,
        beforeSeq: resp.next_before_seq,
        loading: false,
      });
    } catch (e) {
      if (sg !== this.state.search.conv.gen) return;
      this.setConvSearch({ loading: false, error: errorMessage(e) });
    }
  }

  private async searchAllLoadMore(): Promise<void> {
    const s = this.state.search.all;
    if (s.loading || !s.hasMore || s.cursor == null) return;
    const sg = s.gen;
    this.setAllSearch({ loading: true });
    try {
      const resp = await this.api.searchAll(s.query, SEARCH_LIMIT, s.cursor);
      if (sg !== this.state.search.all.gen) return;
      this.setAllSearch({
        hits: [...this.state.search.all.hits, ...resp.hits], // append, never re-sort
        hasMore: resp.has_more,
        cursor: resp.next_cursor,
        loading: false,
      });
    } catch (e) {
      if (sg !== this.state.search.all.gen) return;
      this.setAllSearch({ loading: false, error: errorMessage(e) });
    }
  }

  // ---- §2 / §8 days ----------------------------------------------------------------------

  /** Called when the calendar opens (and when the scope flips under it). */
  loadDays(): Promise<void> {
    return this.state.scope === 'all' ? this.loadDaysAll() : this.loadDaysConv();
  }

  private async loadDaysConv(): Promise<void> {
    const cid = this.state.cid;
    if (cid == null) return;
    const dg = this.state.days.conv.gen + 1;
    this.setConvDays({ gen: dg, cid, loading: true, error: null });
    try {
      const resp = await this.api.days(cid);
      // §8 rule 3: a slow /conversations/A/days must not paint A's dots on B's calendar
      if (dg !== this.state.days.conv.gen) return;
      this.setConvDays({ list: resp.days, loading: false, error: null });
    } catch (e) {
      // §2 "When a request fails": a stale failure is ignored completely — clearing `loading`
      // or writing `error` here would stomp the request that owns the box now. The failure is
      // this box's own: the list already loaded stays, and the stream never sees it (a failed
      // calendar must not read as "this conversation has no days").
      if (dg !== this.state.days.conv.gen) return;
      this.setConvDays({ loading: false, error: `days: ${errorMessage(e)}` });
    }
  }

  private async loadDaysAll(): Promise<void> {
    const dg = this.state.days.all.gen + 1;
    this.setAllDays({ gen: dg, loading: true, error: null });
    try {
      const resp = await this.api.daysAll();
      if (dg !== this.state.days.all.gen) return;
      this.setAllDays({ list: resp.days, loading: false, error: null });
    } catch (e) {
      if (dg !== this.state.days.all.gen) return; // stale failure: not our flag any more
      this.setAllDays({ loading: false, error: `days: ${errorMessage(e)}` });
    }
  }
}
