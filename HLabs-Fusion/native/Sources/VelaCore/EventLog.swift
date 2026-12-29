import Foundation

/// Local JSONL audit trail of high-level state transitions. Never pass API keys
/// or screenshots to this logger.
public final class EventLog: @unchecked Sendable {
    public static let shared = EventLog()
    private let queue = DispatchQueue(label: "local.henrylin.vela.eventlog")
    private let fileURL: URL
    private let formatter: ISO8601DateFormatter

    public init(fileURL: URL? = nil) {
        let env = ProcessInfo.processInfo.environment["VELA_EVENT_LOG"]
        if let fileURL {
            self.fileURL = fileURL
        } else if let env, !env.isEmpty {
            self.fileURL = URL(fileURLWithPath: env)
        } else {
            let logs = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent("Library/Logs/HLabs-Assistant", isDirectory: true)
            self.fileURL = logs.appendingPathComponent("events.jsonl")
        }
        formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    }

    private var handle: FileHandle?
    private var handleOffset: UInt64 = 0
    private let maxFileBytes: UInt64 = 4 * 1024 * 1024

    public var currentFileURL: URL { fileURL }

    public func event(_ name: String, _ fields: [String: Any] = [:]) {
        let timestamp = Date()
        queue.async { [self] in
            var payload = fields
            payload["ts"] = formatter.string(from: timestamp)
            payload["event"] = name
            payload["pid"] = getpid()
            writeLine(payload)
        }
    }

    private func writeLine(_ payload: [String: Any]) {
        do {
            let data = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys, .withoutEscapingSlashes])
            var line = data
            line.append(0x0A)
            var output = try openHandle()
            if handleOffset > 0, handleOffset + UInt64(line.count) > maxFileBytes {
                try rotateLog()
                output = try openHandle()
            }
            try output.write(contentsOf: line)
            handleOffset += UInt64(line.count)
        } catch {
            closeHandle()
            FileHandle.standardError.write(Data("EventLog write failed: \(error.localizedDescription)\n".utf8))
        }
    }

    private func openHandle() throws -> FileHandle {
        if let handle { return handle }
        let fm = FileManager.default
        try fm.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        if !fm.fileExists(atPath: fileURL.path) {
            fm.createFile(atPath: fileURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        let opened = try FileHandle(forWritingTo: fileURL)
        handleOffset = try opened.seekToEnd()
        handle = opened
        return opened
    }

    private func rotateLog() throws {
        closeHandle()
        let previous = fileURL.appendingPathExtension("1")
        let fm = FileManager.default
        if fm.fileExists(atPath: previous.path) { try fm.removeItem(at: previous) }
        try fm.moveItem(at: fileURL, to: previous)
    }

    private func closeHandle() {
        if let handle {
            try? handle.close()
            self.handle = nil
        }
        handleOffset = 0
    }

    public func flushForTesting() {
        queue.sync { [self] in
            try? handle?.synchronize()
        }
    }
}
