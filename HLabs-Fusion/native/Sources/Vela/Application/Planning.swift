import AppKit
import VelaCore

struct ObservationBundle {
    let ax: AccessibilityObservation
    let snapshot: CaptureSnapshot?
    let captureError: String?
    var geometry: CaptureGeometry? { snapshot?.geometry }

    init(ax: AccessibilityObservation, snapshot: CaptureSnapshot?, captureError: String? = nil) {
        self.ax = ax
        self.snapshot = snapshot
        self.captureError = captureError
    }
}

struct RetryObservation {
    let observation: ObservationBundle
    let attempt: PlanAttempt?
}

extension AppModel {
    func runTurn(text: String, history: [HistoryMessage], turn: Int, source: InputSource) async {
        guard isCurrent(turn) else { return }
        state = .thinking
        activityText = "正在理解你的意图…"
        EventLog.shared.event("user.submitted", ["characters": text.count, "source": source.rawValue, "turn": turn, "replan": false])

        if let command = ControlCommand(text) {
            do {
                if try await handleControl(command, text: text, turn: turn) { return }
            } catch {
                if isCurrent(turn) {
                    failTurn(error.localizedDescription, offline: (error as? VelaError).map(isOfflineError) ?? false)
                }
                return
            }
        }
        var retries = ReplanState()
        var previousObservation: ObservationBundle?
        while isCurrent(turn) {
            do {
                let plan: PlanResponse
                let observation: ObservationBundle
                let canPreflight = previousObservation == nil && selectedRegion == nil
                    && !settings.autoInsertReplies && !settings.cloudEnabled && settings.routingPreference != .cloud
                let route: BackendClient.InitialRoute = canPreflight
                    ? try await backend.initialRoute(text: text, history: history) : .observe
                if case .answer(let answer) = route {
                    guard isCurrent(turn) else { return }
                    plan = answer
                    observation = ObservationBundle(ax: AccessibilityObservation(
                        context: ScreenContext(), targetPID: nil, focusedElement: nil,
                        axDigest: "", trusted: false
                    ), snapshot: nil)
                    EventLog.shared.event("turn.textOnly", ["turn": turn])
                } else {
                    guard isCurrent(turn) else { return }
                    if let previousObservation {
                        observation = previousObservation
                    } else if case .focus = route {
                        observation = ObservationBundle(ax: axReader.observe(maxNodes: 0), snapshot: nil)
                        EventLog.shared.event("turn.focusOnly", ["turn": turn])
                    } else {
                        observation = await gatherObservation(region: selectedRegion)
                    }
                    guard isCurrent(turn) else { return }
                    let request = makePlanRequest(
                        text: text, history: history, observation: observation,
                        routingPreference: settings.routingPreference,
                        isReplan: retries.depth > 0, attempts: retries.attempts
                    )
                    plan = try await backend.plan(request, timeout: 110)
                    if case .focus = route {
                        let allowed: Set<ActionType> = [.openFolder, .openApp, .switchApp, .closeApp, .openURL, .key, .type]
                        guard plan.route == "rules", !plan.actions.isEmpty,
                              plan.actions.allSatisfy({ $0.actionType.map(allowed.contains) == true }) else {
                            throw VelaError.decoding("快捷指令的操作类型发生变化，已停止执行。")
                        }
                    }
                }
                guard isCurrent(turn) else { return }
                EventLog.shared.event("plan.received", [
                    "intent": plan.intent, "route": plan.route, "model": plan.model ?? "",
                    "actions": plan.actions.count, "latency_ms": plan.latencyMs ?? 0, "turn": turn
                ])
                guard let assessed = review(plan, text: text, observation: observation, turn: turn, retries: retries, savePreview: source == .text),
                      isCurrent(turn) else { return }
                // Do not apply a screen-dependent first action to another
                // application after inference or a nested confirmation loop.
                if let first = assessed.actions.first?.actionType, first.dependsOnFrontApp,
                   let observed = observation.ax.targetPID,
                   axReader.targetApplication()?.processIdentifier != observed {
                    failTurn("前台应用已改变，已停止操作。请返回目标应用后重新发出指令。", offline: false)
                    return
                }
                let geometry = observation.geometry ?? fallbackGeometry()
                guard let retry = await executeAssessed(
                    assessed, geometry: geometry, turn: turn, retries: retries
                ), await waitWhilePaused(turn: turn) else { return }
                guard retries.advance(after: retry.attempt) else {
                    failTurn("我重新观察后仍没有看到界面变化，已停止重复点击以避免误操作。你可以接管屏幕，或换一种说法让我重试。", offline: false)
                    return
                }
                previousObservation = retry.observation
                state = .thinking
                currentAction = nil
                activityText = retry.attempt == nil ? "操作失败 · 重新观察并规划…" : "未观察到界面变化 · 重新观察并规划…"
                overlays.clearAnnotations()
                overlays.cursor.hide()
                EventLog.shared.event("action.replanned", ["depth": retries.depth, "turn": turn])
            } catch is CancellationError {
                return
            } catch VelaError.cancelled {
                return
            } catch {
                guard isCurrent(turn) else { return }
                let prefix = retries.depth > 0 ? "重新规划失败：" : ""
                failTurn(prefix + error.localizedDescription, offline: (error as? VelaError).map(isOfflineError) ?? false)
                return
            }
        }
    }

