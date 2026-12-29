import AppKit
import VelaCore

extension AppModel {
    /// Returns false only when an ordinary click still needs visual grounding.
    func handleControl(_ command: ControlCommand, text: String, turn: Int) async throws -> Bool {
        guard !command.label.isEmpty, command.label.count <= 160 else {
            throw VelaError.execution("请说出要找的按钮名称。")
        }
        let ax = axReader.observe(region: selectedRegion)
        let matches = ax.buttons.filter { command.matches($0.label) }
        if matches.isEmpty && !command.guideOnly { return false }
        guard isCurrent(turn) else { return true }
        if matches.count > 1 {
            for target in matches.prefix(8) { markControl(target.frame) }
            let message = "找到多个同名按钮，请圈选其中一个。"
            appendAssistant(message, route: "rules", isError: true)
            state = .error
            EventLog.shared.event("action.ambiguous", ["turn": turn, "count": matches.count])
            return true
        }
        if let target = matches.first {
            if command.guideOnly {
                markControl(target.frame)
                finishGuidance(target.enabled ? "在这里。" : "在这里，按钮目前不可用。", turn: turn, visual: false)
                return true
            }
            guard target.enabled else { throw VelaError.execution("这个按钮目前不可用。") }
            let center = CGPoint(x: target.frame.midX, y: target.frame.midY)
            guard let display = NSScreen.screens.first(where: { DisplaySpace.cgFrame(for: $0).contains(center) }) else {
                throw VelaError.execution("按钮不在当前屏幕范围内。")
            }
            let geometry = CaptureGeometry(frame: DisplaySpace.cgFrame(for: display), scale: display.backingScaleFactor)
            guard let point = CoordinateMapper.normalizedPoint(global: center, capture: geometry) else {
                throw VelaError.execution("按钮位置无效。")
            }
            let action = PlanAction(type: "click", description: "点击“\(target.label)”按钮",
                                    params: ["nx": .number(point.x), "ny": .number(point.y)])
            let plan = PlanResponse(intent: "press_button", spoken: "", route: "rules", model: "Accessibility",
                                    actions: [action], requiresConfirmation: true)
            let retries = ReplanState()
            let observation = ObservationBundle(ax: ax, snapshot: nil)
            EventLog.shared.event("plan.received", ["intent": plan.intent, "route": plan.route, "actions": 1, "turn": turn])
            markControl(target.frame)
            if let assessed = review(plan, text: text, observation: observation, turn: turn, retries: retries),
               isCurrent(turn) {
                _ = await executeAssessed(assessed, geometry: geometry, turn: turn, retries: retries, button: target)
            }
            return true
        }

        // Visual estimates are annotations only. Never send a guidance request
        // to the action planner, even if no screen permission is available.
        guard screen.hasPermission else {
            throw VelaError.permission("没有匹配的系统按钮。允许屏幕录制后，可以用画面定位。")
        }
        let snapshot = try await screen.captureMainScreen(region: selectedRegion)
        guard isCurrent(turn) else { return true }
        let result = try await backend.ground(GroundRequest(screenshotBase64: snapshot.pngData,
                                                            instruction: command.label, action: "click"))
        guard isCurrent(turn) else { return true }
        guard axReader.targetApplication()?.processIdentifier == ax.targetPID,
              let center = CoordinateMapper.globalPoint(nx: result.nx, ny: result.ny, capture: snapshot.geometry) else {
            throw VelaError.execution("界面已变化或定位无效，请重新试一次。")
        }
        markControl(CGRect(x: center.x - 40, y: center.y - 18, width: 80, height: 36))
        finishGuidance("可能在标记的位置。", turn: turn, visual: true)
        return true
    }

    private func markControl(_ rect: CGRect) {
        overlays.annotations.show([AnnotationMark(kind: .box(rect: rect.insetBy(dx: -5, dy: -5)), duration: 6)])
    }

    private func finishGuidance(_ message: String, turn: Int, visual: Bool) {
        let route = visual ? "deskforge" : "rules"
        EventLog.shared.event("plan.received", ["intent": "guide", "route": route, "actions": 0, "turn": turn])
        onReply?(message, false)
        appendAssistant(message, route: route)
        EventLog.shared.event("plan.completed", ["actions": 0, "turn": turn, "route": route])
        if settings.speakReplies {
            state = .speaking
            speech.speak(message)
        } else {
            enterRest(activity: message)
        }
    }
}
