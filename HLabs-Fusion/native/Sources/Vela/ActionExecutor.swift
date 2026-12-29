import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import VelaCore

@MainActor
final class ActionExecutor {
    private(set) var verifiedApplicationName: String?
    var cursorMove: ((CGPoint, String?) -> Void)?
    var cursorPulse: ((CGPoint) -> Void)?
    var isPaused: () -> Bool = { false }
    var hideUI: (() -> Void)?
    /// Suspends immediately before a press if the user has taken over. Returns
    /// false when the task was cancelled while waiting.
    var pauseGate: (() async -> Bool)?
    var axReader: AccessibilityContextReader?

    let eventSource = CGEventSource(stateID: .hidSystemState)

    // MARK: Execution

    func checkInputAllowed() async throws {
        try Task.checkCancellation()
        guard await pauseGate?() ?? true else { throw VelaError.cancelled }
        try Task.checkCancellation()
    }

    /// Brings the observed target app to the front before synthetic input. If
    /// the command was typed into Vela's (non-activating) bar, the target may
    /// still be active; if a deep link/menu temporarily activated Vela, this
    /// restores the user's app so the first click is not swallowed as merely
    /// activating its window and keystrokes go to the right key window.
    func prepareForInput() async throws {
        try await checkInputAllowed()
        guard let target = axReader?.targetApplication(), !target.isTerminated else {
            throw VelaError.execution("没有可用的前台应用。")
        }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier { return }
        _ = activate(target)
        try await sleep(milliseconds: 220)
        try await checkInputAllowed()
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier else {
            throw VelaError.execution("未能恢复目标应用，已停止输入。")
        }
    }