    func gatherObservation(region: CGRect?) async -> ObservationBundle {
        let ax = axReader.observe(region: region)
        guard screen.hasPermission else { return ObservationBundle(ax: ax, snapshot: nil) }
        do {
            let snapshot = try await screen.captureMainScreen(region: region)
            return ObservationBundle(ax: ax, snapshot: snapshot)
        } catch {
            return ObservationBundle(ax: ax, snapshot: nil, captureError: error.localizedDescription)
        }
    }

    private func cloudRequestConfig() -> CloudRequestConfig? {
        guard !Fusion.shared.enabled, settings.cloudEnabled else { return nil }
        let key = KeychainStore.read()
        return CloudRequestConfig(
            enabled: true,
            baseURL: settings.cloudBaseURL.trimmingCharacters(in: .whitespacesAndNewlines),
            apiKey: key,
            model: settings.cloudModel.trimmingCharacters(in: .whitespacesAndNewlines),
            sendScreenshot: settings.cloudSendScreenshot
        )
    }

    private func makePlanRequest(text: String, history: [HistoryMessage], observation: ObservationBundle, routingPreference: RoutingPreference, isReplan: Bool, attempts: [PlanAttempt]) -> PlanRequest {
        PlanRequest(
            text: text,
            history: history,
            context: observation.ax.context,
            screenshotBase64: observation.snapshot?.pngData,
            capture: observation.geometry,
            cloud: cloudRequestConfig(),
            routingPreference: routingPreference.rawValue,
            isReplan: isReplan,
            attempts: attempts
        )
    }

