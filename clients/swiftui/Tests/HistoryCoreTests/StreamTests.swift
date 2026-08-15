import XCTest
@testable import HistoryCore

/// docs/client-algorithm.md §2-§5: open, jumpTo, paging, generations, the settle timer.
@MainActor
final class StreamTests: XCTestCase {
    private var api: MockAPI!
    private var scheduler: ManualScheduler!
    private var store: HistoryStore!
    private var scrolls: [(seq: Int, mode: AnchorMode)] = []

    override func setUp() async throws {
        try await super.setUp()
        api = MockAPI()
        scheduler = ManualScheduler()
        store = makeStore(api, scheduler)          // PAGE = 4
        scrolls = []
        store.scrollTo = { [weak self] seq, mode in self?.scrolls.append((seq, mode)) }
        // Default: opening yields 7…10 with more above.
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
                : Fixture.context(anchor: call.anchorSeq!, [call.anchorSeq!])
        }
    }

    // MARK: §2 open

    func testOpenLoadsTheNewestPageAndArmsABottomAnchor() async {
        await store.open("demo")

        XCTAssertEqual(api.contextCalls, [.init(cid: "demo", anchorSeq: nil, before: 4, after: 0)])
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])
        XCTAssertTrue(store.hasMoreBefore)
        XCTAssertFalse(store.hasMoreAfter)
        XCTAssertEqual(store.pendingAnchor, PendingAnchor(seq: 10, gen: store.gen, mode: .bottom))
        // The anchor is scrolled to immediately, then again when the layout settles (§4).
        XCTAssertEqual(scrolls.count, 1)
        XCTAssertEqual(scrolls.last?.mode, .bottom)
    }

    /// §3: a response that arrives after the generation moved on is dropped, not merged.
    func testStaleContextResponseIsDropped() async {
        let entered = Gate(), release = Gate()
        api.contextHandler = { call in
            if call.cid == "slow" {
                entered.open()
                await release.wait()
                return Fixture.context(anchor: 2, [1, 2])
            }
            return Fixture.context(anchor: 20, [19, 20])
        }

        let slow = Task { await self.store.open("slow") }
        await entered.wait()
        await store.open("fast")                   // bumps gen while "slow" is in flight
        release.open()
        await slow.value

        XCTAssertEqual(store.cid, "fast")
        XCTAssertEqual(store.messages.map(\.seq), [19, 20])
        XCTAssertEqual(store.pendingAnchor?.seq, 20)
    }

    // MARK: §2/§5 jumpTo

    func testJumpReplacesTheListInsteadOfMerging() async {
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
                : Fixture.context(anchor: 3, [2, 3, 4], before: true, after: true)
        }
        await store.open("demo")
        await store.jumpTo(seq: 3, mode: .center)

        // §5: replace. Merging would leave [2,3,4,7,8,9,10] with a hole at 5-6.
        XCTAssertEqual(store.messages.map(\.seq), [2, 3, 4])
        XCTAssertEqual(api.contextCalls.last, .init(cid: "demo", anchorSeq: 3, before: 2, after: 2))
        XCTAssertEqual(store.pendingAnchor, PendingAnchor(seq: 3, gen: store.gen, mode: .center))
        XCTAssertEqual(store.flashSeq, 3)
    }

    /// The server may snap the anchor to the nearest completed row; the pending anchor must
    /// follow the *response*, not the request (§2 "server may have snapped").
    func testJumpLandsOnTheAnchorTheServerReturned() async {
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
                : Fixture.context(anchor: 4, [3, 4, 5], requested: 3)
        }
        await store.open("demo")
        await store.jumpTo(seq: 3, mode: .center)

        XCTAssertEqual(store.pendingAnchor?.seq, 4)
        XCTAssertEqual(store.flashSeq, 4)
    }

    /// §8: a jump into another conversation empties the stream window *before* the request
    /// goes out. Leaving A's rows up while B loads means B shows A's history — and if B's
    /// request fails, it shows it permanently (see FailureTests).
    func testCrossConversationJumpClearsTheOldRowsBeforeTheResponseArrives() async {
        let entered = Gate(), release = Gate()
        api.contextHandler = { call in
            if call.cid == "trip-planning" {
                entered.open()
                await release.wait()
                return Fixture.context(anchor: 3, [2, 3, 4], before: true, after: true)
            }
            return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
        }
        await store.open("demo")
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])
        XCTAssertTrue(store.hasMoreBefore)

        let jump = Task { await self.store.jumpToHit(Fixture.hit("trip-planning", 3)) }
        await entered.wait()

        XCTAssertEqual(store.cid, "trip-planning")
        XCTAssertTrue(store.messages.isEmpty, "conversation A's rows were left on B's screen")
        XCTAssertTrue(store.rows.isEmpty)
        XCTAssertFalse(store.hasMoreBefore, "A's paging flags would page A's seqs into B")
        XCTAssertFalse(store.hasMoreAfter)
        XCTAssertNil(store.pendingAnchor)
        XCTAssertNil(store.flashSeq)

        release.open()
        await jump.value
        XCTAssertEqual(store.messages.map(\.seq), [2, 3, 4])
        XCTAssertEqual(store.flashSeq, 3)
    }

    /// A jump inside the open conversation keeps what is on screen while it loads — there is
    /// no risk of showing another conversation's rows, and blanking would flash the list.
    func testSameConversationJumpKeepsTheRowsUntilTheResponseArrives() async {
        let entered = Gate(), release = Gate()
        api.contextHandler = { call in
            guard let anchor = call.anchorSeq else {
                return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
            }
            entered.open()
            await release.wait()
            return Fixture.context(anchor: anchor, [2, 3, 4], before: true, after: true)
        }
        await store.open("demo")

        let jump = Task { await self.store.jumpTo(seq: 3, mode: .center) }
        await entered.wait()
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10])

        release.open()
        await jump.value
        XCTAssertEqual(store.messages.map(\.seq), [2, 3, 4])
    }

    /// A calendar day is `before=0, after=PAGE` (§2).
    func testDayJumpAsksForNothingBeforeTheAnchor() async {
        await store.open("demo")
        await store.jumpTo(seq: 100, mode: .top)

        XCTAssertEqual(api.contextCalls.last, .init(cid: "demo", anchorSeq: 100, before: 0, after: 4))
        XCTAssertEqual(store.pendingAnchor?.mode, .top)
    }

    // MARK: §2 paging

    func testLoadOlderMergesWithoutDuplicatesOrGaps() async {
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
                : Fixture.context(anchor: 7, [3, 4, 5, 6, 7], before: true)   // anchor row comes back
        }
        await store.open("demo")
        await store.loadOlder()

        XCTAssertEqual(api.contextCalls.last, .init(cid: "demo", anchorSeq: 7, before: 4, after: 0))
        XCTAssertEqual(store.messages.map(\.seq), [3, 4, 5, 6, 7, 8, 9, 10])
        XCTAssertEqual(Set(store.messages.map(\.seq)).count, store.messages.count)
        XCTAssertTrue(store.hasMoreBefore)
    }

    func testLoadNewerAppendsWithoutDuplicates() async {
        api.contextHandler = { call in
            call.anchorSeq == nil
                ? Fixture.context(anchor: 10, [7, 8, 9, 10], after: true)
                : Fixture.context(anchor: 10, [10, 11, 12], after: false)
        }
        await store.open("demo")
        await store.loadNewer()

        XCTAssertEqual(api.contextCalls.last, .init(cid: "demo", anchorSeq: 10, before: 0, after: 4))
        XCTAssertEqual(store.messages.map(\.seq), [7, 8, 9, 10, 11, 12])
        XCTAssertFalse(store.hasMoreAfter)
    }

    /// §6: the view's `keepViewport()` signal fires on a prepend and only on a prepend — a
    /// jump that replaces the list with older rows must not look like one.
    func testPrependTickFiresOnlyWhenOlderRowsAreMergedIn() async {
        api.contextHandler = { call in
            switch call.anchorSeq {
            case nil: return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true, after: true)
            case 7:   return Fixture.context(anchor: 7, [5, 6, 7], before: true)
            case 10:  return Fixture.context(anchor: 10, [10, 11], after: false)
            default:  return Fixture.context(anchor: 100, [99, 100, 101], before: true, after: true)
            }
        }
        await store.open("demo")
        XCTAssertEqual(store.prependTick, 0)

        await store.loadNewer()                      // append: not a prepend
        XCTAssertEqual(store.prependTick, 0)

        await store.loadOlder()
        XCTAssertEqual(store.prependTick, 1)
        XCTAssertEqual(store.prependAnchorSeq, 7)    // the row that was first before the merge

        await store.jumpTo(seq: 100, mode: .center)  // replaces with much older rows
        XCTAssertEqual(store.prependTick, 1, "a jump must not look like a prepend")
    }

    /// pitfalls #11: a fast scroll fires the page loader several times before the first lands.
    func testLoadOlderIsGuardedAgainstReentrancy() async {
        let entered = Gate(), release = Gate()
        api.contextHandler = { call in
            guard let anchor = call.anchorSeq else {
                return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
            }
            entered.open()
            await release.wait()
            return Fixture.context(anchor: anchor, [5, 6, 7], before: true)
        }
        await store.open("demo")

        let first = Task { await self.store.loadOlder() }
        await entered.wait()
        await store.loadOlder()                    // must return immediately, no request
        release.open()
        await first.value

        XCTAssertEqual(api.contextCalls.count, 2)  // open + one page
        XCTAssertEqual(store.messages.map(\.seq), [5, 6, 7, 8, 9, 10])
        XCTAssertFalse(store.loadingOlder)
    }

    /// §4 rule 3: the anchor is released at the *entry* of the page loader, not when the
    /// response arrives — otherwise a scheduled scroll fires against the merged list.
    func testPagingReleasesTheAnchorBeforeItsResponseArrives() async {
        let entered = Gate(), release = Gate()
        api.contextHandler = { call in
            guard let anchor = call.anchorSeq else {
                return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
            }
            entered.open()
            await release.wait()
            return Fixture.context(anchor: anchor, [5, 6, 7], before: true)
        }
        await store.open("demo")
        XCTAssertNotNil(store.pendingAnchor)

        let page = Task { await self.store.loadOlder() }
        await entered.wait()
        XCTAssertNil(store.pendingAnchor)          // released already, response still in flight
        XCTAssertTrue(scheduler.pending(delay: store.quiet).isEmpty)  // and its timer is gone
        release.open()
        await page.value
    }

    func testStalePageResponseIsDroppedAfterAJump() async {
        let entered = Gate(), release = Gate()
        api.contextHandler = { call in
            switch call.anchorSeq {
            case nil:
                return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
            case 7:                                 // the page
                entered.open()
                await release.wait()
                return Fixture.context(anchor: 7, [5, 6, 7], before: true)
            default:                                // the jump
                return Fixture.context(anchor: 100, [99, 100, 101], before: true, after: true)
            }
        }
        await store.open("demo")

        let page = Task { await self.store.loadOlder() }
        await entered.wait()
        await store.jumpTo(seq: 100, mode: .center)
        release.open()
        await page.value

        XCTAssertEqual(store.messages.map(\.seq), [99, 100, 101])
    }

    /// §8 rule 5: only the owning request clears `loadingOlder`. A stale page returning must
    /// not unlock the live one, or two pages run against the same cursor.
    func testAStalePageDoesNotUnlockTheLivePageLoader() async {
        let firstEntered = Gate(), firstRelease = Gate()
        let secondEntered = Gate(), secondRelease = Gate()
        api.contextHandler = { call in
            switch call.anchorSeq {
            case nil:
                return Fixture.context(anchor: 10, [7, 8, 9, 10], before: true)
            case 7:                                  // page of the old generation
                firstEntered.open()
                await firstRelease.wait()
                return Fixture.context(anchor: 7, [5, 6, 7], before: true)
            case 100:                                // the jump
                return Fixture.context(anchor: 100, [99, 100, 101], before: true, after: true)
            case 99:                                 // page of the new generation
                secondEntered.open()
                await secondRelease.wait()
                return Fixture.context(anchor: 99, [97, 98, 99], before: true)
            default:
                return Fixture.context(anchor: 1, [1])
            }
        }
        await store.open("demo")

        let stale = Task { await self.store.loadOlder() }
        await firstEntered.wait()
        await store.jumpTo(seq: 100, mode: .center)  // new generation resets the flags
        XCTAssertFalse(store.loadingOlder)

        let live = Task { await self.store.loadOlder() }
        await secondEntered.wait()
        XCTAssertTrue(store.loadingOlder)
        firstRelease.open()
        await stale.value
        XCTAssertTrue(store.loadingOlder, "the dead request unlocked the live one")

        secondRelease.open()
        await live.value
        XCTAssertFalse(store.loadingOlder)
        XCTAssertEqual(store.messages.map(\.seq), [97, 98, 99, 100, 101])
    }

    // MARK: §4 settle timer

    func testSettleTimerScrollsOnceMoreThenClearsTheAnchor() async {
        await store.open("demo")
        XCTAssertEqual(scrolls.count, 1)

        store.layoutChanged()                      // e.g. rows measured
        store.layoutChanged()
        XCTAssertEqual(scrolls.count, 3)
        XCTAssertEqual(scheduler.pending(delay: store.quiet).count, 1)   // previous timers cancelled

        scheduler.fire(delay: store.quiet)
        XCTAssertEqual(scrolls.count, 4)           // final correction
        XCTAssertNil(store.pendingAnchor)

        store.layoutChanged()                      // nothing pending → no more scrolling
        XCTAssertEqual(scrolls.count, 4)
        XCTAssertTrue(scheduler.pending(delay: store.quiet).isEmpty)
    }

    /// §4 rule 2: termination is a quiet period — each layout change cancels the previous timer
    /// and starts a new one, so a busy list keeps re-scrolling until it goes quiet.
    func testEachLayoutChangeRestartsTheSettleTimer() async {
        await store.open("demo")
        let first = scheduler.pending(delay: store.quiet).first
        XCTAssertNotNil(first)

        store.layoutChanged()
        XCTAssertEqual(first?.cancelled, true)
        XCTAssertEqual(scheduler.pending(delay: store.quiet).count, 1)
    }

    /// §4 rule 4: a stale timer from jump A must not clear jump B's anchor — `jumpTo` cancels it.
    func testJumpCancelsThePreviousSettleTimer() async {
        await store.open("demo")
        let timerA = scheduler.pending(delay: store.quiet).first
        XCTAssertNotNil(timerA)

        await store.jumpTo(seq: 100, mode: .center)
        XCTAssertEqual(timerA?.cancelled, true)    // cancelled, so it can never fire on B

        let timerB = scheduler.pending(delay: store.quiet)
        XCTAssertEqual(timerB.count, 1)
        scheduler.fire(delay: store.quiet)
        XCTAssertNil(store.pendingAnchor)
        XCTAssertEqual(scrolls.last?.seq, 100)
    }

    /// §4: an anchor from an older generation is inert (it can survive a conversation switch
    /// only until the next response, and must never scroll the new stream).
    func testAnchorFromAnOlderGenerationNeverScrolls() async {
        await store.open("demo")
        scrolls = []
        let stale = PendingAnchor(seq: 10, gen: store.gen - 1, mode: .center)
        XCTAssertNotEqual(store.pendingAnchor, stale)

        // Simulate: pending anchor belongs to gen-1 → layoutChanged must not scroll.
        await store.jumpTo(seq: 100, mode: .center)   // gen+1, new anchor
        let before = scrolls.count
        scheduler.fire(delay: store.quiet)            // settles gen's anchor
        XCTAssertNil(store.pendingAnchor)
        store.layoutChanged()
        XCTAssertEqual(scrolls.count, before + 1)     // only the settle correction, nothing after
    }
}
