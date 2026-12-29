import AppKit
import VelaCore

extension AppModel {
    // MARK: User text & local commands

    func sendDraft() {
        let text = draftInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard connectivity == .online, !isReconnecting else {
            if connectivity == .offline { manualReconnect() }
            onReply?("正在连接本地服务，草稿已保留。就绪后按回车发送。", true)
            return
        }
        guard text.unicodeScalars.count <= 20_000 else {
            onReply?("单次最多发送 20,000 个字符。请缩短内容再试。", true)
            return
        }
        draftInput = ""
        enqueueUserText(text, source: .text)
    }

    func submitQuick(_ text: String) {
        enqueueUserText(text, source: .text)
    }

    func enqueueUserText(_ text: String, source: InputSource) {
        var cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else {
            if state == .transcribing { enterRest(activity: nil) }
            return
        }
        if let name = applicationChoice?.selection(cleaned) {
            // The follow-up goes through normal planning, review and confirmation.
            cleaned = "打开 " + name
        }
        applicationChoice = nil
        if handleLocalCommand(cleaned, source: source) { return }
        if source == .voice && (state == .working || state == .awaitingConfirmation || state == .pausedByUser) { return }
        if Fusion.shared.route(cleaned, source: source) { return }

        onDismissReply?()
        cancelCurrentTurn()
        let turn = turnCounter
        if speech.isSpeaking { speech.stopSpeaking() }

        let history = recentContext
        let userMessage = ChatMessage(role: .user, content: cleaned)
        recordMessage(userMessage, source: source)
        turnTask = Task { [weak self] in
            await self?.runTurn(text: cleaned, history: history, turn: turn, source: source)
        }
    }

    func isStopCommand(_ raw: String) -> Bool {
        let key = raw.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: " .,!?，。！？、"))
        return ["停止", "停止操作", "停止任务", "停下", "停", "别动", "别动了", "取消", "取消任务", "中断", "stop", "cancel", "abort"].contains(key)
    }

    private func handleLocalCommand(_ raw: String, source: InputSource) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = trimmed.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: " .,!?，。！？、"))
        let pauseWords: Set<String> = ["暂停", "暂停任务", "pause", "hold"]
        let resumeWords: Set<String> = ["继续", "恢复", "继续任务", "resume", "continue"]
        let hideWords: Set<String> = ["隐藏", "收起", "hide"]
        let showWords: Set<String> = ["展开", "打开面板", "show"]

        if isStopCommand(key) {
            recordMessage(ChatMessage(role: .user, content: trimmed), source: source)
            emergencyStop()
            appendAssistant("已停止。需要我时再叫我。")
            enterRest(activity: "已停止")
            return true
        }
        if pauseWords.contains(key), state == .working {
            recordMessage(ChatMessage(role: .user, content: trimmed), source: source)
            pauseByUser(reason: "voice")
            appendAssistant("已暂停，你可以接管操作；说“继续”或点播放按钮恢复。")
            return true
        }
        if resumeWords.contains(key), isPausedByUser || state == .pausedByUser {
            recordMessage(ChatMessage(role: .user, content: trimmed), source: source)
            resumeAfterPause()
            appendAssistant("继续执行任务。")
            return true
        }
        if hideWords.contains(key) {
            hideFloatingPanel()
            EventLog.shared.event("ui.hidden")
            return true
        }
        if showWords.contains(key) {
            showTypingInput()
            return true
        }
        return false
    }

    func remember(_ message: ChatMessage) {
        guard message.role != .system, !message.isError else { return }
        recentContext.append(HistoryMessage(role: message.role.rawValue, content: String(message.content.prefix(1200))))
        if recentContext.count > 8 { recentContext.removeFirst(recentContext.count - 8) }
    }

    func recordMessage(_ message: ChatMessage, source: InputSource = .text) {
        remember(message)
        guard source != .voice || message.role != .user else { return }
        messages.append(message)
        if messages.count > ConversationStore.limit { messages.removeFirst(messages.count - ConversationStore.limit) }
        conversations.save(messages)
    }

    func clearConversation() {
        applicationChoice = nil
        onDismissReply?()
        recentContext.removeAll()
        messages.removeAll()
        conversations.save([])
        conversations.flush()
        EventLog.shared.event("conversation.cleared")
    }

    func appendAssistant(_ text: String, route: String? = nil, model: String? = nil, latency: Double? = nil, isError: Bool = false) {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        recordMessage(ChatMessage(role: .assistant, content: cleaned, route: route, model: model, latencyMs: latency, isError: isError))
        activityText = cleaned.replacingOccurrences(of: "\n", with: " ").prefix(110).description
        if !isError && route != "fusion" {
            Fusion.shared.send("reply", cleaned)
        }
        if isError { onReply?(cleaned, true) }
        EventLog.shared.event("assistant.message", ["characters": cleaned.count, "turn": turnCounter, "route": route ?? "", "error": isError])
    }

    func runModelSelfTest() {
        guard !isSelfTesting else { return }
        isSelfTesting = true
        selfTestError = nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.isSelfTesting = false }
            do {
                let result = try await self.backend.selfTest(timeout: 75)
                self.selfTestResult = result
            } catch {
                self.selfTestError = error.localizedDescription
            }
        }
    }
}
