import Foundation
import AppKit
import AVFoundation
import Combine
import VelaCore

struct PermissionSnapshot: Equatable {
    var microphone: AVAuthorizationStatus = .notDetermined
    var screenRecording: Bool = false
    var accessibility: Bool = false

    var microphoneGranted: Bool { microphone == .authorized }
    var allGranted: Bool { microphoneGranted && screenRecording && accessibility }
}

enum PermissionKind {
    case microphone
    case screenRecording
    case accessibility
}

enum BackendConnectivity: Equatable {
    case connecting
    case online
    case offline
}

enum InputSource: String {
    case text
    case voice
}

// Keep microphone updates local to the animated orb, independent of the
// conversation, menu and settings views.
final class AudioMeter: ObservableObject {
    @Published var level: Float = 0
}

@MainActor
final class AppModel: ObservableObject {
    let backend: BackendClient
    let supervisor: BackendSupervisor
    let speech: SpeechController
    let screen: ScreenCaptureController
    let axReader: AccessibilityContextReader
    let executor: ActionExecutor
    let overlays: OverlayCoordinator
    let takeover: TakeoverMonitor
    let settingsStore: SettingsStore
    let conversations = ConversationStore(file: VelaPaths.conversationFile)
    let confirmation = PlanConfirmation()
    let safety = SafetyPolicy.shared

    @Published var state: AssistantState = .idle {
        didSet {
            if oldValue != state {
                if state == .working || oldValue == .working { updateTakeoverMonitor() }
                EventLog.shared.event("state.changed", ["from": oldValue.rawValue, "to": state.rawValue])
                if (state == .idle || state == .offline || state == .error) != (oldValue == .idle || oldValue == .offline || oldValue == .error) {
                    onLayoutChanged?()
                }
            }
        }
    }
    @Published var activityText = "点击核心，或按住 ⌃⌥Space 说话"
    // Voice input lives only in this bounded, in-memory context.
    var recentContext: [HistoryMessage] = []
    @Published var messages: [ChatMessage] = []
    @Published var draftInput = ""
    @Published var isFloatingVisible = !Fusion.shared.enabled {
        didSet { if oldValue != isFloatingVisible { onVisibilityChanged?(isFloatingVisible) } }
    }
    @Published var health: HealthResponse?
    @Published var connectivity: BackendConnectivity = .connecting
    @Published var permissions = PermissionSnapshot()
    let meter = AudioMeter()
    @Published var selectedRegion: CGRect?
    @Published var settings: AppSettings
    @Published var continuousListening = false { didSet { Fusion.shared.mic(continuousListening) } }
    @Published var cloudTestMessage: String?
    @Published var cloudTestOK: Bool?
    @Published var isTestingCloud = false
    @Published var isReconnecting = false
    @Published var currentAction: PlanAction?
    let executionGate = ExecutionGate()
    var isPausedByUser: Bool { executionGate.isPaused }
    @Published var settingsPage: SettingsPage = .general
    @Published var isSelfTesting = false
    @Published var selfTestResult: SelfTestResponse?
    @Published var selfTestError: String?

    var onVisibilityChanged: ((Bool) -> Void)?
    var onReply: ((String, Bool) -> Void)?
    var onDismissReply: (() -> Void)?
    var onLayoutChanged: (() -> Void)?
    var onOpenSettings: (() -> Void)?
    var onCloseSettings: (() -> Void)?
    var onShowMenu: (() -> Void)?
    @Published var focusInputRequested = false

    private var healthTask: Task<Void, Never>?
    var turnTask: Task<Void, Never>?
    private(set) var turnCounter = 0
    var activeVoiceSourceIsPushToTalk = false
    var followUpExpiresAt: Date?
    var applicationChoice: ApplicationChoice?
    private(set) var isShuttingDown = false
    var healthFailures = 0
    var lastLoggedPermissions: String = ""

    init() {
        let store = SettingsStore()
        if Fusion.shared.enabled && !UserDefaults.standard.bool(forKey: "hlabs.initialized") {
            store.update { settings in
                settings.continuousListeningOnLaunch = false
                settings.wakeWordEnabled = false
                settings.autoApproveNonDangerous = true
                settings.cloudEnabled = false
            }
            UserDefaults.standard.set(true, forKey: "hlabs.initialized")
        }
        // Migrate the opt-in written by earlier HLabs builds without resetting other preferences.
        if Fusion.shared.enabled && store.settings.continuousListeningOnLaunch {
            store.update { $0.continuousListeningOnLaunch = false }
        }
        settingsStore = store
        settings = store.settings
        let client = BackendClient()
        backend = client
        supervisor = BackendSupervisor(client: client)
        speech = SpeechController()
        screen = ScreenCaptureController()
        axReader = AccessibilityContextReader()
        executor = ActionExecutor()
        overlays = OverlayCoordinator()
        takeover = TakeoverMonitor()
        speech.language = settings.asrLanguage
        speech.ttsRate = settings.ttsRate
        messages = conversations.load()
        for message in messages.suffix(8) { remember(message) }
        configureCallbacks()
        refreshPermissions()
    }

