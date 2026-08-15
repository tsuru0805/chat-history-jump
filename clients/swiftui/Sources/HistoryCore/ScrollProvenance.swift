import Foundation

// docs/client-algorithm.md §4 "The scroll-provenance gate" (and pitfalls #21/#22), typed out.
//
// The whole point of this file is that the paging decision is a *pure function* of two things —
// whether the user is driving the scroll, and what the edges of the list look like — so it can
// be tested without a scroll view, a simulator or a gesture. `HistoryStreamView` owns no part
// of the rule: it only feeds events in (`HistoryStore.noteScroll`) and asks
// (`HistoryStore.pagingDecision`).

/// §4: the one explicit boolean that separates the user's scrolling from ours.
///
/// Every platform reports a programmatic scroll through the same channel as a real one, so
/// "am I near the top" is never enough — the landing scroll of `open()` is *also* near the top.
/// Guessing from event types is what shipped the bug; this is the model that replaces it.
public struct ScrollProvenance: Equatable, Sendable {
    /// What the view observes, mapped onto the doc's four lines.
    public enum Event: Equatable, Sendable {
        /// A real gesture began (or continued): drag / wheel / touch start.
        case dragBegan
        /// The gesture ended and nothing is coasting.
        case dragEnded
        /// The gesture ended fast enough that the list will coast (a flick). The gate stays
        /// open so the momentum that *the user* caused can still page — but only until
        /// `momentumEnded` (or the caller's grace timeout) says the coast is over. Without
        /// this, a flick to the top on a platform with no momentum callback (iOS 17's
        /// drag-only path) silently cannot page, which is a behaviour split with the other
        /// clients.
        case dragEndedCoasting
        /// The coast that gesture caused started (iOS deceleration).
        case momentumBegan
        /// …and is over.
        case momentumEnded
        /// About to scroll the list ourselves: `open`, `jumpTo`, the settle correction, the
        /// re-anchor after a prepend. Our own scrolling never pages.
        case programmaticScroll
    }

    /// False initially: nothing pages until the user has actually touched the list.
    public private(set) var userDriving = false

    public init() {}

    public mutating func handle(_ event: Event) {
        switch event {
        case .dragBegan, .momentumBegan, .dragEndedCoasting:
            userDriving = true
        case .dragEnded, .momentumEnded, .programmaticScroll:
            // Clear on *both* endings: a drag that stops dead never decelerates, and a flag
            // left at `true` makes the next programmatic scroll page (§4, failure mode 2).
            userDriving = false
        }
    }

    /// §4 `maybePage()` — the complete rule, with the provenance gate first.
    public func decide(_ edges: StreamEdges) -> PagingDecision {
        guard userDriving else { return .none }          // our own scrolling never pages
        guard edges.hasMessages, !edges.anchorPending else { return .none }
        return PagingDecision(
            loadOlder: edges.topVisible && edges.hasMoreBefore && !edges.loadingOlder,
            loadNewer: edges.bottomVisible && edges.hasMoreAfter && !edges.loadingNewer
        )
    }
}

/// Everything the paging rule reads about the list, as a value.
public struct StreamEdges: Equatable, Sendable {
    /// The 1 pt sentinel above the first row is on screen (a scroll-position threshold, not a
    /// row's `onAppear` — pitfall #22).
    public var topVisible: Bool
    public var bottomVisible: Bool
    public var hasMessages: Bool
    /// A landing is still in progress (§4). Paging during it would release the anchor.
    public var anchorPending: Bool
    public var hasMoreBefore: Bool
    public var hasMoreAfter: Bool
    public var loadingOlder: Bool
    public var loadingNewer: Bool

    public init(topVisible: Bool = false,
                bottomVisible: Bool = false,
                hasMessages: Bool = false,
                anchorPending: Bool = false,
                hasMoreBefore: Bool = false,
                hasMoreAfter: Bool = false,
                loadingOlder: Bool = false,
                loadingNewer: Bool = false) {
        self.topVisible = topVisible
        self.bottomVisible = bottomVisible
        self.hasMessages = hasMessages
        self.anchorPending = anchorPending
        self.hasMoreBefore = hasMoreBefore
        self.hasMoreAfter = hasMoreAfter
        self.loadingOlder = loadingOlder
        self.loadingNewer = loadingNewer
    }
}

/// The outcome of `ScrollProvenance.decide` — which page loader (if any) the view should start.
public struct PagingDecision: Equatable, Sendable {
    public let loadOlder: Bool
    public let loadNewer: Bool

    public init(loadOlder: Bool, loadNewer: Bool) {
        self.loadOlder = loadOlder
        self.loadNewer = loadNewer
    }

    public static let none = PagingDecision(loadOlder: false, loadNewer: false)
    public var pages: Bool { loadOlder || loadNewer }
}
