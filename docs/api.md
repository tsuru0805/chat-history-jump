# API contract

Three read endpoints (plus two conveniences). All GET, all JSON, all scoped to one
conversation. There is no auth in the reference server — put it behind whatever already
guards your chat backend.

Base URL in the examples: `http://127.0.0.1:8890`.

## Conventions

* `seq` — integer, **monotonic within a conversation**, gaps allowed. It is the only
  cursor and the only anchor. Never use `id` (global) or `created_at` (not monotonic).
* `created_at` — unix epoch seconds (float, UTC).
* `archived` — boolean. Purely informational: the endpoints treat the active window and
  the archive as one continuous stream. Clients may show a subtle divider; they must not
  page differently.
* Only rows with `status = 'completed'` are ever visible. Drafts / superseded revisions
  do not exist to these endpoints.
* All text (`snippet_*`, `text`) comes from **one** server-side function,
  `visible_text(row)`. What that function removes cannot be searched, previewed or shown.

## `GET /conversations`

```json
{ "conversations": [ { "conversation_id": "demo", "count": 656,
                       "first_at": 1784131200.0, "last_at": 1786809010.0 } ] }
```
Newest-activity first. Convenience for demo clients; real apps already know their ids.

## `GET /conversations/{cid}/search?q=&limit=20&before_seq=`

Keyword search over visible text, newest first, cursor-paged.

| param | type | notes |
|---|---|---|
| `q` | string | required; empty / whitespace-only / >100 chars → **400** |
| `limit` | int | default 20, clamped to 1..100 |
| `before_seq` | int | optional; only hits with `seq < before_seq` (pass back `next_before_seq`) |

Matching rule: substring; case-insensitive for ASCII letters, exact for everything
else (deliberately identical to SQLite `LIKE` so the SQL pre-filter and the precise
filter can never disagree). `%`, `_`, `\`, quotes and newlines in `q` are literal.

```json
{
  "hits": [
    { "seq": 643, "id": 626, "role": "user", "created_at": 1786757400.0, "archived": false,
      "snippet_before": "y planning: let's meet at the ",
      "snippet_match":  "lighthouse 🌊",
      "snippet_after":  " at six" }
  ],
  "has_more": true,
  "next_before_seq": 602
}
```

* `snippet_before` / `snippet_match` / `snippet_after` — the visible text split **at the
  match**: up to 30 characters before, the matched substring exactly as it appears in the
  message (original casing), up to 30 characters after. Render them as three runs and
  style the middle one. **There are no offsets in the payload and clients must not
  compute any** — Python, JavaScript and Swift count string positions differently
  ([pitfalls #3](pitfalls.md)). Newlines inside snippets are preserved; collapse them
  for a one-line preview if you like.
* `has_more` — true iff there is at least one more *true* hit older than this page.
  Computed by finding the (limit+1)-th real hit, not by counting SQL rows.
* `next_before_seq` — `seq` of the last hit on this page when `has_more`, else `null`.
  Feed it back as `before_seq`. Paging is duplicate-free and gap-free even when the
  pre-filter is full of false positives.

## `GET /conversations/{cid}/days`

Data for the calendar: one entry per local day that has at least one message.

```json
{ "days": [ { "day": "2026-07-15", "count": 8,  "first_seq": 1 },
            { "day": "2026-07-16", "count": 10, "first_seq": 9 } ] }
```

* `day` — `YYYY-MM-DD` in the server's configured zone (`--tz`) with the configured day
  start (`--day-start-hour`, default 0). With `--day-start-hour 4`, a message at 01:30
  belongs to the previous day — the "we talked until 2 am" case ([pitfalls #5](pitfalls.md)).
  Clients only render the string; they do not re-derive days from `created_at`.
* `first_seq` — the smallest `seq` of that day (by seq, not by time —
  [pitfalls #6](pitfalls.md)). Tapping a day = `context?anchor_seq=<first_seq>&before=0`.
* Sorted ascending. Days without messages are absent, not zero-count.

## `GET /conversations/{cid}/context?anchor_seq=&before=30&after=30`

A window of messages around an anchor. This is the **only** endpoint the history stream
needs: opening the page, jumping to a search hit, jumping to a day, paging up, paging
down — all of it is `context` with different arguments.

| param | type | notes |
|---|---|---|
| `anchor_seq` | int | optional; omitted → newest message |
| `before` | int | rows older than the anchor to include; default 30, clamped 0..200 |
| `after` | int | rows newer than the anchor; default 30, clamped 0..200 |

Anchor resolution:

* omitted → newest completed message;
* exists and completed → itself;
* missing / deleted / not completed → the **nearest** completed seq by distance, ties go
  to the **older** one; the response tells you (`anchor_seq` ≠ `requested_anchor_seq`);
* conversation empty → **404**.

```json
{
  "anchor_seq": 675, "requested_anchor_seq": null,
  "messages": [
    { "id": 655, "seq": 673, "role": "assistant", "created_at": 1786798680.0,
      "archived": false, "text": "Small and good: the plants ..." },
    { "id": 657, "seq": 675, "role": "assistant", "created_at": 1786809010.0,
      "archived": false, "text": "final: a horse walks in" }
  ],
  "has_more_before": true,
  "has_more_after": false
}
```

* `messages` — ascending by `seq`, `before` rows + anchor + `after` rows (fewer at the
  ends). Continuous across the archive boundary.
* `has_more_before` / `has_more_after` — whether another page exists on that side.
  Page up = `context?anchor_seq=<oldest loaded seq>&before=N&after=0`
  and drop the anchor row (you already have it); page down symmetric with `before=0`.
* `text` — from `visible_text`; may be empty (e.g. a tool-only message). Render empty
  rows as you see fit; do not skip them (they hold a `seq` you may page from).

## Errors

| code | when |
|---|---|
| 400 | `search` with empty / too-long `q` |
| 404 | `context` on an empty / unknown conversation |
| 422 | non-integer `limit` / `before` / `after` / `anchor_seq` (FastAPI validation) |

## `GET /health`

`{ "ok": true, "tz": "Asia/Tokyo", "day_start_hour": 4 }` — lets a client label the
calendar correctly.
