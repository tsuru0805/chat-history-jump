import XCTest
@testable import HistoryCore

/// One failure, reused: every test below configures a handler that throws it.
private let boom = APIError.http(status: 503, body: "upstream is down")

/// docs/client-algorithm.md §2 "When a request fails" — the mirror image of the stale-response
/// rule: a failure is handled by its owner and nobody else.
///
/// The three consequences the doc calls out, each pinned below:
///  1. a stale failure must not clear a live request's flag (no `defer` on `loading`);
///  2. a failed `loadOlder` must reset `loadingOlder`, or the stream is silently frozen;
///  3. errors are per box — a failed search must not blank the stream, a failed `days` load
///     must not look like "this conversation has no messages".
@MainActor
final class FailureTests: XCTestCase {
    private var api: MockAPI!
    private var scheduler: ManualScheduler!
    private var store: HistoryStore!

    override func setUp() async throws {
        try await super.setUp()
        api = MockAPI()
        scheduler = ManualScheduler()
        store = makeStore(api, scheduler)             // PAGE = 4
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true, after: true)
                : Fixture.context(anchor: call.anchorSeq!, [call.anchorSeq!], before: true, after: true)
        }
        api.searchHandler = { _ in
            SearchResponse(hits: [Fixture.hit("demo", 9), Fixture.hit("demo", 5)],
                           hasMore: true, nextBeforeSeq: 5)
        }
        api.searchAllHandler = { _ in
            GlobalSearchResponse(hits: [Fixture.hit("demo", 9)], hasMore: true, nextCursor: "c1")
        }
        api.daysHandler = { _ in [DayEntry(day: "2026-08-10", count: 22, firstSeq: 306)] }
        api.daysAllHandler = {
            [GlobalDayEntry(day: "2026-08-10", count: 26, conversations: [
                DayConversation(conversationId: "demo", count: 22, firstSeq: 306),
            ])]
        }
        await store.open("demo")
    }

    /// Types `q` into whichever box the scope selects and lets the debounced request run.
    private func runSearch(_ q: String = "lighthouse") async {
        store.setQuery(q)
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
    }

    // MARK: the stream

    func testOpenFailureReportsAnErrorAndLeavesAnEmptyStream() async {
        api.contextHandler = { _ in throw boom }

        await store.open("recipes")

        XCTAssertTrue(store.messages.isEmpty)
        XCTAssertFalse(store.loadingStream)
        XCTAssertNotNil(store.lastError)
        XCTAssertNil(store.pendingAnchor)
    }

    /// "leave already-loaded data alone — a failed page must not empty the stream": a jump
    /// *inside* the open conversation keeps what is on screen.
    func testJumpFailureInsideTheSameConversationKeepsTheLoadedRows() async {
        api.contextHandler = { _ in throw boom }

        await store.jumpTo(seq: 3, mode: .center)

        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])
        XCTAssertNotNil(store.lastError)
        XCTAssertFalse(store.loadingStream)
        XCTAssertNil(store.pendingAnchor)
        XCTAssertFalse(store.loadingOlder)
        XCTAssertFalse(store.loadingNewer)
    }

    /// …but a jump that switches conversation must not leave A's rows on screen under B's
    /// name. B shows an empty stream and an error, never another conversation's history.
    func testFailedCrossConversationJumpLeavesAnEmptyStreamAndAnError() async {
        api.contextHandler = { call in
            guard call.cid == "demo" else { throw boom }
            return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
        }

        await store.jumpToHit(Fixture.hit("trip-planning", 3))

        XCTAssertEqual(store.cid, "trip-planning")
        XCTAssertTrue(store.messages.isEmpty, "conversation B displayed conversation A's rows")
        XCTAssertTrue(store.rows.isEmpty)
        XCTAssertNotNil(store.lastError)
        XCTAssertFalse(store.hasMoreBefore)
        XCTAssertFalse(store.hasMoreAfter)
        XCTAssertNil(store.flashSeq)
    }

    /// §2 consequence 2: otherwise the user scrolls up and nothing ever loads again, with no
    /// error visible.
    func testFailedLoadOlderResetsLoadingOlderSoTheStreamIsNotFrozen() async {
        api.contextHandler = { _ in throw boom }

        await store.loadOlder()

        XCTAssertFalse(store.loadingOlder)
        XCTAssertNotNil(store.lastError)
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])   // data left alone

        // …and the next attempt is really allowed through.
        api.contextHandler = { call in Fixture.context(anchor: call.anchorSeq!, [5, 6, 7], before: true) }
        await store.loadOlder()
        XCTAssertEqual(store.messages.map(\.seq), [5, 6, 7, 8, 9, 10])
    }

    func testFailedLoadNewerResetsLoadingNewer() async {
        api.contextHandler = { _ in throw boom }

        await store.loadNewer()

        XCTAssertFalse(store.loadingNewer)
        XCTAssertNotNil(store.lastError)
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])
    }

    /// §2 consequence 1 / §8 rule 5, in its failing form: the request that dies after the
    /// generation moved on must not unlock the live one. (The classic shape of this bug is a
    /// `defer { loadingOlder = false }`.)
    func testAStaleFailureDoesNotClearTheLiveRequestsLoading() async {
        let staleEntered = Gate(), staleRelease = Gate()
        let liveEntered = Gate(), liveRelease = Gate()
        api.contextHandler = { call in
            switch call.anchorSeq {
            case nil:
                return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
            case 7:                                   // page of the old generation → fails
                staleEntered.open()
                await staleRelease.wait()
                throw APIError.http(status: 503, body: "stale")
            case 100:                                 // the jump
                return Fixture.context(anchor: 100, [99, 100, 101], before: true)
            case 99:                                  // page of the new generation → in flight
                liveEntered.open()
                await liveRelease.wait()
                return Fixture.context(anchor: 99, [97, 98, 99], before: true)
            default:
                return Fixture.context(anchor: 1, [1])
            }
        }
        await store.open("demo")

        let stale = Task { await self.store.loadOlder() }
        await staleEntered.wait()
        await store.jumpTo(seq: 100, mode: .center)   // new generation owns the flags now

        let live = Task { await self.store.loadOlder() }
        await liveEntered.wait()
        XCTAssertTrue(store.loadingOlder)

        staleRelease.open()
        await stale.value
        XCTAssertTrue(store.loadingOlder, "a dead request's failure unlocked the live one")
        XCTAssertNil(store.lastError, "a stale failure must not surface an error either")

        liveRelease.open()
        await live.value
        XCTAssertFalse(store.loadingOlder)
        XCTAssertEqual(store.messages.map(\.seq), [97, 98, 99, 100, 101])
    }

    // MARK: search — §2 consequence 3, errors are per box

    func testFailedSearchSetsOnlyItsOwnBoxAndLeavesTheStreamAlone() async {
        api.searchHandler = { _ in throw boom }

        await runSearch()

        XCTAssertNotNil(store.searchConv.error)
        XCTAssertFalse(store.searchConv.loading)
        XCTAssertTrue(store.searchConv.hits.isEmpty)
        XCTAssertNil(store.lastError, "a failed search blanked the stream's error box")
        XCTAssertNil(store.searchAll.error)
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])
    }

    func testFailedGlobalSearchSetsOnlyTheGlobalBox() async {
        api.searchAllHandler = { _ in throw boom }
        store.setScope(.all)

        await runSearch("bakery")                     // the global box: scope is .all

        XCTAssertNotNil(store.searchAll.error)
        XCTAssertFalse(store.searchAll.loading)
        XCTAssertNil(store.searchConv.error)
        XCTAssertNil(store.lastError)
    }

    /// A failed "load more" keeps the hits already on screen and unlocks the box, and a later
    /// success clears the error it set.
    func testFailedSearchLoadMoreKeepsTheHitsAndClearsItsOwnLoading() async {
        await runSearch()
        XCTAssertEqual(store.searchConv.hits.count, 2)

        api.searchHandler = { _ in throw boom }
        await store.searchLoadMore()

        XCTAssertEqual(store.searchConv.hits.count, 2, "a failed page emptied the hit list")
        XCTAssertEqual(store.searchConv.beforeSeq, 5, "the cursor must survive for a retry")
        XCTAssertFalse(store.searchConv.loading)
        XCTAssertNotNil(store.searchConv.error)

        api.searchHandler = { _ in
            SearchResponse(hits: [Fixture.hit("demo", 2)], hasMore: false, nextBeforeSeq: nil)
        }
        await store.searchLoadMore()                  // retry (the user's job, §2)
        XCTAssertEqual(store.searchConv.hits.count, 3)
        XCTAssertNil(store.searchConv.error)
    }

    func testAStaleSearchFailureLeavesTheLiveRequestsLoadingAlone() async {
        let entered = Gate(), release = Gate()
        api.searchHandler = { call in
            if call.query == "slow" {
                entered.open()
                await release.wait()
                throw APIError.http(status: 503, body: "stale")
            }
            return SearchResponse(hits: [Fixture.hit("demo", 2, match: "fast")],
                                  hasMore: true, nextBeforeSeq: 2)
        }

        store.setQuery("slow")
        scheduler.fire(delay: store.debounce)
        let slowTask = store.searchTask
        await entered.wait()

        store.setQuery("fast")                        // bumps search.conv.gen
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
        XCTAssertEqual(store.searchConv.hits.map(\.snippetMatch), ["fast"])

        release.open()
        await slowTask?.value

        XCTAssertNil(store.searchConv.error, "a stale failure surfaced on the live query")
        XCTAssertFalse(store.searchConv.loading)
        XCTAssertEqual(store.searchConv.hits.map(\.snippetMatch), ["fast"])
    }

    // MARK: calendars — one error per box, and the days already loaded survive

    func testConversationDaysFailureKeepsTheLoadedDaysAndSetsOnlyItsOwnError() async {
        await store.loadDays()
        await store.loadGlobalDays()
        XCTAssertEqual(store.daysConv.list.count, 1)

        api.daysHandler = { _ in throw boom }
        await store.loadDays()

        XCTAssertEqual(store.daysConv.list.count, 1, "a failed reload emptied the calendar")
        XCTAssertNotNil(store.daysConv.error)
        XCTAssertFalse(store.daysConv.loading)
        XCTAssertNil(store.daysAll.error, "the other calendar's box was touched")
        XCTAssertNil(store.lastError, "a failed days load must not look like an empty stream")

        api.daysHandler = { _ in [DayEntry(day: "2026-08-11", count: 3, firstSeq: 400)] }
        await store.loadDays()
        XCTAssertNil(store.daysConv.error, "the owning request must clear the error it set")
        XCTAssertEqual(store.daysConv.list.map(\.day), ["2026-08-11"])
    }

    func testGlobalDaysFailureKeepsTheLoadedDaysAndSetsOnlyItsOwnError() async {
        await store.loadDays()
        await store.loadGlobalDays()
        XCTAssertEqual(store.daysAll.list.count, 1)

        api.daysAllHandler = { throw boom }
        await store.loadGlobalDays()

        XCTAssertEqual(store.daysAll.list.count, 1)
        XCTAssertNotNil(store.daysAll.error)
        XCTAssertFalse(store.daysAll.loading)
        XCTAssertNil(store.daysConv.error)
        XCTAssertNil(store.lastError)
    }

    /// A `days` request that fails after the conversation switched belongs to nobody: it must
    /// not paint an error (or a spinner state) onto the new conversation's calendar.
    func testAStaleDaysFailureAfterAConversationSwitchIsIgnored() async {
        let entered = Gate(), release = Gate()
        api.daysHandler = { cid in
            if cid == "demo" {
                entered.open()
                await release.wait()
                throw APIError.http(status: 503, body: "stale")
            }
            return [DayEntry(day: "2026-08-02", count: 4, firstSeq: 1)]
        }

        let slow = Task { await self.store.loadDays() }
        await entered.wait()
        await store.jumpTo(conversationId: "trip-planning", seq: 3, mode: .center)
        await store.loadDays()                        // B's calendar loads fine
        release.open()
        await slow.value

        XCTAssertEqual(store.daysConv.cid, "trip-planning")
        XCTAssertEqual(store.daysConv.list.map(\.day), ["2026-08-02"])
        XCTAssertNil(store.daysConv.error, "conversation A's failure surfaced on B's calendar")
        XCTAssertFalse(store.daysConv.loading)
    }
}
