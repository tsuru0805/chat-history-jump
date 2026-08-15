import SwiftUI
import HistoryCore

/// Search field + scope control + hit list, overlaid on the stream. The field is bound straight
/// to the displayed box's query (updated synchronously in `setQuery`; only the *request* is
/// debounced — pitfalls #13).
///
/// Scope (docs §8): "This chat" reads `search.conv` (`/conversations/{cid}/search`), "All chats"
/// reads `search.all` (`/search`) — two independent boxes, and the control is hidden when the
/// backend has a single conversation. Tapping a hit is
/// `jumpTo(hit.conversation_id, hit.seq, .center)` — the conversation id is read from the hit at
/// tap time (§8 rule 4) — and the hit list is deliberately left on screen afterwards.
struct SearchOverlay: View {
    let store: HistoryStore
    let onClose: () -> Void
    let onPick: (SearchHit) -> Void

    @FocusState private var focused: Bool

    private var queryBinding: Binding<String> {
        Binding(get: { store.displayedSearch.query }, set: { store.setQuery($0) })
    }

    private var scopeBinding: Binding<SearchScope> {
        Binding(get: { store.scope }, set: { store.setScope($0) })
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search messages", text: queryBinding)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .focused($focused)
                        .accessibilityIdentifier("searchField")
                    if !store.displayedSearch.query.isEmpty {
                        Button {
                            store.setQuery("")
                        } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.tertiary)
                        }
                        .accessibilityLabel("Clear")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                Button("Cancel", action: onClose)
            }
            .padding(.horizontal, 12)
            .padding(.top, 8)
            scopePicker
            Divider()
            hitList
        }
        .background(Color(.systemBackground))
        .onAppear { focused = true }
    }

    @ViewBuilder
    private var scopePicker: some View {
        // Hidden, not disabled, when there is only one conversation (§8, last line).
        if store.supportsGlobalScope {
            Picker("Scope", selection: scopeBinding) {
                Text("This chat").tag(SearchScope.conversation)
                Text("All chats").tag(SearchScope.all)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .accessibilityIdentifier("scopePicker")
        } else {
            Spacer().frame(height: 8)
        }
    }

    @ViewBuilder
    private var hitList: some View {
        let s = store.displayedSearch
        if s.hits.isEmpty {
            VStack(spacing: 8) {
                if s.loading {
                    ProgressView()
                } else if let err = s.error {
                    Text(err).foregroundStyle(.secondary).multilineTextAlignment(.center)
                } else if s.query.trimmingCharacters(in: .whitespaces).isEmpty {
                    Text(store.scope == .all ? "Type to search all conversations"
                                             : "Type to search this conversation")
                        .foregroundStyle(.secondary)
                } else {
                    Text("No results").foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding()
        } else {
            List {
                ForEach(s.hits) { hit in
                    Button {
                        onPick(hit)
                    } label: {
                        SearchHitRow(hit: hit,
                                     conversationLabel: store.scope == .all ? hit.conversationId : nil,
                                     timeLabel: footerLabel(for: hit))
                    }
                    .buttonStyle(.plain)
                    .onAppear {
                        if hit.id == s.hits.last?.id {
                            Task { await store.searchLoadMore() }
                        }
                    }
                }
                if s.loading {
                    HStack { Spacer(); ProgressView(); Spacer() }
                        .listRowSeparator(.hidden)
                } else if let err = s.error {
                    Text(err).font(.footnote).foregroundStyle(.secondary)
                } else if !s.hasMore {
                    Text("End of results")
                        .font(.caption).foregroundStyle(.tertiary)
                        .frame(maxWidth: .infinity)
                        .listRowSeparator(.hidden)
                } else if store.scope == .conversation, !store.canLoadMoreConversationHits {
                    // The list outlived the conversation it was found in, so its `before_seq`
                    // points into that one and paging is refused (docs §8 rule 4 / pitfall #23).
                    // Say so, since the way out is re-running the query, not scrolling harder.
                    Text("More results exist in \(store.searchConv.cid). Search again to page them in \(store.cid).")
                        .font(.caption).foregroundStyle(.tertiary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity)
                        .listRowSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollDismissesKeyboard(.immediately)
        }
    }

    private func footerLabel(for hit: SearchHit) -> String {
        let day = store.keyer.dayKey(createdAt: hit.createdAt)
        let time = store.keyer.timeLabel(createdAt: hit.createdAt)
        var parts = [hit.role, "\(day) \(time)"]
        if hit.archived { parts.append("archived") }
        return parts.joined(separator: " · ")
    }
}

struct SearchHitRow: View {
    let hit: SearchHit
    /// Shown for global hits so the user can see which conversation a hit lives in (docs §8).
    let conversationLabel: String?
    let timeLabel: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let conversationLabel, !conversationLabel.isEmpty {
                Text(conversationLabel)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.tint)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.accentColor.opacity(0.12),
                                in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            }
            // Three runs, as delivered. No offsets, no arithmetic (pitfalls #3).
            (Text(oneLine(hit.snippetBefore))
                + Text(oneLine(hit.snippetMatch)).bold().foregroundStyle(.tint)
                + Text(oneLine(hit.snippetAfter)))
                .font(.body)
                .lineLimit(2)
            Text(timeLabel)
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    /// Collapse newlines for the one-line preview (docs/api.md, snippets).
    private func oneLine(_ s: String) -> String {
        s.replacingOccurrences(of: "\r\n", with: " ")
         .replacingOccurrences(of: "\n", with: " ")
         .replacingOccurrences(of: "\r", with: " ")
    }
}
