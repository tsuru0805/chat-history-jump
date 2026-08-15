import SwiftUI
import HistoryCore

/// The history stream: `ScrollViewReader` + `LazyVStack` with stable ids (docs §6, SwiftUI
/// bullet). Newest at the bottom on open, day dividers as their own rows (docs §7), page
/// older when the first rows come into view, page newer at the bottom when `hasMoreAfter`.
///
/// Anchor landing (docs §4): every layout signal we can get — the content size of the lazy
/// stack (a `GeometryReader` in the background feeding `ContentSizeKey`), a change of the row
/// array (`onChange(of: rows)`), and every row `onAppear` — calls `store.layoutChanged()`,
/// which re-issues `scrollTo` while an anchor is pending and restarts the 160 ms settle timer.
/// The store owns the timer and the generation; this view only forwards signals and performs
/// the actual `proxy.scrollTo`. (`onGeometryChange(for:)` would be tidier but is iOS 18+.)
///
/// Viewport keeping on prepend (docs §6): the **manual** re-anchor in `keepViewport(_:)`, not
/// `.scrollPosition(id:)`. Measured on iOS 26.5, `.scrollPosition(id:anchor:)`,
/// `.defaultScrollAnchor(.bottom)` and neither all behave identically here — the rows stay put,
/// but the new batch above is unreachable until something lays it out. See `keepViewport(_:)`
/// and the README ("Keeping the viewport when prepending").
struct HistoryStreamView: View {
    let store: HistoryStore

    /// Whether the paging sentinel at each end is on screen. `onAppear`/`onDisappear` of a
    /// single edge view are honest visibility signals; the same callbacks on *rows* are not
    /// (they fire when a lazy row is created, so a prepend re-triggers paging immediately and
    /// the list runs away to the beginning of the conversation).
    @State private var topEdgeVisible = false
    @State private var bottomEdgeVisible = false

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical) {
                LazyVStack(spacing: 0) {
                    topEdge
                    ForEach(store.rows) { row in
                        rowView(row)
                            .id(row.id)
                    }
                    bottomEdge
                }
                .background(
                    GeometryReader { geo in
                        Color.clear.preference(key: ContentSizeKey.self, value: geo.size)
                    }
                )
            }
            .onPreferenceChange(ContentSizeKey.self) { _ in
                // Content size changed: rows got measured, a page merged, fonts settled…
                // Delivered on the main thread; hop explicitly for strict-concurrency builds.
                MainActor.assumeIsolated { store.layoutChanged() }
            }
            .defaultScrollAnchor(.bottom)
            .overlay { emptyState }
            .onAppear {
                // §4: the only platform-specific call.
                store.scrollTo = { seq, mode in
                    let target = targetRowID(for: seq, mode: mode)
                    var t = Transaction()
                    t.disablesAnimations = true
                    withTransaction(t) {
                        proxy.scrollTo(target, anchor: unitPoint(for: mode))
                    }
                }
            }
            .onChange(of: store.rows) { _, _ in
                store.layoutChanged()
            }
            .onChange(of: store.prependTick) { _, _ in
                keepViewport(proxy)
            }
            .onChange(of: store.pendingAnchor == nil) { _, settled in
                // A day jump lands with the anchor at the very top, so the top sentinel is
                // already on screen and its onAppear is past: re-check now that paging is
                // allowed again.
                if settled { maybePage() }
            }
        }
    }

    // MARK: rows

    @ViewBuilder
    private func rowView(_ row: StreamRow) -> some View {
        switch row {
        case let .day(_, label):
            DayDividerView(label: label)
        case let .message(m):
            MessageRowView(message: m,
                           timeLabel: store.keyer.timeLabel(createdAt: m.createdAt),
                           flashed: store.flashSeq == m.seq)
                .onAppear { store.layoutChanged() }   // a row materialising is a layout change (§4)
        }
    }

    /// Status line + paging sentinel above the first row.
    ///
    /// The sentinel is its own view with a **stable identity**, and the status (spinner /
    /// "beginning of conversation") sits above it. Putting the `if` inside the view that
    /// carries `onAppear` is a trap: switching branches re-creates the view, `onAppear` fires
    /// again the moment `loadingOlder` flips back to false, and the list pages forever.
    private var topEdge: some View {
        VStack(spacing: 0) {
            if store.loadingOlder {
                ProgressView().padding(.vertical, 10)
            } else if !store.hasMoreBefore && !store.messages.isEmpty {
                Text("Beginning of conversation")
                    .font(.caption2).foregroundStyle(.tertiary)
                    .padding(.vertical, 12)
            }
            Color.clear
                .frame(maxWidth: .infinity)
                .frame(height: 1)
                .onAppear { topEdgeVisible = true; maybePage() }
                .onDisappear { topEdgeVisible = false }
        }
    }

    private var bottomEdge: some View {
        VStack(spacing: 0) {
            Color.clear
                .frame(maxWidth: .infinity)
                .frame(height: 1)
                .onAppear { bottomEdgeVisible = true; maybePage() }
                .onDisappear { bottomEdgeVisible = false }
            if store.loadingNewer {
                ProgressView().padding(.vertical, 10)
            }
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        if store.messages.isEmpty {
            if store.loadingStream {
                ProgressView("Loading…")
            } else {
                Text(store.cid.isEmpty ? "No conversation" : "No messages")
                    .foregroundStyle(.secondary)
            }
        }
    }

    // MARK: §6 keepViewport

    /// Prepending into a `LazyVStack` leaves the new rows *unmeasured*: the scroll view keeps
    /// the rows the user is looking at where they are (good — no jump), but its content origin
    /// does not extend upwards, so scrolling up does nothing and the older rows are
    /// unreachable. Measured on iOS 26.5 — identical with `.scrollPosition(id:)`, with
    /// `.defaultScrollAnchor(.bottom)`, and with neither.
    ///
    /// So: scroll to the *new* first row (that lays the batch out), then put the row the user
    /// was looking at back at the top on the next runloop turn. Paging only starts from the
    /// top edge, so `prependAnchorSeq` — the row that was first before the merge — is what
    /// they were looking at.
    private func keepViewport(_ proxy: ScrollViewProxy) {
        guard let keep = store.prependAnchorSeq, let newFirst = store.messages.first?.seq,
              newFirst != keep else { return }
        var t = Transaction()
        t.disablesAnimations = true
        withTransaction(t) { proxy.scrollTo(StreamRowID.message(newFirst), anchor: .top) }
        Task { @MainActor in
            var t2 = Transaction()
            t2.disablesAnimations = true
            withTransaction(t2) { proxy.scrollTo(StreamRowID.message(keep), anchor: .top) }
        }
    }

    // MARK: paging

    /// Page when an edge sentinel is on screen. Suppressed while an anchor is pending: right
    /// after `open`/`jumpTo` the lazy stack materialises the edges before the scroll lands, and
    /// paging would release the anchor before we ever got to it (§4 rule 3 wants paging to
    /// release the anchor on *user* paging).
    private func maybePage() {
        guard store.pendingAnchor == nil, !store.messages.isEmpty else { return }
        if topEdgeVisible, store.hasMoreBefore, !store.loadingOlder {
            Task { await store.loadOlder() }
        }
        if bottomEdgeVisible, store.hasMoreAfter, !store.loadingNewer {
            Task { await store.loadNewer() }
        }
    }

    // MARK: scrollTo mapping

    /// For a `top` landing on a day's first message, target the day divider directly above it
    /// (if any) so the divider is visible too; the message is still the first bubble at the top.
    private func targetRowID(for seq: Int, mode: AnchorMode) -> StreamRowID {
        let id = StreamRowID.message(seq)
        guard mode == .top, let i = store.rows.firstIndex(where: { $0.id == id }), i > 0,
              case .day = store.rows[i - 1] else { return id }
        return store.rows[i - 1].id
    }

    private func unitPoint(for mode: AnchorMode) -> UnitPoint {
        switch mode {
        case .center: return .center
        case .top: return .top
        case .bottom: return .bottom
        }
    }
}