    func review(
        _ plan: PlanResponse, text: String, observation: ObservationBundle, turn: Int, retries: ReplanState, savePreview: Bool = false
    ) -> AssessedPlan? {
        let assessed = safety.assess(plan: plan, context: observation.ax.context, userText: text)
        if retries.repeatsUnchangedClick(in: assessed.actions) {
            appendAssistant("重新观察后仍定位到同一位置，但界面没有变化。为了安全，我没有再次点击。你可以接管后告诉我下一步，或让我换一种方式。", route: plan.route, model: plan.model, latency: plan.latencyMs, isError: true)
            state = .error
            activityText = "界面无变化 · 已停止重复点击"
            EventLog.shared.event("action.replanStopped", ["reason": "same_coordinates"])
            return nil
        }
        let spoken = plan.spoken.trimmingCharacters(in: .whitespacesAndNewlines)

        if !assessed.rejected.isEmpty {
            let details = assessed.rejected.prefix(2).compactMap { $0.error }.joined(separator: "；")
            EventLog.shared.event("plan.rejectedActions", ["count": assessed.rejected.count, "turn": turn])
            if assessed.actions.isEmpty {
                let message = "安全策略已拦截这个计划：\(details)。没有执行任何输入。"
                appendAssistant(message, route: plan.route, model: plan.model, latency: plan.latencyMs, isError: true)
                state = .error
                activityText = "已拦截不安全的动作"
                return nil
            }
        }

        if assessed.actions.isEmpty {
            if spoken.isEmpty {
                let message = retries.depth > 0 ? "重新观察后没有找到可执行的新方案。" : "我已收到，但这次没有得到可显示的回复。"
                appendAssistant(message, route: plan.route, model: plan.model, latency: plan.latencyMs, isError: true)
                state = .error
                activityText = "没有可显示的回答"
                return nil
            }
            onReply?(spoken, false)
            appendAssistant(spoken, route: plan.route, model: plan.model, latency: plan.latencyMs)
            if settings.autoInsertReplies, observation.ax.trusted,
               safety.mayInsertReply(plan, context: observation.ax.context, isReplan: retries.depth > 0) {
                let inserted = axReader.insertReply(spoken, into: observation.ax)
                EventLog.shared.event("reply.insertion", ["inserted": inserted, "turn": turn])
                if !inserted {
                    appendAssistant("未能插入回答。请确认原输入框仍在前台且支持辅助功能写入。", isError: true)
                }
            }
            EventLog.shared.event("plan.completed", ["route": plan.route, "actions": 0, "turn": turn])
            if settings.speakReplies {
                state = .speaking
                speech.speak(spoken)
            } else {
                enterRest(activity: spoken.replacingOccurrences(of: "\n", with: " "))
            }
            return nil
        }

        if savePreview, !spoken.isEmpty {
            appendAssistant(spoken, route: plan.route, model: plan.model, latency: plan.latencyMs)
        }
        if !assessed.rejected.isEmpty {
            let details = assessed.rejected.prefix(2).compactMap { $0.error }.joined(separator: "；")
            appendAssistant("安全策略过滤了 \(assessed.rejected.count) 个步骤：\(details)。其余步骤仍按确认流程处理。", isError: true)
        }

        guard safety.needsConfirmation(for: assessed, autoApproveNonDangerous: settings.autoApproveNonDangerous) else {
            return assessed
        }
        state = .awaitingConfirmation
        activityText = assessed.hasDangerousAction ? "计划含高风险操作 · 请仔细确认" : "计划已就绪 · 等你确认"
        if let geometry = observation.geometry, let first = assessed.actions.first {
            overlays.highlight(action: first, geometry: geometry, risk: assessed.risk(for: first))
        }
        EventLog.shared.event("plan.awaiting", [
            "actions": assessed.actions.count, "dangerous": assessed.hasDangerousAction,
            "route": plan.route, "turn": turn, "replanned": retries.depth > 0
        ])
        let approved = confirmation.request(assessed)
        guard isCurrent(turn), state == .awaitingConfirmation else { return nil }
        guard approved else {
            overlays.clearAnnotations()
            EventLog.shared.event("plan.cancelled")
            appendAssistant(retries.depth == 0 ? "已取消，没有执行任何操作。" : "已取消重新规划，后续步骤不会执行。")
            enterRest(activity: "计划已取消")
            return nil
        }
        EventLog.shared.event("plan.confirmed", [
            "actions": assessed.actions.count, "dangerous": assessed.hasDangerousAction,
            "confirmAllDangerous": assessed.hasDangerousAction
        ])
        return assessed
    }

    private func fallbackGeometry() -> CaptureGeometry {
        let bounds = CGDisplayBounds(CGMainDisplayID())
        let scale = Double(NSScreen.main?.backingScaleFactor ?? 2.0)
        return CaptureGeometry(frame: bounds, scale: scale)
    }

    func failTurn(_ message: String, offline: Bool) {
        appendAssistant(message, isError: true)
        let failedTurn = turnCounter
        cancelCurrentTurn()
        state = offline ? .offline : .error
        activityText = offline ? "本地服务离线 · 查看设置" : String(message.prefix(60))
        EventLog.shared.event("turn.failed", ["turn": failedTurn, "offline": offline])
    }

    func isOfflineError(_ error: VelaError) -> Bool {
        switch error {
        case .offline: return true
        case .http(let status, _, _): return status >= 500
        default: return false
        }
    }
}
