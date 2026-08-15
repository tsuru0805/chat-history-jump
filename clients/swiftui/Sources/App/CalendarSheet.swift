import SwiftUI
import HistoryCore

/// Month grid over `GET /conversations/{cid}/days` ("This chat") or `GET /days` ("All chats",
/// docs §8). Marked days are the server's `YYYY-MM-DD` strings; nothing is re-derived from
/// `created_at` (pitfalls #5).
///
/// * per-conversation scope: tap a day → `jumpTo(first_seq, .top)`.
/// * global scope: tap a day → the conversations active that day; tap one →
///   `jumpTo(conversation_id, first_seq, .top)`.
struct CalendarSheet: View {
    let store: HistoryStore
    /// `(conversationId, seq)` — `nil` id means "the conversation already open".
    let onPick: (String?, Int) -> Void

    @Environment(\.dismiss) private var dismiss
    /// Month being shown; nil until the user navigates (then it follows the data / today).
    @State private var shownMonth: YearMonth?
    /// Global scope only: the day whose conversation list is expanded.
    @State private var selectedDay: GlobalDayEntry?

    private var calendar: Calendar {
        var c = Calendar(identifier: .gregorian)
        c.timeZone = store.keyer.timeZone
        return c
    }

    /// One shape for both calendars: count for the badge, plus what a tap does.
    private struct DayInfo {
        let count: Int
        let firstSeq: Int?              // per-conversation scope
        let global: GlobalDayEntry?     // global scope
    }

    private var daysByKey: [String: DayInfo] {
        switch store.scope {
        case .conversation:
            return Dictionary(store.daysConv.list.map {
                ($0.day, DayInfo(count: $0.count, firstSeq: $0.firstSeq, global: nil))
            }, uniquingKeysWith: { a, _ in a })
        case .all:
            return Dictionary(store.daysAll.list.map {
                ($0.day, DayInfo(count: $0.count, firstSeq: nil, global: $0))
            }, uniquingKeysWith: { a, _ in a })
        }
    }

    private var lastDayKey: String? {
        store.scope == .all ? store.daysAll.list.last?.day : store.daysConv.list.last?.day
    }

    private var dayCount: Int {
        store.scope == .all ? store.daysAll.list.count : store.daysConv.list.count
    }

    private var loading: Bool {
        store.scope == .all ? store.daysAll.loading : store.daysConv.loading
    }

    private var loadError: String? {
        store.scope == .all ? store.daysAll.error : store.daysConv.error
    }

    private var currentMonth: YearMonth {
        if let shownMonth { return shownMonth }
        if let last = lastDayKey, let c = DayKeyer.components(of: last) {
            return YearMonth(year: c.year, month: c.month)
        }
        let c = calendar.dateComponents([.year, .month], from: Date())
        return YearMonth(year: c.year ?? 2000, month: c.month ?? 1)
    }

    private var scopeBinding: Binding<SearchScope> {
        Binding(get: { store.scope }, set: { store.setScope($0) })
    }

    var body: some View {
        // A plain header rather than a NavigationStack: inside a sheet the inline navigation
        // bar overlaps the first row of content.
        VStack(spacing: 12) {
            header
            scopePicker
            monthHeader
            weekdayHeader
            grid
            dayDetail
            Spacer(minLength: 0)
            footer
        }
        .padding(.horizontal, 16)
        .padding(.top, 32)                 // clears the sheet's drag indicator
        .task { await store.loadCalendar() }
        .onChange(of: store.scope) { _, _ in
            selectedDay = nil
            Task { await store.loadCalendar() }
        }
        .presentationDetents([.medium, .large])
    }

    private var header: some View {
        HStack {
            Text("Calendar").font(.headline)
            Spacer()
            Button("Done") { dismiss() }
        }
    }

    @ViewBuilder
    private var scopePicker: some View {
        if store.supportsGlobalScope {
            Picker("Scope", selection: scopeBinding) {
                Text("This chat").tag(SearchScope.conversation)
                Text("All chats").tag(SearchScope.all)
            }
            .pickerStyle(.segmented)
            .accessibilityIdentifier("calendarScopePicker")
        }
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
                    let info = byKey[key]
                    DayCell(day: day,
                            count: info?.count,
                            selected: selectedDay?.day == key) {
                        guard let info else { return }
                        if let g = info.global {
                            // Global calendar: show that day's conversations (§8).
                            selectedDay = (selectedDay?.day == g.day) ? nil : g
                        } else if let seq = info.firstSeq {
                            onPick(nil, seq)
                        }
                    }
                } else {
                    Color.clear.frame(height: 40)
                }
            }
        }
    }

    /// Global scope: the conversations active on the tapped day. Tapping one is
    /// `jumpTo(conversation_id, first_seq, 'top')`.
    @ViewBuilder
    private var dayDetail: some View {
        if let day = selectedDay, store.scope == .all {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(store.keyer.label(forKey: day.day)) · \(day.count) messages")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                ForEach(day.conversations) { c in
                    Button {
                        onPick(c.conversationId, c.firstSeq)
                    } label: {
                        HStack {
                            Text(c.conversationId).font(.callout.weight(.medium))
                            Spacer()
                            Text("\(c.count)").font(.caption).foregroundStyle(.secondary)
                            Image(systemName: "chevron.right")
                                .font(.caption2).foregroundStyle(.tertiary)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color(.secondarySystemBackground),
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("dayConversations")
        }
    }

    private var footer: some View {
        Group {
            if loading && dayCount == 0 {
                ProgressView()
            } else if let err = loadError {
                Text(err).foregroundStyle(.secondary)
            } else {
                Text("\(dayCount) days with messages" + (store.scope == .all ? " (all chats)" : " in \(store.cid)") + " · times in \(store.keyer.timeZone.identifier), day starts at \(String(format: "%02d:00", store.keyer.dayStartHour))")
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
    let count: Int?
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(spacing: 2) {
                Text("\(day)")
                    .font(.body.weight(count == nil ? .regular : .semibold))
                    .foregroundStyle(count == nil ? Color.secondary.opacity(0.5) : Color.primary)
                if let count {
                    Text("\(count)")
                        .font(.system(size: 9))
                        .foregroundStyle(.secondary)
                } else {
                    Text(" ").font(.system(size: 9))
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 40)
            .background(count == nil ? Color.clear : Color.accentColor.opacity(selected ? 0.4 : 0.15),
                        in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(count == nil)
        .accessibilityLabel(count == nil ? "\(day), no messages" : "\(day), \(count!) messages")
    }
}
