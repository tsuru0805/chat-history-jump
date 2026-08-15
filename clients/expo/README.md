# Expo / React Native reference client

`docs/client-algorithm.md`, typed out for React Native. One screen: a history stream you can
search, jump into from a hit or a calendar day, and page in both directions — per conversation
or across all of them.

## Run it

One terminal — the demo server (paths are from the repository root, see [`../../README.md`](../../README.md)):

```bash
cd server
pip install -e ".[dev]"
python -m chat_history_jump seed  --db demo.db --tz Asia/Tokyo
python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4
```

Another terminal — this client (also from the repository root):

```bash
cd clients/expo
npm install
npm start              # Metro on port 8082, then press `i`
# or straight into the simulator:
npm run ios
```

`npm test` runs the Jest suite, `npm run typecheck` runs `tsc --noEmit`.

### Pointing it at your own server

```bash
EXPO_PUBLIC_API_BASE=http://192.168.1.20:8890 npm start
```

Default: `http://127.0.0.1:8890` (works as-is in the iOS simulator, which shares the host's
loopback). `EXPO_PUBLIC_*` is inlined at bundle time — restart Metro after changing it. On a
physical device use your machine's LAN address, not `127.0.0.1`, and remember the reference
server has no auth: put it behind whatever already guards your chat backend.

## Where the algorithm lives

| docs/client-algorithm.md | here |
|---|---|
| §1 State, §2 Operations | `src/historyStore.ts` — framework-free class, no React imports |
| §3 Generations | `gen` / `search.conv.gen` / `search.all.gen` / `days.conv.gen` / `days.all.gen`, checked on every response |
| §4 Landing on the anchor | `pendingAnchor` + `onLayoutChanged()` + the `QUIET_MS` settle timer in the store; `setScroller()` is the only platform hook |
| §5 Replace on jump, merge on page | `jumpTo` assigns `resp.messages`; `loadOlder`/`loadNewer` go through `mergeMessages` |
| §6 Keeping the viewport | `src/components/HistoryList.tsx` (see below) |
| §7 Day headers | `src/dayKey.ts` + `src/rows.ts` |
| §8 Many conversations | `scope`, `search.conv` / `search.all`, `days.conv` / `days.all`, `jumpTo(conversationId, seq, mode)` |
| §9 Verification checklist | run against the demo db; screenshots in `docs/screenshots/expo-*.png` |

The store is deliberately free of React: it takes an `Api` (`src/api.ts`, or a fake in the
tests) and exposes `subscribe`/`getState`. `src/useHistoryStore.ts` binds it with
`useSyncExternalStore`; the components only render state and call store methods.

## `inverted` vs `maintainVisibleContentPosition`

docs §6 allows either. **This client renders a normal (non-inverted) `FlatList` with
`maintainVisibleContentPosition={{ minIndexForVisible: 0 }}`.**

Why: the stream is ordered oldest → newest like the data (`messages` ascending by `seq`,
day dividers above their day), so nothing in the row builder, the index map or the three
scroll modes has to be mirrored. `scrollToIndex({ viewPosition })` then means what it says —
`0` = top for a day jump, `0.5` = centred for a search hit — and `scrollToEnd` is "bottom".
An `inverted` list would flip all three plus `ListHeaderComponent`/`ListFooterComponent` and
the paging callbacks, for a property the platform gives us anyway.

The trade-off: `maintainVisibleContentPosition` only holds the viewport, it does not tell you
when the user is at an edge, so paging is driven from scroll events — and that is where the
one real iOS trap lives:

> **A programmatic scroll fires momentum events.** `scrollToEnd()` / `scrollToIndex()` with
> `animated: false` emit `onMomentumScrollBegin` / `onMomentumScrollEnd` exactly like a flick.
> If those count as "the user scrolled", the very first scroll of a fresh `open()` reports
> offset 0, `loadOlder()` fires, the pending anchor is released at the entry of the pager
> (docs §4 rule 3), 40 older rows are prepended — and the app opens in the middle of the
> archive instead of at the newest message. We shipped exactly that bug for an hour.

The fix is docs §4's scroll-provenance gate, and it lives in **`src/scrollGate.ts`** — a pure
module the list feeds callbacks into, so every sequence is a unit test
(`__tests__/scrollGate.test.ts`) instead of a flick on a simulator:

