# SwiftUI reference client

An iOS history page over the three endpoints: a stream, search, a calendar — plus the
cross-conversation ("all chats") variants of search and calendar.
[`docs/client-algorithm.md`](../../docs/client-algorithm.md), typed out in Swift.

iOS 17+, no third-party packages, no Swift Package dependencies. All the state-machine code
is in a framework target (`HistoryCore`) that imports only `Foundation` + `Observation`, so the
unit tests run without a UI and without a server.

## Build and run

The `.xcodeproj` is **generated, not committed** ([XcodeGen](https://github.com/yonaskolb/XcodeGen)
is a prerequisite — the whole project is described by `project.yml`, which is committed):

```sh
brew install xcodegen          # once
cd clients/swiftui
xcodegen generate              # writes ChatHistoryJump.xcodeproj + Sources/App/Info.plist
open ChatHistoryJump.xcodeproj # or use xcodebuild, below
```

Start the demo server first — `python -m chat_history_jump seed --db demo.db --tz Asia/Tokyo`
then `python -m chat_history_jump serve --db demo.db --tz Asia/Tokyo --day-start-hour 4`
(see [`server/README.md`](../../server/README.md)) —
then run the app on a simulator:

```sh
UDID=$(xcrun simctl list devices available | grep -m1 'iPhone 17 Pro' | sed -E 's/.*\(([-0-9A-F]+)\).*/\1/')
xcodebuild -project ChatHistoryJump.xcodeproj -scheme ChatHistoryJump \
           -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath build build
xcrun simctl boot "$UDID"
xcrun simctl install "$UDID" build/Build/Products/Debug-iphonesimulator/ChatHistoryJump.app
xcrun simctl launch "$UDID" dev.chathistoryjump.app
```

Tests (70 of them, `HistoryCoreTests`):

```sh
xcodebuild -project ChatHistoryJump.xcodeproj -scheme ChatHistoryJump \
           -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath build test
```

### Launch arguments

Anything passed after the bundle id becomes a `UserDefaults` key, so every option works both
from the Xcode scheme (Run → Arguments) and from `simctl launch`:

| argument | effect |
|---|---|
| `-apiBase http://host:port` | API base URL; defaults to `http://127.0.0.1:8890` |
| `-conversation <cid>` | open this conversation instead of the newest one |
| `-query "<text>"` | open with the search overlay up and this query typed — handy for queries a keyboard cannot produce, e.g. `-query "lighthouse 🌊"` |
| `-scope all` | start in cross-conversation ("All chats") scope |

The reference server speaks plain HTTP on loopback, so `Info.plist` carries an ATS exception
for `localhost` / `127.0.0.1` (`NSAllowsLocalNetworking` + `NSExceptionDomains`). Pointing
`-apiBase` at another cleartext host needs its own exception; an HTTPS host needs none.

## Where the algorithm lives

| docs/client-algorithm.md | code |
|---|---|
| §1 state, §8 four boxes | `HistoryCore/HistoryStore.swift` — `stream` fields + `searchConv` / `searchAll` / `daysConv` / `daysAll` |
| §2 `open`, `jumpTo`, `loadOlder/Newer`, search, days | same file, one method each, in the doc's order |
| §3 generations | `gen`, `searchConv.gen`, `searchAll.gen`, `daysConv.gen`, `daysAll.gen`; every response checks its own before touching state |
| §4 settle by quiet period | `layoutChanged()` / `settleFired()` + the injected `WorkScheduler` (`Scheduler.swift`); the view feeds it content-size changes, `onChange(of: rows)` and row `onAppear`, and performs the one platform call, `proxy.scrollTo(id, anchor:)` |
| §4 the scroll-provenance gate | `HistoryCore/ScrollProvenance.swift` (`userDriving` + `decide`), reached through `HistoryStore.noteScroll` / `pagingDecision`; the view classifies events only (`ScrollProvenanceGate` in `HistoryStreamView.swift`) |
| §5 replace on jump, merge on page | `jumpTo` assigns `resp.messages`; `loadOlder/Newer` concat + `dropKnown` |
| §6 keep the viewport | `HistoryStore.prependTick` / `prependAnchorSeq` → `HistoryStreamView.keepViewport(_:)` (see below) |
| §7 day headers | `HistoryCore/DayKeys.swift` (`DayKeyer`, `StreamRows.build`) |
| §8 cross-conversation | `scope`, `setScope`, `jumpTo(conversationId:seq:mode:)`, `jumpToHit`, `jumpToDayConversation`, `searchAll`/`daysAll` in `HistoryAPI` |

The UI is four files: `ContentView` (chrome), `HistoryStreamView` (the stream),
`SearchOverlay` (field + scope + hits), `CalendarSheet` (month grid, per-conversation and
global).

## Keeping the viewport when prepending — what we settled on, and why

`LazyVStack` inside `ScrollView`, prepending 40 rows at the top. Measured on iOS 26.5 /
iPhone 17 Pro, three ways: with `.scrollPosition(id:anchor:)` bound to the top row, with
`.defaultScrollAnchor(.bottom)`, and with neither. **All three behave the same**: the rows the
user is looking at stay exactly where they were (no jump — that part is free), but the scroll
view's content origin does not extend upwards, so scrolling further up does nothing and the
newly loaded rows are unreachable until some other layout pass measures them.

So the store publishes a `prependTick` (bumped only when older rows are merged in front — never
by a jump or an append) plus `prependAnchorSeq`, the row that was first *before* the merge, and
the view does:

```swift
proxy.scrollTo(.message(newFirstSeq), anchor: .top)   // lays the new batch out
Task { @MainActor in
    proxy.scrollTo(.message(prependAnchorSeq), anchor: .top)  // put the user back
}
```

Paging is only ever triggered from the top edge, so `prependAnchorSeq` *is* the row the user was
looking at. `.scrollPosition(id:)` is not used: it adds a second authority over the scroll offset
without solving this, and it re-applies its binding on every content change.

Two related traps, both of which produced a list that ran away to the beginning of a
373-message conversation in two swipes:

* **Do not drive paging from row `onAppear`.** In a lazy stack that fires when a row is
  *created*, which a prepend does 40 times, immediately asking for the next page. Paging is
  driven by a 1 pt sentinel at each end instead.
* **Give the sentinel a stable identity.** `Group { if loadingOlder { ProgressView() } else { … } }`
  with `.onAppear` on the outside re-creates the view when the flag flips back, fires `onAppear`
  again and pages forever. The spinner is a sibling *above* the sentinel, not the sentinel.

## Who is scrolling — the provenance gate (§4)

Paging is gated on one boolean, `ScrollProvenance.userDriving`, and the decision itself
(`decide(_ edges:)`) is a pure function in `HistoryCore`, so it is unit-tested rather than
eyeballed in a simulator. The view classifies platform events and asks; it owns no part of the
rule, and **nothing about a landing can page**: `open`, `jumpTo`, the settle correction and the
re-anchor after a prepend all close the gate before they scroll, and the settle step does not
look at the edges at all.

Two event sources feed it, because on this platform neither covers the model alone:

* `DragGesture(minimumDistance: 0)` in `simultaneousGesture` — it does not disturb the scroll
  view's own panning, fires on every finger move (so the gate re-arms right after we close it
  for a programmatic scroll), and its `onEnded` covers the ending that produces no momentum
  callback at all: a drag that stops dead. This is the whole gate on iOS 17.
