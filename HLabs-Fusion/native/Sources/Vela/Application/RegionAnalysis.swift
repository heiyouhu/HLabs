import AppKit
import VelaCore

extension AppModel {
    // MARK: Screen region selection & analysis

    func beginRegionSelection() {
        guard screen.hasPermission else {
            refreshPermissions()
            appendAssistant("圈选区域需要屏幕录制权限。请到设置里授权，然后重新圈选。", isError: true)
            openSettings()
            return
        }
        if overlays.regionSelector.isSelecting { return }
        onDismissReply?()
        Fusion.shared.selectionPath = Fusion.shared.document()
        let previous = axReader.targetApplication()
        overlays.regionSelector.begin(previousApp: previous) { [weak self] rect in
            guard let self else { return }
            if let rect {
                Fusion.shared.regionSummary = ""
                self.selectedRegion = rect
                EventLog.shared.event("region.focusSet", ["width": rect.width, "height": rect.height])
                self.overlays.annotations.pin(region: rect)
                self.startAnalysis(
                    region: rect,
                    question: "请用简洁中文描述这张圈选截图里的关键内容、可见文字和可操作控件，并说明用户下一步可能想做什么。",
                    label: "看看我圈选的屏幕区域"
                )
            }
        }
    }

    func clearSelectedRegion() {
        selectedRegion = nil
        Fusion.shared.regionSummary = ""
        overlays.annotations.pin(region: nil)
        activityText = "已退出区域焦点 · 将观察整屏"
        EventLog.shared.event("region.focusCleared")
    }

    func runScreenAnalysis(question: String = "请简洁说明当前屏幕上最重要的内容、用户正在使用的应用，以及我可以帮你做什么。") {
        guard !state.isBusy else { return }
        guard screen.hasPermission else {
            refreshPermissions()
            appendAssistant("看屏幕需要屏幕录制权限。请在系统设置中允许 HLabs，然后重试。", isError: true)
            openSettings()
            return
        }
        startAnalysis(region: selectedRegion, question: question)
    }

    private func startAnalysis(region: CGRect?, question: String, label: String? = nil) {
        onDismissReply?()
        cancelCurrentTurn()
        let turn = turnCounter
        state = .thinking
        activityText = region == nil ? "正在看屏幕…" : "正在解读圈选区域…"
        recordMessage(ChatMessage(role: .user, content: label ?? question))
        Fusion.shared.analysisInFlight = region != nil
        turnTask = Task { [weak self] in
            defer {
                if self?.turnCounter == turn {
                    Fusion.shared.finishAnalysis(success: self?.state != .error && !Task.isCancelled)
                }
            }
            guard let self, self.isCurrent(turn) else { return }
            do {
                let observation = await self.gatherObservation(region: region)
                guard self.isCurrent(turn) else { return }
                guard let snapshot = observation.snapshot else {
                    self.failTurn("无法捕获屏幕：\(observation.captureError ?? "屏幕录制不可用")", offline: false)
                    return
                }
                let request = AnalyzeRequest(screenshotBase64: snapshot.pngData, question: question, context: observation.ax.context)
                let response = try await self.backend.analyze(request)
                guard self.isCurrent(turn) else { return }
                if region != nil {
                    Fusion.shared.regionSummary = response.summary
                    Fusion.shared.regionDate = Date()
                }
                self.onReply?(response.summary, false)
                self.appendAssistant(response.summary, route: response.route ?? "deskforge", model: response.model, latency: response.latencyMs)
                self.activityText = String(response.summary.replacingOccurrences(of: "\n", with: " ").prefix(90))
                self.logAnalysis(region: region != nil, route: response.route ?? "deskforge", latency: response.latencyMs)
                if self.settings.speakReplies {
                    self.state = .speaking
                    self.speech.speak(response.summary)
                } else {
                    self.enterRest(activity: nil)
                }
            } catch is CancellationError {
                return
            } catch let error as VelaError {
                if case .cancelled = error { return }
                guard self.isCurrent(turn) else { return }
                self.failTurn(error.localizedDescription, offline: self.isOfflineError(error))
            } catch {
                guard self.isCurrent(turn) else { return }
                self.failTurn(error.localizedDescription, offline: false)
            }
        }
    }

    private func logAnalysis(region: Bool, route: String, latency: Double?) {
        EventLog.shared.event("plan.received", ["intent": region ? "region_analysis" : "read_screen", "route": route, "actions": 0, "latency_ms": latency ?? 0, "region": region])
        EventLog.shared.event("plan.completed", ["route": route, "actions": 0, "region": region])
    }
}
