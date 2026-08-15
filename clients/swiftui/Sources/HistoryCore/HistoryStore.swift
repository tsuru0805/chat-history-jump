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

/// §8 `scope` — which search/calendar the UI is showing.
public enum SearchScope: String, Equatable, CaseIterable, Sendable {
    /// `/conversations/{cid}/search` + `/conversations/{cid}/days`
    case conversation
    /// `/search` + `/days`
    case all
}

/// §8 rule 2: "the cursor type follows the scope". Making the two cursors *different cases of
/// one enum* is what physically stops a `before_seq=<int>` from being sent to `/search`
/// (which wants an opaque string) after a scope switch.
public enum SearchCursor: Equatable, Sendable {
    /// per-conversation paging cursor: the seq of the last hit on the page
    case beforeSeq(Int)
    /// global paging cursor: `next_cursor`, opaque — passed back verbatim
    case token(String)
}

/// §1 `search`. One state object; `scope` (on the store) decides which endpoint fills it, and
/// every scope switch resets hits + cursor + generation (§8 rule 2).
public struct SearchState: Equatable, Sendable {
    public var query = ""
    public var hits: [SearchHit] = []
    public var hasMore = false
    public var cursor: SearchCursor? = nil
    public var gen = 0
    public var loading = false
    public var error: String? = nil
    public init() {}
}

/// §1 `days` for the per-conversation calendar. Belongs to a `cid` (§8 rule 3).
public struct DaysState: Equatable, Sendable {
    public var list: [DayEntry] = []
    public var gen = 0
    public var loading = false
    public var error: String? = nil
    public init() {}
}

/// The cross-conversation calendar (`GET /days`). Independent of `cid`, so a conversation
/// switch must *not* clear it.
public struct GlobalDaysState: Equatable, Sendable {
    public var list: [GlobalDayEntry] = []
    public var gen = 0
    public var loading = false
    public var error: String? = nil
    public init() {}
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

    // MARK: §1 state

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
    /// §8: which search/calendar the UI shows. The stream is always one conversation.
    public private(set) var scope: SearchScope = .conversation
    public private(set) var search = SearchState()
    public private(set) var days = DaysState()
    public private(set) var globalDays = GlobalDaysState()
    public private(set) var conversations: [ConversationSummary] = []
    public private(set) var keyer = DayKeyer(timeZone: .current, dayStartHour: 0)
    public private(set) var lastError: String?

    /// §4 `scrollTo(seq, mode)` — installed by the view. Idempotent by contract; called on
    /// every layout change while an anchor is pending and once more when the settle timer fires.
    @ObservationIgnored public var scrollTo: ((Int, AnchorMode) -> Void)?

    @ObservationIgnored private let api: HistoryAPI
    @ObservationIgnored private let scheduler: WorkScheduler
    @ObservationIgnored private var settleWork: ScheduledWork?
    @ObservationIgnored private var debounceWork: ScheduledWork?
    @ObservationIgnored private var flashWork: ScheduledWork?
    @ObservationIgnored private let locale: Locale
    /// The debounced search request the last keystroke / scope switch started, if any. The
    /// UI never needs it; tests await it instead of sleeping.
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

    /// True when the backend has more than one conversation — the scope control is disabled
    /// otherwise (§8, last paragraph).
    public var supportsGlobalScope: Bool { conversations.count > 1 }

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

