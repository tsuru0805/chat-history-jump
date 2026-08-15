# Client algorithm (platform-neutral)

Everything a history page does is one state machine over the three endpoints. This
document is written so you can port it to a stack we don't ship a client for (SwiftUI on
macOS, Flutter, Compose, a TUI…). The three reference clients in `clients/` are this
document, typed out.

## 1. State

```
stream
  cid            conversation id currently displayed
  gen            integer, "generation" of the stream (see §3)
  messages       list sorted by seq ascending, unique by seq
  hasMoreBefore  bool
  hasMoreAfter   bool
  loadingOlder   bool   (re-entrancy guard)
  loadingNewer   bool
  pendingAnchor  { seq, gen, mode } | null   -- row to land on once layout settles
                                             -- mode: 'center' (search hit) | 'top' (day) | 'bottom' (open)
  error          string | null               -- last stream failure (§2 "When a request fails")
search.conv      { gen, query, hits, hasMore, beforeSeq: int|null,    loading, error }
days.conv        { gen, cid, list, loading, error }
tz, dayStartHour, prefilter   from GET /health (day headers §7; prefilter is informational)
```

Apps with more than one conversation add two more boxes — `search.all` and `days.all`,
paged by an opaque cursor instead of `beforeSeq` — and a `scope` flag choosing which pair
the UI shows. They are laid out in §8; everything in §2-§7 below is written for
`search.conv` / `days.conv` and applies unchanged to the global boxes.

For brevity §2-§7 write `gen`, `messages`, `search`, `days` for `stream.gen`,
`stream.messages`, `search.conv`, `days.conv`.

Constants used by the reference clients: `PAGE = 40`, `DEBOUNCE_MS = 300`,
`QUIET_MS = 160`.

## 2. Operations

### open(cid)            -- first load, and an explicit conversation switch from the chat list
```
gen += 1; g = gen
messages = []; loadingOlder = loadingNewer = false; pendingAnchor = null
cancel any settle timer (§4)
if cid changed:
    days.conv.gen += 1; days.conv.list = []; days.conv.cid = cid    -- the old calendar was A's
    search.conv.gen += 1; search.conv.hits = []; search.conv.beforeSeq = null
                                        -- per-conversation hits were A's too. Re-run the query
                                        -- against the new cid only if its query is non-empty AND
                                        -- scope == 'conversation' (if the user is looking at
                                        -- global results, refetch when they switch back).
                                        -- search.all / days.all are NOT touched (§8)
resp = GET /conversations/{cid}/context?before=PAGE&after=0    -- anchor omitted = newest
if g != gen: return                               -- user already moved on
messages = resp.messages
hasMoreBefore = resp.has_more_before; hasMoreAfter = resp.has_more_after
pendingAnchor = { seq: resp.anchor_seq, gen: g, mode: 'bottom' }
```
A jump that happens to change conversation (§8 `jumpTo`) keeps both hit lists — the user is
working through results. An explicit switch from the chat list is the case above.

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
search.hits = []; search.beforeSeq = null; search.hasMore = false   -- reset on EVERY query change,
                               -- or loadMore() pages the new query with the old query's cursor
cancel debounce timer
if q.trim() == "": search.loading = false; return
after DEBOUNCE_MS:
    search.loading = true
    resp = GET /conversations/{cid}/search?q=q&limit=20
    if sg != search.gen: return                   -- stale: return without clearing search.loading
    search.hits = resp.hits; search.hasMore = resp.has_more; search.beforeSeq = resp.next_before_seq
    search.loading = false
```

### search.loadMore()
```
if search.loading or not search.hasMore or search.beforeSeq == null: return
sg = search.gen; search.loading = true
resp = GET /conversations/{cid}/search?q=search.query&limit=20&before_seq=search.beforeSeq
if sg != search.gen: return                       -- stale: leave search.loading to its owner
append resp.hits (server order, no re-sorting); search.hasMore = resp.has_more
search.beforeSeq = resp.next_before_seq
search.loading = false
```

### When a request fails

Every operation above can throw: the network drops, the server restarts, a cursor is
rejected. The rule is the mirror image of the stale-response rule — **a failure is handled
by its owner and nobody else**:

```
catch (err):
    if g != gen (or sg != search.gen, dg != days.gen): return    -- stale failure: ignore it
                                        -- completely; the flags belong to a newer request now
    error = describe(err)               -- per box: stream.error / search.*.error / days.*.error
    clear the loading flag THIS request set (loading / loadingOlder / loadingNewer)
    leave already-loaded data alone     -- a failed page must not empty the stream
