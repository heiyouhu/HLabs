import Foundation
import AppKit
import VelaCore

/// Keeps the UI alive independently of the Python model gateway. If the gateway
/// is not running and this app was not launched by `start.command`, the
/// supervisor may start it from the project's service control script.
@MainActor
final class BackendSupervisor {
    private let client: BackendClient
    private(set) var projectRoot: URL?
    private(set) var serviceOwnedBySupervisor = false
    private(set) var isLaunching = false
    private(set) var lastLaunchAttempt = Date.distantPast
    private(set) var launchFailures = 0
    private let maximumAutomaticLaunches = 3

    init(client: BackendClient) {
        self.client = client
        self.projectRoot = Self.resolveProjectRoot()
    }

    private static func resolveProjectRoot() -> URL? {
        let fm = FileManager.default
        var candidates: [URL] = []
        if let env = ProcessInfo.processInfo.environment["VELA_PROJECT_ROOT"], !env.isEmpty {
            candidates.append(URL(fileURLWithPath: env))
        }
        let bundleURL = Bundle.main.bundleURL
        candidates.append(bundleURL.deletingLastPathComponent().deletingLastPathComponent())
        candidates.append(bundleURL.deletingLastPathComponent())
        candidates.append(bundleURL)
        candidates.append(URL(fileURLWithPath: fm.currentDirectoryPath))
        if let executable = Bundle.main.executableURL {
            var cursor = executable.deletingLastPathComponent()
            for _ in 0..<6 {
                candidates.append(cursor)
                cursor = cursor.deletingLastPathComponent()
            }
        }
        for candidate in candidates {
            let script = candidate.appendingPathComponent("scripts/service_ctl.sh")
            let config = candidate.appendingPathComponent("Config/default.json")
            if fm.isExecutableFile(atPath: script.path), fm.fileExists(atPath: config.path) {
                return candidate.standardizedFileURL
            }
        }
        return nil
    }

    var canLaunchService: Bool {
        projectRoot != nil && ProcessInfo.processInfo.environment["VELA_EXTERNAL_SERVICE"] != "1"
    }

    /// Checks health, and when allowed starts the gateway if it is not running.
    /// Returns the latest health snapshot when the gateway answers.
    func ensureAvailable() async -> HealthResponse? {
        if let health = try? await client.health(), health.app == "vela-gateway" {
            return health
        }
        guard canLaunchService, !isLaunching, !Task.isCancelled else { return nil }
        let now = Date()
        guard now.timeIntervalSince(lastLaunchAttempt) >= 6,
              launchFailures < maximumAutomaticLaunches else { return nil }
        isLaunching = true
        lastLaunchAttempt = now
        defer { isLaunching = false }
        let launched = await runServiceControl("start")
        if launched {
            serviceOwnedBySupervisor = true
            launchFailures = 0
        } else {
            launchFailures += 1
        }
        guard launched else { return nil }
        for _ in 0..<10 {
            guard !Task.isCancelled else { return nil }
            if let health = try? await client.health(timeout: 2.0), health.app == "vela-gateway" {
                return health
            }
            try? await Task.sleep(nanoseconds: 500_000_000)
        }
        return nil
    }

    func restartService() async -> HealthResponse? {
        guard !isLaunching, canLaunchService || serviceOwnedBySupervisor else { return nil }
        isLaunching = true
        lastLaunchAttempt = .distantPast
        launchFailures = 0
        _ = await runServiceControl("stop")
        serviceOwnedBySupervisor = false
        isLaunching = false
        return await ensureAvailable()
    }

    func stopServiceOnTermination() {
        let requestedByLauncher = ProcessInfo.processInfo.environment["VELA_STOP_SERVICE_ON_QUIT"] == "1"
        guard serviceOwnedBySupervisor || requestedByLauncher else { return }
        serviceOwnedBySupervisor = false
        _ = runServiceControlSynchronously("stop")
    }

    private func runServiceControl(_ argument: String) async -> Bool {
        guard let root = projectRoot else { return false }
        let script = root.appendingPathComponent("scripts/service_ctl.sh")
        let process = Process()
        process.executableURL = script
        process.arguments = [argument]
        var env = ProcessInfo.processInfo.environment
        env["VELA_PROJECT_ROOT"] = root.path
        process.environment = env
        process.currentDirectoryURL = root
        guard ProcessInfo.processInfo.environment["VELA_SKIP_CONTROLLER"] != "1" else { return false }
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = pipe
        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    try process.run()
                    // Drain before waiting so verbose startup errors cannot fill the pipe.
                    let data = pipe.fileHandleForReading.readDataToEndOfFile()
                    process.waitUntilExit()
                    let logURL = VelaPaths.logsDirectory.appendingPathComponent("service_ctl_\(argument).log")
                    try? FileManager.default.createDirectory(at: VelaPaths.logsDirectory, withIntermediateDirectories: true)
                    try? data.write(to: logURL, options: .atomic)
                    continuation.resume(returning: process.terminationStatus == 0)
                } catch {
                    continuation.resume(returning: false)
                }
            }
        }
    }

    private func runServiceControlSynchronously(_ argument: String) -> Bool {
        guard let root = projectRoot else { return false }
        let script = root.appendingPathComponent("scripts/service_ctl.sh")
        let process = Process()
        process.executableURL = script
        process.arguments = [argument]
        process.currentDirectoryURL = root
        var env = ProcessInfo.processInfo.environment
        env["VELA_PROJECT_ROOT"] = root.path
        process.environment = env
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus == 0
        } catch {
            return false
        }
    }
}

enum VelaPaths {
    static var supportDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support")
        return base.appendingPathComponent("HLabs-Assistant", isDirectory: true)
    }

    static var logsDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/HLabs-Assistant", isDirectory: true)
    }

    static var conversationFile: URL { supportDirectory.appendingPathComponent("conversation.json") }
}
