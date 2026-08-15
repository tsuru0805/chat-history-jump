import SwiftUI
import HistoryCore

enum AppConfig {
    static let defaultAPIBase = "http://127.0.0.1:8890"

    /// Override with a launch argument `-apiBase http://host:port` (Xcode scheme → Arguments,
    /// or `xcrun simctl launch <udid> dev.chathistoryjump.app -apiBase http://...`), or by
    /// setting the `apiBase` key in UserDefaults. Launch arguments are read by UserDefaults
    /// automatically.
    static var apiBase: URL {
        let raw = UserDefaults.standard.string(forKey: "apiBase")?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if let raw, !raw.isEmpty, let url = URL(string: raw) { return url }
        return URL(string: defaultAPIBase)!
    }

    /// Optional launch argument `-conversation <cid>`; otherwise the newest conversation.
    static var preferredConversation: String? {
        UserDefaults.standard.string(forKey: "conversation")
    }
}

@main
struct ChatHistoryJumpApp: App {
    @State private var store = HistoryStore(api: URLSessionHistoryAPI(baseURL: AppConfig.apiBase),
                                            scheduler: TaskScheduler())

    var body: some Scene {
        WindowGroup {
            ContentView(store: store)
        }
    }
}
