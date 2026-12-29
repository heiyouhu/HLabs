import AppKit
import VelaCore

extension AppModel {
    /// A retry carries the actual post-action observation back to the turn loop.
    /// A completed, stopped or failed execution has no further work.
    func executeAssessed(
        _ assessed: AssessedPlan, geometry: CaptureGeometry, turn: Int, retries: ReplanState, button: PressTarget? = nil
    ) async -> RetryObservation? {
        guard isCurrent(turn) else { return nil }
        state = .working
        activityText = "准备执行计划…"
        EventLog.shared.event("execution.started", ["actions": assessed.actions.count, "turn": turn, "depth": retries.depth])

        var lastRisk: RiskLevel = .safe
        var executedCount = 0

        for (index, action) in assessed.actions.enumerated() {
            guard isCurrent(turn) else { return nil }
            if !(await waitWhilePaused(turn: turn)) { return nil }
            let risk = assessed.risk(for: action)
            lastRisk = risk
            currentAction = action
            state = .working
            let typeTitle = action.actionType?.title ?? action.type
            activityText = "正在\(typeTitle) · \(action.description)"

            if action.actionType == .done {
                EventLog.shared.event("action.skipped", ["type": action.type, "reason": "done"])
                continue
            }
            if button == nil { overlays.highlight(action: action, geometry: geometry, risk: risk) }
            EventLog.shared.event("action.started", [
                "index": index, "type": action.type,
                "risk": risk.rawValue, "grounded": action.grounding != nil, "turn": turn
            ])

            var beforeObs: AccessibilityObservation?
            var beforeSnap: CaptureSnapshot?
            let needsVerify = action.grounding != nil && [.click, .doubleClick, .rightClick].contains(action.actionType)
            do {
                if needsVerify {
                    try await executor.prepareForInput()
                    guard isCurrent(turn) else { return nil }
                    beforeObs = axReader.observe(region: selectedRegion)
                    beforeSnap = try? await screen.captureMainScreen(region: selectedRegion)
                    guard isCurrent(turn) else { return nil }
                }
                if let button {
                    guard assessed.actions.count == 1, action.actionType == .click else {
                        throw VelaError.execution("按钮与操作计划不一致。")
                    }
                    try await executor.prepareForInput()
                    try await executor.checkInputAllowed()
                    guard isCurrent(turn) else { return nil }
                    try axReader.press(button)
                    overlays.cursor.pulse(at: CGPoint(x: button.frame.midX, y: button.frame.midY))
                    EventLog.shared.event("action.axPressed", ["turn": turn])
                } else {
                    try await executor.execute(action, geometry: geometry, approvedRisk: risk)
                }
                guard isCurrent(turn) else { return nil }
                executedCount += 1
                EventLog.shared.event("action.completed", ["index": index, "type": action.type, "turn": turn])

                if needsVerify, let beforeObs {
                    try await Task.sleep(for: .milliseconds(850))
                    if !(await waitWhilePaused(turn: turn)) { return nil }
                    let afterObs = axReader.observe(region: selectedRegion)
                    let afterSnap = try? await screen.captureMainScreen(region: selectedRegion)
                    guard isCurrent(turn) else { return nil }
                    let imageDiff: Double = {
                        if let before = beforeSnap?.signature, let after = afterSnap?.signature {
                            return before.difference(from: after)
                        }
                        return 0
                    }()
                    let changed = didVisibleStateChange(beforeObs.context, afterObs.context)
                        || beforeObs.axDigest != afterObs.axDigest
                        || imageDiff > 0.008
                    let reliable = beforeSnap != nil && afterSnap != nil || (axReader.isTrusted && beforeObs.trusted)
                    EventLog.shared.event("action.verified", ["changed": changed, "reliable": reliable, "image_diff": imageDiff, "turn": turn])
                    if reliable && !changed {
                        let attempt = PlanAttempt(
                            description: action.description,
                            nx: action.params.double("nx"),
                            ny: action.params.double("ny"),
                            observedChange: false
                        )
                        let observation = ObservationBundle(ax: afterObs, snapshot: afterSnap)
                        return RetryObservation(observation: observation, attempt: attempt)
                    }
                }
            } catch let choice as ApplicationChoice {
                guard isCurrent(turn) else { return nil }
                guard assessed.actions.count == 1 else {
                    failTurn("第 \(index + 1) 步有多个匹配，已停止。请说完整的应用名。", offline: false)
                    return nil
                }
                currentAction = nil
                overlays.clearAnnotations()
                overlays.cursor.hide()
                applicationChoice = choice
                let prompt = "要打开 \(choice.names.joined(separator: " 还是 "))？"
                onReply?(prompt, false)
                appendAssistant(prompt, route: "rules")
                enterRest(activity: prompt)
                return nil
            } catch let error as VelaError {
                if case .cancelled = error { return nil }
                guard isCurrent(turn) else { return nil }
                EventLog.shared.event("action.failed", ["type": action.type, "turn": turn])
                if needsVerify, retries.canRetry, case .execution = error {
                    let observation = await gatherObservation(region: selectedRegion)
                    return RetryObservation(observation: observation, attempt: nil)
                }
                let prefix = executedCount > 0 ? "已执行 \(executedCount) 步，第 \(index + 1) 步停止。" : ""
                failTurn(prefix + error.localizedDescription, offline: isOfflineError(error))
                return nil
            } catch is CancellationError {
                return nil
            } catch {
                guard isCurrent(turn) else { return nil }
                failTurn(error.localizedDescription, offline: false)
                return nil
            }
            overlays.cursor.hide()
        }

        // A pointer move during the final action sets the pause flag after the
        // action's last gate. Hold at this safe boundary until the user resumes
        // or cancels, so the state machine never merges "paused" into "done".
        if !(await waitWhilePaused(turn: turn)) { return nil }
        guard isCurrent(turn) else { return nil }
        currentAction = nil
        overlays.hideCursor(after: 0.45)
        let summary = button == nil ? completionSummary(assessed: assessed, executed: executedCount) : "已按下按钮。"
        if !summary.isEmpty {
            onReply?(summary, false)
            appendAssistant(summary, route: assessed.plan.route, model: assessed.plan.model)
        }
        overlays.annotations.clear()
        activityText = summary.isEmpty ? "已执行 \(executedCount) 个步骤" : summary
        EventLog.shared.event("execution.completed", ["executed": executedCount, "turn": turn, "risk": lastRisk.rawValue])
        EventLog.shared.event("plan.completed", ["actions": executedCount, "turn": turn])
        if settings.speakReplies, !summary.isEmpty, state != .idle {
            state = .speaking
            speech.speak(summary)
        } else {
            enterRest(activity: activityText)
        }
        return nil
    }

