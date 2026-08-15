// Wire types — mirror docs/api.md exactly. Field names are the server's; no renaming.

export interface Message {
  id: number;
  seq: number;
  role: string;
  created_at: number; // unix epoch seconds (float, UTC)
  archived: boolean;
  text: string; // visible_text(row); may be empty
}

export interface ContextResponse {
  anchor_seq: number;
  requested_anchor_seq: number | null;
  messages: Message[]; // ascending by seq
  has_more_before: boolean;
  has_more_after: boolean;
}

export interface SearchHit {
  /** Present on per-conversation hits too; the only safe way to know where a hit lives. */
  conversation_id: string;
  seq: number;
  id: number;
  role: string;
  created_at: number;
  archived: boolean;
  snippet_before: string;
  snippet_match: string;
  snippet_after: string;
}

export interface SearchResponse {
  hits: SearchHit[];
  has_more: boolean;
  next_before_seq: number | null;
}

/** GET /search — same hits, but the cursor is an opaque string (docs/api.md "Across conversations"). */
export interface GlobalSearchResponse {
  hits: SearchHit[];
  has_more: boolean;
  next_cursor: string | null;
}

export interface DayInfo {
  day: string; // YYYY-MM-DD in the server's zone / day start
  count: number;
  first_seq: number;
}

export interface DaysResponse {
  days: DayInfo[];
}

export interface DayConversation {
  conversation_id: string;
  count: number;
  first_seq: number; // that conversation's first seq on that day
}

/** GET /days — a day plus which conversations were active in it. */
export interface GlobalDayInfo {
  day: string;
  count: number;
  conversations: DayConversation[];
}

export interface GlobalDaysResponse {
  days: GlobalDayInfo[];
}

export interface ConversationInfo {
  conversation_id: string;
  count: number;
  first_at: number;
  last_at: number;
}

export interface ConversationsResponse {
  conversations: ConversationInfo[];
}

export interface HealthResponse {
  ok: boolean;
  tz: string;
  day_start_hour: number;
  /** "like" | "none" — which pre-filter the server runs; informational for the client. */
  prefilter?: string;
}

/** The subset of the server the store talks to. Injected so tests can fake it. */
export interface Api {
  context(
    cid: string,
    params: { anchor_seq?: number; before: number; after: number },
  ): Promise<ContextResponse>;
  search(cid: string, q: string, limit: number, beforeSeq?: number | null): Promise<SearchResponse>;
  days(cid: string): Promise<DaysResponse>;
  /** Cross-conversation search; `cursor` is opaque and must be passed back verbatim. */
  searchAll(q: string, limit: number, cursor?: string | null): Promise<GlobalSearchResponse>;
  /** Cross-conversation calendar. */
  daysAll(): Promise<GlobalDaysResponse>;
  conversations(): Promise<ConversationsResponse>;
  health(): Promise<HealthResponse>;
}
