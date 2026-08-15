import Foundation
import Observation

// docs/client-algorithm.md, typed out. Section numbers in comments refer to that file.
//
// This type knows nothing about SwiftUI: the only platform-specific call, `scrollTo(seq, mode)`,
// is a closure the view installs (§4 "the only platform-specific call"), and the clock is
// injected (`WorkScheduler`) so the settle timer and the debounce are unit-testable.

/// §1 `pendingAnchor.mode`
public enum AnchorMode: Equatable, Sendable {
    /// search hit → row mid-viewport
    case center
    /// calendar day → row at the top
    case top
    /// open → scroll to the end
    case bottom
}

/// §1 `pendingAnchor` — the row to land on once layout settles.
public struct PendingAnchor: Equatable, Sendable {
    public let seq: Int
    public let gen: Int
    public let mode: AnchorMode
    public init(seq: Int, gen: Int, mode: AnchorMode) {
        self.seq = seq; self.gen = gen; self.mode = mode
    }
}

/// §8 `search.scope` — which of the two search/calendar boxes the UI is showing.
public enum SearchScope: String, Equatable, CaseIterable, Sendable {
    /// `/conversations/{cid}/search` + `/conversations/{cid}/days`
    case conversation
    /// `/search` + `/days`
    case all
}

/// §8 `search.conv` — cursor is an **int** (`before_seq`).
public struct ConversationSearchState: Equatable, Sendable {
    public var gen = 0
    /// Which conversation these hits were fetched for (§8 rule 4 / pitfall #23). The list
    /// survives a cross-conversation jump, but its `beforeSeq` belongs to *this* cid, so
    /// `loadMore` is refused while it differs from `stream.cid`. Empty until a search succeeds.
    public var cid = ""
    public var query = ""
    public var hits: [SearchHit] = []
    public var hasMore = false
    public var beforeSeq: Int? = nil
    public var loading = false
    public var error: String? = nil
    public init() {}
}

/// §8 `search.all` — cursor is an **opaque string** (`next_cursor`), passed back verbatim.
public struct GlobalSearchState: Equatable, Sendable {
    public var gen = 0
    public var query = ""
    public var hits: [SearchHit] = []
    public var hasMore = false
    public var cursor: String? = nil
    public var loading = false
    public var error: String? = nil
    public init() {}
}

/// §8 `days.conv` — belongs to a `cid` (rule 3).
public struct DaysState: Equatable, Sendable {
    public var gen = 0
    public var cid = ""
    public var list: [DayEntry] = []
    public var loading = false
    public var error: String? = nil
    public init() {}
}

/// §8 `days.all` — conversation-independent; survives every switch (rule 3).
public struct GlobalDaysState: Equatable, Sendable {
    public var gen = 0
    public var list: [GlobalDayEntry] = []
    public var loading = false
    public var error: String? = nil
    public init() {}
}

/// Read-only projection of whichever search box the scope selects, so views do not branch.
public struct DisplayedSearch: Equatable, Sendable {
    public let query: String
    public let hits: [SearchHit]
    public let hasMore: Bool
    public let loading: Bool
    public let error: String?
}

@MainActor
@Observable
public final class HistoryStore {
    // Constants used by the reference clients (§1).
    public let page: Int
    public let debounce: TimeInterval
    public let quiet: TimeInterval
    public let flashDuration: TimeInterval
    public let searchLimit = 20

    // MARK: §1 / §8 `stream`

    public private(set) var cid: String = ""
    public private(set) var gen = 0
    /// Sorted by seq ascending, unique by seq.
    public private(set) var messages: [Message] = []
    /// `messages` with day dividers interleaved (§7). Rebuilt whenever `messages` or the
    /// tz/day-start change.
    public private(set) var rows: [StreamRow] = []
    public private(set) var hasMoreBefore = false
    public private(set) var hasMoreAfter = false
    public private(set) var loadingOlder = false
    public private(set) var loadingNewer = false
    /// True while `open` / `jumpTo` are in flight (UI spinner only; not part of the algorithm).
    public private(set) var loadingStream = false
    public private(set) var pendingAnchor: PendingAnchor?
    /// Row to highlight after a jump (§2 `flash`), cleared after `flashDuration`.
    public private(set) var flashSeq: Int?
    /// Bumped once per **prepend** (and never by a jump or an append): the view's
    /// `keepViewport()` signal (§2 `loadOlder`, §6). A plain "did `messages.first` change"
    /// check cannot tell a prepend from a jump that replaced the list with older rows.
    public private(set) var prependTick = 0
    /// The row that was first *before* that prepend — i.e. the row the user was looking at,
    /// since paging is only triggered from the top edge. The view re-anchors to it (§6).
    public private(set) var prependAnchorSeq: Int?

