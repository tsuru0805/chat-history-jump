import XCTest
@testable import HistoryCore

/// docs/client-algorithm.md §7 + pitfalls #5: the client derives day *labels* exactly the way
/// the server derives `days[].day`, or the divider and the calendar disagree.
@MainActor
final class DayKeyTests: XCTestCase {

    private func epoch(_ y: Int, _ mo: Int, _ d: Int, _ h: Int, _ mi: Int, tz: String) -> Double {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: tz)!
        var c = DateComponents()
        c.year = y; c.month = mo; c.day = d; c.hour = h; c.minute = mi
        return cal.date(from: c)!.timeIntervalSince1970
    }

    /// The night-owl case: 01:30 with a 04:00 boundary belongs to the previous day.
    func testDayStartHourMovesLateNightMessagesToThePreviousDay() {
        let keyer = DayKeyer(timeZone: TimeZone(identifier: "Asia/Tokyo")!, dayStartHour: 4)

        XCTAssertEqual(keyer.dayKey(createdAt: epoch(2026, 7, 16, 1, 30, tz: "Asia/Tokyo")), "2026-07-15")
        XCTAssertEqual(keyer.dayKey(createdAt: epoch(2026, 7, 16, 3, 59, tz: "Asia/Tokyo")), "2026-07-15")
        XCTAssertEqual(keyer.dayKey(createdAt: epoch(2026, 7, 16, 4, 0, tz: "Asia/Tokyo")), "2026-07-16")
        XCTAssertEqual(keyer.dayKey(createdAt: epoch(2026, 7, 16, 23, 50, tz: "Asia/Tokyo")), "2026-07-16")
    }

    /// The zone is applied before the boundary: the same instant is a different day in Tokyo
    /// and in New York.
    func testDayKeyIsComputedInTheServersZone() {
        let ts = epoch(2026, 7, 16, 9, 0, tz: "Asia/Tokyo")     // = 2026-07-15 20:00 in New York
        XCTAssertEqual(DayKeyer(timeZone: TimeZone(identifier: "Asia/Tokyo")!, dayStartHour: 4)
                        .dayKey(createdAt: ts), "2026-07-16")
        XCTAssertEqual(DayKeyer(timeZone: TimeZone(identifier: "America/New_York")!, dayStartHour: 4)
                        .dayKey(createdAt: ts), "2026-07-15")
    }

    /// pitfalls #5, the DST case, verified against the server's own answer ("2026-03-08"):
    /// New York 2026-03-08 04:00 with a 04:00 boundary. Epoch subtraction — and, in Foundation,
    /// `Calendar.date(byAdding: .hour, value: -4)`, which is absolute-time arithmetic — both
    /// give 2026-03-07 here. Only the wall-clock shift agrees with the server.
    func testDayKeyMatchesTheServerAcrossADstTransition() {
        let keyer = DayKeyer(timeZone: TimeZone(identifier: "America/New_York")!, dayStartHour: 4)
        let ts = epoch(2026, 3, 8, 4, 0, tz: "America/New_York")
        XCTAssertEqual(ts, 1_772_956_800, "fixture drifted from the server's timestamp")

        XCTAssertEqual(keyer.dayKey(createdAt: ts), "2026-03-08")

        // What the two wrong orderings produce, spelled out so a regression is obvious.
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "America/New_York")!
        let naive = cal.dateComponents([.year, .month, .day],
                                       from: Date(timeIntervalSince1970: ts - 4 * 3600))
        XCTAssertEqual(naive.day, 7)
        let byAdding = cal.dateComponents([.year, .month, .day],
                                          from: cal.date(byAdding: .hour, value: -4,
                                                         to: Date(timeIntervalSince1970: ts))!)
        XCTAssertEqual(byAdding.day, 7)
    }

    /// The autumn transition (a 25-hour day) must not move the boundary either.
    func testDayKeyIsStableAcrossTheAutumnTransition() {
        let keyer = DayKeyer(timeZone: TimeZone(identifier: "America/New_York")!, dayStartHour: 4)
        XCTAssertEqual(keyer.dayKey(createdAt: epoch(2026, 11, 1, 3, 0, tz: "America/New_York")), "2026-10-31")
        XCTAssertEqual(keyer.dayKey(createdAt: epoch(2026, 11, 1, 5, 0, tz: "America/New_York")), "2026-11-01")
    }

    /// §7: a divider row before the first message and whenever the local day changes.
    func testStreamRowsInsertADividerWhenTheDayChanges() {
        let keyer = DayKeyer(timeZone: TimeZone(identifier: "Asia/Tokyo")!, dayStartHour: 4)
        let messages = [
            Message(seq: 1, globalId: 1, role: "user",
                    createdAt: epoch(2026, 7, 15, 23, 50, tz: "Asia/Tokyo"), archived: false, text: "a"),
            Message(seq: 2, globalId: 2, role: "assistant",
                    createdAt: epoch(2026, 7, 16, 1, 30, tz: "Asia/Tokyo"), archived: false, text: "b"),
            Message(seq: 3, globalId: 3, role: "user",
                    createdAt: epoch(2026, 7, 16, 10, 0, tz: "Asia/Tokyo"), archived: false, text: "c"),
        ]

        let rows = StreamRows.build(messages, keyer: keyer, locale: Locale(identifier: "en_US_POSIX"))

        // 01:30 still counts as the 15th, so only two dividers.
        XCTAssertEqual(rows.map(\.id), [
            .day("2026-07-15"), .message(1), .message(2),
            .day("2026-07-16"), .message(3),
        ])
    }
}