    // MARK: Lifecycle

    func start() {
        EventLog.shared.event("app.started", ["version": "1.0.0"])
        healthTask = Task { [weak self] in await self?.monitorBackend() }
        refreshPermissions()
    }

    func shutdown() {
        guard !isShuttingDown else { return }
        isShuttingDown = true
        healthTask?.cancel()
        cancelCurrentTurn()
        speech.stopListening()
        speech.stopSpeaking()
        takeover.stop()
        overlays.cursor.hide()
        overlays.annotations.clear()
        HotKeyCenter.shared.uninstall()
        supervisor.stopServiceOnTermination()
        conversations.flush()
        EventLog.shared.event("app.terminated")
        EventLog.shared.flushForTesting()
    }

    private func configureCallbacks() {
        speech.backend = backend
        speech.onLevel = { [weak self] level in
            guard let self, self.meter.level != level else { return }
            self.meter.level = level
        }
        speech.onFinal = { [weak self] text in
            self?.handleVoiceFinal(text)
        }
        speech.onFinalizationStarted = { [weak self] in
            guard let self, self.activeVoiceSourceIsPushToTalk else { return }
            self.state = .transcribing
            self.activityText = "正在识别你的语音…"
        }
        speech.onEmptyFinal = { [weak self] in
            guard let self else { return }
            self.activeVoiceSourceIsPushToTalk = false
            if self.state == .transcribing {
                self.enterRest(activity: "没有听清 · 再试一次或直接输入")
            }
        }
        speech.onSpeechEnergy = { [weak self] in
            self?.handleSpeechEnergy()
        }
        speech.onSpeakingFinished = { [weak self] in
            guard let self, self.state == .speaking else { return }
            self.enterRest(activity: nil)
        }
        speech.onError = { [weak self] message in
            self?.handleSpeechError(message)
        }
        speech.onCaptureStarted = { [weak self] in
            self?.refreshPermissions()
        }
        speech.onCaptureStopped = { [weak self] in
            guard let self else { return }
            self.refreshPermissions()
            if !self.continuousListening && !self.state.isBusy && self.state != .error {
                self.enterRest(activity: nil)
            }
        }
        executor.axReader = axReader
        executor.cursorMove = { [weak self] point, label in
            self?.overlays.cursor.move(to: point, label: label)
        }
        executor.cursorPulse = { [weak self] point in
            self?.overlays.cursor.pulse(at: point)
        }
        executor.isPaused = { [weak self] in self?.isPausedByUser ?? true }
        executor.hideUI = { [weak self] in
            self?.hideFloatingPanel()
        }
        executor.pauseGate = { [weak self] in
            guard let self else { return false }
            return await self.waitWhilePaused(turn: self.turnCounter)
        }
        takeover.onUserPointerMove = { [weak self] _ in
            self?.handleUserPointerMove()
        }
        HotKeyCenter.shared.onPressed = { [weak self] action in
            guard let self else { return }
            switch action {
            case .emergencyStop:
                self.emergencyStop()
            case .pushToTalk:
                self.showPanel()
                self.beginPushToTalk()
            case .togglePanel:
                self.toggleFloatingVisibility()
            case .selectRegion:
                self.showPanel()
                self.beginRegionSelection()
            case .readScreen:
                self.showPanel()
                self.runScreenAnalysis()
            case .history:
                self.openHistory()
            }
        }
        HotKeyCenter.shared.onReleased = { [weak self] action in
            if action == .pushToTalk { self?.endPushToTalk() }
        }
    }

    /// Invalidate the turn before cancelling it. An alert can run a nested
    /// event loop, and an old response must never approve a newer request.
    func cancelCurrentTurn() {
        applicationChoice = nil
        if Fusion.shared.analysisInFlight { Fusion.shared.finishAnalysis(success:false) }
        turnCounter += 1
        turnTask?.cancel()
        turnTask = nil
        confirmation.cancel()
        executionGate.resume()
        currentAction = nil
        overlays.clearAnnotations()
        overlays.cursor.hide()
    }

    func isCurrent(_ turn: Int) -> Bool {
        !isShuttingDown && !Task.isCancelled && turn == turnCounter
    }
}
