import Foundation
import XCTest
@testable import HistoryCore

// Test doubles: the network layer and the clock are the two things `HistoryStore` takes by
// injection, which is what makes the algorithm (generations, settle timer, debounce, cursor
// scoping) testable without a server or a real 160 ms wait.

// MARK: - a two-way gate, so a test can hold a response open

/// `await entered.wait()` blocks the test until the mock is inside the call;
/// `release.open()` lets the mock return. Deterministic — no sleeps, no yields-and-hope.
final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var opened = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func open() {
        lock.lock()
        opened = true
        let pending = waiters
        waiters = []
        lock.unlock()
        pending.forEach { $0.resume() }
    }

    func wait() async {
        await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
            lock.lock()
            if opened {
                lock.unlock()
                c.resume()
            } else {
                waiters.append(c)
                lock.unlock()
            }
        }
    }
}

// MARK: - scheduler

/// Timers never fire on their own: the test fires them. `cancel()` is honoured, which is how
/// "jumpTo cancels the previous settle timer" (§4 rule 4) is observable.
@MainActor
final class ManualScheduler: WorkScheduler {
    final class Work: ScheduledWork, @unchecked Sendable {
        let delay: TimeInterval
        let body: @MainActor () -> Void
        var cancelled = false
        var fired = false
        init(delay: TimeInterval, body: @escaping @MainActor () -> Void) {
            self.delay = delay
            self.body = body
        }
        func cancel() { cancelled = true }
    }

    private(set) var works: [Work] = []

    func schedule(after seconds: TimeInterval, _ body: @escaping @MainActor () -> Void) -> ScheduledWork {
        let w = Work(delay: seconds, body: body)
        works.append(w)
        return w
    }

    var pending: [Work] { works.filter { !$0.cancelled && !$0.fired } }

    func pending(delay: TimeInterval) -> [Work] {
        pending.filter { abs($0.delay - delay) < 0.0001 }
    }

    /// Fires everything currently pending (in scheduling order). Work scheduled *by* a firing
    /// body is not fired in the same pass.
    @discardableResult
    func fireAll() -> Int {
        let batch = pending
        for w in batch {
            w.fired = true
            w.body()
        }
        return batch.count
    }

    /// Fires only timers scheduled with this delay (e.g. only the settle timer).
    @discardableResult
    func fire(delay: TimeInterval) -> Int {
        let batch = pending(delay: delay)
        for w in batch {
            w.fired = true
            w.body()
        }
        return batch.count
    }
}

// MARK: - API

final class MockAPI: HistoryAPI, @unchecked Sendable {
    struct ContextCall: Equatable {
        let cid: String
        let anchorSeq: Int?
        let before: Int
        let after: Int
    }
    struct SearchCall: Equatable {
        /// nil = the global `/search`
        let cid: String?
        let query: String
        let limit: Int
        let beforeSeq: Int?
        let cursor: String?
    }

    private let lock = NSLock()
    private var _contextCalls: [ContextCall] = []
    private var _searchCalls: [SearchCall] = []
    private var _daysCalls: [String?] = []

    var contextCalls: [ContextCall] { lock.withLock { _contextCalls } }
    var searchCalls: [SearchCall] { lock.withLock { _searchCalls } }
    /// cid per call; nil = the global `/days`
    var daysCalls: [String?] { lock.withLock { _daysCalls } }

    var healthResult = Health(ok: true, tz: "Asia/Tokyo", dayStartHour: 4)
    var conversationsResult: [ConversationSummary] = []

    var contextHandler: (@Sendable (ContextCall) async throws -> ContextResponse)?
    var searchHandler: (@Sendable (SearchCall) async throws -> SearchResponse)?
    var searchAllHandler: (@Sendable (SearchCall) async throws -> GlobalSearchResponse)?
    var daysHandler: (@Sendable (String) async throws -> [DayEntry])?
    var daysAllHandler: (@Sendable () async throws -> [GlobalDayEntry])?

    func health() async throws -> Health { healthResult }
    func conversations() async throws -> [ConversationSummary] { conversationsResult }

    func context(cid: String, anchorSeq: Int?, before: Int, after: Int) async throws -> ContextResponse {
        let call = ContextCall(cid: cid, anchorSeq: anchorSeq, before: before, after: after)
        lock.withLock { _contextCalls.append(call) }
        guard let contextHandler else { throw APIError.http(status: 500, body: "no contextHandler") }
        return try await contextHandler(call)
    }

    func search(cid: String, query: String, limit: Int, beforeSeq: Int?) async throws -> SearchResponse {
        let call = SearchCall(cid: cid, query: query, limit: limit, beforeSeq: beforeSeq, cursor: nil)
        lock.withLock { _searchCalls.append(call) }
        guard let searchHandler else { throw APIError.http(status: 500, body: "no searchHandler") }
        return try await searchHandler(call)
    }

    func searchAll(query: String, limit: Int, cursor: String?) async throws -> GlobalSearchResponse {
        let call = SearchCall(cid: nil, query: query, limit: limit, beforeSeq: nil, cursor: cursor)
        lock.withLock { _searchCalls.append(call) }
        guard let searchAllHandler else { throw APIError.http(status: 500, body: "no searchAllHandler") }
        return try await searchAllHandler(call)
    }

    func days(cid: String) async throws -> [DayEntry] {
        lock.withLock { _daysCalls.append(cid) }
        guard let daysHandler else { throw APIError.http(status: 500, body: "no daysHandler") }
        return try await daysHandler(cid)
    }

    func daysAll() async throws -> [GlobalDayEntry] {
        lock.withLock { _daysCalls.append(nil) }
        guard let daysAllHandler else { throw APIError.http(status: 500, body: "no daysAllHandler") }
        return try await daysAllHandler()
    }
}

extension NSLock {
    func withLock<T>(_ body: () -> T) -> T {
        lock()
        defer { unlock() }
        return body()
    }
}

// MARK: - fixtures

enum Fixture {
    /// One message per seq, one minute apart, starting 2026-07-16 04:00 Asia/Tokyo.
    static let epochBase: Double = 1_784_142_000   // 2026-07-16 04:00 +09:00

    static func messages(_ seqs: [Int]) -> [Message] {
        seqs.map {
            Message(seq: $0, globalId: 1000 + $0,
                    role: $0 % 2 == 0 ? "assistant" : "user",
                    createdAt: epochBase + Double($0) * 60,
                    archived: $0 < 100,
                    text: "message \($0)")
        }
    }

    static func context(anchor: Int, _ seqs: [Int],
                        before: Bool = false, after: Bool = false,
                        requested: Int? = nil) -> ContextResponse {
        ContextResponse(anchorSeq: anchor, requestedAnchorSeq: requested,
                        messages: messages(seqs),
                        hasMoreBefore: before, hasMoreAfter: after)
    }

    static func hit(_ cid: String, _ seq: Int, match: String = "lighthouse") -> SearchHit {
        SearchHit(conversationId: cid, seq: seq, globalId: 1000 + seq, role: "user",
                  createdAt: epochBase + Double(seq) * 60, archived: false,
                  snippetBefore: "meet at the ", snippetMatch: match, snippetAfter: " at six")
    }
}

@MainActor
func makeStore(_ api: MockAPI, _ scheduler: ManualScheduler, page: Int = 4) -> HistoryStore {
    let store = HistoryStore(api: api, scheduler: scheduler, page: page,
                             debounce: 0.300, quiet: 0.160, flashDuration: 1.6,
                             locale: Locale(identifier: "en_US_POSIX"))
    store.applyHealth(Health(ok: true, tz: "Asia/Tokyo", dayStartHour: 4))
    return store
}
