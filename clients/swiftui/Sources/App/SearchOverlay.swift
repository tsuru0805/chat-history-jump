import SwiftUI
import HistoryCore

/// Search field + hit list, overlaid on the stream. The field is bound straight to
/// `store.search.query` (updated synchronously in `setQuery`; only the *request* is
/// debounced — pitfalls #13). Tapping a hit → `jumpTo(seq, .center)`.
struct SearchOverlay: View {
    let store: HistoryStore
    let onClose: () -> Void
    let onPick: (Int) -> Void

    @FocusState private var focused: Bool

    private var queryBinding: Binding<String> {
        Binding(get: { store.search.query }, set: { store.setQuery($0) })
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
                    if !store.search.query.isEmpty {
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
            .padding(.vertical, 8)
            Divider()
            hitList
        }
        .background(Color(.systemBackground))
        .onAppear { focused = true }
    }

    @ViewBuilder
    private var hitList: some View {
        let s = store.search
        if s.hits.isEmpty {
            VStack(spacing: 8) {
                if s.loading {
                    ProgressView()
                } else if let err = s.error {
                    Text(err).foregroundStyle(.secondary).multilineTextAlignment(.center)
                } else if s.query.trimmingCharacters(in: .whitespaces).isEmpty {
                    Text("Type to search this conversation").foregroundStyle(.secondary)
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
                        onPick(hit.seq)
                    } label: {
                        SearchHitRow(hit: hit, timeLabel: footerLabel(for: hit))
                    }
                    .buttonStyle(.plain)
                    .onAppear {
                        if hit.seq == s.hits.last?.seq {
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
    let timeLabel: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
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
