import XCTest
@testable import HistoryCore

/// docs/client-algorithm.md §4 "The scroll-provenance gate" + pitfalls #21/#22.
///
/// The rule lives in `ScrollProvenance` precisely so it can be tested here rather than in a
/// simulator: the view only feeds events in and asks for the decision.
@MainActor
final class ProvenanceTests: XCTestCase {
    /// The list as it looks right after a landing at the top of a long conversation: an edge
    /// sentinel on screen, more to load, nothing in flight. Every "must not page" case below
    /// uses exactly this — a landing at the top *is* near the top.
    let atTopEdge = StreamEdges(topVisible: true, hasMessages: true,
                                        hasMoreBefore: true, hasMoreAfter: true)

    // MARK: the value type

    func testTheGateStartsClosedSoNothingPagesBeforeTheUserTouchesTheList() {
        let gate = ScrollProvenance()
        XCTAssertFalse(gate.userDriving)
        XCTAssertEqual(gate.decide(atTopEdge), .none)
    }

    func testADragAtAnEdgePages() {
        var gate = ScrollProvenance()
        gate.handle(.dragBegan)

        XCTAssertTrue(gate.userDriving)
        XCTAssertEqual(gate.decide(atTopEdge), PagingDecision(loadOlder: true, loadNewer: false))
        XCTAssertEqual(gate.decide(StreamEdges(bottomVisible: true, hasMessages: true, hasMoreAfter: true)),
                       PagingDecision(loadOlder: false, loadNewer: true))
    }

    /// §4 failure mode 2: a drag that stops dead never decelerates, so clearing only on
    /// "momentum end" leaves the flag true forever and the next programmatic scroll pages.
    func testADragThatEndsWithoutMomentumClosesTheGate() {
        var gate = ScrollProvenance()
        gate.handle(.dragBegan)
        gate.handle(.dragEnded)

        XCTAssertFalse(gate.userDriving)
        XCTAssertEqual(gate.decide(atTopEdge), .none)
    }

    /// The coast a gesture caused is still the user's scrolling — until it ends.
    func testMomentumKeepsPagingAndItsEndClosesTheGate() {
        var gate = ScrollProvenance()
        gate.handle(.dragBegan)
        gate.handle(.dragEnded)
        gate.handle(.momentumBegan)
        XCTAssertTrue(gate.decide(atTopEdge).pages)

        gate.handle(.momentumEnded)
        XCTAssertEqual(gate.decide(atTopEdge), .none)
    }

    /// The exact sequence from the review: drag → drag end → *our* scroll must not page.
    func testDragThenDragEndThenAProgrammaticScrollDoesNotPage() {
        var gate = ScrollProvenance()
        gate.handle(.dragBegan)
        gate.handle(.dragEnded)
        gate.handle(.programmaticScroll)

        XCTAssertEqual(gate.decide(atTopEdge), .none)
    }

    /// …and even a gesture still in progress does not license *our* scroll to page.
    func testAProgrammaticScrollDuringAGestureAlsoClosesTheGate() {
        var gate = ScrollProvenance()
        gate.handle(.dragBegan)
        gate.handle(.programmaticScroll)      // e.g. the re-anchor after a prepend

        XCTAssertEqual(gate.decide(atTopEdge), .none)
    }

    func testTheOtherGuardsStillApplyWhileTheUserDrives() {
        var gate = ScrollProvenance()
        gate.handle(.dragBegan)

        var pending = atTopEdge
        pending.anchorPending = true
        XCTAssertEqual(gate.decide(pending), .none, "paging during a landing releases the anchor")

        var empty = atTopEdge
        empty.hasMessages = false
        XCTAssertEqual(gate.decide(empty), .none)

        var busy = atTopEdge
        busy.loadingOlder = true
        busy.loadingNewer = true
        XCTAssertEqual(gate.decide(busy), .none, "re-entrancy guard (pitfall #11)")

        var exhausted = atTopEdge
        exhausted.hasMoreBefore = false
        exhausted.hasMoreAfter = false
        XCTAssertEqual(gate.decide(exhausted), .none)

        var offEdge = atTopEdge
        offEdge.topVisible = false
        offEdge.bottomVisible = false
        XCTAssertEqual(gate.decide(offEdge), .none)
    }

    // MARK: the store, which is what the view actually asks