* `onScrollBeginDrag` opens the gate — a real finger, the only thing that ever opens it;
* `onScrollEndDrag` closes it **unless** the release velocity says a coast is coming. This is
  the second half we first got wrong: iOS only fires `onMomentumScrollEnd` when a drag ends
  with residual velocity, so a slow drag (or a flick that stops dead) used to leave the flag
  `true` forever and the *next* programmatic scroll paged;
* `onMomentumScrollBegin` can only *confirm* a coast a gesture already opened the gate for —
  never open it (that is the trap above);
* `onMomentumScrollEnd` closes it, and a `MOMENTUM_GRACE_MS` timer closes it anyway if the
  predicted coast never starts (or the platform reports no velocity, as on Android);
* every programmatic scroll — the store's `setScroller` callback, a new generation, the
  `onScrollToIndexFailed` recovery — closes it *before* scrolling.

`pageDecision(gate, metrics, caps)` is the whole paging rule: our own scrolling never pages,
whatever the offset says.

Other §6 details that are load-bearing: `keyExtractor` is seq-based (`m-<seq>` /
`day-<day>-<seq>`, never the index), there is **no** `getItemLayout` (rows are variable
height), and `onScrollToIndexFailed` scrolls to the estimated offset and re-runs the landing
loop (bounded retries, keyed by generation) because an unmounted row has no layout yet.

## Notes for porting / reading

* **Search box is uncontrolled** (pitfalls #13): `defaultValue` + `onChangeText`, the value is
  never written back, so CJK IME composition survives. The *request* is debounced
  (`DEBOUNCE_MS = 300`), not the input. The field is keyed by scope so switching scope shows
  that box's own query.
* **Snippets are rendered as three runs** (`snippet_before` / `snippet_match` / `snippet_after`)
  with zero client-side offset arithmetic (pitfalls #3). Newlines are collapsed for the
  one-line preview only.
* **Day labels are derived, day boundaries are not** (§7): `dayKey()` converts to the server's
  `tz` first and then shifts the wall clock by `dayStartHour` — never `created_at - h*3600`,
  which is an hour off on DST days. `__tests__/dayKey.test.ts` pins both transitions.
* **Scope switching only changes which box is on screen** (§8): the two searches and the two
  calendars keep their own query, hits, cursor and generation. Nothing is copied across, so a
  `before_seq` int can never be sent to `/search`, which wants an opaque string cursor.
* **A hit list outlives the stream it launched** (§8 rule 4). Tapping a hit reads
  `hit.conversation_id` at tap time; the list is not cleared by the jump. A cross-conversation
  `jumpTo` keeps the per-conversation hit list too, but its `before_seq` belongs to the old
  cid, so paging is blocked until the query is re-issued (`search.conv.cid`).
* **An explicit conversation switch is the other case** (§2 `open(cid)`): picking a
  conversation from the chat list resets `search.conv` as well as `days.conv` — those hits
  were the old conversation's. The query text stays and is re-issued against the new cid when
  the conversation scope is the one on screen. `jumpTo` never does this: there the user is
  working through results.
* **Only the owning request clears a loading flag** (§8 rule 5). Every stale-generation early
  return leaves `loading` / `loadingOlder` / `loadingNewer` alone; `open()` and `jumpTo()`
  reset them for the generation they start.
* **Errors are per box** (§2 "When a request fails"). `stream.error`, `search.conv/.all.error`
  and `days.conv/.all.error` are separate: a failed calendar load renders inside the calendar
  (with a retry) and keeps the days it already had, so it can never read as "this conversation
  has no days". A stale failure is ignored completely — it clears no flag and writes no error.

## Files

```
App.tsx                       screen: top bar, search overlay, calendar, conversation picker
src/historyStore.ts           the state machine (docs §1-§8)
src/api.ts                    fetch client for the seven endpoints
src/types.ts                  wire types, field names exactly as the server sends them
src/dayKey.ts                 tz + dayStartHour -> YYYY-MM-DD, and HH:mm labels
src/rows.ts                   messages -> [day divider, message, ...] rows with stable keys
src/scrollGate.ts             §4 scroll-provenance gate: is a finger driving this scroll?
src/components/HistoryList.tsx    the stream (§4 scrolling, §6 viewport, paging)
src/components/SearchPanel.tsx    search bar, scope switch, hit rows
src/components/CalendarModal.tsx  month grid; in "All chats" a day expands to its conversations
src/components/ConversationPicker.tsx
__tests__/                    88 Jest tests: store, search/scope rules, §2 failures,
                              the scroll-provenance gate and dayKey
```