* `onScrollPhaseChange` (iOS 18+) for the coast: `.decelerating` is momentum the user caused
  and keeps paging, `.idle` ends it, and `.animating` is *our* scroll — the one case a
  momentum-only heuristic gets exactly backwards (pitfall #21).

On iOS 17 the flag clears when the finger lifts, so a flick's momentum does not page and the
user pages by dragging at the edge; that is the safe direction to degrade in.

## Two search boxes, and what the scope control does (§8 rule 2)

`setScope` assigns `scope` and nothing else — it is display-only, literally. The two boxes keep
their own query text, hits, cursor, generation, `loading` and `error`; a pending debounce in the
box you leave stays armed and its response lands where it belongs. So switching to "All chats"
shows an empty field until you type: the global box has its own query. (Copying the query across
looks helpful and is how the per-conversation cursor leaks — see below.)

`search.conv` is tagged with the `cid` it was fetched for. After a cross-conversation jump the
hit list stays on screen (that is deliberate — docs pitfall #18), but its `before_seq` belongs to
the conversation it was searched in, so `searchLoadMore()` refuses to page until the query is
re-issued against the open conversation (`canLoadMoreConversationHits`, pitfall #23).

## Day keys (§7) and DST

`DayKeyer` converts to the server's zone first, then subtracts `dayStartHour` from the **wall
clock**, matching the server. Note what §7's table calls out as one of the wrong ways:
`Calendar.date(byAdding: .hour, value: -h)` is *absolute-time* arithmetic in Foundation and
produces exactly the epoch-subtraction result (measured: America/New_York, `dayStartHour = 4`,
2026-03-08 04:00 EDT → `2026-03-07`, while the server says `2026-03-08`). `DayKeyTests` pins
this case.

## Screenshots

[stream](../../docs/screenshots/swiftui-stream.png) ·
[search](../../docs/screenshots/swiftui-search.png) ·
[calendar](../../docs/screenshots/swiftui-calendar.png) ·
[global search](../../docs/screenshots/swiftui-global-search.png)