    private func completionSummary(assessed: AssessedPlan, executed: Int) -> String {
        if executed <= 0 { return "" }
        if assessed.actions.count == 1, let action = assessed.actions.first, let type = action.actionType {
            switch type {
            case .scroll: return "已完成滚动。"
            case .click, .doubleClick, .rightClick: return "已执行点击。"
            case .type: return "已输入文本。"
            case .key: return "已按下快捷键。"
            case .switchApp, .openApp:
                let verb = type == .openApp ? "已打开" : "已切换到"
                return "\(verb) \(executor.verifiedApplicationName ?? "应用")。"
            case .closeApp: return "已退出应用。"
            case .openFolder: return "已请求访达打开文件夹。"
            case .openURL: return "已将链接交给默认浏览器。"
            case .hideUI: return ""
            default: break
            }
        }
        return "已完成 \(executed) 个步骤。"
    }

    private func didVisibleStateChange(_ before: ScreenContext, _ after: ScreenContext) -> Bool {
        before.bundleId != after.bundleId || before.windowTitle != after.windowTitle || before.focusedRole != after.focusedRole
    }

    func waitWhilePaused(turn: Int) async -> Bool {
        guard isCurrent(turn), await executionGate.wait() else { return false }
        return isCurrent(turn)
    }
}