    // MARK: §8 the other three boxes

    /// Which search/calendar the UI shows. The stream is always one conversation.
    public private(set) var scope: SearchScope = .conversation
    public private(set) var searchConv = ConversationSearchState()
    public private(set) var searchAll = GlobalSearchState()
    public private(set) var daysConv = DaysState()
    public private(set) var daysAll = GlobalDaysState()

    public private(set) var conversations: [ConversationSummary] = []
    public private(set) var keyer = DayKeyer(timeZone: .current, dayStartHour: 0)
    public private(set) var lastError: String?

    /// §4 `scrollTo(seq, mode)` — installed by the view. Idempotent by contract; called on
    /// every layout change while an anchor is pending and once more when the settle timer fires.
    @ObservationIgnored public var scrollTo: ((Int, AnchorMode) -> Void)?

    /// §4 "the scroll-provenance gate". Not observed: it changes many times per gesture and
    /// nothing renders from it — the view asks `pagingDecision(...)` at the moment it matters.
    @ObservationIgnored private var provenance = ScrollProvenance()
    @ObservationIgnored private var momentumGraceTask: Task<Void, Never>?

    @ObservationIgnored private let api: HistoryAPI
    @ObservationIgnored private let scheduler: WorkScheduler
    @ObservationIgnored private var settleWork: ScheduledWork?
    /// One debounce per box (§8: four independent boxes). A shared timer would let a keystroke
    /// in one scope cancel the other box's pending request.
    @ObservationIgnored private var debounceConvWork: ScheduledWork?
    @ObservationIgnored private var debounceAllWork: ScheduledWork?
    @ObservationIgnored private var flashWork: ScheduledWork?
    @ObservationIgnored private let locale: Locale
    /// The debounced search request the last keystroke / scope switch started, if any. The UI
    /// never needs it; tests await it instead of sleeping.
    @ObservationIgnored public private(set) var searchTask: Task<Void, Never>?

    public init(api: HistoryAPI,
                scheduler: WorkScheduler,
                page: Int = 40,
                debounce: TimeInterval = 0.300,
                quiet: TimeInterval = 0.160,
                flashDuration: TimeInterval = 1.6,
                locale: Locale = .current) {
        self.api = api
        self.scheduler = scheduler
        self.page = page
        self.debounce = debounce
        self.quiet = quiet
        self.flashDuration = flashDuration
        self.locale = locale
    }

    /// The scope control is hidden when the backend has a single conversation (§8, last line).
    public var supportsGlobalScope: Bool { conversations.count > 1 }

    // MARK: - §4 the scroll-provenance gate

    /// True while a real gesture (or the momentum it caused) is driving the list. Exposed for
    /// tests and diagnostics; the view never branches on it directly.
    public var userDriving: Bool { provenance.userDriving }

    /// The iOS 17 fallback for "momentum ended": nothing reports the end of a coast, so close
    /// the gate on a timer instead. On iOS 18+ the scroll-phase API delivers `.idle` first and
    /// this task is cancelled by the next event.
    private func startMomentumGrace() {
        momentumGraceTask?.cancel()
        momentumGraceTask = Task { [weak self] in
            try? await Task.sleep(for: Self.momentumGrace)
            guard !Task.isCancelled, let self else { return }
            self.provenance.handle(.momentumEnded)
        }
    }