/// Content size of the lazy stack, used purely as an "layout changed" signal (docs §4).
private struct ContentSizeKey: PreferenceKey {
    static var defaultValue: CGSize { .zero }
    static func reduce(value: inout CGSize, nextValue: () -> CGSize) { value = nextValue() }
}

struct DayDividerView: View {
    let label: String
    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(.quaternary).frame(height: 1)
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(.secondary)
                .fixedSize()
            Rectangle().fill(.quaternary).frame(height: 1)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }
}

struct MessageRowView: View {
    let message: Message
    let timeLabel: String
    let flashed: Bool

    private var isUser: Bool { message.role == "user" }
    private var isAssistant: Bool { message.role == "assistant" }

    var body: some View {
        Group {
            if isUser || isAssistant {
                bubble
            } else {
                systemRow
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 3)
        .background(flashed ? Color.yellow.opacity(0.35) : Color.clear)
        .animation(.easeOut(duration: 0.5), value: flashed)
    }

    private var bubble: some View {
        HStack(alignment: .bottom, spacing: 0) {
            if isUser { Spacer(minLength: 56) }
            VStack(alignment: isUser ? .trailing : .leading, spacing: 3) {
                textView
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(isUser ? Color.accentColor.opacity(0.18) : Color(.secondarySystemBackground),
                                in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                footer
            }
            if !isUser { Spacer(minLength: 56) }
        }
    }

    private var systemRow: some View {
        VStack(spacing: 2) {
            textView
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            footer
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var textView: some View {
        if message.text.isEmpty {
            Text("(no visible text)").italic().foregroundStyle(.tertiary)
        } else {
            Text(message.text).textSelection(.enabled)
        }
    }

    private var footer: some View {
        HStack(spacing: 4) {
            if !isUser && !isAssistant {
                Text(message.role)
                Text("·")
            }
            Text(timeLabel)
            if message.archived {
                Text("·")
                Text("archived")
            }
        }
        .font(.caption2)
        .foregroundStyle(.tertiary)
    }
}
