# Client algorithm (platform-neutral)

Everything a history page does is one state machine over the three endpoints. This
document is written so you can port it to a stack we don't ship a client for (SwiftUI on
macOS, Flutter, Compose, a TUI…). The three reference clients in `clients/` are this
document, typed out.

## 1. State

```
cid              conversation id
gen              integer, "generation" of the stream (see §3)
messages         list sorted by seq ascending, unique by seq
hasMoreBefore    bool
hasMoreAfter     bool
loadingOlder     bool   (re-entrancy guard)
loadingNewer     bool
pendingAnchor    { seq, gen, mode } | null   -- row to land on once layout settles
                                             -- mode: 'center' (search hit) | 'top' (day) | 'bottom' (open)
search           { query, hits, hasMore, cursor, gen, loading }
days             { list, gen, loading }
tz, dayStartHour from GET /health (for day headers, §7)
```

Constants used by the reference clients: `PAGE = 40`, `DEBOUNCE_MS = 300`,
`QUIET_MS = 160`.

## 2. Operations

### open(cid)
```
gen += 1; g = gen
messages = []; flags = false; pendingAnchor = null
resp = GET context?before=PAGE&after=0            -- anchor omitted = newest
if g != gen: return                               -- user already moved on
messages = resp.messages
hasMoreBefore = resp.has_more_before; hasMoreAfter = resp.has_more_after
pendingAnchor = { seq: resp.anchor_seq, gen: g, mode: 'bottom' }
```

### jumpTo(seq, mode)      -- from a search hit ('center') or a calendar day ('top')
```
gen += 1; g = gen
cancel any settle timer (§4)
if mode == 'top':    before = 0,      after = PAGE
else:                before = PAGE/2, after = PAGE/2
resp = GET context?anchor_seq=seq&before=before&after=after
if g != gen: return
messages = resp.messages                          -- REPLACE, don't merge (§5)
hasMoreBefore/After = resp.has_more_before/after
pendingAnchor = { seq: resp.anchor_seq, gen: g, mode }   -- server may have snapped
flash(resp.anchor_seq)                            -- optional highlight
```

### loadOlder()            -- user scrolled near the top
```
if loadingOlder or not hasMoreBefore: return
loadingOlder = true
pendingAnchor = null                              -- paging yields the anchor (§4)
g = gen
oldest = messages[0].seq
resp = GET context?anchor_seq=oldest&before=PAGE&after=0
if g != gen: return            -- stale (conversation switched / user jumped): return WITHOUT
                               -- touching loadingOlder. The new generation owns its own flags,
                               -- which open()/jumpTo() reset. See §8 rule 5.
incoming = resp.messages minus any seq already present   -- the anchor row comes back; drop it
messages = incoming ++ messages                          -- both sorted, so concat is enough
hasMoreBefore = resp.has_more_before
keepViewport()                                           -- platform-specific, §6
loadingOlder = false
```

### loadNewer()            -- symmetric, `after=PAGE`, `hasMoreAfter`, append.

### search.setQuery(q)
```
search.gen += 1; sg = search.gen
search.query = q
search.hits = []; search.cursor = null; search.hasMore = false   -- reset on EVERY query change,
                               -- or loadMore() pages the new query with the old query's cursor
cancel debounce timer
if q.trim() == "": search.loading = false; return
after DEBOUNCE_MS:
    search.loading = true
    resp = GET search?q=q&limit=20
    if sg != search.gen: return                   -- stale: return without clearing search.loading
    search.hits = resp.hits; search.hasMore = resp.has_more; search.cursor = resp.next_before_seq
    search.loading = false
```

### search.loadMore()
```
if search.loading or not search.hasMore or search.cursor == null: return
sg = search.gen; search.loading = true
resp = GET search?q=search.query&limit=20&before_seq=search.cursor
if sg != search.gen: return                       -- stale: leave search.loading to its owner
append resp.hits (server order, no re-sorting); search.hasMore = resp.has_more
search.cursor = resp.next_before_seq
search.loading = false
```

### days.load()            -- when the calendar opens
```
days.gen += 1; dg = days.gen                      -- also bumped on every conversation switch (§8)
resp = GET /conversations/{cid}/days
if dg == days.gen: days.list = resp.days
```
Tapping a day → `jumpTo(day.first_seq, 'top')`.

## 3. Generations: the one rule that makes everything else safe

Every request captures the generation it was issued under and **checks it on arrival**.
`open`, `jumpTo` and a conversation switch bump `gen`; a query change bumps `search.gen`;
a conversation switch bumps `days.gen` too. Anything that arrives with a stale generation
is dropped on the floor — no merging "just in case".

Why not compare lengths, ids, or "is this still the same anchor": all of those have false
positives (switching conversation often yields a page of exactly PAGE rows again; the same
anchor can be jumped to twice). A counter has none.

## 4. Landing on the anchor: settle by quiet period, not by count