    /// The view feeds gesture / scroll-phase events in here. Programmatic scrolls the store
    /// performs itself (`open`, `jumpTo`, the settle correction) clear the flag on their own;
    /// a programmatic scroll the *view* performs (the re-anchor after a prepend) reports
    /// `.programmaticScroll` through this method.
    /// How long the gate stays open after a flick when the platform never reports the coast
    /// (iOS 17: no scroll-phase API). Long enough for deceleration to reach an edge, short
    /// enough that a later programmatic scroll cannot sneak through — and every programmatic
    /// scroll closes the gate explicitly anyway.
    static let momentumGrace: Duration = .milliseconds(600)

    deinit {
        momentumGraceTask?.cancel()   // the grace task must not outlive the store
    }

    public func noteScroll(_ event: ScrollProvenance.Event) {
        provenance.handle(event)
        if case .dragEndedCoasting = event {
            startMomentumGrace()
        } else {
            momentumGraceTask?.cancel()
            momentumGraceTask = nil
        }
    }

    /// §4 `maybePage()`: the decision, so the view contains no part of the rule. Everything it
    /// reads — the gate, the pending anchor, `hasMore*`, the re-entrancy flags — lives here.
    public func pagingDecision(topEdgeVisible: Bool, bottomEdgeVisible: Bool) -> PagingDecision {
        provenance.decide(StreamEdges(topVisible: topEdgeVisible,
                                      bottomVisible: bottomEdgeVisible,
                                      hasMessages: !messages.isEmpty,
                                      anchorPending: pendingAnchor != nil,
                                      hasMoreBefore: hasMoreBefore,
                                      hasMoreAfter: hasMoreAfter,
                                      loadingOlder: loadingOlder,
                                      loadingNewer: loadingNewer))
    }

    /// What the search UI renders — the box `scope` selects, nothing else.
    public var displayedSearch: DisplayedSearch {
        switch scope {
        case .conversation:
            return DisplayedSearch(query: searchConv.query, hits: searchConv.hits,
                                   hasMore: searchConv.hasMore, loading: searchConv.loading,
                                   error: searchConv.error)
        case .all:
            return DisplayedSearch(query: searchAll.query, hits: searchAll.hits,
                                   hasMore: searchAll.hasMore, loading: searchAll.loading,
                                   error: searchAll.error)
        }
    }

    // MARK: - bootstrap (health + conversations, then open)

    /// Loads `/health` (tz + day start for §7) and `/conversations`, then opens
    /// `preferredCid` or the newest conversation.
    public func bootstrap(preferredCid: String? = nil) async {
        let health = try? await api.health()
        let convs = try? await api.conversations()
        if let health {
            applyHealth(health)
        } else {
            lastError = "Could not reach the server (/health)."
        }
        if let convs { conversations = convs }
        let target = preferredCid ?? conversations.first?.conversationId ?? "demo"
        await open(target)
    }

    public func applyHealth(_ health: Health) {
        let tz = TimeZone(identifier: health.tz) ?? .current
        keyer = DayKeyer(timeZone: tz, dayStartHour: health.dayStartHour)
        rows = StreamRows.build(messages, keyer: keyer, locale: locale)
    }

    // MARK: - §2 open(cid)

    /// Explicit conversation switch (the picker) — a fresh stream at the newest message.
    ///
    /// What is reset: the stream box (including its `loading*` flags, §8 rule 5, so the new
    /// generation owns them), `days.conv` (§8 rule 3) and `search.conv` (§3 "a conversation
    /// switch bumps search.gen" — those hits were this conversation's).
    /// What survives: `search.all` and `days.all` — neither belongs to a `cid` (§8 rule 3/4).
    public func open(_ newCid: String) async {
        gen += 1
        let g = gen
        cid = newCid
        noteScroll(.programmaticScroll)         // §4: a landing is ours, not the user's
        cancelSettle()
        setMessages([])
        hasMoreBefore = false
        hasMoreAfter = false
        loadingOlder = false
        loadingNewer = false
        pendingAnchor = nil
        clearFlash()
        lastError = nil
        resetConversationSearch(rerun: true)
        resetConversationDays(for: newCid)

        loadingStream = true
        do {
            let resp = try await api.context(cid: newCid, anchorSeq: nil, before: page, after: 0)
            guard g == gen else { return }            // user already moved on
            setMessages(resp.messages)
            hasMoreBefore = resp.hasMoreBefore
            hasMoreAfter = resp.hasMoreAfter
            pendingAnchor = PendingAnchor(seq: resp.anchorSeq, gen: g, mode: .bottom)
            loadingStream = false
            layoutChanged()                            // arm the settle timer even if layout never reports
        } catch {
            guard g == gen else { return }
            loadingStream = false
            lastError = Self.describe(error, emptyHint: "This conversation has no messages.")
        }
    }

