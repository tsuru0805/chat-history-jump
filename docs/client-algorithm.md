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
if g == gen:
    incoming = resp.messages minus any seq already present   -- the anchor row comes back; drop it
    messages = incoming ++ messages                          -- both sorted, so concat is enough
    hasMoreBefore = resp.has_more_before
    keepViewport()                                           -- platform-specific, §6
loadingOlder = false                              -- even if g != gen
```

### loadNewer()            -- symmetric, `after=PAGE`, `hasMoreAfter`, append.

### search.setQuery(q)
```
search.gen += 1; sg = search.gen
cancel debounce timer
if q.trim() == "": search.hits = []; search.hasMore = false; return
after DEBOUNCE_MS:
    search.loading = true
    resp = GET search?q=q&limit=20
    if sg != search.gen: return                   -- query changed while in flight
    search.hits = resp.hits; search.hasMore = resp.has_more; search.cursor = resp.next_before_seq
    search.loading = false
```

### search.loadMore()
```
if search.loading or not search.hasMore: return
sg = search.gen; search.loading = true
resp = GET search?q=..&limit=20&before_seq=search.cursor
if sg == search.gen: append hits; update hasMore/cursor
search.loading = false
```

### days.load()            -- when the calendar opens
```
days.gen += 1; dg = days.gen
resp = GET days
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
dayKey(created_at) = date( (created_at - dayStartHour*3600) in tz )
```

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

### State

```
cid                 currently open conversation (null before the first jump, if you open on search)
scope               'conversation' | 'all'     -- which search/calendar the UI is showing
search.cursor       string|null when scope='all'  (opaque; from next_cursor)
                    int|null    when scope='conversation' (before_seq)
```

`gen` still guards the stream. **Switching `cid` bumps `gen`** exactly like a jump does —
that is what stops a page of conversation A from landing in conversation B's stream, and
what makes a pending anchor from A harmless.

### Operations that change

```
searchAll(q)        GET /search?q=&limit=&cursor=      -- hits carry conversation_id
daysAll()           GET /days                          -- day -> [{conversation_id, count, first_seq}]

jumpTo(conversationId, seq, mode):
    if conversationId != cid:
        cid = conversationId          -- switch first
        days.gen += 1; days.list = [] -- the per-conversation calendar belonged to the old cid
    gen += 1; g = gen                 -- one bump covers switch + jump
    ... exactly as §2 jumpTo from here (GET context?anchor_seq=..) ...
```

Tapping a global hit is `jumpTo(hit.conversation_id, hit.seq, 'center')`; tapping a
conversation inside a global calendar day is `jumpTo(c.conversation_id, c.first_seq, 'top')`.
The search results and the calendar are **not** cleared by the jump — the user usually
wants to try the next hit, which may live in yet another conversation.

### Rules

1. **Never compare `seq` across conversations.** Sort global results by `created_at`
   (the server already does) and page them with the opaque `cursor`, never with a seq.
2. **The cursor type follows the scope.** Keep the two searches in separate state, or a
   scope switch will send `before_seq=<number>` to `/search` (which wants a string cursor)
   and page nonsense. Switching scope resets hits + cursor + generation.
3. **The per-conversation calendar belongs to a `cid`.** Bump `days.gen` and drop the list
   on every conversation switch, or a slow `/conversations/A/days` response paints day dots
   for A over conversation B.
4. **A hit list can outlive its stream.** Because hits stay on screen after a jump, they
   must never be merged into the stream, and a hit's `conversation_id` must be read at tap
   time (not captured once when the list rendered under a different `cid`).

The reference clients show scope as a segmented control ("This chat" / "All chats") that is
disabled when the backend only has one conversation.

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
