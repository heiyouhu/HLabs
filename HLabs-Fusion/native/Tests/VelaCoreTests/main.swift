import Foundation
import CoreGraphics
import VelaCore

// Lightweight, dependency-free test runner. The installed Command Line Tools
// on this Mac do not ship XCTest and its Swift Testing macro plugin cannot be
// loaded, so these checks compile as a normal Swift executable instead.

var passed = 0
var failed = 0
var currentGroup = ""

func group(_ name: String) {
    currentGroup = name
    print("\n▸ \(name)")
}

func check(_ condition: Bool, _ name: String, _ detail: @autoclosure () -> String = "") {
    if condition {
        passed += 1
        print("  ✓ \(name)")
    } else {
        failed += 1
        let extra = detail()
        print("  ✗ \(name)\(extra.isEmpty ? "" : " — \(extra)")")
    }
}

func run(_ name: String, _ body: () throws -> Void) {
    do {
        try body()
    } catch {
        failed += 1
        print("  ✗ \(name) threw: \(error)")
    }
}

let policy = SafetyPolicy()
let safari = ScreenContext(appName: "Safari", bundleId: "com.apple.Safari", windowTitle: "Example")

func action(_ type: ActionType, _ params: [String: JSONValue], dangerous: Bool = false) -> PlanAction {
    PlanAction(type: type.rawValue, description: "test", params: params, dangerous: dangerous)
}

func makePlan(_ actions: [PlanAction]) -> PlanResponse {
    PlanResponse(intent: "test", spoken: "ok", route: "rules", actions: actions, requiresConfirmation: false)
}

group("CoordinateMapper")
do {
    let capture = CaptureGeometry(originX: 100, originY: 200, widthPoints: 800, heightPoints: 600, scale: 2)
    let point = CoordinateMapper.globalPoint(nx: 0.25, ny: 0.75, capture: capture)
    check(point == CGPoint(x: 300, y: 650), "maps normalized coordinates to global CG points with origin")
    let normalized = CoordinateMapper.normalizedPoint(global: CGPoint(x: 300, y: 650), capture: capture)
    check(abs((normalized?.x ?? -1) - 0.25) < 0.0001 && abs((normalized?.y ?? -1) - 0.75) < 0.0001, "inverse mapping is stable")
    check(CoordinateMapper.globalPoint(nx: .nan, ny: 0.1, capture: capture) == nil, "rejects NaN")
    check(CoordinateMapper.globalPoint(nx: 1.1, ny: 0.1, capture: capture) == nil, "rejects out-of-range coordinates")
}