    // MARK: - §2 / §8 jumpTo(conversationId, seq, mode)

    /// Jump inside the open conversation (a per-conversation hit, or a day in the
    /// per-conversation calendar).
    public func jumpTo(seq: Int, mode: AnchorMode) async {
        await jumpTo(conversationId: nil, seq: seq, mode: mode)
    }

    /// §8 `jumpTo(conversationId, seq, mode)`. Switching `cid` bumps `stream.gen` exactly like
    /// a jump does — one bump covers switch + jump — and drops **only** `days.conv`. Both hit
    /// lists and `days.all` are left alone: the user usually wants the next hit, which may live
    /// in yet another conversation (§8 rules 3 and 4).
    ///
    /// A switch also empties the stream window *before* the request goes out: those rows were
    /// conversation A's, and if B's `context` fails they would otherwise stay on screen forever
    /// under B's name — a conversation permanently displaying another one's messages.
    public func jumpTo(conversationId: String?, seq: Int, mode: AnchorMode) async {
        let target = (conversationId?.isEmpty == false) ? conversationId! : cid
        if target != cid {
            cid = target                               // switch first
            resetConversationDays(for: target)         // §8 rule 3
            setMessages([])                            // A's rows are not B's
            hasMoreBefore = false
            hasMoreAfter = false
            prependAnchorSeq = nil
            clearFlash()                               // A's highlighted row is gone with it
        }
        gen += 1                                       // one bump covers switch + jump
        let g = gen
        noteScroll(.programmaticScroll)         // §4: the landing is ours
        cancelSettle()                                 // §4 rule 4
        pendingAnchor = nil                            // A's anchor cannot land in B
        loadingOlder = false                           // §8 rule 5: the new generation owns them
        loadingNewer = false
        lastError = nil
        let before = mode == .top ? 0 : page / 2
        let after = mode == .top ? page : page / 2
        loadingStream = true
        do {
            let resp = try await api.context(cid: target, anchorSeq: seq, before: before, after: after)
            guard g == gen else { return }
            setMessages(resp.messages)                 // §5 REPLACE, don't merge
            hasMoreBefore = resp.hasMoreBefore
            hasMoreAfter = resp.hasMoreAfter
            pendingAnchor = PendingAnchor(seq: resp.anchorSeq, gen: g, mode: mode)  // server may have snapped
            loadingStream = false
            flash(resp.anchorSeq)
            layoutChanged()
        } catch {
            guard g == gen else { return }
            loadingStream = false
            lastError = Self.describe(error, emptyHint: "Nothing to jump to.")
        }
    }

    /// Tapping a hit: the conversation id comes from the hit itself, read **now** — never
    /// "the conversation that is currently open" (§8 rule 4).
    public func jumpToHit(_ hit: SearchHit) async {
        await jumpTo(conversationId: hit.conversationId, seq: hit.seq, mode: .center)
    }

    /// Tapping a conversation inside a global calendar day (§8).
    public func jumpToDayConversation(_ c: DayConversation) async {
        await jumpTo(conversationId: c.conversationId, seq: c.firstSeq, mode: .top)
    }

    // MARK: - §2 loadOlder / loadNewer
    //
    // §8 rule 5: every stale-generation return leaves `loadingOlder` / `loadingNewer` alone —
    // a dead request must not unlock a live one. `open`/`jumpTo` reset the flags instead, so
    // the new generation starts unlocked. (Hence no `defer`.)

