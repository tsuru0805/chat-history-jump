# Expo / React Native reference client

`docs/client-algorithm.md`, typed out for React Native. One screen: a history stream you can
search, jump into from a hit or a calendar day, and page in both directions — per conversation
or across all of them.

## Run it

```bash
# the demo server, from the repo root (see ../../README.md)
cd ../../server && pip install -e ".[dev]"
python -m chat_history_jump seed  --db demo.db --tz Asia/Tokyo
python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4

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
> The fix in `HistoryList.tsx`: the paging gate is `onScrollBeginDrag` — a real finger — and
> momentum only counts while that flag is set.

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
  `hit.conversation_id` at tap time; the list is not cleared by the jump. The per-conversation
  hit list survives a conversation switch too, but its `before_seq` belongs to the old cid, so
  paging is blocked until the query is re-issued (`search.conv.cid`).
* **Only the owning request clears a loading flag** (§8 rule 5). Every stale-generation early
  return leaves `loading` / `loadingOlder` / `loadingNewer` alone; `open()` and `jumpTo()`
  reset them for the generation they start.

## Files

```
App.tsx                       screen: top bar, search overlay, calendar, conversation picker
src/historyStore.ts           the state machine (docs §1-§8)
src/api.ts                    fetch client for the seven endpoints
src/types.ts                  wire types, field names exactly as the server sends them
src/dayKey.ts                 tz + dayStartHour -> YYYY-MM-DD, and HH:mm labels
src/rows.ts                   messages -> [day divider, message, ...] rows with stable keys
src/components/HistoryList.tsx    the stream (§4 scrolling, §6 viewport, paging)
src/components/SearchPanel.tsx    search bar, scope switch, hit rows
src/components/CalendarModal.tsx  month grid; in "All chats" a day expands to its conversations
src/components/ConversationPicker.tsx
__tests__/                    47 Jest tests over the store, search/scope rules and dayKey
```
