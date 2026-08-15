import Foundation

/// Day-header derivation, docs/client-algorithm.md §7:
///
///     dayKey(created_at) = date( (created_at - dayStartHour*3600) in tz )
///
/// `tz` and `dayStartHour` come from `GET /health` so the divider in the stream and the
/// calendar day the user tapped agree (pitfalls #5). Only the *label* is derived here;
/// which days exist and where they start always comes from `GET /days`.
public struct DayKeyer: Equatable, Sendable {
    public let timeZone: TimeZone
    public let dayStartHour: Int

    public init(timeZone: TimeZone, dayStartHour: Int) {
        self.timeZone = timeZone
        self.dayStartHour = dayStartHour
    }

    private var calendar: Calendar {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        return cal
    }

    /// `YYYY-MM-DD` key, identical to the server's `days[].day` for the same message.
    public func dayKey(createdAt: Double) -> String {
        let shifted = Date(timeIntervalSince1970: createdAt - Double(dayStartHour) * 3600)
        let c = calendar.dateComponents([.year, .month, .day], from: shifted)
        return Self.format(year: c.year ?? 1970, month: c.month ?? 1, day: c.day ?? 1)
    }

    public static func format(year: Int, month: Int, day: Int) -> String {
        String(format: "%04d-%02d-%02d", year, month, day)
    }

    /// Parses a `YYYY-MM-DD` key. Returns nil for anything else.
    public static func components(of key: String) -> (year: Int, month: Int, day: Int)? {
        let parts = key.split(separator: "-")
        guard parts.count == 3, let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]) else { return nil }
        return (y, m, d)
    }

    /// Human label for a key, e.g. "Wed, Jul 15, 2026" (locale-ordered). Noon in `tz` is
    /// used so DST edges never move the date.
    public func label(forKey key: String, locale: Locale = .current) -> String {
        guard let c = Self.components(of: key) else { return key }
        var comps = DateComponents()
        comps.year = c.year; comps.month = c.month; comps.day = c.day; comps.hour = 12
        guard let date = calendar.date(from: comps) else { return key }
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: timeZone)
            .weekday(.abbreviated).month(.abbreviated).day().year()
        return date.formatted(style)
    }

    /// Short clock time in `tz` for message footers.
    public func timeLabel(createdAt: Double, locale: Locale = .current) -> String {
        let style = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, calendar: calendar, timeZone: timeZone)
        return Date(timeIntervalSince1970: createdAt).formatted(style)
    }
}

/// Identity of a row in the stream list. Day dividers are their *own* rows (not part of a
/// message row) so that, when older rows are prepended and the divider above the previously
/// first message moves or disappears, the message row itself never changes height — the
/// viewport-keeping in the view only has to hold one row still.
public enum StreamRowID: Hashable, Sendable {
    case day(String)
    case message(Int)
}

public enum StreamRow: Equatable, Identifiable, Sendable {
    case day(key: String, label: String)
    case message(Message)

    public var id: StreamRowID {
        switch self {
        case let .day(key, _): return .day(key)
        case let .message(m): return .message(m.seq)
        }
    }
}

public enum StreamRows {
    /// Builds the row list: a day divider before the first loaded message and before every
    /// message whose local day differs from the previous one.
    public static func build(_ messages: [Message], keyer: DayKeyer, locale: Locale = .current) -> [StreamRow] {
        var rows: [StreamRow] = []
        rows.reserveCapacity(messages.count + 8)
        var lastKey: String?
        for m in messages {
            let key = keyer.dayKey(createdAt: m.createdAt)
            if key != lastKey {
                rows.append(.day(key: key, label: keyer.label(forKey: key, locale: locale)))
                lastKey = key
            }
            rows.append(.message(m))
        }
        return rows
    }
}
