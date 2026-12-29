import Foundation

/// A pause suspends input without polling. Cancellation only wakes the
/// cancelled caller, even if a new turn has already paused again.
@MainActor
public final class ExecutionGate {
    public private(set) var isPaused = false
    private var waiters: [UUID: CheckedContinuation<Void, Never>] = [:]

    public init() {}

    public func pause() { isPaused = true }

    public func resume() {
        isPaused = false
        let pending = waiters
        waiters.removeAll()
        for waiter in pending.values { waiter.resume() }
    }

    public func wait() async -> Bool {
        while isPaused && !Task.isCancelled {
            let id = UUID()
            await withTaskCancellationHandler {
                await withCheckedContinuation { waiters[id] = $0 }
            } onCancel: {
                Task { @MainActor [weak self] in
                    self?.waiters.removeValue(forKey: id)?.resume()
                }
            }
        }
        return !Task.isCancelled
    }
}
