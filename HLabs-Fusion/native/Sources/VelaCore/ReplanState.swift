/// Scoped to a single user request, including all confirmation dialogs.
public struct ReplanState {
    public private(set) var depth = 0
    public private(set) var attempts: [PlanAttempt] = []
    public var canRetry: Bool { depth < 2 }

    public init() {}

    /// Execution errors consume a retry even when no click was observed.
    public mutating func advance(after attempt: PlanAttempt?) -> Bool {
        guard canRetry else { return false }
        depth += 1
        if let attempt { attempts.append(attempt) }
        return true
    }

    public func repeatsUnchangedClick(in actions: [PlanAction]) -> Bool {
        actions.contains { action in
            guard [.click, .doubleClick, .rightClick].contains(action.actionType),
                  let x = action.params.double("nx"), let y = action.params.double("ny") else { return false }
            return attempts.contains { attempt in
                guard !attempt.observedChange, let ax = attempt.nx, let ay = attempt.ny else { return false }
                return abs(ax - x) < 0.012 && abs(ay - y) < 0.012
            }
        }
    }
}
