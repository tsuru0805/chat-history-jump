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
    /// Carried by both searches (docs/api.md). For a global hit this is the conversation to
    /// open; it must be read at tap time, never captured when the list rendered (§8 rule 4).
    public let conversationId: String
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

    /// `seq` alone is not unique across conversations (§8 rule 1), so list identity is the
    /// pair. Never compare or sort by this.
    public var id: String { "\(conversationId)#\(seq)" }

    public init(conversationId: String = "", seq: Int, globalId: Int, role: String,
                createdAt: Double, archived: Bool,
                snippetBefore: String, snippetMatch: String, snippetAfter: String) {
        self.conversationId = conversationId
        self.seq = seq
        self.globalId = globalId
        self.role = role
        self.createdAt = createdAt
        self.archived = archived
        self.snippetBefore = snippetBefore
        self.snippetMatch = snippetMatch
        self.snippetAfter = snippetAfter
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        // Tolerate a server that omits it on the per-conversation endpoint; the store then
        // falls back to the open conversation.
        conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId) ?? ""
        seq = try c.decode(Int.self, forKey: .seq)
        globalId = try c.decode(Int.self, forKey: .globalId)
        role = try c.decode(String.self, forKey: .role)
        createdAt = try c.decode(Double.self, forKey: .createdAt)
        archived = try c.decode(Bool.self, forKey: .archived)
        snippetBefore = try c.decode(String.self, forKey: .snippetBefore)
        snippetMatch = try c.decode(String.self, forKey: .snippetMatch)
        snippetAfter = try c.decode(String.self, forKey: .snippetAfter)
    }

    enum CodingKeys: String, CodingKey {
        case conversationId = "conversation_id"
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

/// `GET /conversations/{cid}/search` — cursor is a `seq`.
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

/// `GET /search` — cursor is an **opaque string**; pass it back verbatim, never parse it
/// (docs/api.md "Across conversations", §8 rule 1).
public struct GlobalSearchResponse: Codable, Equatable, Sendable {
    public let hits: [SearchHit]
    public let hasMore: Bool
    public let nextCursor: String?

    public init(hits: [SearchHit], hasMore: Bool, nextCursor: String?) {
        self.hits = hits
        self.hasMore = hasMore
        self.nextCursor = nextCursor
    }

    enum CodingKeys: String, CodingKey {
        case hits
        case hasMore = "has_more"
        case nextCursor = "next_cursor"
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

/// One conversation active on a given day, in the cross-conversation calendar.
/// Tapping it = `jumpTo(conversation_id, first_seq, .top)`.
public struct DayConversation: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let conversationId: String
    public let count: Int
    /// That conversation's smallest seq on that day — meaningless in any other conversation.
    public let firstSeq: Int

    public var id: String { conversationId }

    public init(conversationId: String, count: Int, firstSeq: Int) {
        self.conversationId = conversationId
        self.count = count
        self.firstSeq = firstSeq
    }

    enum CodingKeys: String, CodingKey {
        case conversationId = "conversation_id"
        case count
        case firstSeq = "first_seq"
    }
}

/// `GET /days` — a day plus the conversations that were active on it.
public struct GlobalDayEntry: Codable, Equatable, Hashable, Identifiable, Sendable {
    public let day: String
    public let count: Int
    public let conversations: [DayConversation]

    public var id: String { day }

    public init(day: String, count: Int, conversations: [DayConversation]) {
        self.day = day
        self.count = count
        self.conversations = conversations
    }
}

public struct GlobalDaysResponse: Codable, Equatable, Sendable {
    public let days: [GlobalDayEntry]
    public init(days: [GlobalDayEntry]) { self.days = days }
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
    /// `"like"` (default) or `"none"` — informational; the client behaves identically either way.
    public let prefilter: String?

    public init(ok: Bool, tz: String, dayStartHour: Int, prefilter: String? = nil) {
        self.ok = ok
        self.tz = tz
        self.dayStartHour = dayStartHour
        self.prefilter = prefilter
    }

    enum CodingKeys: String, CodingKey {
        case ok, tz, prefilter
        case dayStartHour = "day_start_hour"
    }
}