group("JSON protocol")
run("decode and re-encode plan") {
    let json = """
    {
      "request_id":"r1","intent":"ground_click","spoken":"定位好了","route":"rules",
      "model":"DeskForge-Gemma4-E4B","requires_confirmation":true,"latency_ms":123.5,
      "actions":[{"id":"a1","type":"click","description":"点击登录","params":{"nx":0.73,"ny":0.74},"dangerous":false,"danger_reason":null,"grounding":{"raw":"pyautogui.click(x=0.73, y=0.74)","confidence":0.9}}]
    }
    """
    let plan = try JSONDecoder().decode(PlanResponse.self, from: Data(json.utf8))
    check(plan.actions.count == 1 && plan.actions[0].actionType == .click, "decodes action whitelist type")
    check(abs((plan.actions[0].params.double("nx") ?? 0) - 0.73) < 0.0001, "decodes JSONValue numbers")
    check(plan.actions[0].grounding?.raw == "pyautogui.click(x=0.73, y=0.74)", "decodes grounding provenance")
    let roundTrip = try JSONDecoder().decode(PlanResponse.self, from: JSONEncoder().encode(plan))
    check(roundTrip == plan, "plan round-trips losslessly")
}
run("encode request fields") {
    let request = PlanRequest(
        text: "看看屏幕",
        context: ScreenContext(appName: "Safari", bundleId: "com.apple.Safari", windowTitle: "T", axSummary: "x", focusedRole: "AXWindow", isSecureField: false),
        screenshotBase64: Data([0x89, 0x50, 0x4E, 0x47]),
        capture: CaptureGeometry(originX: 0, originY: 0, widthPoints: 100, heightPoints: 100, scale: 2),
        cloud: CloudRequestConfig(enabled: false, baseURL: "", apiKey: "", model: "", sendScreenshot: false)
    )
    let data = try JSONEncoder().encode(request)
    let object = (try JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    check(object["screenshot_base64"] as? String == "iVBORw==", "encodes screenshot as base64 under snake_case key")
    check(object["routing_preference"] as? String == "auto", "encodes routing preference")
    let context = object["context"] as? [String: Any] ?? [:]
    check(context["app_name"] as? String == "Safari" && context["is_secure_field"] as? Bool == false, "encodes nested context snake_case")
    let capture = object["capture"] as? [String: Any] ?? [:]
    check(capture["width_points"] as? Double == 100, "encodes capture geometry")
}

group("SafetyPolicy")
do {
    let safe = policy.assess(
        plan: makePlan([
            action(.move, ["nx": .number(0.5), "ny": .number(0.5)]),
            action(.scroll, ["delta_y": .number(-3)]),
            action(.wait, ["seconds": .number(0.5)])
        ]),
        context: safari, userText: "向下滚动"
    )
    check(safe.actions.count == 3 && !safe.requiresUserConfirmation, "safe actions need no confirmation")
    check(policy.mayExecute(safe, autoApproveNonDangerous: false), "safe plan may auto-execute")
    check(!safe.actions.contains { safe.risk(for: $0) != .safe }, "all risks are classified safe")

    let guarded = policy.assess(
        plan: makePlan([
            action(.click, ["nx": .number(0.5), "ny": .number(0.5)]),
            action(.type, ["text": .string("hello")])
        ]),
        context: safari, userText: "点击输入框并输入 hello"
    )
    check(guarded.actions.count == 2 && guarded.requiresUserConfirmation, "click and type are guarded")
    check(policy.needsConfirmation(for: guarded, autoApproveNonDangerous: false), "guarded plan asks by default")
    check(!policy.needsConfirmation(for: guarded, autoApproveNonDangerous: true), "explicit opt-in may auto-approve non-dangerous actions")

    let dangerous = policy.assess(
        plan: makePlan([action(.type, ["text": .string("hello")])]),
        context: safari, userText: "帮我发送一条消息"
    )
    check(dangerous.risk(for: dangerous.actions[0]) == .dangerous, "dangerous intent escalates action risk")
    check(policy.needsConfirmation(for: dangerous, autoApproveNonDangerous: true), "dangerous action never auto-executes")

    let serverFlag = policy.assess(
        plan: makePlan([action(.wait, ["seconds": .number(1)], dangerous: true)]),
        context: safari, userText: "等等"
    )
    check(serverFlag.risk(for: serverFlag.actions[0]) == .dangerous, "server danger flag is preserved")

    let terminal = ScreenContext(appName: "Terminal", bundleId: "com.apple.Terminal")
    let terminalPlan = policy.assess(plan: makePlan([action(.type, ["text": .string("ls")])]), context: terminal, userText: "列出文件")
    check(terminalPlan.risk(for: terminalPlan.actions[0]) == .dangerous, "Terminal context escalates typing")

    let secure = ScreenContext(appName: "Safari", bundleId: "com.apple.Safari", isSecureField: true)
    let securePlan = policy.assess(plan: makePlan([action(.type, ["text": .string("secret")])]), context: secure, userText: "填写")
    check(securePlan.risk(for: securePlan.actions[0]) == .dangerous, "secure field escalates typing")

    var shortcutsOK = true
    for (key, modifiers) in [("q", ["cmd"]), ("w", ["command"]), ("s", ["cmd"]), ("backspace", ["cmd"]), ("escape", ["cmd", "alt"])] {
        let assessed = policy.assess(
            plan: makePlan([action(.key, ["key": .string(key), "modifiers": .array(modifiers.map(JSONValue.string))])]),
            context: safari, userText: "按键"
        )
        if assessed.risk(for: assessed.actions[0]) != .dangerous { shortcutsOK = false }
    }
    check(shortcutsOK, "dangerous shortcuts escalate (⌘Q/⌘W/⌘S/⌘⌫/⌥⌘Esc)")

    let copy = policy.assess(plan: makePlan([action(.key, ["key": .string("c"), "modifiers": .array([.string("cmd")])])]), context: safari, userText: "复制")
    check(copy.risk(for: copy.actions[0]) == .guarded, "ordinary shortcut stays guarded")

    let badActions: [PlanAction] = [
        PlanAction(type: "shell", description: "run shell", params: ["command": .string("whoami")]),
        action(.click, ["nx": .number(1.2), "ny": .number(0.2)]),
        action(.click, ["nx": .string("0.4"), "ny": .number(0.2)]),
        action(.click, ["nx": .number(0.4), "ny": .number(0.2), "instruction": .string("extra")]),
        action(.drag, ["nx": .number(0.2), "ny": .number(0.2), "nx2": .number(0.2), "ny2": .number(0.2), "duration_ms": .number(5)]),
        action(.scroll, ["delta_y": .number(0)]),
        action(.scroll, ["delta_y": .number(1.5)]),
        action(.type, ["text": .string("")]),
        action(.type, ["text": .string(String(repeating: "a", count: 2001))]),
        action(.key, ["key": .string("notakey")]),
        action(.key, ["key": .string("a"), "modifiers": .array([.string("hyper")])]),
        action(.openURL, ["url": .string("javascript:alert(1)")]),
        action(.openURL, ["url": .string("file:///etc/passwd")]),
        action(.openURL, ["url": .string("https://")]),
        action(.wait, ["seconds": .number(11)]),
        action(.focusWindow, ["title": .string("")]),
        action(.openApp, ["name": .string("Safari"), "args": .array([.string("--evil")])]),
        action(.hideUI, ["x": .number(1)])
    ]
    var rejectedCount = 0
    var unexpectedlyAccepted = 0
    for start in stride(from: 0, to: badActions.count, by: 6) {
        let batch = Array(badActions[start..<min(start + 6, badActions.count)])
        let result = policy.assess(plan: makePlan(batch), context: safari, userText: "做点事")
        rejectedCount += result.rejected.count
        unexpectedlyAccepted += result.actions.count
    }
    check(unexpectedlyAccepted == 0 && rejectedCount == badActions.count, "all \(badActions.count) malformed/unknown actions are rejected")

    let overflow = policy.assess(plan: makePlan((0..<12).map { _ in action(.wait, ["seconds": .number(0.1)]) }), context: safari, userText: "等待")
    check(overflow.actions.count == SafetyPolicy.maxActions && overflow.rejected.count == 1, "hard action-count cap")

    let valid: [PlanAction] = [
        action(.click, ["nx": .number(0.1), "ny": .number(0.2)]),
        action(.doubleClick, ["nx": .number(0.1), "ny": .number(0.2)]),
        action(.drag, ["nx": .number(0.1), "ny": .number(0.2), "nx2": .number(0.3), "ny2": .number(0.4), "duration_ms": .number(400)]),
        action(.key, ["key": .string("space"), "modifiers": .array([.string("cmd")])]),
        action(.openURL, ["url": .string("https://example.com/path?q=1")]),
        action(.openApp, ["name": .string("Calculator")]),
        action(.focusWindow, ["title": .string("Inbox")]),
        action(.done, ["summary": .string("完成")])
    ]
    let validPlan = policy.assess(plan: makePlan(valid), context: safari, userText: "执行测试")
    check(validPlan.actions.count == valid.count && validPlan.rejected.isEmpty, "valid actions across the whitelist pass schema")
    if !validPlan.rejected.isEmpty { print("    unexpectedly rejected: \(validPlan.rejected.map { "\($0.actionID):\($0.error ?? "")" })") }
    check(validPlan.risk(for: validPlan.actions[0]) == .guarded && validPlan.risk(for: validPlan.actions.last!) == .safe, "guarded and safe baselines distinct")

    let terminalOpen = policy.assess(plan: makePlan([action(.openApp, ["name": .string("Terminal")])]), context: safari, userText: "打开终端")
    check(terminalOpen.risk(for: terminalOpen.actions[0]) == .dangerous, "opening Terminal is dangerous")
    let spaced = policy.assess(plan: makePlan([action(.openApp, ["name": .string("Ter minal")])]), context: safari, userText: "打开 Ter minal")
    check(spaced.risk(for: spaced.actions[0]) == .dangerous, "speech spacing cannot lower app risk")
}

group("Image signature, state, settings")
do {
    func makeImage(gray: CGFloat) -> CGImage {
        let ctx = CGContext(data: nil, width: 64, height: 48, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!
        ctx.setFillColor(gray: gray, alpha: 1)
        ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
        return ctx.makeImage()!
    }
    if let black = ImageSignature(image: makeImage(gray: 0)), let white = ImageSignature(image: makeImage(gray: 1)) {
        check(abs(black.difference(from: black)) < 0.0001, "identical images have zero difference")
        check(black.difference(from: white) > 0.99, "black/white images differ")
    } else {
        check(false, "image signature creation")
    }

    check(AssistantState.listening.title == "Listening" && AssistantState.working.title == "Working" && AssistantState.speaking.title == "Speaking", "state titles")
    check(AssistantState.working.isBusy && !AssistantState.idle.isBusy, "busy-state classification")
    check(RiskLevel.dangerous.label == "高风险", "risk labels")

    let suite = "vela.tests.\(UUID().uuidString)"
    if let defaults = UserDefaults(suiteName: suite) {
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = SettingsStore(defaults: defaults)
        check(!store.settings.autoApproveNonDangerous, "safe default: no auto-approval")
        check(!store.settings.speakReplies, "answers are silent by default")
        check(store.settings.wakeWord == "jarvis", "default wake word follows Jarvis name")
        store.update {
            $0.speakReplies = false
            $0.cloudModel = "demo-model"
            $0.routingPreference = .local
        }
        let reloaded = SettingsStore(defaults: defaults)
        check(!reloaded.settings.speakReplies && reloaded.settings.cloudModel == "demo-model" && reloaded.settings.routingPreference == .local, "settings round-trip")
        check(!reloaded.settings.autoApproveNonDangerous, "auto-approval stays off unless explicitly changed")
    } else {
        check(false, "UserDefaults test suite")
    }
    for (legacy, expected, label) in [
        ("vela", "jarvis", "legacy Vela default migrates to Jarvis"),
        ("hey computer", "hey computer", "custom wake word survives the rename migration")
    ] {
        let renameSuite = "vela.tests.rename.\(UUID().uuidString)"
        if let renameDefaults = UserDefaults(suiteName: renameSuite) {
            defer { renameDefaults.removePersistentDomain(forName: renameSuite) }
            var legacySettings = AppSettings()
            legacySettings.wakeWord = legacy
            if let data = try? JSONEncoder().encode(legacySettings) {
                renameDefaults.set(data, forKey: "vela.appSettings.v1")
                let migrated = SettingsStore(defaults: renameDefaults)
                check(migrated.settings.wakeWord == expected, label)
            } else {
                check(false, "encode legacy wake word settings")
            }
        } else {
            check(false, "UserDefaults rename suite")
        }
    }
}

group("Speech summary")
do {
    let short = SpeechTextSummarizer.summarize("**好的**，已经完成。")
    check(short == "好的，已经完成。", "strips markdown from a short spoken reply")
    let long = String(repeating: "这是一段很长的界面描述。", count: 20)
    let summary = SpeechTextSummarizer.summarize(long, limit: 60)
    check(summary.count < long.count && summary.count <= 90, "long replies are shortened for speech")
    check(summary.contains("详细内容在面板里"), "speech summary directs the user to the panel for details")
    let bullets = SpeechTextSummarizer.summarize("### 标题\n* 第一项\n* 第二项", limit: 150)
    check(bullets == "标题，第一项，第二项", "flattens markdown headings and bullets")
}

group("Cloud endpoint")
do {
    check(CloudEndpoint.chatCompletionsURL(from: "https://api.example.com/v1")?.absoluteString == "https://api.example.com/v1/chat/completions", "base URL resolves to chat/completions")
    check(CloudEndpoint.chatCompletionsURL(from: "https://api.example.com/v1/chat/completions")?.absoluteString == "https://api.example.com/v1/chat/completions", "full endpoint is not duplicated")
    check(CloudEndpoint.chatCompletionsURL(from: "https://api.example.com/v1///")?.absoluteString == "https://api.example.com/v1/chat/completions", "trailing slashes are normalized")
    check(CloudEndpoint.chatCompletionsURL(from: "http://127.0.0.1:9999/v1?proxy=1")?.absoluteString == "http://127.0.0.1:9999/v1/chat/completions?proxy=1", "query string is preserved")
    check(CloudEndpoint.chatCompletionsURL(from: "javascript:alert(1)") == nil, "non-http schemes are rejected")
    check(CloudEndpoint.chatCompletionsURL(from: "file:///tmp/model") == nil, "file URLs are rejected")
    check(CloudEndpoint.chatCompletionsURL(from: "https://") == nil, "missing host is rejected")
    check(!CloudEndpoint.isValidConfiguration(baseURL: "", model: "demo"), "empty endpoint is invalid")
    check(!CloudEndpoint.isValidConfiguration(baseURL: "https://api.example.com/v1", model: "   "), "empty model is invalid")
    check(CloudEndpoint.isValidConfiguration(baseURL: "https://api.example.com/v1", model: "demo-model"), "complete configuration is accepted")
}

group("EventLog persistent handle & rotation")
do {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("vela-eventlog-check-\(UUID().uuidString)")
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let file = dir.appendingPathComponent("events.jsonl")
    let log = EventLog(fileURL: file)
    log.event("check.one", ["value": 1])
    log.event("check.two", ["value": 2])
    log.flushForTesting()
    let firstLines = (try? String(contentsOf: file, encoding: .utf8))?.split(separator: "\n") ?? []
    check(firstLines.count == 2, "writes multiple events through a persistent handle")
    check(firstLines.allSatisfy { (try? JSONSerialization.jsonObject(with: Data($0.utf8))) != nil }, "each log line is valid JSON")

    // Force a second instance over the 4 MiB rotation threshold.
    let smallFile = dir.appendingPathComponent("rotate.jsonl")
    try? Data(repeating: 0x61, count: 4 * 1024 * 1024 + 10).write(to: smallFile)
    let rotator = EventLog(fileURL: smallFile)
    rotator.event("after.rotate")
    rotator.flushForTesting()
    let rotatedExists = FileManager.default.fileExists(atPath: smallFile.appendingPathExtension("1").path)
    let freshSize = (try? FileManager.default.attributesOfItem(atPath: smallFile.path)[.size] as? Int) ?? 0
    check(rotatedExists && freshSize > 0 && freshSize < 1024, "rotates oversized log into .1 and starts a fresh file")
    let firstEvent = try? String(contentsOf: smallFile, encoding: .utf8)
    check(firstEvent?.contains("after.rotate") == true, "preserves the event that triggers rotation")
    DispatchQueue.concurrentPerform(iterations: 100) { i in log.event("concurrent", ["index": i]) }
    log.flushForTesting()
    let lines = (try? String(contentsOf: file, encoding: .utf8))?.split(separator: "\n") ?? []
    let indices = lines.compactMap { line -> Int? in
        let entry = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
        return entry?["index"] as? Int
    }
    check(lines.count == 102 && Set(indices) == Set(0..<100), "concurrent audit writes are complete and unique")
    try? FileManager.default.removeItem(at: dir)
}

group("Model readiness and UI refresh")
do {
    let ready = ModelHealth(state: "ready")
    let online = HealthResponse(status: "ok", app: "vela-gateway", models: ["asr": ready, "deskforge": ready], uptimeS: 1)
    check(online.isUsable, "both model states and gateway agree")
    var next = online
    next.uptimeS = 40
    check(online.sameServiceState(as: next), "uptime alone does not re-render the app")
    next.models?["asr"] = ModelHealth(state: "loading")
    check(!next.isUsable && !next.modelFailure && next.textReady, "speech warmup does not disable text")
    check(!online.sameServiceState(as: next), "state change refreshes the model indicator")
    next.models?["asr"] = ModelHealth(state: "unavailable")
    check(!next.speechReady && next.modelFailure, "missing speech model is not a loading state")
    next = online
    next.models?["deskforge"] = ModelHealth(state: "error")
    check(next.speechReady && !next.textReady && !next.isUsable, "model failure cannot be masked by an HTTP success")
    next = online
    next.app = "other"
    check(!next.isUsable && !next.speechReady && !next.textReady, "unrelated service is not a usable gateway")
    check(!HealthResponse(status: "ok", app: "vela-gateway").isUsable, "missing models are not ready")
}

checkExecutionPolicy()
checkConversationStore()
await checkExecutionGate()
checkReplanning()
checkSpeechProcessing()
checkVoiceDesktop()
await checkPointerCancellation()

print("\n────────────────────────────────────────")
print("CoreChecks: \(passed) passed, \(failed) failed")
exit(failed == 0 ? 0 : 1)