    /// Explicit conversation switch (the picker). Unlike `jumpTo`, this starts a fresh stream
    /// at the newest message and — when the UI is in per-conversation scope — clears the
    /// search that belonged to the old conversation.
    public func open(_ newCid: String) async {
        gen += 1
        let g = gen
        cid = newCid
        cancelSettle()
        setMessages([])
        hasMoreBefore = false
        hasMoreAfter = false
        pendingAnchor = nil
        flashSeq = nil
        lastError = nil
        // §3 / §8 rule 3: a conversation switch bumps days.gen and drops the per-cid list.
        // The *global* calendar and, in "all chats" scope, the hit list belong to no cid and
        // survive (§8 rule 4).
        if scope == .conversation { resetSearch() }
        days.gen += 1
        days.list = []
        days.loading = false
        days.error = nil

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

    /// §8: `jumpTo(conversationId, seq, mode)`. Switching `cid` bumps `gen` exactly like a
    /// jump does — one bump covers switch + jump — and drops the per-conversation day list.
    /// The search results are deliberately **not** cleared: the user usually wants the next
    /// hit, which may live in yet another conversation (§8 rule 4).
    public func jumpTo(conversationId: String?, seq: Int, mode: AnchorMode) async {
        let target = (conversationId?.isEmpty == false) ? conversationId! : cid
        if target != cid {
            cid = target                              // switch first
            days.gen += 1                             // §8 rule 3: that calendar belonged to the old cid
            days.list = []
            days.loading = false
            days.error = nil
        }
        gen += 1                                      // one bump covers switch + jump
        let g = gen
        cancelSettle()                                 // §4 rule 4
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

    /// Tapping a hit: the conversation id is read **now**, from the hit, not captured when the
    /// list was rendered (§8 rule 4).
    public func jumpToHit(_ hit: SearchHit) async {
        await jumpTo(conversationId: hit.conversationId, seq: hit.seq, mode: .center)
    }

    // MARK: - §2 loadOlder / loadNewer

    public func loadOlder() async {
        guard !loadingOlder, hasMoreBefore, let oldest = messages.first?.seq else { return }
        loadingOlder = true
        defer { loadingOlder = false }                 // even if g != gen
        releaseAnchor()                                // §4 rule 3: paging yields the anchor at entry
        let g = gen
        do {
            let resp = try await api.context(cid: cid, anchorSeq: oldest, before: page, after: 0)
            guard g == gen else { return }
            let incoming = dropKnown(resp.messages)    // the anchor row comes back; drop it
            setMessages(incoming + messages)           // both sorted, so concat is enough
            hasMoreBefore = resp.hasMoreBefore
            // keepViewport(): platform-specific, done by the view (§6).
        } catch {
            guard g == gen else { return }
            lastError = Self.describe(error, emptyHint: nil)
        }
    }

    public func loadNewer() async {
        guard !loadingNewer, hasMoreAfter, let newest = messages.last?.seq else { return }
        loadingNewer = true
        defer { loadingNewer = false }
        releaseAnchor()
        let g = gen
        do {
            let resp = try await api.context(cid: cid, anchorSeq: newest, before: 0, after: page)
            guard g == gen else { return }
            let incoming = dropKnown(resp.messages)
            setMessages(messages + incoming)
            hasMoreAfter = resp.hasMoreAfter
        } catch {
            guard g == gen else { return }
            lastError = Self.describe(error, emptyHint: nil)
        }
    }

    // MARK: - §2 / §8 search

    /// §8 rule 2: switching scope resets hits + cursor + generation, so a response issued
    /// against the other endpoint can never land, and the cursor of the wrong type is gone.
    /// The typed query survives (the user is looking for the same thing, elsewhere).
    public func setScope(_ newScope: SearchScope) {
        guard newScope != scope else { return }
        scope = newScope
        debounceWork?.cancel()
        debounceWork = nil
        let q = search.query
        var s = SearchState()
        s.query = q
        s.gen = search.gen + 1
        search = s
        // Both calendars are generation-guarded too, so an in-flight response for the scope we
        // just left cannot paint over the one we switched to.
        days.gen += 1
        globalDays.gen += 1
        guard !q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let sg = search.gen
        debounceWork = scheduler.schedule(after: debounce) { [weak self] in
            guard let self, sg == self.search.gen else { return }
            self.searchTask = Task { await self.runSearch(query: q, gen: sg) }
        }
    }

    /// Called on every keystroke. Updates `search.query` synchronously (so a bound text field
    /// never sees a stale value — pitfalls #13), then debounces the *request*.
    public func setQuery(_ q: String) {
        search.query = q
        search.gen += 1
        let sg = search.gen
        debounceWork?.cancel()
        debounceWork = nil
        if q.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            search.hits = []
            search.hasMore = false
            search.cursor = nil
            search.loading = false
            search.error = nil
            return
        }
        debounceWork = scheduler.schedule(after: debounce) { [weak self] in
            guard let self, sg == self.search.gen else { return }
            self.searchTask = Task { await self.runSearch(query: q, gen: sg) }
        }
    }

    private func runSearch(query: String, gen sg: Int) async {
        let issuedScope = scope
        search.loading = true
        search.error = nil
        do {
            let hits: [SearchHit]
            let hasMore: Bool
            let cursor: SearchCursor?
            switch issuedScope {
            case .conversation:
                let resp = try await api.search(cid: cid, query: query, limit: searchLimit, beforeSeq: nil)
                hits = resp.hits
                hasMore = resp.hasMore
                cursor = resp.nextBeforeSeq.map(SearchCursor.beforeSeq)
            case .all:
                let resp = try await api.searchAll(query: query, limit: searchLimit, cursor: nil)
                hits = resp.hits
                hasMore = resp.hasMore
                cursor = resp.nextCursor.map(SearchCursor.token)
            }
            guard sg == search.gen else { return }     // query (or scope) changed while in flight
            search.hits = hits
            search.hasMore = hasMore
            search.cursor = cursor
            search.loading = false
        } catch {
            guard sg == search.gen else { return }
            search.loading = false
            search.error = Self.describe(error, emptyHint: nil)
        }
    }

    public func searchLoadMore() async {
        guard !search.loading, search.hasMore, let cursor = search.cursor else { return }
        let sg = search.gen
        let query = search.query
        search.loading = true
        do {
            let hits: [SearchHit]
            let hasMore: Bool
            let next: SearchCursor?
            switch (scope, cursor) {
            case let (.conversation, .beforeSeq(seq)):
                let resp = try await api.search(cid: cid, query: query, limit: searchLimit, beforeSeq: seq)
                hits = resp.hits
                hasMore = resp.hasMore
                next = resp.nextBeforeSeq.map(SearchCursor.beforeSeq)
            case let (.all, .token(token)):
                let resp = try await api.searchAll(query: query, limit: searchLimit, cursor: token)
                hits = resp.hits
                hasMore = resp.hasMore
                next = resp.nextCursor.map(SearchCursor.token)
            default:
                // Cursor type does not match the scope: a scope switch raced us. Drop it
                // rather than page nonsense (§8 rule 2).
                search.loading = false
                return
            }
            guard sg == search.gen else { return }
            search.hits += hits
            search.hasMore = hasMore
            search.cursor = next
            search.loading = false
        } catch {
            guard sg == search.gen else { return }
            search.loading = false
            search.error = Self.describe(error, emptyHint: nil)
        }
    }

    // MARK: - §2 days.load()

    /// Loads whichever calendar the current scope shows.
    public func loadCalendar() async {
        switch scope {
        case .conversation: await loadDays()
        case .all: await loadGlobalDays()
        }
    }

    public func loadDays() async {
        days.gen += 1
        let dg = days.gen
        days.loading = true
        days.error = nil
        do {
            let list = try await api.days(cid: cid)
            guard dg == days.gen else { return }       // §8 rule 3: cid changed under us
            days.list = list
            days.loading = false
        } catch {
            guard dg == days.gen else { return }
            days.loading = false
            days.error = Self.describe(error, emptyHint: nil)
        }
    }

    public func loadGlobalDays() async {
        globalDays.gen += 1
        let dg = globalDays.gen
        globalDays.loading = true
        globalDays.error = nil
        do {
            let list = try await api.daysAll()
            guard dg == globalDays.gen else { return }
            globalDays.list = list
            globalDays.loading = false
        } catch {
            guard dg == globalDays.gen else { return }
            globalDays.loading = false
            globalDays.error = Self.describe(error, emptyHint: nil)
        }
    }

    // MARK: - §4 landing on the anchor: settle by quiet period

    /// The view calls this whenever content size / row layout changed (and it is also called
    /// once right after `open`/`jumpTo` set the anchor).
    public func layoutChanged() {
        guard let p = pendingAnchor, p.gen == gen else { return }
        scrollTo?(p.seq, p.mode)                       // idempotent; do it every time
        settleWork?.cancel()
        settleWork = scheduler.schedule(after: quiet) { [weak self] in
            self?.settleFired()
        }
    }

    private func settleFired() {
        settleWork = nil
        guard let p = pendingAnchor, p.gen == gen else { return }
        scrollTo?(p.seq, p.mode)                       // final correction
        pendingAnchor = nil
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

    private func resetSearch() {
        debounceWork?.cancel()
        debounceWork = nil
        var s = SearchState()
        s.gen = search.gen + 1
        search = s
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
