import XCTest
@testable import HistoryCore

/// docs/client-algorithm.md §8 — four independent boxes, opaque global cursor, what a
/// conversation switch clears and what it must not.
@MainActor
final class ScopeTests: XCTestCase {
    private var api: MockAPI!
    private var scheduler: ManualScheduler!
    private var store: HistoryStore!

    override func setUp() async throws {
        try await super.setUp()
        api = MockAPI()
        scheduler = ManualScheduler()
        store = makeStore(api, scheduler)
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
                : Fixture.context(anchor: call.anchorSeq!, [call.anchorSeq! - 1, call.anchorSeq!],
                                  before: true, after: true)
        }
        api.searchHandler = { _ in
            SearchResponse(hits: [Fixture.hit("demo", 9), Fixture.hit("demo", 5)],
                           hasMore: true, nextBeforeSeq: 5)
        }
        api.searchAllHandler = { call in
            call.cursor == nil
                ? GlobalSearchResponse(hits: [Fixture.hit("demo", 9), Fixture.hit("trip-planning", 1)],
                                       hasMore: true, nextCursor: "1786435200.0:660")
                : GlobalSearchResponse(hits: [Fixture.hit("recipes", 3), Fixture.hit("side-notes", 2)],
                                       hasMore: false, nextCursor: nil)
        }
        api.daysHandler = { cid in [DayEntry(day: "2026-08-10", count: 22, firstSeq: 306)] }
        api.daysAllHandler = {
            [GlobalDayEntry(day: "2026-08-10", count: 26, conversations: [
                DayConversation(conversationId: "demo", count: 22, firstSeq: 306),
                DayConversation(conversationId: "trip-planning", count: 4, firstSeq: 1),
            ])]
        }
        await store.open("demo")
    }

    private func runConversationSearch(_ q: String = "lighthouse") async {
        store.setQuery(q)
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
    }

    private func runGlobalSearch(_ q: String = "lighthouse") async {
        store.setScope(.all)
        if store.displayedSearch.query != q { store.setQuery(q) }
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
    }

    // MARK: scope switching

    /// Rule 2, literally: `setScope` assigns `scope` and mutates **nothing** else — no query
    /// copied into the other box, no box cleared, no refetch, no generation bumped. (Bumping
    /// the leaving box's generation is the actively harmful one: its in-flight request could
    /// then never clear its own `loading`, per rule 5.)
    func testSetScopeMutatesNothingButScope() async {
        await runConversationSearch()
        await store.loadDays()
        await store.loadGlobalDays()
        XCTAssertEqual(store.searchConv.hits.count, 2)

        let conv = store.searchConv, all = store.searchAll
        let daysConv = store.daysConv, daysAll = store.daysAll
        let calls = api.searchCalls.count

        store.setScope(.all)
        XCTAssertEqual(store.scope, .all)
        XCTAssertEqual(store.searchConv, conv)               // whole boxes, gens included
        XCTAssertEqual(store.searchAll, all)
        XCTAssertEqual(store.daysConv, daysConv)
        XCTAssertEqual(store.daysAll, daysAll)
        XCTAssertEqual(api.searchCalls.count, calls, "entering a box must not refetch it")
        XCTAssertTrue(store.displayedSearch.hits.isEmpty)     // the global box is still empty
        XCTAssertTrue(store.displayedSearch.query.isEmpty)    // …and has its own (empty) query

        store.setScope(.conversation)
        XCTAssertEqual(store.searchConv, conv)               // and back, still untouched
        XCTAssertEqual(store.searchAll, all)
        XCTAssertEqual(api.searchCalls.count, calls)
    }

    /// Rule 2 again, from the other end: a debounced request belonging to the box being left
    /// stays armed and lands in its own box. "Stale" is per box, never across boxes.
    func testAPendingRequestSurvivesAScopeSwitchAndLandsInItsOwnBox() async {
        store.setQuery("lighthouse")                          // conversation box, debounce armed
        store.setScope(.all)
        store.setQuery("bakery")                              // global box, its own debounce

        // Two independent timers, one per box: the switch cancelled neither.
        let armed = scheduler.pending(delay: store.debounce)
        XCTAssertEqual(armed.count, 2)
        for work in armed {                                   // fire one at a time, await each
            work.fired = true
            work.body()
            await store.searchTask?.value
        }

        XCTAssertEqual(store.searchConv.query, "lighthouse")
        XCTAssertEqual(store.searchAll.query, "bakery")
        XCTAssertEqual(Set(api.searchCalls.map(\.query)), ["lighthouse", "bakery"])
        XCTAssertFalse(store.searchConv.loading, "the box being left kept its loading flag")
        XCTAssertFalse(store.searchAll.loading)
    }

    func testEachBoxKeepsItsOwnResultsAcrossScopeRoundTrip() async {
        await runConversationSearch()
        await runGlobalSearch()
        XCTAssertEqual(store.searchAll.hits.map(\.conversationId), ["demo", "trip-planning"])

        store.setScope(.conversation)

        XCTAssertEqual(store.displayedSearch.hits.map(\.seq), [9, 5])   // conv box intact
        XCTAssertEqual(store.searchAll.hits.count, 2)                   // global box intact
        XCTAssertEqual(api.searchCalls.filter { $0.cid != nil }.count, 1, "conv search re-ran needlessly")
    }

    // MARK: global search

    func testGlobalSearchHitsTheGlobalEndpointWithoutACursor() async {
        await runGlobalSearch()

        let call = api.searchCalls.last
        XCTAssertNil(call?.cid)                     // GET /search, not /conversations/{cid}/search
        XCTAssertNil(call?.cursor)
        XCTAssertEqual(call?.query, "lighthouse")
        XCTAssertEqual(store.searchAll.cursor, "1786435200.0:660")
        XCTAssertTrue(store.searchAll.hasMore)
    }

    /// Rule 1: page with the opaque cursor verbatim, append in server order, never re-sort.
    func testGlobalLoadMorePassesTheOpaqueCursorAndAppendsInServerOrder() async {
        await runGlobalSearch()
        await store.searchLoadMore()

        XCTAssertEqual(api.searchCalls.last?.cursor, "1786435200.0:660")
        XCTAssertEqual(store.searchAll.hits.map(\.conversationId),
                       ["demo", "trip-planning", "recipes", "side-notes"])
        // The second page's created_at values are *older* but its rows stay where the server
        // put them — sorting client-side would reshuffle same-second rows (§8 rule 1).
        XCTAssertEqual(store.searchAll.hits.map(\.seq), [9, 1, 3, 2])
        XCTAssertFalse(store.searchAll.hasMore)
        XCTAssertNil(store.searchAll.cursor)
    }

    func testStaleGlobalResponseIsDropped() async {
        let entered = Gate(), release = Gate()
        api.searchAllHandler = { call in
            if call.query == "slow" {
                entered.open()
                await release.wait()
                return GlobalSearchResponse(hits: [Fixture.hit("demo", 1, match: "slow")],
                                            hasMore: false, nextCursor: nil)
            }
            return GlobalSearchResponse(hits: [Fixture.hit("recipes", 4, match: "fast")],
                                        hasMore: false, nextCursor: nil)
        }
        store.setScope(.all)
        store.setQuery("slow")
        scheduler.fire(delay: store.debounce)
        let slowTask = store.searchTask
        await entered.wait()

        store.setQuery("fast")
        scheduler.fire(delay: store.debounce)
        await store.searchTask?.value
        release.open()
        await slowTask?.value

        XCTAssertEqual(store.searchAll.hits.map(\.snippetMatch), ["fast"])
        XCTAssertFalse(store.searchAll.loading)
    }

    // MARK: cross-conversation jump

    /// Rule 3 + 4: the jump switches cid, bumps the stream generation **once**, drops only
    /// `days.conv`, and leaves both hit lists and `days.all` alone.
    func testCrossConversationJumpDropsOnlyTheConversationCalendar() async {
        await store.loadDays()
        await runGlobalSearch()
        await store.loadGlobalDays()
        XCTAssertFalse(store.daysConv.list.isEmpty)
        XCTAssertFalse(store.daysAll.list.isEmpty)

        let streamGen = store.gen
        let daysConvGen = store.daysConv.gen
        let daysAllGen = store.daysAll.gen
        let globalHits = store.searchAll.hits

        await store.jumpToHit(Fixture.hit("trip-planning", 3))

        XCTAssertEqual(store.cid, "trip-planning")
        XCTAssertEqual(store.gen, streamGen + 1, "switch + jump must be one bump")
        XCTAssertEqual(api.contextCalls.last?.cid, "trip-planning")
        XCTAssertEqual(api.contextCalls.last?.anchorSeq, 3)

        XCTAssertTrue(store.daysConv.list.isEmpty)                 // rule 3
        XCTAssertEqual(store.daysConv.cid, "trip-planning")
        XCTAssertGreaterThan(store.daysConv.gen, daysConvGen)

        XCTAssertEqual(store.daysAll.gen, daysAllGen)              // rule 3: survives
        XCTAssertFalse(store.daysAll.list.isEmpty)
        XCTAssertEqual(store.searchAll.hits, globalHits)           // rule 4: hit list survives
        XCTAssertEqual(store.searchConv.hits.count, 0)             // never populated here
    }

    /// Rule 4 / pitfall #23, walked exactly as a user reaches it: search in `demo`, switch to
    /// "All chats", tap a hit in another conversation, switch back to "This chat" — `demo`'s
    /// hits are still on screen (that is deliberate, #18) and the list's load-more fires on
    /// `onAppear`. It must not send `demo`'s `before_seq` to `trip-planning`.
    func testTheConversationCursorCannotLeakIntoAnotherConversationViaAScopeRoundTrip() async {
        await runConversationSearch()
        XCTAssertEqual(store.searchConv.cid, "demo")          // tagged with where it came from
        XCTAssertEqual(store.searchConv.beforeSeq, 5)
        XCTAssertTrue(store.canLoadMoreConversationHits)

        await runGlobalSearch()                               // scope out…
        await store.jumpToHit(Fixture.hit("trip-planning", 1))  // …jump into another conversation
        store.setScope(.conversation)                         // …and back

        XCTAssertEqual(store.cid, "trip-planning")
        XCTAssertEqual(store.displayedSearch.hits.map(\.seq), [9, 5])   // still shown (#18)
        XCTAssertEqual(store.searchConv.cid, "demo")
        XCTAssertFalse(store.canLoadMoreConversationHits)

        let before = api.searchCalls.count
        await store.searchLoadMore()

        XCTAssertEqual(api.searchCalls.count, before,
                       "paged conversation demo's before_seq against trip-planning (#23)")
        XCTAssertFalse(store.searchConv.loading)
    }

    /// The way out of that block is re-running the query, which re-tags the box against the
    /// conversation that is now open — then paging is allowed again, with *its* cursor.
    func testReRunningTheQueryInTheNewConversationReTagsTheBoxAndUnblocksPaging() async {
        await runConversationSearch()
        await store.jumpToHit(Fixture.hit("trip-planning", 1))
        XCTAssertFalse(store.canLoadMoreConversationHits)

        await runConversationSearch()                         // same text, new conversation
        XCTAssertEqual(api.searchCalls.last?.cid, "trip-planning")
        XCTAssertNil(api.searchCalls.last?.beforeSeq)         // a fresh first page, no cursor
        XCTAssertEqual(store.searchConv.cid, "trip-planning")
        XCTAssertTrue(store.canLoadMoreConversationHits)

        await store.searchLoadMore()
        XCTAssertEqual(api.searchCalls.last?.cid, "trip-planning")
        XCTAssertEqual(api.searchCalls.last?.beforeSeq, 5)
    }

    /// An explicit conversation switch drops the per-conversation hits *and* their tag, so the
    /// box cannot page before it has been re-filled.
    func testAnExplicitSwitchAlsoDropsTheHitListsConversationTag() async {
        await runConversationSearch()
        store.setQuery("")                                    // no re-run on the switch
        await store.open("recipes")

        XCTAssertTrue(store.searchConv.cid.isEmpty)
        XCTAssertFalse(store.canLoadMoreConversationHits)
    }

    /// Rule 4: the conversation comes from the hit, not from "whatever is open".
    func testJumpUsesTheHitsOwnConversationId() async {
        await store.jumpToHit(Fixture.hit("recipes", 2))
        XCTAssertEqual(api.contextCalls.last?.cid, "recipes")
        XCTAssertEqual(store.cid, "recipes")

        // A hit with no conversation_id (a server that omits it per-conversation) stays put.
        await store.jumpToHit(SearchHit(seq: 4, globalId: 4, role: "user", createdAt: 0,
                                        archived: false, snippetBefore: "", snippetMatch: "x",
                                        snippetAfter: ""))
        XCTAssertEqual(api.contextCalls.last?.cid, "recipes")
    }

    /// Rule 3: a slow `/conversations/A/days` must not paint A's dots on B's calendar.
    func testSlowConversationDaysResponseIsDroppedAfterASwitch() async {
        let entered = Gate(), release = Gate()
        api.daysHandler = { cid in
            if cid == "demo" {
                entered.open()
                await release.wait()
                return [DayEntry(day: "2026-08-10", count: 22, firstSeq: 306)]
            }
            return [DayEntry(day: "2026-08-02", count: 4, firstSeq: 1)]
        }

        let slow = Task { await self.store.loadDays() }
        await entered.wait()
        await store.jumpTo(conversationId: "trip-planning", seq: 3, mode: .center)
        release.open()
        await slow.value

        XCTAssertTrue(store.daysConv.list.isEmpty, "conversation A's days painted over B")
        XCTAssertEqual(store.daysConv.cid, "trip-planning")
    }

    /// The global calendar is conversation-independent (rule 3).
    func testGlobalCalendarSurvivesAnExplicitConversationSwitch() async {
        await store.loadGlobalDays()
        let genBefore = store.daysAll.gen

        await store.open("recipes")

        XCTAssertEqual(store.daysAll.gen, genBefore)
        XCTAssertEqual(store.daysAll.list.count, 1)
        XCTAssertTrue(store.daysConv.list.isEmpty)
        XCTAssertEqual(store.daysConv.cid, "recipes")
    }

    /// §3: an explicit conversation switch does clear the *per-conversation* hits (they were
    /// that conversation's), while the global box is untouched.
    func testExplicitSwitchClearsTheConversationBoxOnly() async {
        await runConversationSearch()
        await runGlobalSearch()
        XCTAssertEqual(store.searchConv.hits.count, 2)
        let globalHits = store.searchAll.hits

        await store.open("recipes")

        XCTAssertTrue(store.searchConv.hits.isEmpty)
        XCTAssertNil(store.searchConv.beforeSeq)
        XCTAssertEqual(store.searchAll.hits, globalHits)
    }

    func testGlobalDayConversationJumpLandsOnTheDaysFirstSeq() async {
        await store.loadGlobalDays()
        let day = store.daysAll.list[0]
        let trip = day.conversations[1]

        await store.jumpToDayConversation(trip)

        XCTAssertEqual(store.cid, "trip-planning")
        XCTAssertEqual(api.contextCalls.last, .init(cid: "trip-planning", anchorSeq: 1,
                                                    before: 0, after: 4))   // 'top' mode
        XCTAssertEqual(store.pendingAnchor?.mode, .top)
    }

    func testScopeControlIsOnlyOfferedWithMoreThanOneConversation() async {
        XCTAssertFalse(store.supportsGlobalScope)
        api.conversationsResult = [
            ConversationSummary(conversationId: "demo", count: 373, firstAt: 1, lastAt: 2),
            ConversationSummary(conversationId: "recipes", count: 4, firstAt: 1, lastAt: 2),
        ]
        await store.bootstrap()
        XCTAssertTrue(store.supportsGlobalScope)
    }
}