```

Three consequences worth stating, because forgetting any of them produces a bug that only
shows up on a bad network:

1. **A stale failure must not clear a live request's flag** — same reasoning as §8 rule 5.
   The most common form of this bug: a `finally`/`defer` block that clears `loading`
   unconditionally, which quietly unlocks whichever request is running now.
2. **A failed `loadOlder` must reset `loadingOlder`,** or the stream is silently frozen —
   the user scrolls up and nothing ever loads again, with no error visible.
3. **Errors are per box.** A failed global search must not blank the stream, and a failed
   `days` load must not look like "this conversation has no messages". Keep an `error` next
   to each box's `loading` and render it where that box lives.

Retry is the user's job (a "retry" affordance on the failed box); do not auto-retry in a
loop — with a 500-ing server that turns into a request storm.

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

### The scroll-provenance gate (all three of our clients got this wrong, differently)

Rule 3 above only works if **the code cannot mistake its own scrolling for the user's**.
Every platform reports a programmatic scroll through the same channel as a real one
(momentum callbacks on iOS, `scroll` events on the web, `onAppear` of a lazily-created row
in SwiftUI), so "near the top → load older" fires during the landing scroll, which releases
the anchor and prepends a page — the app opens in the middle of the history and *looks*
like a landing bug (pitfall #21).

Model it as one explicit boolean, not as a guess about event types:

```
userDriving   false initially

on ANY user input that scrolls:  userDriving = true
    -- pointer/touch/drag start, wheel, AND keyboard (arrows, PageUp/Down, Home/End, space).
    -- Keyboard is easy to forget and locks keyboard-only users out of paging entirely.
    -- (It applies where the platform scrolls lists by keyboard — the web. iOS touch lists
    -- have no keyboard scroll path, so the Expo/SwiftUI clients have nothing to arm.)
on drag end with no momentum:   userDriving = false     -- gesture over, nothing coasting
on momentum end:                userDriving = false     -- the coast that gesture caused is over
    -- Platforms without a momentum-end event (the web): clear it when the scrolling a
    -- gesture caused goes quiet, the same "settle by quiet period" idea as §4.
before open()/jumpTo()/any programmatic scroll:  userDriving = false

maybePage():
    if not userDriving: return        -- our own scrolling never pages
    if near top and hasMoreBefore and not loadingOlder: loadOlder()
    if near bottom and hasMoreAfter and not loadingNewer: loadNewer()
```

(Also refusing to page while `pendingAnchor` is set is a valid, stricter variant — the
SwiftUI client does this. It delays a genuine user page by at most one quiet period; §4
rule 3 still releases the anchor at the pager's entry whenever paging does run.)

Three failure modes, one per client, all found in review — check yours against each:

* **paging called from the settle step.** "The landing finished, let me check whether we
  are near an edge" pages immediately, because a landing at the top *is* near the top.
  The settle step positions the list and nothing else.
* **`userDriving` set on drag start but never cleared** when a drag ends without momentum
  (a slow drag, or a flick that stops dead). It stays true forever and the next
  programmatic scroll pages. Clear it on *both* drag-end-without-momentum and momentum-end.
* **paging from a lazily-created row's `onAppear`** (see pitfall #22): the rows you just
  prepended are created immediately and ask for the next page. Page from a scroll position
  threshold, and keep the `if loading` guard *inside* the action — putting it around the
  view that carries the sentinel changes the view's identity and re-fires `onAppear`.

**`mode` is a request, not a promise.** Near either end of the list — or in a conversation
shorter than the viewport — the scroll clamps and the row simply cannot sit in the middle.
That is correct behaviour, not a landing failure. The property to assert (in tests, and in
your head) is *the anchor row is fully visible*, plus *as close to `mode`'s position as
clamping allows* — never an exact offset.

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
  timer. Do **not** expect `scrollPosition(id:)` / `defaultScrollAnchor(.bottom)` to solve
  the prepend case: measured on iOS 26.5 they keep the visible rows still (good) but the
  content origin does not extend upward, so the prepended batch is unreachable until
  something lays it out. What works: after a prepend, scroll to the *new* first row, then
  restore the previously-first row on the next runloop turn.
  Two more traps, each of which ran our list away to the start of a 373-message
  conversation in two swipes:
  * **do not drive paging from a row's `onAppear`** — it fires when a lazy row is *created*,
    so the rows you just prepended immediately ask for another page;
  * **do not put the `if loadingOlder` guard inside the view that carries the sentinel's
    `onAppear`** — switching branches gives the view a new identity, `onAppear` fires again,
    and you have an infinite paging loop. Guard inside the action, not around the view.</br>
  (See also pitfall #21: a programmatic scroll fires the same callbacks a user scroll does.)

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
those days are 23 or 25 hours long. Use calendar arithmetic on the **wall clock in `tz`**,
not epoch subtraction:

* **Browser / React Native**: a `Date` cannot be built "in" an arbitrary zone, so
  `d.setHours(...)` only works if the runtime zone happens to equal `tz` — do not rely on
  it. Read the wall-clock fields with `Intl.DateTimeFormat(locale, { timeZone: tz, … })`
  `.formatToParts()`, then shift the date fields yourself (subtract a day when
  `hour < dayStartHour`).
* **Swift**: `Calendar.date(byAdding: .hour, value: -dayStartHour, to:)` is **absolute-time**
  arithmetic — it subtracts real seconds and reproduces the very bug this section warns
  about. Take the wall-clock components in `tz` (`cal.dateComponents([.year,.month,.day,.hour,…], from:)`),
  subtract `dayStartHour` from the `hour` field, and let the calendar normalise the date
  (or equivalently: format the local components, then shift the calendar date yourself).

Check it against a 23-hour day — every platform has a way to get this wrong, and each of
our three clients did, differently. With `tz = America/New_York`, `dayStartHour = 4`, a
message at 04:00 local on 2026-03-08:

| method | result |
|---|---|
| epoch − `dayStartHour*3600`, then convert | 2026-03-07 ✗ |
| Swift `Calendar.date(byAdding: .hour, value: -4)` | 2026-03-07 ✗ (it is absolute-time too) |
| JS `new Date(...).setHours(h-4)` when the runtime zone ≠ `tz` | wrong zone entirely ✗ |
| convert to `tz`, then shift the wall-clock hour field | **2026-03-08** ✓ (what the server returns) |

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
scope    'conversation' | 'all'                     -- which search + calendar the UI shows
search
  .conv  { gen, cid, query, hits, hasMore, beforeSeq:int|null, loading, error }  -- cid = which
                                        -- conversation these hits came from; paging is blocked
                                        -- while it differs from stream.cid (rule 4)
  .all   { gen, query, hits, hasMore, cursor:string|null,  loading, error }
days
  .conv  { gen, cid, list, loading, error }   -- from GET /conversations/{cid}/days
  .all   { gen, list, loading, error }        -- from GET /days
```

