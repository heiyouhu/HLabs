import AppKit
import VelaCore

extension AppModel {
    // MARK: Derived UI values

    var restingState: AssistantState { continuousListening ? .listening : .idle }

    var primaryControlIcon: String {
        switch state {
        case .idle, .offline, .error: return "waveform"
        case .pausedByUser: return "play.fill"
        case .listening, .transcribing, .thinking, .working, .speaking, .awaitingConfirmation: return "stop.fill"
        }
    }

    var primaryControlHelp: String {
        switch state {
        case .idle, .offline, .error: return "开始/停止聆听"
        case .pausedByUser: return "恢复任务"
        default: return "立即中断"
        }
    }

    var backendStatusLabel: String {
        switch connectivity {
        case .connecting: return "正在连接本地服务"
        case .online:
            if health?.modelFailure == true {
                if health?.textReady == true { return "语音识别不可用" }
                if health?.speechReady == true { return "对话模型不可用" }
                return "本地模型不可用"
            }
            if health?.asr.state == "sleeping" && health?.deskforge.state == "sleeping" { return "本地模型待机 · 按需加载" }
            if health?.deskforge.state == "sleeping" { return "视觉模型待机 · 按需加载" }
            if health?.isUsable != true { return "本地模型加载中" }
            return "本地模型已连接"
        case .offline: return "本地服务离线"
        }
    }

    var cloudConfigReady: Bool {
        !settings.cloudBaseURL.trimmingCharacters(in: .whitespaces).isEmpty
            && !settings.cloudModel.trimmingCharacters(in: .whitespaces).isEmpty
    }

    var asrModelLabel: String { health?.asr.model ?? "Qwen3-ASR-0.6B" }
    var localModelLabel: String { health?.deskforge.model ?? "DeskForge-Gemma4-E4B" }

    // MARK: Floating visibility

    func showPanel() {
        if !isFloatingVisible { isFloatingVisible = true }
    }

    func hideFloatingPanel() {
        if Fusion.shared.enabled {
            Fusion.shared.cancelVoiceRequest()
            if continuousListening || speech.isCapturing { stopListening() }
        }
        isFloatingVisible = false
    }

    func toggleFloatingVisibility() {
        if isFloatingVisible {
            hideFloatingPanel()
        } else {
            showPanel()
        }
    }

    func openHistory() {
        onDismissReply?()
        if state == .working { pauseByUser(reason: "history") }
        settingsPage = .history
        onOpenSettings?()
    }

    func openSettings() {
        onDismissReply?()
        if state == .working { pauseByUser(reason: "settings") }
        settingsPage = .general
        onOpenSettings?()
    }

    func closeSettings() {
        onCloseSettings?()
    }

    func showContextMenu() {
        onShowMenu?()
    }

    /// Voice core vs. the "Talk or type" input bar — the only two floating UIs.
    var showsVoiceUI: Bool {
        switch state {
        case .listening, .transcribing, .thinking, .awaitingConfirmation, .working, .speaking, .pausedByUser:
            return true
        case .idle, .offline, .error:
            return false
        }
    }

    func showTypingInput() {
        Fusion.shared.cancelVoiceRequest()
        if state == .listening {
            stopListening()
            enterRest()
        } else if state != .idle, state != .offline, state != .error {
            emergencyStop()
            enterRest(activity: nil)
        } else {
            if continuousListening || speech.isCapturing {
                continuousListening = false
                speech.stopListening()
            }
            enterRest(activity: nil)
        }
        showPanel()
        focusInputRequested = true
    }

    // MARK: Primary controls

    func primaryPillAction() {
        switch state {
        case .idle, .offline, .error:
            toggleListening()
        case .pausedByUser:
            resumeAfterPause()
        case .listening:
            stopListening()
        default:
            emergencyStop()
        }
    }

    func orbTapped() {
        if state == .awaitingConfirmation {
            showPanel()
        } else {
            primaryPillAction()
        }
    }

