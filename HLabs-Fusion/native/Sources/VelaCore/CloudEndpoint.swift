import Foundation

/// Resolves the user-configured OpenAI-compatible base URL to the chat
/// completions endpoint. It accepts either a base like `https://host/v1` or a
/// complete `…/chat/completions` URL. Only http/https are allowed.
public enum CloudEndpoint {
    public static func chatCompletionsURL(from raw: String) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = components.host, !host.isEmpty else { return nil }
        var path = components.path
        while path.hasSuffix("/") { path.removeLast() }
        if !path.hasSuffix("/chat/completions") {
            path += "/chat/completions"
        }
        components.path = path
        return components.url
    }

    public static func isValidConfiguration(baseURL: String, model: String) -> Bool {
        chatCompletionsURL(from: baseURL) != nil
            && !model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
