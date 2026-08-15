import XCTest
@testable import HistoryCore

/// docs/client-algorithm.md §2 `search.*` — debounce, generations, the `before_seq` cursor.
@MainActor
final class SearchTests: XCTestCase {
    private var api: MockAPI!
    private var scheduler: ManualScheduler!
    private var store: HistoryStore!

    override func setUp() async throws {
        try await super.setUp()
        api = MockAPI()
        scheduler = ManualScheduler()
        store = makeStore(api, scheduler)
        api.contextHandler = { _ in Fixture.context(anchor: 10, [7, 8, 9, 10], before: true) }
        api.searchHandler = { _ in
            SearchResponse(hits: [Fixture.hit("demo", 9)], hasMore: false, nextBeforeSeq: nil)
        }
        await store.open("demo")
    }

    /// pitfalls #13: the field is never rewritten from a request; only the request waits.
    func testQueryIsStoredSynchronouslyAndOnlyTheRequestIsDebounced() async {
        store.setQuery("light")

        XCTAssertEqual(store.displayedSearch.query, "light")
        XCTAssertEqual(store.searchConv.query, "light")
        XCTAssertTrue(api.searchCalls.isEmpty)
        XCTAssertEqual(scheduler.pending(delay: store.debounce).count, 1)
    }

    func testTypingDebouncesToASingleRequestForTheLastQuery() async {
        store.setQuery("li")
        store.setQuery("lig")
        store.setQuery("light")
        XCTAssertTrue(api.searchCalls.isEmpty)

        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value

        XCTAssertEqual(api.searchCalls.map(\.query), ["light"])
        XCTAssertEqual(api.searchCalls.first?.cid, "demo")
        XCTAssertEqual(store.displayedSearch.hits.count, 1)
    }

    /// §2: hits + cursor are reset on **every** query change, or `loadMore` pages the new
    /// query with the old query's cursor.
    func testEveryQueryChangeResetsHitsAndCursor() async {
        api.searchHandler = { _ in
            SearchResponse(hits: [Fixture.hit("demo", 9), Fixture.hit("demo", 8)],
                           hasMore: true, nextBeforeSeq: 8)
        }
        store.setQuery("light")
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
        XCTAssertEqual(store.searchConv.hits.count, 2)
        XCTAssertEqual(store.searchConv.beforeSeq, 8)

        store.setQuery("lighth")                     // one more keystroke, request not sent yet

        XCTAssertTrue(store.searchConv.hits.isEmpty)
        XCTAssertNil(store.searchConv.beforeSeq)
        XCTAssertFalse(store.searchConv.hasMore)
    }

    func testEmptyQueryClearsTheHitsAndCancelsTheDebounce() async {
        store.setQuery("light")
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
        XCTAssertFalse(store.searchConv.hits.isEmpty)

        store.setQuery("   ")

        XCTAssertTrue(store.searchConv.hits.isEmpty)
        XCTAssertFalse(store.searchConv.loading)
        XCTAssertTrue(scheduler.pending(delay: store.debounce).isEmpty)
        XCTAssertEqual(api.searchCalls.count, 1)     // nothing new was issued
    }

    /// §9 item 5 / §3: a response for an abandoned query must not flash on screen — and per
    /// §8 rule 5 it must not clear `loading` either.
    func testStaleSearchResponseIsDroppedAndLeavesLoadingToItsOwner() async {
        let entered = Gate(), release = Gate()
        api.searchHandler = { call in
            if call.query == "slow" {
                entered.open()
                await release.wait()
                return SearchResponse(hits: [Fixture.hit("demo", 1, match: "slow")],
                                      hasMore: false, nextBeforeSeq: nil)
            }
            return SearchResponse(hits: [Fixture.hit("demo", 2, match: "fast")],
                                  hasMore: true, nextBeforeSeq: 2)
        }

        store.setQuery("slow")
        scheduler.fire(delay: store.debounce)
        let slowTask = store.searchTask
        await entered.wait()

        store.setQuery("fast")                       // bumps search.conv.gen
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
        XCTAssertEqual(store.searchConv.hits.map(\.snippetMatch), ["fast"])

        release.open()
        await slowTask?.value

        XCTAssertEqual(store.searchConv.hits.map(\.snippetMatch), ["fast"], "stale hits flashed")
        XCTAssertEqual(store.searchConv.beforeSeq, 2)
        XCTAssertFalse(store.searchConv.loading)
    }

    func testLoadMorePagesWithBeforeSeqAndAppendsInServerOrder() async {
        api.searchHandler = { call in
            if call.beforeSeq == nil {
                return SearchResponse(hits: [Fixture.hit("demo", 30), Fixture.hit("demo", 20)],
                                      hasMore: true, nextBeforeSeq: 20)
            }
            return SearchResponse(hits: [Fixture.hit("demo", 12), Fixture.hit("demo", 15)],
                                  hasMore: false, nextBeforeSeq: nil)
        }
        store.setQuery("light")
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value

        await store.searchLoadMore()

        XCTAssertEqual(api.searchCalls.last?.beforeSeq, 20)
        // §8 rule 1: appended in the order the server sent them, never re-sorted.
        XCTAssertEqual(store.searchConv.hits.map(\.seq), [30, 20, 12, 15])
        XCTAssertFalse(store.searchConv.hasMore)
        XCTAssertNil(store.searchConv.beforeSeq)
    }

    func testLoadMoreIsANoOpWithoutACursor() async {
        store.setQuery("light")
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
        let before = api.searchCalls.count

        await store.searchLoadMore()                 // hasMore == false, cursor == nil

        XCTAssertEqual(api.searchCalls.count, before)
    }
}
