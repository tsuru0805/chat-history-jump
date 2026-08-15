# API contract

Three read operations — **search**, **days** (calendar), **context** (a window around an
anchor) — exposed per conversation, plus **search** and **days** across all conversations
for apps that keep one thread per topic. All GET, all JSON. There is no auth in the
reference server: put it behind whatever already guards your chat backend.

Base URL in the examples: `http://127.0.0.1:8890`. Every payload below is a real response
from the demo database, served exactly as the README shows it:

```bash
python -m chat_history_jump seed  --db demo.db --tz Asia/Tokyo
python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4 \
    --visible-text examples.strip_markers:visible_text
```

so you can reproduce them verbatim. `server/tests/test_demo_contract.py` pins every value
printed here, so the contract cannot drift away from the seed again.

## Conventions

* `seq` — integer, **monotonic within a conversation**, gaps allowed. It is the only
  cursor and the only anchor *inside* a conversation. Never use `id` (global) or
  `created_at` (not monotonic) for that.
* `created_at` — unix epoch seconds (float, UTC).
* `archived` — boolean, purely informational: the endpoints treat the active window and
  the archive as one continuous stream. Clients may show a subtle divider; they must not
  page differently.
* Only rows with `status = 'completed'` are ever visible. Drafts / superseded revisions
  do not exist to these endpoints.
* All text (`snippet_*`, `text`) comes from **one** server-side function,
  `visible_text(row)`. What that function removes cannot be searched, previewed or shown.
* CORS is **off** unless the operator lists origins (`--cors-origin`). A wildcard on a
  localhost server would let any web page you visit read your history.

## `GET /health`

`{ "ok": true, "tz": "Asia/Tokyo", "day_start_hour": 4, "prefilter": "like" }` — lets a
client label the calendar and derive day headers the same way the server does.

## `GET /conversations`

```json
{ "conversations": [ { "conversation_id": "demo",          "count": 373,
                       "first_at": 1784116800.0, "last_at": 1786794610.0 },
                     { "conversation_id": "trip-planning", "count": 4,
                       "first_at": 1786356000.0, "last_at": 1786356900.0 } ] }
```
Newest-activity first (ties by `conversation_id`). The "chat list" for multi-conversation apps; a
convenience for demo clients otherwise.

---

## Per conversation

### `GET /conversations/{cid}/search?q=&limit=20&before_seq=`

Keyword search over visible text of one conversation, newest first, cursor-paged.

| param | type | notes |
|---|---|---|
| `q` | string | required; empty / whitespace-only / >100 chars → **400** |
| `limit` | int | default 20, clamped to 1..100 |
| `before_seq` | int | optional; only hits with `seq < before_seq` (pass back `next_before_seq`); outside signed 64-bit → **400** |

**Matching rule**: substring; case-insensitive for ASCII letters, exact for everything
else (deliberately identical to SQLite `LIKE`, so the SQL pre-filter and the precise filter
can never disagree). `%`, `_`, `\`, quotes and newlines in `q` are literal.

**Completeness**: with the default `prefilter: "like"` a SQL `LIKE` over the raw JSON
narrows candidates before the precise match. That is complete only if **every string that
can match in the visible text also appears contiguously in `content_json`**. Two ways to
break it, both easy to hit:

* the query spans two content blocks — the default extractor joins blocks with `\n`, so
  `"foo\nbar"` split across blocks never pre-filters;
* the hook *removes* text and thereby joins what was apart — `"foo[hidden]bar"` becoming
  `"foobar"` creates a match that is nowhere in the raw JSON. (Removal is not automatically
  safe; only removal that cannot join two kept fragments is.)

Whenever your hook removes or rewrites anything, or completeness matters more than speed,
run with `prefilter: "none"` (CLI `--prefilter none`): identical contract, full scan
newest-first, O(rows) per page. `GET /health` reports which mode is active.

```json
{
  "hits": [
    { "conversation_id": "demo", "seq": 351, "id": 342, "role": "user",
      "created_at": 1786555080.0, "archived": false,
      "snippet_before": "y planning: let's meet at the ",
      "snippet_match":  "lighthouse 🌊",
      "snippet_after":  " at six" },
    { "conversation_id": "demo", "seq": 310, "id": 302, "role": "user",
      "created_at": 1786308840.0, "archived": true,
      "snippet_before": "y planning: let's meet at the ",
      "snippet_match":  "lighthouse 🌊",
      "snippet_after":  " at six" }
  ],
  "has_more": true,
  "next_before_seq": 310
}
```

* `snippet_before` / `snippet_match` / `snippet_after` — the visible text split **at the
  match**: up to 30 characters before, the matched substring exactly as it appears in the
  message (original casing), up to 30 characters after. Render them as three runs and style
  the middle one. **There are no offsets in the payload and clients must not compute any** —
  Python, JavaScript and Swift count string positions differently
  ([pitfalls #3](pitfalls.md)). "30 characters" = Unicode code points; a grapheme cluster
  (flag, ZWJ emoji) can be cut at the outer edges — render defensively. Newlines inside
  snippets are preserved; collapse them for a one-line preview.
* `has_more` — true iff there is at least one more *true* hit older than this page,
  computed by finding the (limit+1)-th real hit, not by counting SQL rows.
* `next_before_seq` — `seq` of the last hit on this page when `has_more`, else `null`.
  Paging is duplicate-free and gap-free even when the pre-filter is full of false positives.

### `GET /conversations/{cid}/days`

Data for one conversation's calendar: one entry per local day that has a message.

```json
{ "days": [ { "day": "2026-07-15", "count": 8,  "first_seq": 1 },
            { "day": "2026-07-16", "count": 10, "first_seq": 9 } ] }