    func enterRest(activity: String? = nil) {
        if isPausedByUser {
            state = .pausedByUser
            activityText = activity ?? "已暂停 · 点击播放按钮或说“继续”恢复"
            return
        }
        let previousActivity = activityText
        state = restingState
        activityText = activity ?? (previousActivity == "正在理解你的意图…" || previousActivity == "正在看屏幕…"
            ? "本地模型已就绪 · 直接说话或输入"
            : (continuousListening ? "持续监听中 · 直接说话即可" : "点击麦克风说话，或直接输入指令"))
    }

    // MARK: Pause / takeover / interrupt

    func pauseByUser(reason: String) {
        guard state == .working, !isPausedByUser else { return }
        executionGate.pause()
        state = .pausedByUser
        switch reason {
        case "voice": activityText = "语音打断 · 已暂停自动化，听你说"
        case "mouse": activityText = "你已接管鼠标 · 任务已暂停"
        default: activityText = "任务已暂停 · 点击播放按钮恢复"
        }
        overlays.cursor.hide()
        EventLog.shared.event("user.takeover", ["reason": reason])
    }

    func resumeAfterPause() {
        guard isPausedByUser else {
            if state == .pausedByUser { enterRest(activity: "已恢复") }
            return
        }
        executionGate.resume()
        state = .working
        activityText = currentAction.map { "继续\($0.actionType?.title ?? "执行") · \($0.description)" } ?? "继续执行…"
        EventLog.shared.event("user.resumed")
    }

    /// Emergency stop. Stops capture, speech, pending work and active input
    /// without needing a network call or confirmation.
    func emergencyStop() {
        Fusion.shared.cancelVoiceRequest()
        Fusion.shared.send("cancel")
        onDismissReply?()
        cancelCurrentTurn()
        activeVoiceSourceIsPushToTalk = false
        followUpExpiresAt = nil
        continuousListening = false
        speech.stopListening()
        speech.stopSpeaking()
        state = .idle
        activityText = "已中断 · 随时可以重新开始"
        overlays.regionSelector.cancel()
        EventLog.shared.event("emergencyStop")
    }

    // MARK: Deep links

    func handleDeepLink(_ url: URL) {
        guard url.scheme?.lowercased() == "vela" else { return }
        var host = (url.host ?? "").lowercased()
        if host.isEmpty {
            host = url.pathComponents.dropFirst().first?.lowercased() ?? ""
        }
        let components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let queryItems = components?.queryItems ?? []
        let queryText = queryItems.first(where: { $0.name == "text" })?.value
        EventLog.shared.event("deeplink", ["action": host, "hasText": queryText != nil])
        switch host {
        case "chat", "say", "submit":
            guard let text = queryText?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
                showPanel()
                return
            }
            showPanel()
            enqueueUserText(text, source: .text)
        case "listen":
            showPanel()
            toggleListening()
        case "stop", "interrupt":
            emergencyStop()
        case "pause":
            pauseByUser(reason: "deeplink")
        case "resume":
            resumeAfterPause()
        case "show":
            showPanel()
        case "type", "input":
            showTypingInput()
        case "hide":
            hideFloatingPanel()
        case "region":
            showPanel()
            beginRegionSelection()
        case "voice-test":
            if let fixture = queryItems.first(where: { $0.name == "fixture" })?.value, !fixture.isEmpty {
                runVoiceFixture(path: fixture)
            } else {
                appendAssistant("缺少 fixture 参数。", isError: true)
            }
        case "grant-accessibility":
            requestPermission(.accessibility)
        case "grant-screen":
            requestPermission(.screenRecording)
        case "grant-microphone":
            requestPermission(.microphone)
        case "settings":
            openSettings()
        case "history":
            openHistory()
        case "expand":
            showTypingInput()
        case "screen", "look":
            runScreenAnalysis()
        case "selftest":
            openSettings()
        case "collapse":
            if settingsPage == .history { closeSettings() }
        default:
            showPanel()
        }
    }
}