The two searches and the two calendars are **separate state**, because their cursors are
different types (`before_seq` is an int, the global `cursor` is an opaque string) and their
lifetimes differ. One shared "cursor" field is how a scope switch ends up sending a number
where a token belongs.

Switching scope changes only *which box is displayed*. It does **not** bump the leaving
box's generation and does not cancel its request: that request is still the owner of its own
`loading` flag, and invalidating it would strand the flag at `true` forever (rule 5). The
response simply lands in a box the user is not looking at, which is harmless and is what you
want when they switch back. "Stale" is per box, never across boxes.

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
2. **The cursor type follows the scope** — see the state layout above. Switching scope is
   **display-only**, and that phrase is meant literally, because all three of our clients
   first implemented something more helpful and each got it wrong differently:
   * `setScope` assigns `scope`. Nothing else. It does not copy the query text into the
     other box, does not clear the box being left, does not refetch the box being entered,
     and does not bump any generation. (Bumping the leaving box's generation is actively
     harmful: its in-flight request would then be unable to clear its own `loading`, per
     rule 5, and the flag stays `true` forever.)
   * `setQuery(q)` mutates **only the box named by the current scope** — its `gen`, `query`,
     `hits`, cursor and `hasMore`. The other box keeps its own query and results; that is
     the point of having two.
   * A response that arrives for a box the user is not looking at is not "stale". It lands
     in its own box and is there when they switch back. "Stale" is always per box.
3. **Only the per-conversation calendar is tied to a `cid`.** Bump `days.conv.gen` and drop
   its list on every conversation switch, or a slow `/conversations/A/days` response paints
   A's dots on B's calendar. `days.all` is conversation-independent and survives.
4. **A hit list outlives the stream it launched.** Hits must never be merged into the
   stream's message list, and a jump must use `hit.conversation_id` — the hit's own field —
   never "the conversation that is currently open". Tag `search.conv` with the `cid` it was
   fetched for: after a jump into another conversation the list is still displayed, but its
   `beforeSeq` belongs to the old conversation, so **`loadMore` must be blocked until the
   query is re-issued** against the open one (pitfall #23). `search.all` has no such problem
   — its cursor is conversation-independent.
5. **Only the owning request clears `loading`.** Every early return on a stale generation
   returns *without* touching the flag, or a dead request unlocks a live one and you get two
   concurrent pages with the same cursor. The same rule applies to `loadingOlder` /
   `loadingNewer` in §2.

The reference clients show scope as a segmented control ("This chat" / "All chats"), hidden
when the backend has only one conversation.

## 9. What the reference clients verify

Each shipped client is checked against the demo database with the same script:

(Judge landing by "the anchor row is fully visible and as near `mode` as clamping allows",
never by an exact pixel offset — see §4.)

1. open → lands at the bottom, newest row visible;
2. search `lighthouse 🌊` → hit list shows three-run snippets with the emoji intact,
   tap the second hit → stream jumps, that row is centered and highlighted;
3. scroll up past the archive boundary → older rows keep coming, no duplicate rows,
   viewport does not jump;
4. open calendar → days with messages are marked; tap a day → stream shows that day's
   first message at the top;
5. type a new query while a request is in flight → no stale results flash;
6. switch conversation → old anchor never yanks the new stream;
7. switch search scope to "all chats", search `bakery` (mixes `demo` and `trip-planning`
   within the first page; plain `lighthouse` returns eleven `demo` hits before the first
   other conversation) → hits from several conversations, each labelled with its
   conversation; tap one in a different conversation → the stream switches conversation and
   lands on that message; the hit list survives the jump;
8. open the global calendar → a day lists the conversations active that day; tap one →
   that conversation opens on its first message of the day.