After `open`/`jumpTo` sets `pendingAnchor`, the list has new content but the rows are not
all laid out yet — virtualized lists mount in batches, web reflows for fonts and images,
SwiftUI lazy stacks size on demand. Scrolling to the anchor *once* lands on "wherever the
mounted tail was at that instant" (this exact bug shipped in our production app: search
worked, the jump landed a few rows off).

```
onLayoutChanged():                                -- content size / row layout changed
    if pendingAnchor == null or pendingAnchor.gen != gen: return
    scrollTo(pendingAnchor.seq, pendingAnchor.mode)   -- idempotent; do it every time
    restart settle timer (QUIET_MS)

settle timer fires:
    if pendingAnchor and pendingAnchor.gen == gen:
        scrollTo(pendingAnchor.seq, pendingAnchor.mode)   -- final correction
        pendingAnchor = null
```

Rules that came from bugs, in order of discovery:

1. **Identity is the generation**, never "N callbacks happened" or "list length reached X".
2. **Termination is a quiet period** (no layout change for QUIET_MS), never "one more
   callback" — a small page lays out in one or two callbacks and the "one more" never comes,
   leaving the anchor pending forever (and yanking the user later).
3. **Paging releases the anchor at the entry of `loadOlder`/`loadNewer`**, not when their
   response arrives — an already-scheduled scroll would otherwise fire against the merged
   list and land on the wrong side, sometimes triggering the next page (a scroll loop).
4. **The settle timer belongs to a generation** and `jumpTo` cancels the previous timer —
   otherwise a stale timer from jump A fires during jump B and clears B's anchor.

`scrollTo(seq, mode)` is the only platform-specific call: `'center'` puts the row
mid-viewport, `'top'` at the top, `'bottom'` scrolls to the end.

## 5. Replace on jump, merge on page

`jumpTo` replaces the list instead of merging the new window into the old one. Merging is
tempting ("keep what we have") but it produces a list with a hole in the middle when the two
windows don't touch — the user pages into the hole and the two ends never meet without a
range-set data structure. Replace, and let paging refill. Paging *does* merge, but only at
the ends and only with rows adjacent to what's loaded, so a plain sorted concat + dedupe
by seq is correct.

## 6. Keeping the viewport when prepending

Prepending older rows must not move what the user is looking at. Platform notes:

* **React Native `FlatList`**: either render `inverted` (then "older" is an append and the
  platform keeps position for free) or use `maintainVisibleContentPosition={{minIndexForVisible: 0}}`.
  Row `key` must be the message id/seq, never the index. `scrollToIndex` needs
  `onScrollToIndexFailed` because unmounted rows have no layout yet — retry after the
  list reports the row measured. Do **not** use `getItemLayout` for variable-height rows.
* **Web**: read `scrollHeight` before prepend, after the DOM update set
  `scrollTop += (newScrollHeight - oldScrollHeight)`. Set `overflow-anchor: none` on the
  container so the browser's own anchoring doesn't fight you. Use a `ResizeObserver` on
  the content element as `onLayoutChanged`; `element.scrollIntoView({block})` as `scrollTo`.
* **SwiftUI**: `ScrollViewReader` + `LazyVStack` with stable `id`s; call
  `proxy.scrollTo(id, anchor:)` from `onChange` of the message array *and* from the settle
  timer; on iOS 17+ `scrollPosition(id:)` / `defaultScrollAnchor` help, on older versions
  re-anchor manually to the previously-first visible id after prepending.

## 7. Day headers in the stream

The stream shows a date divider when the local day changes between two consecutive rows.
Derive the day the same way the server does — with `tz` and `dayStartHour` from
`GET /health` — so the divider the user sees and the calendar day they tapped agree:

```
local  = created_at converted to tz          -- convert FIRST
dayKey = date( local - dayStartHour hours of WALL CLOCK )
```

