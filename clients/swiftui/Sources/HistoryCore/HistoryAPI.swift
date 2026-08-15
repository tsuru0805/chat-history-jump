import Foundation

/// The network layer the store talks to. Injected so `HistoryStore` is unit-testable
/// without a server (see Tests/HistoryCoreTests/MockAPI.swift).
public protocol HistoryAPI {
    func health() async throws -> Health
    func conversations() async throws -> [ConversationSummary]
    /// `GET /conversations/{cid}/context` — the only endpoint the stream needs.
    func context(cid: String, anchorSeq: Int?, before: Int, after: Int) async throws -> ContextResponse
    /// `GET /conversations/{cid}/search`
    func search(cid: String, query: String, limit: Int, beforeSeq: Int?) async throws -> SearchResponse
    /// `GET /conversations/{cid}/days`
    func days(cid: String) async throws -> [DayEntry]
    /// `GET /search` — across all conversations, opaque string cursor (§8).
    func searchAll(query: String, limit: Int, cursor: String?) async throws -> GlobalSearchResponse
    /// `GET /days` — across all conversations (§8).
    func daysAll() async throws -> [GlobalDayEntry]
}

public enum APIError: Error, LocalizedError, Equatable {
    case badURL
    case http(status: Int, body: String)
    case decoding(String)

    public var errorDescription: String? {
        switch self {
        case .badURL: return "Invalid API URL"
        case let .http(status, body):
            let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "HTTP \(status)" : "HTTP \(status): \(trimmed.prefix(200))"
        case let .decoding(msg): return "Bad response: \(msg)"
        }
    }
}

/// URLSession implementation of `HistoryAPI`.
public final class URLSessionHistoryAPI: HistoryAPI, @unchecked Sendable {
    public let baseURL: URL
    private let session: URLSession
    private let decoder = JSONDecoder()

    public init(baseURL: URL, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    public func health() async throws -> Health {
        try await get("health", query: [])
    }

    public func conversations() async throws -> [ConversationSummary] {
        let r: ConversationsResponse = try await get("conversations", query: [])
        return r.conversations
    }

    public func context(cid: String, anchorSeq: Int?, before: Int, after: Int) async throws -> ContextResponse {
        var q: [(String, String)] = []
        if let anchorSeq { q.append(("anchor_seq", String(anchorSeq))) }
        q.append(("before", String(before)))
        q.append(("after", String(after)))
        return try await get("conversations/\(cid)/context", query: q)
    }

    public func search(cid: String, query: String, limit: Int, beforeSeq: Int?) async throws -> SearchResponse {
        var q: [(String, String)] = [("q", query), ("limit", String(limit))]
        if let beforeSeq { q.append(("before_seq", String(beforeSeq))) }
        return try await get("conversations/\(cid)/search", query: q)
    }

    public func days(cid: String) async throws -> [DayEntry] {
        let r: DaysResponse = try await get("conversations/\(cid)/days", query: [])
        return r.days
    }

    public func searchAll(query: String, limit: Int, cursor: String?) async throws -> GlobalSearchResponse {
        var q: [(String, String)] = [("q", query), ("limit", String(limit))]
        // Opaque: passed back verbatim, never parsed (docs/api.md).
        if let cursor { q.append(("cursor", cursor)) }
        return try await get("search", query: q)
    }

    public func daysAll() async throws -> [GlobalDayEntry] {
        let r: GlobalDaysResponse = try await get("days", query: [])
        return r.days
    }

    // MARK: - plumbing

    private static let unreserved: CharacterSet = {
        var s = CharacterSet.alphanumerics
        s.insert(charactersIn: "-._~")
        return s
    }()

    private func makeURL(_ path: String, query: [(String, String)]) throws -> URL {
        // Path segments are percent-encoded per segment; the query is encoded strictly
        // (RFC 3986 unreserved only) so `+`, `&`, `%`, emoji and CJK all round-trip.
        var base = baseURL.absoluteString
        if base.hasSuffix("/") { base.removeLast() }
        let segments = path.split(separator: "/").map {
            String($0).addingPercentEncoding(withAllowedCharacters: Self.unreserved) ?? String($0)
        }
        var s = base + "/" + segments.joined(separator: "/")
        if !query.isEmpty {
            let pairs = query.map { k, v -> String in
                let ek = k.addingPercentEncoding(withAllowedCharacters: Self.unreserved) ?? k
                let ev = v.addingPercentEncoding(withAllowedCharacters: Self.unreserved) ?? v
                return "\(ek)=\(ev)"
            }
            s += "?" + pairs.joined(separator: "&")
        }
        guard let url = URL(string: s) else { throw APIError.badURL }
        return url
    }

    private func get<T: Decodable>(_ path: String, query: [(String, String)]) async throws -> T {
        let url = try makeURL(path, query: query)
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw APIError.http(status: status, body: String(data: data, encoding: .utf8) ?? "")
        }
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw APIError.decoding(String(describing: error))
        }
    }
}