    func execute(_ action: PlanAction, geometry: CaptureGeometry, approvedRisk: RiskLevel) async throws {
        try await checkInputAllowed()
        guard let type = action.actionType else { throw VelaError.unsupported(action.type) }
        let label = action.description
        switch type {
        case .click, .doubleClick, .rightClick, .drag, .scroll, .type, .key:
            try await prepareForInput()
            try await checkInputAllowed()
        default:
            break
        }
        switch type {
        case .move:
            let point = try point(action, geometry: geometry)
            try requireAccessibility()
            try await animatePointer(to: point, duration: 0.34, label: label)
        case .click, .doubleClick, .rightClick:
            let point = try point(action, geometry: geometry)
            try requireAccessibility()
            try await animatePointer(to: point, duration: 0.28, label: label)
            try await sleep(milliseconds: 65)
            try await checkInputAllowed()
            cursorPulse?(point)
            try await postClick(at: point, type: type)
        case .drag:
            let start = try point(action, geometry: geometry)
            guard let nx2 = action.params.double("nx2"), let ny2 = action.params.double("ny2"),
                  let end = CoordinateMapper.globalPoint(nx: nx2, ny: ny2, capture: geometry) else {
                throw VelaError.unsupported("拖动终点坐标无效")
            }
            let durationMs = action.params.int("duration_ms") ?? 380
            try requireAccessibility()
            try await animatePointer(to: start, duration: 0.24, label: label)
            try await checkInputAllowed()
            try await PointerGesture.drag(from: start, to: end, durationMs: durationMs, interrupted: isPaused) {
                event, point, button, count in
                if event == .leftMouseDragged { cursorMove?(point, nil) }
                postMouse(event, at: point, button: button, clickState: count)
            }
            cursorPulse?(end)
        case .scroll:
            try requireAccessibility()
            let dy = Int32(action.params.int("delta_y") ?? 0)
            let dx = Int32(action.params.int("delta_x") ?? 0)
            try await postScroll(deltaY: dy, deltaX: dx)
        case .type, .key:
            try requireAccessibility()
            try await sendKeyboardInput(action, approvedRisk: approvedRisk)
        case .closeApp:
            let name = action.params.string("name") ?? ""
            guard let app = resolveApplication(named: name) else {
                throw VelaError.execution("没找到正在运行的应用。")
            }
            if app.processIdentifier == getpid() {
                throw VelaError.execution("不能关闭 Jarvis 自己。")
            }
            guard app.terminate() else {
                throw VelaError.execution("应用未接受退出请求。")
            }
            for _ in 0..<30 where !app.isTerminated {
                try await sleep(milliseconds: 100)
                try await checkInputAllowed()
            }
            guard app.isTerminated else {
                throw VelaError.execution("应用仍在运行，请检查是否需要保存。")
            }
        case .openApp, .switchApp:
            verifiedApplicationName = nil
            let name = action.params.string("name") ?? ""
            let app: NSRunningApplication
            if type == .switchApp {
                guard let running = resolveApplication(named: name) else {
                    throw VelaError.execution("应用未运行，请用“打开”启动。")
                }
                app = running
            } else {
                app = try await resolveOrLaunchApplication(named: name)
            }
            try await checkInputAllowed()
            if NSWorkspace.shared.frontmostApplication?.processIdentifier != app.processIdentifier {
                _ = activate(app)
            }
            for _ in 0..<25 {
                if app.isTerminated { break }
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
                    verifiedApplicationName = app.bundleURL?.deletingPathExtension().lastPathComponent ?? app.localizedName
                    return
                }
                try await sleep(milliseconds: 100)
                try await checkInputAllowed()
            }
            throw VelaError.execution("应用没有切到前台，已停止后续操作。")
        case .openFolder:
            guard let key = action.params.string("folder"), let folder = StandardFolder(rawValue: key),
                  let url = folder.url else {
                throw VelaError.unsupported("不支持这个文件夹")
            }
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory),
                  isDirectory.boolValue, NSWorkspace.shared.open(url) else {
                throw VelaError.execution("无法打开文件夹，请检查目录是否存在及访问权限。")
            }
            try await sleep(milliseconds: 350)
        case .focusWindow:
            try requireAccessibility()
            guard let reader = axReader, let target = reader.targetApplication() else {
                throw VelaError.execution("找不到要聚焦的应用")
            }
            let title = action.params.string("title") ?? ""
            let raised = reader.raiseWindow(pid: target.processIdentifier, matching: title)
            _ = activate(target)
            guard raised else {
                throw VelaError.execution("在 \(target.localizedName ?? "当前应用") 中找不到窗口“\(title)”")
            }
            try await sleep(milliseconds: 250)
        case .openURL:
            guard let raw = action.params.string("url"), let url = URL(string: raw),
                  let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
                throw VelaError.unsupported("只允许打开 http/https 链接")
            }
            guard NSWorkspace.shared.open(url) else {
                throw VelaError.execution("系统拒绝打开链接")
            }
            try await sleep(milliseconds: 550)
        case .wait:
            let seconds = action.params.double("seconds") ?? 0.5
            try await sleep(seconds: seconds)
        case .hideUI:
            hideUI?()
        case .done:
            break
        }
    }

    // MARK: Pointer helpers

    private func point(_ action: PlanAction, geometry: CaptureGeometry) throws -> CGPoint {
        guard let nx = action.params.double("nx"), let ny = action.params.double("ny"),
              let point = CoordinateMapper.globalPoint(nx: nx, ny: ny, capture: geometry) else {
            throw VelaError.execution("坐标超出已授权屏幕范围")
        }
        return point
    }

    private func animatePointer(to target: CGPoint, duration: Double, label: String?) async throws {
        let start = CGEvent(source: nil)?.location ?? target
        let steps = max(1, Int(duration * 50.0))
        for step in 1...steps {
            try Task.checkCancellation()
            let t = Double(step) / Double(steps)
            let eased = t * t * (3.0 - 2.0 * t)
            let point = CGPoint(
                x: start.x + (target.x - start.x) * eased,
                y: start.y + (target.y - start.y) * eased
            )
            cursorMove?(point, label)
            postMouse(.mouseMoved, at: point, button: .left)
            try await sleep(milliseconds: Int(duration * 1_000.0 / Double(steps)))
            try await checkInputAllowed()
        }
        cursorMove?(target, label)
        postMouse(.mouseMoved, at: target, button: .left)
    }

    private func postClick(at point: CGPoint, type: ActionType) async throws {
        let isDouble = type == .doubleClick
        let button: CGMouseButton = type == .rightClick ? .right : .left
        try await PointerGesture.click(at: point, button: button, count: 1, doubleClick: isDouble, emit: postMouse)
        if isDouble {
            try await sleep(milliseconds: 75)
            try await checkInputAllowed()
            try await PointerGesture.click(at: point, button: button, count: 2, doubleClick: true, emit: postMouse)
        }
        try await sleep(milliseconds: 45)
    }

    private func postMouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64 = 0) {
        guard let event = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
        if clickState > 0 {
            event.setIntegerValueField(.mouseEventClickState, value: clickState)
        }
        event.setIntegerValueField(.eventSourceUserData, value: CoordinateMapper.aiEventMagic)
        event.post(tap: .cghidEventTap)
    }

    private func postScroll(deltaY: Int32, deltaX: Int32) async throws {
        guard let event = CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0) else {
            throw VelaError.execution("无法创建滚动事件")
        }
        event.setIntegerValueField(.eventSourceUserData, value: CoordinateMapper.aiEventMagic)
        event.post(tap: .cghidEventTap)
        try await sleep(milliseconds: 140)
    }

    // MARK: Guards & timing

    private func requireAccessibility() throws {
        guard AXIsProcessTrusted() else {
            throw VelaError.permission("辅助功能。请到“系统设置 → 隐私与安全性 → 辅助功能”开启 Jarvis，然后点击“恢复”。")
        }
    }

    func sleep(milliseconds: Int) async throws {
        guard milliseconds > 0 else { return }
        do {
            try await Task.sleep(nanoseconds: UInt64(milliseconds) * 1_000_000)
        } catch {
            throw VelaError.cancelled
        }
    }

    private func sleep(seconds: Double) async throws {
        try await sleep(milliseconds: Int(max(0, seconds) * 1_000))
    }
}
