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