```

* `day` — `YYYY-MM-DD` in the server's zone (`--tz`) with the configured day start
  (`--day-start-hour`, default 0). With `--day-start-hour 4`, a message at 01:30 belongs
  to the previous day ([pitfalls #5](pitfalls.md)). The server converts to the zone
  **first**, then moves the wall clock back by `day_start_hour` (correct across DST).
  Clients only render the string; they do not re-derive days from `created_at`.
* `first_seq` — the smallest `seq` of that day (by seq, not by time —
  [pitfalls #6](pitfalls.md)). Tapping a day = `context?anchor_seq=<first_seq>&before=0`.
* Sorted ascending. Days without messages are absent.

### `GET /conversations/{cid}/context?anchor_seq=&before=30&after=30`

A window of messages around an anchor. This is the **only** endpoint the history stream
needs: opening the page, jumping to a search hit, jumping to a day, paging up, paging down
— all of it is `context` with different arguments.

| param | type | notes |
|---|---|---|
| `anchor_seq` | int | optional; omitted → newest message; outside signed 64-bit → **400** |
| `before` | int | rows older than the anchor; default 30, clamped 0..200 |
| `after` | int | rows newer than the anchor; default 30, clamped 0..200 |

Anchor resolution:

* omitted → newest completed message;
* exists and completed → itself;
* missing / deleted / not completed → the **nearest** completed seq by distance, ties go
  to the **older** one; the response tells you (`anchor_seq` ≠ `requested_anchor_seq`);
* conversation empty or unknown → **404**.

```json
{
  "anchor_seq": 384, "requested_anchor_seq": null,
  "messages": [
    { "id": 372, "seq": 382, "role": "assistant", "created_at": 1786740780.0,
      "archived": false, "text": "The lighthouse light turns every twelve seconds, ..." },
    { "id": 374, "seq": 384, "role": "assistant", "created_at": 1786794610.0,
      "archived": false, "text": "final: a horse walks in" }
  ],
  "has_more_before": true,
  "has_more_after": false
}
```

* `messages` — ascending by `seq`: up to `before` rows + anchor + up to `after` rows.
  Continuous across the archive boundary.
* `has_more_before` / `has_more_after` — whether another page exists on that side.
  Page up = `context?anchor_seq=<oldest loaded seq>&before=N&after=0` and drop the anchor
  row (you already have it); page down symmetric with `before=0`.
* `text` — from `visible_text`; may be empty (e.g. a tool-only message). Render empty rows
  as you see fit; do not skip them (they hold a `seq` you may page from).

---

## Across conversations

For apps with one conversation per topic (ChatGPT-style), "find in history" has to look
in every thread. `context` stays per conversation (`seq` only means something inside one),
so a cross-conversation hit or day is simply a `(conversation_id, seq)` pair to jump to.

### `GET /search?q=&limit=20&cursor=`

Same matching rule, snippets and `has_more` semantics as the per-conversation search, over
**all** conversations, newest first by `(created_at, id)`.

| param | type | notes |
|---|---|---|
| `q` | string | as above |
| `limit` | int | as above |
| `cursor` | string | optional, **opaque** — pass back `next_cursor` verbatim; malformed → **400** |

```json
{
  "hits": [
    { "conversation_id": "demo", "seq": 381, "id": 371, "role": "assistant",
      "created_at": 1786740300.0, "archived": false,
      "snippet_before": "The ", "snippet_match": "bakery", "snippet_after": " is called Two Ovens. You like" },
    { "conversation_id": "demo", "seq": 380, "id": 370, "role": "user",
      "created_at": 1786739940.0, "archived": false,
      "snippet_before": "p forgetting the name of that ", "snippet_match": "bakery", "snippet_after": " near the station" }
  ],
  "has_more": true,
  "next_cursor": "1786739940.0:370"
}
```

Tapping a hit = open `conversation_id` at `context?anchor_seq=<seq>` (the client's
`jumpTo(conversation_id, seq, 'center')`). `seq` in a global hit is that conversation's
seq — never compare seqs across conversations. The cursor's format may change; treat it
as a token.

**Paging is not a snapshot.** Cursors are keysets, not transactions: a message written
while the user pages is simply newer than the cursor, so it appears on no later page (and
a row inserted *behind* the cursor does show up). For a history browser that is the right
trade — pages never shift under the reader — but do not use these endpoints to build an
exactly-once export.

### `GET /days`

Calendar across all conversations: per local day, the total and which conversations were
active that day, each with its own `first_seq`.

```json
{ "days": [
  { "day": "2026-08-10", "count": 26, "conversations": [
      { "conversation_id": "demo",          "count": 22, "first_seq": 306 },
      { "conversation_id": "trip-planning", "count": 4,  "first_seq": 1 } ] } ] }
```

Tapping a day in the cross-conversation calendar shows that day's conversation list;
tapping one = `jumpTo(conversation_id, first_seq, 'top')`. Conversations within a day are
sorted by `conversation_id`; sort them by title/recency in the UI if you have that data.

---

## Errors

| code | when |
|---|---|
| 400 | `search` with empty / too-long `q`; `before_seq` / `anchor_seq` outside signed 64-bit; malformed global `cursor` |
| 404 | `context` on an empty / unknown conversation |
| 422 | non-integer `limit` / `before` / `after` / `before_seq` / `anchor_seq` (FastAPI validation) |