    private func makeOpenedStore() async -> (HistoryStore, MockAPI, ManualScheduler) {
        let api = MockAPI()
        let scheduler = ManualScheduler()
        let store = makeStore(api, scheduler)
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
                : Fixture.context(anchor: call.anchorSeq!, [3, 4, 5, 6, 7], before: true)
        }
        await store.open("demo")
        return (store, api, scheduler)
    }

    /// pitfall #21, the whole point: opening must not load a page. Even if the user was
    /// dragging a moment ago, `open` closes the gate, and the landing scroll — which reports
    /// "you are at the top" — cannot page.
    func testOpeningNeverPagesEvenWhileTheListReportsTheTopEdge() async {
        let (store, api, scheduler) = await makeOpenedStore()
        store.noteScroll(.dragBegan)                  // the user was scrolling the old stream

        await store.open("demo")
        XCTAssertFalse(store.userDriving)
        // Suppressed while landing…
        XCTAssertEqual(store.pagingDecision(topEdgeVisible: true, bottomEdgeVisible: true), .none)
        scheduler.fire(delay: store.quiet)            // …and still closed once it has landed
        XCTAssertNil(store.pendingAnchor)
        XCTAssertEqual(store.pagingDecision(topEdgeVisible: true, bottomEdgeVisible: true), .none)
        XCTAssertEqual(api.contextCalls.count, 2, "one request per open, no page load")
    }

    /// §4 failure mode 1: the settle step positions the list and nothing else. It also leaves
    /// the gate closed, so the sentinel that materialises under the landing cannot page.
    func testTheSettleStepPositionsTheListAndNeverPages() async {
        let (store, api, scheduler) = await makeOpenedStore()
        store.noteScroll(.dragBegan)                  // pretend a stray gesture opened the gate
        store.layoutChanged()
        scheduler.fire(delay: store.quiet)            // the settle correction

        XCTAssertNil(store.pendingAnchor)             // landing finished
        XCTAssertFalse(store.userDriving)             // …by our own scrolling
        XCTAssertEqual(store.pagingDecision(topEdgeVisible: true, bottomEdgeVisible: true), .none)
        XCTAssertEqual(api.contextCalls.count, 1, "the settle step paged")
    }

    func testJumpingClosesTheGateToo() async {
        let (store, _, _) = await makeOpenedStore()
        store.noteScroll(.dragBegan)

        await store.jumpTo(seq: 5, mode: .center)

        XCTAssertFalse(store.userDriving)
        XCTAssertEqual(store.pagingDecision(topEdgeVisible: true, bottomEdgeVisible: false), .none)
    }

    /// And the flip side: once the landing is over, a real drag at the top edge does page.
    func testADragAtTheTopEdgeAfterTheLandingPages() async {
        let (store, api, scheduler) = await makeOpenedStore()
        scheduler.fire(delay: store.quiet)            // landing done, anchor released

        store.noteScroll(.dragBegan)
        let decision = store.pagingDecision(topEdgeVisible: true, bottomEdgeVisible: false)
        XCTAssertEqual(decision, PagingDecision(loadOlder: true, loadNewer: false))

        if decision.loadOlder { await store.loadOlder() }
        XCTAssertEqual(api.contextCalls.count, 2)
        XCTAssertEqual(store.messages.map(\.seq), [3, 4, 5, 6, 7, 8, 9, 10])
    }
}

// MARK: - flick coasting (iOS 17 has no momentum callback; see HistoryStore.momentumGrace)

extension ProvenanceTests {
    func testAFlickKeepsTheGateOpenAfterTheFingerLifts() {
        var p = ScrollProvenance()
        p.handle(.dragBegan)
        p.handle(.dragEndedCoasting)
        XCTAssertTrue(p.userDriving, "a coast the user caused must still be able to page")
        XCTAssertTrue(p.decide(atTopEdge).loadOlder)
    }

    func testTheCoastEndsTheGate() {
        var p = ScrollProvenance()
        p.handle(.dragBegan)
        p.handle(.dragEndedCoasting)
        p.handle(.momentumEnded)          // scroll-phase .idle, or the store's grace timeout
        XCTAssertFalse(p.userDriving)
        XCTAssertFalse(p.decide(atTopEdge).loadOlder)
    }

    func testADragThatStopsDeadClosesTheGateImmediately() {
        var p = ScrollProvenance()
        p.handle(.dragBegan)
        p.handle(.dragEnded)
        XCTAssertFalse(p.userDriving)
    }

    func testOurOwnScrollClosesTheGateEvenMidCoast() {
        var p = ScrollProvenance()
        p.handle(.dragBegan)
        p.handle(.dragEndedCoasting)
        p.handle(.programmaticScroll)
        XCTAssertFalse(p.userDriving, "a landing during a coast must not be treated as the user")
    }
}