    public func loadOlder() async {
        guard !loadingOlder, hasMoreBefore, let oldest = messages.first?.seq else { return }
        loadingOlder = true
        releaseAnchor()                                // §4 rule 3: paging yields the anchor at entry
        let g = gen
        do {
            let resp = try await api.context(cid: cid, anchorSeq: oldest, before: page, after: 0)
            guard g == gen else { return }             // stale: not ours to unlock
            let incoming = dropKnown(resp.messages)    // the anchor row comes back; drop it
            setMessages(incoming + messages)           // both sorted, so concat is enough
            hasMoreBefore = resp.hasMoreBefore
            loadingOlder = false
            // keepViewport(): platform-specific, done by the view (§6) when this ticks.
            if !incoming.isEmpty {
                prependAnchorSeq = oldest
                prependTick &+= 1
            }
        } catch {
            guard g == gen else { return }
            lastError = Self.describe(error, emptyHint: nil)
            loadingOlder = false
        }
    }

    public func loadNewer() async {
        guard !loadingNewer, hasMoreAfter, let newest = messages.last?.seq else { return }
        loadingNewer = true
        releaseAnchor()
        let g = gen
        do {
            let resp = try await api.context(cid: cid, anchorSeq: newest, before: 0, after: page)
            guard g == gen else { return }
            let incoming = dropKnown(resp.messages)
            setMessages(messages + incoming)
            hasMoreAfter = resp.hasMoreAfter
            loadingNewer = false
        } catch {
            guard g == gen else { return }
            lastError = Self.describe(error, emptyHint: nil)
            loadingNewer = false
        }
    }

    // MARK: - §8 scope

    /// §8 rule 2, literally: switching scope assigns `scope` and **nothing else**.
    ///
    /// It does not copy the query into the other box, does not clear the box being left, does
    /// not refetch the box being entered, and does not bump any generation. Two of those are
    /// not merely untidy but wrong: bumping the leaving box's generation would leave its
    /// in-flight request unable to clear its own `loading` (rule 5) — stuck spinner forever —
    /// and a response for the box the user is not looking at is not "stale", it lands in its
    /// own box and is there when they switch back. Even the pending debounce of the box being
    /// left stays armed: it belongs to that box (each has its own timer).
    public func setScope(_ newScope: SearchScope) {
        scope = newScope
    }

    // MARK: - §2 / §8 search

