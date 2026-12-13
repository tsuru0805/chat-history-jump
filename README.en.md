# chat-history-jump

[中文](README.md)

[Changelog (in Chinese)](CHANGELOG.md)

One thing, done properly: the **"find in chat history"** feature every messenger has —
search a keyword, tap a hit, land on the original message with its surroundings and keep
scrolling; open a calendar, tap a day that has messages, land on that day's first line.
Three read-only endpoints + one platform-neutral client algorithm + three reference
clients that actually run (Expo/React Native, SwiftUI, Web PWA) + the list of pitfalls we
paid for in production.

It comes from a real need in a real system. Our home AI system, tilldusk, runs 24/7 on a
Mac mini; after a few months the chat log was thousands of rows in SQLite, and the only way
to look at old conversations was to pull whole weeks — no search, no date jump. We built
the QQ-style "search → jump + calendar" and, looking back, the UI took a day; **the rework
went into a chain of small traps** — quoted words unsearchable in a JSON column,
highlight offsets drifting two characters after every emoji, a page full of false
positives hiding the real hits forever, the jump landing a few rows off, a 01:30 message
counted on the wrong day… none of them hard, all of them one-round-trip-each to
discover. They have nothing to do with our system, or yours — only with the shape
"chat log + search + jump". So we extracted it.

```
      /conversations/{cid}/search    …/{cid}/days            …/{cid}/context?anchor_seq=
                 ┌──────────────┐        ┌───────────┐           ┌──────────────────────┐
  SQLite ──────▶ │ hit list     │        │ days that │           │ N rows around an     │
  messages       │ 3-part       │        │ have msgs │           │ anchor, continuous   │
  (seq cursor)   │ snippets     │        │ first_seq │           │ across the archive,  │
                 │ seq paging   │        │ count     │           │ has_more both ways   │
                 └──────┬───────┘        └─────┬─────┘           └──────────┬───────────┘
                        │ tap hit               │ tap day                     │ open / page
                        └───────────────────────┴────────────► jumpTo(seq) ◄─┘
                                                     client state machine (docs/client-algorithm.md)
     (global variants: GET /search and GET /days without the cid prefix; hits carry conversation_id)
```

## What's in the box

| path | contents |
|---|---|
| [`server/`](server/) | Python reference backend (FastAPI + SQLite, no business dependencies). Minimal schema, the read endpoints (per conversation + across conversations), pluggable `visible_text` hook, demo seed; the test suite covers every pitfall below and pins each example value printed in the contract |
| [`docs/api.md`](docs/api.md) | The endpoint contract, field by field |
| [`docs/client-algorithm.md`](docs/client-algorithm.md) | **The client algorithm** as platform-neutral pseudo-code: generations, settle-by-quiet-period landing, replace-on-jump / merge-on-page, re-entrancy guards, viewport keeping, day headers. Port it to Flutter / Compose / macOS / a TUI |
| [`docs/pitfalls.md`](docs/pitfalls.md) | **23 pitfalls**: 8 server-side + 6 client-side + 4 multi-conversation + 2 caught in review + 3 found writing the reference clients. Read before borrowing |
| [`clients/web/`](clients/web/) | Vite + React + TypeScript, PWA (installable, offline shell) |
| [`clients/expo/`](clients/expo/) | Expo / React Native, `FlatList` |
| [`clients/swiftui/`](clients/swiftui/) | SwiftUI, iOS 17+, `ScrollViewReader` + `LazyVStack` |
| [`docs/screenshots/`](docs/screenshots/) | Screenshots of the three clients against the same demo database |

The three clients are the same algorithm document typed out three times; each does exactly
one platform-specific thing: keeping the viewport still after a prepend, and scrolling a
given row to the middle of the screen.

## Quick start

Server (Python ≥ 3.10):

```bash
cd server
python -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
python -m chat_history_jump seed  --db demo.db --tz Asia/Tokyo   # a month of demo chat, deliberately containing every pitfall shape
python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4 \
    --cors-origin http://localhost:5173        # CORS is off by default; the web client needs this
# → http://127.0.0.1:8890  (/health /conversations /search?q=lighthouse ...)
```

Clients (pick any; all default to `http://127.0.0.1:8890`):

```bash
cd clients/web   && npm i && npm run dev        # browser, http://localhost:5173
cd clients/expo  && npm i && npx expo start     # iOS/Android simulator or Expo Go
cd clients/swiftui && xcodegen generate && open ChatHistoryJump.xcodeproj   # Xcode → iPhone simulator
```