Order matters, and it is the same trap the server has (pitfall #5): subtracting
`dayStartHour * 3600` from the epoch *before* converting is wrong on DST days, because
those days are 23 or 25 hours long. Use the platform's calendar arithmetic
(`date.setHours(h - dayStartHour)` in JS, `Calendar.date(byAdding: .hour, value: -dayStartHour)`
in Swift), not epoch subtraction.

Only the *label* is derived client-side; which days exist and where they start
(`first_seq`) always comes from `GET days`.

## 8. Apps with more than one conversation

Everything above describes one stream. Two product shapes exist and the algorithm covers
both with the same code:

* **one long-running conversation** (a companion, an assistant you keep talking to): the
  conversation id never changes; the global endpoints are unused.
* **one conversation per topic** (ChatGPT-style): "find in history" must look in every
  thread, so search and the calendar go global while the stream stays per conversation —
  `seq` only means something inside one conversation.

### State: four independent boxes, not one with a union type

```
stream   { cid, gen, messages, hasMoreBefore, hasMoreAfter, loadingOlder, loadingNewer, pendingAnchor }
search   { scope: 'conversation' | 'all' }          -- which one the UI is showing
  .conv  { gen, query, hits, hasMore, beforeSeq:int|null,  loading }
  .all   { gen, query, hits, hasMore, cursor:string|null,  loading }
days
  .conv  { gen, cid, list }        -- from GET /conversations/{cid}/days
  .all   { gen, list }             -- from GET /days
```

The two searches and the two calendars are **separate state**, because their cursors are
different types (`before_seq` is an int, the global `cursor` is an opaque string) and their
lifetimes differ. One shared "cursor" field is how a scope switch ends up sending a number
where a token belongs. Switching scope changes only which box is displayed; each box keeps
its own generation, so an in-flight response from the other scope is dropped on arrival.

`stream.gen` still guards the stream. **Switching `cid` bumps `stream.gen`** exactly like a
jump does — that is what stops a page of conversation A from landing in conversation B, and
what makes a pending anchor from A harmless.

### Operations

```
searchAll.setQuery(q)                       -- global; mirror of §2 search.setQuery
    search.all.gen += 1; sg = search.all.gen
    search.all.query = q
    search.all.hits = []; search.all.cursor = null; search.all.hasMore = false   -- reset on every query change
    cancel debounce timer; if q.trim() == "": search.all.loading = false; return
    after DEBOUNCE_MS:
        search.all.loading = true
        resp = GET /search?q=q&limit=20
        if sg != search.all.gen: return                  -- do NOT touch loading: not ours any more
        search.all.hits = resp.hits
        search.all.hasMore = resp.has_more
        search.all.cursor = resp.next_cursor             -- opaque; pass back verbatim
        search.all.loading = false

searchAll.loadMore()
    if search.all.loading or not search.all.hasMore or search.all.cursor == null: return
    sg = search.all.gen; search.all.loading = true
    resp = GET /search?q=search.all.query&limit=20&cursor=search.all.cursor
    if sg != search.all.gen: return                      -- again: leave loading alone
    search.all.hits ++= resp.hits                        -- append in server order, never re-sort
    search.all.hasMore = resp.has_more; search.all.cursor = resp.next_cursor
    search.all.loading = false

daysAll.load()                                           -- GET /days
    days.all.gen += 1; dg = days.all.gen
    resp = GET /days                                     -- [{day, count, conversations:[{conversation_id, count, first_seq}]}]
    if dg == days.all.gen: days.all.list = resp.days

jumpTo(conversationId, seq, mode):
    if conversationId != stream.cid:
        stream.cid = conversationId
        days.conv.gen += 1; days.conv.list = []; days.conv.cid = conversationId
                                        -- ONLY the per-conversation calendar belonged to the old cid;
                                        -- days.all and both hit lists stay as they are
    stream.gen += 1
    ... continue exactly as §2 jumpTo (GET /conversations/{cid}/context?anchor_seq=..) ...
```

Tapping a global hit is `jumpTo(hit.conversation_id, hit.seq, 'center')`; tapping a
conversation inside a global calendar day is `jumpTo(c.conversation_id, c.first_seq, 'top')`.
Neither clears the hit list or the global calendar — the user usually wants to try the next
hit, which may live in yet another conversation.

### Rules

1. **Never compare or mix `seq` across conversations,** and never re-sort a global page.
   The server orders by `(created_at, id)`; a client that re-sorts by `created_at` alone
   loses the tie-break and shuffles same-second rows on every render. Append pages in the
   order they arrive.
2. **The cursor type follows the scope** — see the state layout above. Switching scope
   displays the other box; it never copies a cursor across.
3. **Only the per-conversation calendar is tied to a `cid`.** Bump `days.conv.gen` and drop
   its list on every conversation switch, or a slow `/conversations/A/days` response paints
   A's dots on B's calendar. `days.all` is conversation-independent and survives.
4. **A hit list outlives the stream it launched.** Hits must never be merged into the
   stream's message list, and a jump must use `hit.conversation_id` — the hit's own field —
   never "the conversation that is currently open".
5. **Only the owning request clears `loading`.** Every early return on a stale generation
   returns *without* touching the flag, or a dead request unlocks a live one and you get two
   concurrent pages with the same cursor. The same rule applies to `loadingOlder` /
   `loadingNewer` in §2.

The reference clients show scope as a segmented control ("This chat" / "All chats"), hidden
when the backend has only one conversation.

## 9. What the reference clients verify

Each shipped client is checked against the demo database with the same script:

1. open → lands at the bottom, newest row visible;
2. search `lighthouse 🌊` → hit list shows three-run snippets with the emoji intact,
   tap the second hit → stream jumps, that row is centered and highlighted;
3. scroll up past the archive boundary → older rows keep coming, no duplicate rows,
   viewport does not jump;
4. open calendar → days with messages are marked; tap a day → stream shows that day's
   first message at the top;
5. type a new query while a request is in flight → no stale results flash;
6. switch conversation → old anchor never yanks the new stream;
7. switch search scope to "all chats", search `lighthouse` → hits from several
   conversations; tap one in a different conversation → the stream switches conversation
   and lands on that message; the hit list survives the jump;
8. open the global calendar → a day lists the conversations active that day; tap one →
   that conversation opens on its first message of the day.
