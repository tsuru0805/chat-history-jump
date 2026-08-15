import SwiftUI
import HistoryCore

/// Single screen: top bar (conversation picker · search toggle · calendar toggle) over the
/// history stream. Search is an overlay above the stream (the stream stays mounted so a
/// tapped hit lands in the already-laid-out list); the calendar is a sheet.
struct ContentView: View {
    let store: HistoryStore

    @State private var showSearch = false
    @State private var showCalendar = false

    var body: some View {
        NavigationStack {
            ZStack {
                HistoryStreamView(store: store)
                if showSearch {
                    SearchOverlay(store: store,
                                  onClose: { showSearch = false },
                                  onPick: { hit in
                                      // The overlay closes but the hit list is kept in the
                                      // store: reopening search shows it again, in whatever
                                      // conversation the jump landed in (docs §8 rule 4).
                                      showSearch = false
                                      Task { await store.jumpToHit(hit) }
                                  })
                    .transition(.opacity)
                }
            }
            .animation(.easeInOut(duration: 0.15), value: showSearch)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) { conversationMenu }
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        showSearch.toggle()
                    } label: {
                        Image(systemName: "magnifyingglass")
                    }
                    .accessibilityLabel("Search")
                    Button {
                        showCalendar = true
                    } label: {
                        Image(systemName: "calendar")
                    }
                    .accessibilityLabel("Calendar")
                }
            }
            .sheet(isPresented: $showCalendar) {
                CalendarSheet(store: store) { conversationId, firstSeq in
                    showCalendar = false
                    Task { await store.jumpTo(conversationId: conversationId, seq: firstSeq, mode: .top) }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let err = store.lastError {
                    errorBanner(err)
                }
            }
        }
        .task {
            await store.bootstrap(preferredCid: AppConfig.preferredConversation)
            if let scope = AppConfig.initialScope { store.setScope(scope) }
            if let q = AppConfig.initialQuery {
                showSearch = true
                store.setQuery(q)
            }
        }
    }

    private var conversationMenu: some View {
        Menu {
            ForEach(store.conversations) { c in
                Button {
                    guard c.conversationId != store.cid else { return }
                    Task { await store.open(c.conversationId) }
                } label: {
                    if c.conversationId == store.cid {
                        Label("\(c.conversationId)  (\(c.count))", systemImage: "checkmark")
                    } else {
                        Text("\(c.conversationId)  (\(c.count))")
                    }
                }
            }
            if store.conversations.isEmpty {
                Text("No conversations")
            }
        } label: {
            HStack(spacing: 4) {
                Text(store.cid.isEmpty ? "History" : store.cid)
                    .font(.headline)
                    .foregroundStyle(.primary)
                Image(systemName: "chevron.down")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityLabel("Conversation")
    }

    private func errorBanner(_ text: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
            Text(text).font(.footnote).lineLimit(2)
            Spacer(minLength: 0)
            Button("Dismiss") { store.clearError() }
                .font(.footnote.weight(.semibold))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.thinMaterial)
        .overlay(alignment: .top) { Divider() }
    }
}