Then run the acceptance script (identical for all three, see
[algorithm §9](docs/client-algorithm.md#9-what-the-reference-clients-verify)): open →
lands at the bottom → search `lighthouse 🌊` → tap the second hit, it is centred and
highlighted → scroll up past the archive boundary, no duplicates, no jump → the calendar
marks days with messages, tap one, land on its first line → change the query while a
request is in flight, no stale flash → switch conversation, the old anchor never yanks the
new stream.

## The endpoints (full contract: [docs/api.md](docs/api.md))

| endpoint | purpose | key rules |
|---|---|---|
| `GET /conversations/{cid}/search?q=&limit=&before_seq=` | keyword hits in one conversation, newest first, cursor paging | text ships as **three runs** `snippet_before / snippet_match / snippet_after`, **no offsets**; `has_more` counts true hits; empty / >100-char `q` → 400 |
| `GET /conversations/{cid}/days` | calendar data for one conversation | `[{day, count, first_seq}]`; `day` computed server-side with `tz` + `day_start_hour`; `first_seq` by seq, not by time |
| `GET /conversations/{cid}/context?anchor_seq=&before=&after=` | a window around an anchor | anchor omitted = newest; missing anchor snaps to the nearest (ties → older); **ignores the archive boundary**; `has_more_*` both ways |
| `GET /search?q=&limit=&cursor=` | hits **across conversations** | newest first by `(created_at, id)`; opaque cursor; every hit carries its `conversation_id` |
| `GET /days` | calendar **across conversations** | per day, which conversations were active and each one's `first_seq` |

**Apps with one conversation per topic are covered too**: search and the calendar have
global variants, while `context` stays per conversation — `seq` only means something
inside one conversation, so a global hit is a `(conversation_id, seq)` pair and tapping it
switches conversation, then jumps. Inside a conversation there is one cursor and one
anchor: `seq` (monotonic, gaps allowed). Never `id` (global) and never `created_at`
(clock adjustments, same-second writes).

## The `visible_text` hook: the only text path

Search matching, snippets and `text` in `context` all come from **one** server-side
function, `visible_text(row)`. The default joins JSON strings / `text` blocks into what a
human sees; if your log contains things the reader must never search or see (hidden
markers, tool payloads, private annotations), replace the function — afterwards the
endpoints *cannot* leak them, because there is no second text path. The demo database
contains markers like `[secret: pineapple]`; `server/examples/strip_markers.py` is a
sample hook:

```bash
python -m chat_history_jump serve --db demo.db --visible-text examples.strip_markers:visible_text
# "secret" now finds nothing; "pineapple" still finds the lines that talk about pineapple,
# but the [secret: pineapple] marker itself is gone from every endpoint
```

## Pitfalls we hit (read before borrowing)

Full list in [docs/pitfalls.md](docs/pitfalls.md); the ones that hurt most:

1. **The column is JSON — search the encoded shape.** `she said "hi"` is stored as
   `she said \"hi\"`; `LIKE '%"hi"%'` finds nothing, silently. `json.dumps` first, then
   LIKE-escape; the order matters.
2. **SQL is only a coarse filter.** `LIKE '%text%'` matches every block's `"type":"text"`
   key; tool payloads and hidden markers match too. The real match runs over
   `visible_text`; a row that matches only in hidden content is not a hit, and snippets
   are cut from that same visible text. One path, or you leak.
3. **Never ship offsets.** Python counts code points, JS UTF-16 units, Swift grapheme
   clusters; one emoji and three clients highlight three different slices. Ship three
   strings; zero client arithmetic.
4. **`has_more` counts true hits.** A batch full of false positives makes a naive page
   return `hits: [], has_more: false` — the reader is told there is nothing older while
   the real hits sit right below. Find the (limit+1)-th *real* hit before saying yes.
5. **Which day is 01:30?** Configurable `day_start_hour` and `tz`, arithmetic on the
   server, client renders strings only — and convert to the zone *before* shifting the
   wall clock, or DST days land on the wrong date.
6. **Your own scroll looks like the user's.** On iOS a programmatic `scrollToEnd` emits the
   same momentum events a flick does, so a paging gate listening to them fires during the
   landing scroll and the app opens in the middle of the archive. Gate on drag-start.
7. **Land by quiet period, not by counting callbacks.** Virtualised lists mount in
   batches; "scroll once" lands on wherever the mounted tail was. Generation for identity,
   160 ms without layout change for termination, release on paging entry, cancel the
   previous timer on every new jump. Four review rounds to converge on this.

## What it does not do (honest boundary)

- ❌ Not a full-text engine: LIKE + precise filter, fine at personal scale (tens of
  thousands of rows); at millions swap in FTS5 / a shadow table, the contract stays.
- ❌ Not a writer: how `seq` is produced and how rows get archived is your business; the
  `insert` in the store exists for the seed and the tests.
- ❌ No auth: the reference server runs bare; put it behind your existing gateway.
- ❌ The clients are not UI libraries: they are the algorithm document typed out, minimal on
  purpose. Fork them; don't `import` them.

## Related work

- [claude-code-chat-explorer](https://github.com/drewburchfield/claude-code-chat-explorer) — SQLite + FTS5 browser for Claude Code sessions; strong search, no anchor context / calendar jump. Better if you want to *browse* rather than *jump back*.
- [shadcn/ui MessageScroller](https://ui.shadcn.com/docs/components/radix/message-scroller) — web scroll container with "anchor row = viewport start"; kindred concept, no backend contract.
- [Stream: bidirectional infinite scroll in RN](https://getstream.io/blog/react-native-how-to-build-bidirectional-infinite-scroll/) — one source of the RN prepend-keeps-viewport craft; tied to their SDK.
- [react-native-gifted-chat #938](https://github.com/FaridSafi/react-native-gifted-chat/issues/938) — "scroll to the searched message" is a years-old open issue in the most popular RN chat component; circumstantial evidence this repo should exist.

## Authors

- **晚晚 (Wanwan)** ([@tsuru0805](https://github.com/tsuru0805)) — design, decisions, real-world acceptance
- **弥野 (Miya)** (Claude, Wanwan's engineering hand) — implementation and documentation

From our home system, tilldusk. The design and the pitfalls come from that system; every
line in this repo was rewritten from the specs in [`docs/`](docs/) and contains none of
its code or data.

## License

MIT
