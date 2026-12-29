import Foundation

/// Serialize snapshots in submission order, including a clear followed by
/// shutdown. Only startup, explicit clear and shutdown need a disk barrier.
public final class ConversationStore: @unchecked Sendable {
    private let queue = DispatchQueue(label: "local.henrylin.vela.conversation", qos: .utility)
    private let file: URL
    public static let limit = 80

    public init(file: URL) { self.file = file }

    public func load() -> [ChatMessage] {
        queue.sync {
            guard let data = try? Data(contentsOf: file),
                  let saved = try? JSONDecoder().decode([ChatMessage].self, from: data) else { return [] }
            return Array(saved.suffix(Self.limit))
        }
    }

    public func save(_ messages: [ChatMessage]) {
        let snapshot = Array(messages.suffix(Self.limit))
        queue.async { [file] in
            do {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try JSONEncoder().encode(snapshot).write(to: file, options: .atomic)
            } catch {
                EventLog.shared.event("conversation.writeFailed", ["code": (error as NSError).code])
            }
        }
    }

    public func flush() {
        queue.sync {}
    }
}
