# Pitfalls (the reason this repo exists)

Each of these cost us at least one round of "it works" → "it doesn't, actually" on a
production chat log. Numbers are referenced from code comments and the other docs.

## Server side

### 1. The column holds JSON — search the *encoded* form
If messages are stored as JSON (content blocks, or even just `json.dumps(text)`), a query
containing `"`, `\`, a newline or a tab is stored as `\"`, `\\`, `\n`, `\t`. A SQL
`LIKE '%she said "hi"%'` finds nothing, silently. Encode the query the way the writer
encoded the row (`json.dumps(q, ensure_ascii=False)[1:-1]`) **before** LIKE-escaping —
the order matters because JSON produces backslashes that LIKE must then escape again.
If your writer used `ensure_ascii=True`, non-ASCII text is stored as `\uXXXX`; encode
the query the same way or your Japanese/emoji queries never pre-filter.

### 2. The SQL pre-filter matches things the reader cannot see
`content_json LIKE '%text%'` matches every block's `"type": "text"` key. Tool payloads,
hidden markers, private annotations all match too. LIKE is a **coarse** filter only;
the real match runs over `visible_text(row)`, and a row that only matches in hidden
content is not a hit. Snippets are cut from that same visible text, so a hidden marker can
never appear in a preview either. One text path, or you will leak.

### 3. Do not ship match offsets
Python counts code points, JavaScript counts UTF-16 code units, Swift counts grapheme
clusters. One emoji before the match and every client highlights the wrong slice — we
shipped `match_start` / `match_len` and watched the highlight drift by two characters
per 🎉. Ship the string in three parts (`before` / `match` / `after`) and let the client
render three runs. Zero client-side arithmetic.

### 4. `has_more` must count true hits, not SQL rows
When the pre-filter batch is full of false positives (300 tool rows mention the keyword,
0 visible), a naive page returns `hits: [], has_more: false` — the reader is told there is
nothing older, while the real hits are just below. Keep scanning older batches until you
have `limit + 1` **real** hits or the conversation is exhausted. The cursor for the next
page is the seq of the last real hit; discarded rows between pages are re-scanned and
discarded again, which is fine.

### 5. Whose "day" is it?
People chat past midnight. A calendar that splits a 01:30 message from the 23:50 message
before it is wrong for them. Make the day boundary configurable (`day_start_hour`, e.g. 4)
and in the right zone (`tz`), do the arithmetic on the server, and have the client only
render the strings the server produced. If the client re-derives days from `created_at`
with its own idea of "day", the calendar and the stream disagree.

And do it in the right **order**: convert the timestamp to the zone *first*, then move the
wall clock back by `day_start_hour`. Subtracting `day_start_hour * 3600` from the epoch
before converting looks equivalent and is wrong on DST days — with a 04:00 boundary,
New York's 2026-03-08 04:00 lands on March 7, because that day is only 23 hours long.

### 6. "First message of the day" is by `seq`, not by time
Two rows in the same second, or a clock adjustment, and `ORDER BY created_at` puts the
reply before the question. `seq` is the conversation order the reader expects; use
`MIN(seq)` for `first_seq`, and use `seq` (never `created_at`) as the paging cursor.

### 7. Archive boundaries are a storage detail
We mark old rows `archived_at` (and the live window only serves un-archived rows). The
history stream must ignore that flag: a search hit two days before the boundary needs the
rows on both sides, in one continuous list. Return `archived` as information; never
paginate differently because of it.

### 8. Drafts and superseded revisions do not exist
If your log keeps rejected drafts / regenerated answers as extra rows, filter them
(`status = 'completed'`) in **all three** endpoints, and make anchor resolution snap past
them — an anchor pointing at a superseded row must resolve to a completed neighbour,
not 404, not the draft.

## Client side