    /// Called on every keystroke, for whichever box the scope selects. The query is stored
    /// synchronously (so a bound text field never sees a stale value — pitfalls #13) and the
    /// hits/cursor are reset immediately (§2: "reset on EVERY query change, or loadMore()
    /// pages the new query with the old query's cursor"); only the *request* is debounced.
    public func setQuery(_ q: String) {
        let sg: Int
        switch scope {
        case .conversation:
            debounceConvWork?.cancel()
            debounceConvWork = nil
            searchConv.gen += 1
            sg = searchConv.gen
            searchConv.query = q
            searchConv.hits = []
            searchConv.beforeSeq = nil
            searchConv.hasMore = false
            searchConv.error = nil
            if q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                searchConv.loading = false
                return
            }
        case .all:
            debounceAllWork?.cancel()
            debounceAllWork = nil
            searchAll.gen += 1
            sg = searchAll.gen
            searchAll.query = q
            searchAll.hits = []
            searchAll.cursor = nil
            searchAll.hasMore = false
            searchAll.error = nil
            if q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                searchAll.loading = false
                return
            }
        }
        let issuedScope = scope
        let work = scheduler.schedule(after: debounce) { [weak self] in
            guard let self else { return }
            self.searchTask = Task { await self.runSearch(scope: issuedScope, query: q, gen: sg) }
        }
        switch issuedScope {
        case .conversation: debounceConvWork = work
        case .all: debounceAllWork = work
        }
    }

    private func runSearch(scope issuedScope: SearchScope, query: String, gen sg: Int) async {
        switch issuedScope {
        case .conversation:
            guard sg == searchConv.gen else { return }
            searchConv.loading = true
            let issuedCid = cid
            do {
                let resp = try await api.search(cid: issuedCid, query: query, limit: searchLimit, beforeSeq: nil)
                guard sg == searchConv.gen else { return }   // stale: do NOT touch loading (§8 rule 5)
                searchConv.cid = issuedCid                   // the cid these hits (and this
                                                             // `beforeSeq`) belong to — rule 4
                searchConv.hits = resp.hits
                searchConv.hasMore = resp.hasMore
                searchConv.beforeSeq = resp.nextBeforeSeq
                searchConv.error = nil
                searchConv.loading = false
            } catch {
                guard sg == searchConv.gen else { return }
                searchConv.error = Self.describe(error, emptyHint: nil)
                searchConv.loading = false
            }
        case .all:
            guard sg == searchAll.gen else { return }
            searchAll.loading = true
            do {
                let resp = try await api.searchAll(query: query, limit: searchLimit, cursor: nil)
                guard sg == searchAll.gen else { return }
                searchAll.hits = resp.hits                   // server order, never re-sorted (§8 rule 1)
                searchAll.hasMore = resp.hasMore
                searchAll.cursor = resp.nextCursor           // opaque
                searchAll.error = nil
                searchAll.loading = false
            } catch {
                guard sg == searchAll.gen else { return }
                searchAll.error = Self.describe(error, emptyHint: nil)
                searchAll.loading = false
            }
        }
    }

    public func searchLoadMore() async {
        switch scope {
        case .conversation: await searchConvLoadMore()
        case .all: await searchAllLoadMore()
        }
    }

    /// Blocked while the hit list belongs to another conversation (§8 rule 4 / pitfall #23):
    /// after a cross-conversation jump the list is still on screen, but `beforeSeq` is
    /// conversation A's seq and paging it against B would silently return the wrong messages.
    /// The way out is re-running the query, which re-tags the box — not paging it.
    public var canLoadMoreConversationHits: Bool { searchConv.cid == cid }

    private func searchConvLoadMore() async {
        guard searchConv.cid == cid else { return }          // pitfall #23
        guard !searchConv.loading, searchConv.hasMore, let beforeSeq = searchConv.beforeSeq else { return }
        let sg = searchConv.gen
        let query = searchConv.query
        let issuedCid = searchConv.cid                       // the hits' own cid, == `cid` here
        searchConv.loading = true
        do {
            let resp = try await api.search(cid: issuedCid, query: query, limit: searchLimit, beforeSeq: beforeSeq)
            guard sg == searchConv.gen else { return }       // stale: leave loading to its owner
            searchConv.hits += resp.hits                     // server order
            searchConv.hasMore = resp.hasMore
            searchConv.beforeSeq = resp.nextBeforeSeq
            searchConv.error = nil
            searchConv.loading = false
        } catch {
            guard sg == searchConv.gen else { return }
            searchConv.error = Self.describe(error, emptyHint: nil)
            searchConv.loading = false
        }
    }

    private func searchAllLoadMore() async {
        guard !searchAll.loading, searchAll.hasMore, let cursor = searchAll.cursor else { return }
        let sg = searchAll.gen
        let query = searchAll.query
        searchAll.loading = true
        do {
            let resp = try await api.searchAll(query: query, limit: searchLimit, cursor: cursor)
            guard sg == searchAll.gen else { return }
            searchAll.hits += resp.hits                      // append in arrival order (§8 rule 1)
            searchAll.hasMore = resp.hasMore
            searchAll.cursor = resp.nextCursor
            searchAll.error = nil
            searchAll.loading = false
        } catch {
            guard sg == searchAll.gen else { return }
            searchAll.error = Self.describe(error, emptyHint: nil)
            searchAll.loading = false
        }
    }

    // MARK: - §2 days.load() / §8 daysAll.load()

    /// Loads whichever calendar the current scope shows.
    public func loadCalendar() async {
        switch scope {
        case .conversation: await loadDays()
        case .all: await loadGlobalDays()
        }
    }

    public func loadDays() async {
        daysConv.gen += 1
        let dg = daysConv.gen
        let issuedCid = cid
        daysConv.cid = issuedCid
        daysConv.loading = true
        daysConv.error = nil
        do {
            let list = try await api.days(cid: issuedCid)
            guard dg == daysConv.gen else { return }         // §8 rule 3: cid changed under us
            daysConv.list = list
            daysConv.loading = false
        } catch {
            guard dg == daysConv.gen else { return }
            daysConv.error = Self.describe(error, emptyHint: nil)
            daysConv.loading = false
        }
    }

    public func loadGlobalDays() async {
        daysAll.gen += 1
        let dg = daysAll.gen
        daysAll.loading = true
        daysAll.error = nil
        do {
            let list = try await api.daysAll()
            guard dg == daysAll.gen else { return }
            daysAll.list = list
            daysAll.loading = false
        } catch {
            guard dg == daysAll.gen else { return }
            daysAll.error = Self.describe(error, emptyHint: nil)
            daysAll.loading = false
        }
    }

    // MARK: - §4 landing on the anchor: settle by quiet period

    /// The view calls this whenever content size / row layout changed (and it is also called
    /// once right after `open`/`jumpTo` set the anchor).
    public func layoutChanged() {
        guard let p = pendingAnchor, p.gen == gen else { return }
        performScroll(p)                               // idempotent; do it every time
        settleWork?.cancel()
        settleWork = scheduler.schedule(after: quiet) { [weak self] in
            self?.settleFired()
        }
    }

    /// The settle step **positions the list and nothing else** (§4, failure mode 1). It does
    /// not check the edges, does not page, and does not ask the view to: a landing at the top
    /// *is* near the top, so "the landing finished, are we near an edge?" opens the app in the
    /// middle of the history (pitfall #21).
    private func settleFired() {
        settleWork = nil
        guard let p = pendingAnchor, p.gen == gen else { return }
        performScroll(p)                               // final correction
        pendingAnchor = nil
    }

    /// Every scroll the store performs is ours, so the gate closes first (§4).
    private func performScroll(_ p: PendingAnchor) {
        noteScroll(.programmaticScroll)
        scrollTo?(p.seq, p.mode)
    }

    private func cancelSettle() {
        settleWork?.cancel()
        settleWork = nil
    }

    private func releaseAnchor() {
        pendingAnchor = nil
        cancelSettle()
    }

    // MARK: - helpers

    public func clearError() { lastError = nil }

    private func flash(_ seq: Int) {
        flashSeq = seq
        flashWork?.cancel()
        flashWork = scheduler.schedule(after: flashDuration) { [weak self] in
            guard let self, self.flashSeq == seq else { return }
            self.flashSeq = nil
        }
    }

    private func clearFlash() {
        flashWork?.cancel()
        flashWork = nil
        flashSeq = nil
    }

    /// §3: those hits were the old conversation's. Bumps the box's generation (so an in-flight
    /// response is dropped) and clears hits + cursor; the typed query stays and is re-run if
    /// the user had one.
    private func resetConversationSearch(rerun: Bool) {
        debounceConvWork?.cancel()
        debounceConvWork = nil
        let query = searchConv.query
        var s = ConversationSearchState()               // including `cid`: nothing is tagged yet
        s.gen = searchConv.gen + 1
        s.query = query
        searchConv = s
        guard rerun, scope == .conversation,
              !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let sg = searchConv.gen
        debounceConvWork = scheduler.schedule(after: debounce) { [weak self] in
            guard let self else { return }
            self.searchTask = Task { await self.runSearch(scope: .conversation, query: query, gen: sg) }
        }
    }

    private func resetConversationDays(for newCid: String) {
        daysConv.gen += 1
        daysConv.cid = newCid
        daysConv.list = []
        daysConv.loading = false
        daysConv.error = nil
    }

    private func setMessages(_ new: [Message]) {
        messages = new
        rows = StreamRows.build(new, keyer: keyer, locale: locale)
    }

    private func dropKnown(_ incoming: [Message]) -> [Message] {
        let known = Set(messages.map(\.seq))
        return incoming.filter { !known.contains($0.seq) }
    }

    private static func describe(_ error: Error, emptyHint: String?) -> String {
        if let api = error as? APIError, case let .http(status, _) = api, status == 404, let hint = emptyHint {
            return hint
        }
        return (error as? LocalizedError)?.errorDescription ?? String(describing: error)
    }
}
