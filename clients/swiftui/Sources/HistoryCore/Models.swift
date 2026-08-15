import Foundation

// Wire types for the three endpoints (+ conveniences). See docs/api.md.
// `seq` is the only cursor and the only anchor; the global `id` is carried but never used
// for paging (docs/api.md "Conventions").

public struct Message: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let seq: Int
    /// The server's global row id. Informational only — never a cursor.
    public let globalId: Int
    public let role: String
    /// Unix epoch seconds (UTC).
    public let createdAt: Double
    public let archived: Bool
    /// From the server's single `visible_text` function; may be empty (docs/api.md).
    public let text: String

    /// Row identity for lists is `seq` (pitfalls #14).
    public var id: Int { seq }

    public init(seq: Int, globalId: Int, role: String, createdAt: Double, archived: Bool, text: String) {
        self.seq = seq
        self.globalId = globalId
        self.role = role
        self.createdAt = createdAt
        self.archived = archived
        self.text = text
    }

    enum CodingKeys: String, CodingKey {
        case seq
        case globalId = "id"
        case role
        case createdAt = "created_at"
        case archived
        case text
    }
}

public struct ContextResponse: Codable, Equatable, Sendable {
    public let anchorSeq: Int
    public let requestedAnchorSeq: Int?
    public let messages: [Message]
    public let hasMoreBefore: Bool
    public let hasMoreAfter: Bool

    public init(anchorSeq: Int, requestedAnchorSeq: Int?, messages: [Message], hasMoreBefore: Bool, hasMoreAfter: Bool) {
        self.anchorSeq = anchorSeq
        self.requestedAnchorSeq = requestedAnchorSeq
        self.messages = messages
        self.hasMoreBefore = hasMoreBefore
        self.hasMoreAfter = hasMoreAfter
    }

    enum CodingKeys: String, CodingKey {
        case anchorSeq = "anchor_seq"
        case requestedAnchorSeq = "requested_anchor_seq"
        case messages
        case hasMoreBefore = "has_more_before"
        case hasMoreAfter = "has_more_after"
    }
}

public struct SearchHit: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let seq: Int
    public let globalId: Int
    public let role: String
    public let createdAt: Double
    public let archived: Bool
    /// The three snippet runs. Render as three runs, style the middle one, compute nothing
    /// (pitfalls #3).
    public let snippetBefore: String
    public let snippetMatch: String
    public let snippetAfter: String

    public var id: Int { seq }

    public init(seq: Int, globalId: Int, role: String, createdAt: Double, archived: Bool,
                snippetBefore: String, snippetMatch: String, snippetAfter: String) {
        self.seq = seq
        self.globalId = globalId
        self.role = role
        self.createdAt = createdAt
        self.archived = archived
        self.snippetBefore = snippetBefore
        self.snippetMatch = snippetMatch
        self.snippetAfter = snippetAfter
    }

    enum CodingKeys: String, CodingKey {
        case seq
        case globalId = "id"
        case role
        case createdAt = "created_at"
        case archived
        case snippetBefore = "snippet_before"
        case snippetMatch = "snippet_match"
        case snippetAfter = "snippet_after"
    }
}

public struct SearchResponse: Codable, Equatable, Sendable {
    public let hits: [SearchHit]
    public let hasMore: Bool
    public let nextBeforeSeq: Int?

    public init(hits: [SearchHit], hasMore: Bool, nextBeforeSeq: Int?) {
        self.hits = hits
        self.hasMore = hasMore
        self.nextBeforeSeq = nextBeforeSeq
    }

    enum CodingKeys: String, CodingKey {
        case hits
        case hasMore = "has_more"
        case nextBeforeSeq = "next_before_seq"
    }
}

public struct DayEntry: Codable, Equatable, Hashable, Identifiable, Sendable {
    /// `YYYY-MM-DD` in the server's zone/day-start. Clients only render it (pitfalls #5).
    public let day: String
    public let count: Int
    /// Smallest seq of that day (by seq, not by time — pitfalls #6).
    public let firstSeq: Int

    public var id: String { day }

    public init(day: String, count: Int, firstSeq: Int) {
        self.day = day
        self.count = count
        self.firstSeq = firstSeq
    }

    enum CodingKeys: String, CodingKey {
        case day, count
        case firstSeq = "first_seq"
    }
}

public struct DaysResponse: Codable, Equatable, Sendable {
    public let days: [DayEntry]
    public init(days: [DayEntry]) { self.days = days }
}

public struct ConversationSummary: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let conversationId: String
    public let count: Int
    public let firstAt: Double?
    public let lastAt: Double?

    public var id: String { conversationId }

    public init(conversationId: String, count: Int, firstAt: Double?, lastAt: Double?) {
        self.conversationId = conversationId
        self.count = count
        self.firstAt = firstAt
        self.lastAt = lastAt
    }

    enum CodingKeys: String, CodingKey {
        case conversationId = "conversation_id"
        case count
        case firstAt = "first_at"
        case lastAt = "last_at"
    }
}

public struct ConversationsResponse: Codable, Equatable, Sendable {
    public let conversations: [ConversationSummary]
    public init(conversations: [ConversationSummary]) { self.conversations = conversations }
}

public struct Health: Codable, Equatable, Sendable {
    public let ok: Bool
    public let tz: String
    public let dayStartHour: Int

    public init(ok: Bool, tz: String, dayStartHour: Int) {
        self.ok = ok
        self.tz = tz
        self.dayStartHour = dayStartHour
    }

    enum CodingKeys: String, CodingKey {
        case ok, tz
        case dayStartHour = "day_start_hour"
    }
}
