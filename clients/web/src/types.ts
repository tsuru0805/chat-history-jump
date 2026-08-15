// Wire types — mirror docs/api.md exactly. Nothing here is derived client-side.

export interface Conversation {
  conversation_id: string
  count: number
  first_at: number
  last_at: number
}

export interface Message {
  id: number
  seq: number
  role: string
  created_at: number // unix epoch seconds, UTC
  archived: boolean
  text: string // visible_text; may be empty, never skipped
}

export interface ContextResponse {
  anchor_seq: number
  requested_anchor_seq: number | null
  messages: Message[] // ascending by seq
  has_more_before: boolean
  has_more_after: boolean
}

export interface SearchHit {
  /** Which conversation this hit lives in. Present in both search endpoints; a hit is
   *  a (conversation_id, seq) pair — seq alone means nothing across conversations. */
  conversation_id: string
  seq: number
  id: number
  role: string
  created_at: number
  archived: boolean
  snippet_before: string
  snippet_match: string
  snippet_after: string
}

/** GET /conversations/{cid}/search — cursor is an int seq. */
export interface SearchResponse {
  hits: SearchHit[]
  has_more: boolean
  next_before_seq: number | null
}

/** GET /search (all conversations) — cursor is an opaque string, pass back verbatim. */
export interface GlobalSearchResponse {
  hits: SearchHit[]
  has_more: boolean
  next_cursor: string | null
}

export interface Day {
  day: string // YYYY-MM-DD in the server's zone; render as-is
  count: number
  first_seq: number
}

/** One conversation's slice of a global calendar day. */
export interface DayConversation {
  conversation_id: string
  count: number
  first_seq: number
}

/** GET /days (all conversations). */
export interface GlobalDay {
  day: string
  count: number
  conversations: DayConversation[]
}

export interface Health {
  ok: boolean
  tz: string
  day_start_hour: number
  /** 'like' | 'none' — which pre-filter the server runs (informational for clients). */
  prefilter: string
}

/** The subset of the server the store talks to. Injected so tests can fake it. */
export interface Api {
  health(): Promise<Health>
  conversations(): Promise<Conversation[]>
  context(
    cid: string,
    params: { anchor_seq?: number; before: number; after: number },
  ): Promise<ContextResponse>
  search(
    cid: string,
    params: { q: string; limit: number; before_seq?: number },
  ): Promise<SearchResponse>
  searchAll(params: { q: string; limit: number; cursor?: string }): Promise<GlobalSearchResponse>
  days(cid: string): Promise<Day[]>
  daysAll(): Promise<GlobalDay[]>
}
