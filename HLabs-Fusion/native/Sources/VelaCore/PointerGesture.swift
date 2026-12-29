import CoreGraphics

/// Pairs every mouse-down with a release, even if a sleep is cancelled.
/// The caller owns event posting, so these gestures can run against a recorder.
@MainActor
public enum PointerGesture {
    public typealias Emit = (CGEventType, CGPoint, CGMouseButton, Int64) -> Void

    public static func click(at point: CGPoint, button: CGMouseButton, count: Int64, doubleClick: Bool = false, emit: Emit) async throws {
        try Task.checkCancellation()
        let right = button == .right
        emit(right ? .rightMouseDown : .leftMouseDown, point, button, count)
        defer { emit(right ? .rightMouseUp : .leftMouseUp, point, button, count) }
        try await Task.sleep(for: .milliseconds(doubleClick ? 35 : 55))
    }

    public static func drag(
        from start: CGPoint, to end: CGPoint, durationMs: Int,
        interrupted: () -> Bool, emit: Emit
    ) async throws {
        try Task.checkCancellation()
        var position = start
        emit(.leftMouseDown, position, .left, 1)
        defer { emit(.leftMouseUp, position, .left, 1) }
        try await Task.sleep(for: .milliseconds(55))
        let steps = max(4, durationMs / 20)
        for step in 1...steps {
            try Task.checkCancellation()
            guard !interrupted() else {
                throw VelaError.execution("已释放鼠标并停止拖动，请检查当前位置。")
            }
            let t = Double(step) / Double(steps)
            let eased = t * t * (3.0 - 2.0 * t)
            position = CGPoint(x: start.x + (end.x - start.x) * eased, y: start.y + (end.y - start.y) * eased)
            emit(.leftMouseDragged, position, .left, 1)
            try await Task.sleep(for: .milliseconds(durationMs / steps))
        }
        try await Task.sleep(for: .milliseconds(50))
    }
}