### 9. Landing on the anchor: settle by quiet period, not by count
See [client-algorithm.md §4](client-algorithm.md#4-landing-on-the-anchor-settle-by-quiet-period-not-by-count).
Short version: scroll to the anchor on every layout change until there has been no layout
change for ~160 ms; identify "which jump is this" by a generation counter; release the
anchor the moment the user pages; cancel the previous timer on every new jump. It took us
four review rounds to stop trying to be clever with callback counts.

### 10. Generations on everything in flight
Conversation switch, jump, query change — each bumps a counter, and every response is
checked against the counter it was issued under. Comparing lengths ("is it still PAGE
rows?") or contents is how stale pages get merged into new streams.

### 11. Paging needs a re-entrancy guard *and* must yield the anchor
A fast scroll fires `onEndReached` several times before the first page lands. Guard with a
loading flag. And release `pendingAnchor` at the *entry* of the page loader, not when its
response arrives — a scheduled anchor scroll firing against the merged list lands on the
wrong side and can trigger the next page: a scroll loop.

### 12. Replace on jump, merge on page
Merging a jumped-to window into the existing list creates a hole in the middle that
paging can never close without a range set. Replace the list on jump; only page loads
merge, and only at the ends.

### 13. Keep the search box uncontrolled for CJK input
A controlled `<input>` / `TextInput` whose value is written back from state on every
change breaks IME composition (Japanese, Chinese, Korean): the composition window closes
after each keystroke. Keep the field uncontrolled (or `defaultValue` + read on change) and
debounce the *request*, not the input.

### 14. Row keys are message ids, never indexes
Prepending shifts every index; index keys re-mount the whole list, lose scroll position
and replay animations. Key by `seq` (unique within a conversation) or `id`.

## More than one conversation

### 15. `seq` is meaningless across conversations
Conversation A's seq 500 and conversation B's seq 500 are unrelated rows. A global hit
list must be ordered by time on the server and paged with an opaque cursor; a global hit
is a `(conversation_id, seq)` **pair** to jump to, never a bare seq. Sorting a mixed list
by seq, or feeding one conversation's seq to another's `context`, silently shows the wrong
messages — no error anywhere.

### 16. The cursor type follows the scope
Per-conversation search pages with `before_seq` (int); global search pages with an opaque
`cursor` (string). Keep the two searches in separate state. Sharing one "cursor" field
means a scope switch sends a number where a token is expected, and the second page is
nonsense (or an unexplained 400). Switching scope resets hits + cursor + generation.

### 17. A per-conversation calendar belongs to a conversation id
Switch conversation while `GET /conversations/A/days` is still in flight and A's day dots
paint over B's calendar. The day list needs its own generation, bumped on every
conversation switch, and it must be cleared at switch time — not just overwritten when the
new response arrives.

### 18. The hit list outlives the stream it launched
After jumping to a hit the user usually tries the next one, so the results stay on screen —
possibly listing several conversations. Two consequences: hits must never be merged into
the stream's message list, and a jump must use **`hit.conversation_id`** — the hit's own
field — never "whatever conversation is open right now". (Capturing the hit object itself
in a row callback is fine; its `conversation_id` is immutable. What is not fine is reading
the ambient `cid` at tap time.)

## Caught in review, before they cost us anything

Every pitfall above is something we shipped and then had to un-ship. These last two were
found by reviewers reading this repo before it was published — same category of mistake,
cheaper lesson.

### 19. A history API with no auth must not ship wildcard CORS
"It only listens on localhost" is not a defence: any web page the user visits can then
read their entire chat log out of the browser. CORS **off** by default; the operator lists
origins explicitly (`--cors-origin http://localhost:5173`).

### 20. Cursors and anchors are attacker-controlled integers
SQLite takes signed 64-bit. `before_seq=10**30` raises inside the driver and surfaces as a
500; a global cursor with `id <= 0` silently skips every row sharing that timestamp.
Bound-check both and return 400 — an opaque cursor is still input.

## Found while writing the reference clients

### 21. A programmatic scroll can look exactly like a user scroll
On iOS, `scrollToEnd` / `scrollToIndex` emit `onMomentumScrollBegin` / `onMomentumScrollEnd`
just like a flick does. Gate paging on momentum and the very first landing scroll of
`open()` reports "you are at the top", which calls `loadOlder()`, which releases the pending
anchor (rule #11), which prepends 40 rows — **the app opens in the middle of the archive**
instead of at the newest message. It looks like a landing bug and is actually a paging bug.

Gate paging on **user-initiated** scrolling only, and model it as one explicit boolean you
set on gesture start and clear on gesture end (both the with-momentum and the
without-momentum ending) and before every programmatic scroll — see
[client-algorithm.md §4 "The scroll-provenance gate"](client-algorithm.md#the-scroll-provenance-gate-all-three-of-our-clients-got-this-wrong-differently).

Guessing from event *types* is not enough, and each of our three clients proved it in a
different way: one paged from the settle step (a landing at the top is "near the top"), one
set the flag on drag-start but never cleared it when a drag ended without momentum, and one
paged from a lazily-created row's `onAppear` (#22). Same bug, three costumes.

### 22. Lazy-list callbacks fire on *creation*, not on "the user got here"
Two shapes of the same mistake, both of which run the list away to the beginning of the
history in about two swipes:

* **paging driven by a row's `onAppear`** (SwiftUI `LazyVStack`, and any virtualised list
  with a similar hook): the rows you just prepended are created immediately, so each page
  triggers the next one;
* **the `if loading` guard placed around the view that carries the sentinel** instead of
  inside the action: switching branches changes the view's identity, so the sentinel is
  re-created, `onAppear` fires again, and the guard you added is what causes the loop.

Guard inside the action. Trigger paging from a scroll-position threshold or a sentinel that
survives the update, not from the birth of a row.

### 23. A surviving hit list points into the conversation it was found in
After a cross-conversation jump the per-conversation hit list is still on screen (#18), but
its paging cursor (`before_seq`) belongs to the conversation it was searched in. "Load more"
would then page one conversation's cursor against another's messages — pitfall #15 through
the back door. Tag the hit list with the `cid` it was fetched for and refuse to page it while
that tag differs from the open conversation (re-run the query instead).
