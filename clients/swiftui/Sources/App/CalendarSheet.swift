import SwiftUI
import HistoryCore

/// Month grid over `GET /days`. Marked days are the server's `YYYY-MM-DD` strings; nothing is
/// re-derived from `created_at` (pitfalls #5). Tap a marked day → `jumpTo(first_seq, .top)`.
struct CalendarSheet: View {
    let store: HistoryStore
    let onPick: (Int) -> Void

    @Environment(\.dismiss) private var dismiss
    /// Month being shown; nil until the user navigates (then it follows the data / today).
    @State private var shownMonth: YearMonth?

    private var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = store.keyer.timeZone
        return c
    }

    private var daysByKey: [String: DayEntry] {
        Dictionary(store.days.list.map { ($0.day, $0) }, uniquingKeysWith: { a, _ in a })
    }

    private var currentMonth: YearMonth {
        if let shownMonth { return shownMonth }
        if let last = store.days.list.last, let c = DayKeyer.components(of: last.day) {
            return YearMonth(year: c.year, month: c.month)
        }
        let c = calendar.dateComponents([.year, .month], from: Date())
        return YearMonth(year: c.year ?? 2000, month: c.month ?? 1)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                monthHeader
                weekdayHeader
                grid
                Spacer(minLength: 0)
                footer
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .navigationTitle("Calendar")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await store.loadDays() }
        }
        .presentationDetents([.medium, .large])
    }

    private var monthHeader: some View {
        HStack {
            Button {
                shownMonth = currentMonth.adding(months: -1)
            } label: {
                Image(systemName: "chevron.left").frame(width: 32, height: 32)
            }
            .accessibilityLabel("Previous month")
            Spacer()
            Text(monthTitle(currentMonth))
                .font(.headline)
            Spacer()
            Button {
                shownMonth = currentMonth.adding(months: 1)
            } label: {
                Image(systemName: "chevron.right").frame(width: 32, height: 32)
            }
            .accessibilityLabel("Next month")
        }
    }

    private var weekdayHeader: some View {
        let symbols = calendar.veryShortStandaloneWeekdaySymbols   // Sunday-first
        return HStack(spacing: 0) {
            ForEach(Array(symbols.enumerated()), id: \.offset) { _, s in
                Text(s)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private var grid: some View {
        let month = currentMonth
        let cells = monthCells(month)
        let byKey = daysByKey
        let columns = Array(repeating: GridItem(.flexible(), spacing: 4), count: 7)
        return LazyVGrid(columns: columns, spacing: 6) {
            ForEach(Array(cells.enumerated()), id: \.offset) { _, cell in
                if let day = cell {
                    let key = DayKeyer.format(year: month.year, month: month.month, day: day)
                    let entry = byKey[key]
                    DayCell(day: day, entry: entry) {
                        if let entry { onPick(entry.firstSeq) }
                    }
                } else {
                    Color.clear.frame(height: 40)
                }
            }
        }
    }

    private var footer: some View {
        Group {
            if store.days.loading && store.days.list.isEmpty {
                ProgressView()
            } else if let err = store.days.error {
                Text(err).foregroundStyle(.secondary)
            } else {
                Text("\(store.days.list.count) days with messages · times in \(store.keyer.timeZone.identifier), day starts at \(String(format: "%02d:00", store.keyer.dayStartHour))")
            }
        }
        .font(.caption)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .padding(.bottom, 12)
    }

    // MARK: helpers

    /// Leading nils for the weekday offset, then 1...N.
    private func monthCells(_ ym: YearMonth) -> [Int?] {
        var comps = DateComponents()
        comps.year = ym.year; comps.month = ym.month; comps.day = 1; comps.hour = 12
        guard let first = calendar.date(from: comps),
              let range = calendar.range(of: .day, in: .month, for: first) else { return [] }
        let weekday = calendar.component(.weekday, from: first)   // 1 = Sunday
        let leading = (weekday - calendar.firstWeekday + 7) % 7
        return Array(repeating: nil, count: leading) + range.map { Optional($0) }
    }

    private func monthTitle(_ ym: YearMonth) -> String {
        var comps = DateComponents()
        comps.year = ym.year; comps.month = ym.month; comps.day = 1; comps.hour = 12
        guard let d = calendar.date(from: comps) else { return "\(ym.year)-\(ym.month)" }
        return d.formatted(Date.FormatStyle(calendar: calendar, timeZone: calendar.timeZone).month(.wide).year())
    }
}

struct YearMonth: Equatable {
    var year: Int
    var month: Int

    func adding(months delta: Int) -> YearMonth {
        var total = year * 12 + (month - 1) + delta
        if total < 0 { total = 0 }
        return YearMonth(year: total / 12, month: total % 12 + 1)
    }
}

private struct DayCell: View {
    let day: Int
    let entry: DayEntry?
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 2) {
                Text("\(day)")
                    .font(.body.weight(entry == nil ? .regular : .semibold))
                    .foregroundStyle(entry == nil ? Color.secondary.opacity(0.5) : Color.primary)
                if let entry {
                    Text("\(entry.count)")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                } else {
                    Text(" ").font(.system(size: 9))
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 40)
            .background(entry == nil ? Color.clear : Color.accentColor.opacity(0.15),
                        in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(entry == nil)
        .accessibilityLabel(entry == nil ? "\(day), no messages" : "\(day), \(entry!.count) messages")
    }
}
