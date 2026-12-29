import AppKit
import AVFoundation
import VelaCore

extension AppModel {
    // MARK: Backend health

    func monitorBackend() async {
        let launchTurn = turnCounter
        var listenOnLaunch = !Fusion.shared.enabled && settings.continuousListeningOnLaunch && ProcessInfo.processInfo.environment["HLABS_QA"] != "1"
        while !Task.isCancelled {
            if !isReconnecting { await refreshHealth() }
            guard !Task.isCancelled else { return }
            if listenOnLaunch, health?.speechReady == true {
                listenOnLaunch = false
                if turnCounter == launchTurn, state == .idle, settings.continuousListeningOnLaunch {
                    startContinuousListening()
                }
            }
            let interval: Double
            if health?.asr.state == "sleeping" && !isFloatingVisible {
                interval = 5
            } else if health?.speechReady == true {
                interval = state.isBusy || continuousListening ? 1.5 : 5
            } else {
                interval = healthFailures > 3 ? 4 : 0.8
            }
            try? await Task.sleep(for: .seconds(interval))
            if Task.isCancelled { break }
            // Permissions can be granted while the accessory app is in the
            // background; pick that up without requiring an app activation.
            refreshPermissions()
        }
    }

    // The background monitor may be asleep when the user clicks Jarvis.
    // Probe the external gateway without starting another supervisor.
    func checkVoiceReady() async -> Bool {
        guard let latest = try? await backend.health(timeout: 0.8),
              latest.app == "vela-gateway", !Task.isCancelled, !isShuttingDown else { return false }
        applyHealth(latest)
        return latest.speechReady
    }

    private func refreshHealth() async {
        do {
            let latest = try await backend.health(timeout: 1.5)
            guard latest.app == "vela-gateway" else {
                throw VelaError.offline("本地端口由其他服务占用")
            }
            applyHealth(latest)
        } catch {
            guard !Task.isCancelled, !isReconnecting else { return }
            healthFailures += 1
            // Launch immediately on cold start. Give an existing gateway one
            // missed poll before taking it offline or attempting recovery.
            if connectivity == .online && healthFailures == 1 { return }
            if let recovered = await supervisor.ensureAvailable() {
                applyHealth(recovered)
                return
            }
            guard !Task.isCancelled else { return }
            markOffline()
        }
    }

    private func markOffline() {
        if health != nil { health = nil }
        if connectivity != .offline { connectivity = .offline }
        if state == .idle {
            state = .offline
            activityText = "本地服务离线 · 点击重新连接"
        }
    }

    private func applyHealth(_ latest: HealthResponse) {
        guard !Task.isCancelled, !isShuttingDown, latest.app == "vela-gateway" else { return }
        if health?.sameServiceState(as: latest) != true { health = latest }
        healthFailures = 0
        let wasOffline = connectivity != .online
        if wasOffline { connectivity = .online }
        if state == .offline || (wasOffline && state == .idle) { enterRest() }
    }

    func manualReconnect() {
        guard !isReconnecting, !supervisor.isLaunching, !isShuttingDown, !state.isBusy, !continuousListening else { return }
        isReconnecting = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.isReconnecting = false }
            let current = try? await self.backend.health()
            guard !self.isShuttingDown else { return }
            if let current, current.app == "vela-gateway",
               !current.modelFailure || !self.supervisor.canLaunchService || self.state.isBusy || self.continuousListening {
                self.applyHealth(current)
            } else if self.supervisor.canLaunchService,
                      let recovered = await self.supervisor.restartService() {
                self.applyHealth(recovered)
            } else {
                self.markOffline()
            }
        }
    }

    // MARK: Permissions

    func refreshPermissions() {
        screen.refreshPermission()
        axReader.refreshPermission()
        speech.refreshPermission()
        var snapshot = PermissionSnapshot()
        snapshot.microphone = speech.microphoneStatus
        snapshot.screenRecording = screen.hasPermission
        snapshot.accessibility = axReader.isTrusted
        if snapshot != permissions { permissions = snapshot }
        let permissionLine = "mic=\(snapshot.microphoneGranted) screen=\(snapshot.screenRecording) accessibility=\(snapshot.accessibility)"
        if permissionLine != lastLoggedPermissions {
            lastLoggedPermissions = permissionLine
            EventLog.shared.event("permissions.changed", [
                "microphone": snapshot.microphoneGranted,
                "screenRecording": snapshot.screenRecording,
                "accessibility": snapshot.accessibility
            ])
        }
        updateTakeoverMonitor()
    }

    func updateTakeoverMonitor() {
        if state == .working && permissions.accessibility && !isShuttingDown {
            if !takeover.isMonitoring { takeover.start() }
        } else if takeover.isMonitoring {
            takeover.stop()
        }
    }

    func requestPermission(_ kind: PermissionKind) {
        switch kind {
        case .microphone:
            Task { @MainActor [weak self] in
                guard let self else { return }
                let granted = await self.speech.requestMicrophonePermission()
                self.refreshPermissions()
                if !granted { self.openPermissionSettings(.microphone) }
            }
        case .screenRecording:
            let granted = screen.requestPermission()
            refreshPermissions()
            if !granted { openPermissionSettings(.screenRecording) }
        case .accessibility:
            let trusted = axReader.requestPermission()
            refreshPermissions()
            if !trusted {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
                    self?.openPermissionSettings(.accessibility)
                }
            }
        }
    }

    func openPermissionSettings(_ kind: PermissionKind) {
        let pane: String
        switch kind {
        case .microphone: pane = "Privacy_Microphone"
        case .screenRecording: pane = "Privacy_ScreenCapture"
        case .accessibility: pane = "Privacy_Accessibility"
        }
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") {
            NSWorkspace.shared.open(url)
        }
    }
}
