import Foundation
import VelaCore

func checkExecutionPolicy() {
    group("Plan identity, schema and approval")
    let dangerous = action(.type, ["text": .string("hello")], dangerous: true)
    var duplicate = action(.wait, ["seconds": .number(1)])
    duplicate.id = dangerous.id
    let clean = action(.scroll, ["delta_y": .number(2)])
    let partial = policy.assess(plan: makePlan([dangerous, duplicate, clean]), context: safari, userText: "")
    check(partial.actions == [clean] && partial.rejected.count == 2, "reject both conflicting IDs")
    check(partial.requiresUserConfirmation && partial.plan.requiresConfirmation &&
          !policy.mayExecute(partial, autoApproveNonDangerous: true), "filtered plans cannot run unattended")
    let flagged = policy.assess(plan: makePlan([action(.wait, ["seconds": .number(1)], dangerous: true)]),
                                context: safari, userText: "")
    check(flagged.highRiskCount == 1 && flagged.requiresUserConfirmation, "server escalation also covers safe action types")
    var blank = clean
    blank.id = "  "
    check(policy.assess(plan: makePlan([blank]), context: safari, userText: "").actions.isEmpty, "reject blank ID")
    check(JSONValue.number(1e100).intValue == nil, "out-of-range integer conversion cannot trap")
    for folder in StandardFolder.allCases {
        let open = action(.openFolder, ["folder": .string(folder.rawValue)])
        let result = policy.assess(plan: makePlan([open]), context: safari, userText: "")
        check(folder.url?.isFileURL == true && result.actions.count == 1 && result.hasGuardedAction &&
              policy.needsConfirmation(for: result, autoApproveNonDangerous: false),
              "known folder \(folder.rawValue) resolves locally and is guarded")
    }
    for invalid in [
        action(.openFolder, ["folder": .string("../../Downloads")]),
        action(.openFolder, ["folder": .string("desktop"), "path": .string("/tmp")]),
        action(.type, ["text": .string(" \t")]),
        action(.scroll, ["delta_x": .string("1"), "delta_y": .number(2)]),
        action(.drag, ["nx": .number(0), "ny": .number(0), "nx2": .number(1), "ny2": .number(1), "duration_ms": .bool(false)]),
        action(.done, ["summary": .number(1)]),
        action(.openURL, ["url": .string("https://user@example.com")]),
        action(.openURL, ["url": .string("https://example.com:99999")])
    ] {
        check(!policy.assess(action: invalid, context: safari, userText: "").valid, "strict \(invalid.type) parameter validation")
    }

    check(ActionType.click.dependsOnFrontApp && ActionType.type.dependsOnFrontApp &&
          !ActionType.openApp.dependsOnFrontApp && !ActionType.wait.dependsOnFrontApp,
          "separate screen-dependent input from explicit app launches")
    group("Focused input and reply eligibility")
    let secure = ScreenContext(focusedRole: "AXSecureTextField", isSecureField: true)
    let terminal = ScreenContext(bundleId: "com.apple.Terminal")
    let key = action(.key, ["key": .string("a")])
    check(ScreenContext.isSecureRole("AXTextField", subrole: "AXSecureTextField") &&
          ScreenContext.isSecureRole("AXPasswordField", subrole: nil) &&
          !ScreenContext.isSecureRole("AXTextField", subrole: nil), "secure field detection includes subroles")
    check(policy.assess(action: key, context: secure, userText: "").risk == .dangerous, "secure focus escalates keystrokes")
    check(!policy.permitsInput(key, approvedRisk: .guarded, current: secure) &&
          !policy.permitsInput(key, approvedRisk: .guarded, current: terminal), "stop on a newly sensitive target")
    check(policy.permitsInput(key, approvedRisk: .guarded, current: safari) &&
          policy.permitsInput(key, approvedRisk: .dangerous, current: secure), "ordinary and explicitly approved input remain available")
    let chat = PlanResponse(intent: "chat", spoken: "好", route: "deskforge")
    func allowed(_ plan: PlanResponse, _ context: ScreenContext = safari, retry: Bool = false) -> Bool {
        policy.mayInsertReply(plan, context: context, isReplan: retry)
    }
    check(allowed(chat) && allowed(PlanResponse(intent: "cloud_plan", spoken: "好", route: "cloud")), "eligible local and cloud answers")
    check(!allowed(chat, secure) && !allowed(chat, terminal) && !allowed(chat, retry: true), "no insertion into sensitive apps or on retry")
    check(!allowed(PlanResponse(intent: "read_screen", spoken: "摘要", route: "deskforge")) &&
          !allowed(PlanResponse(intent: "chat", spoken: "回退", route: "fallback")), "analysis and fallback notices are display only")
    check(!allowed(PlanResponse(intent: "cloud_plan", spoken: "即将执行", route: "cloud", actions: [clean])),
          "a proposed action never types its own preview")
    var failed = chat
    failed.error = "offline"
    check(!allowed(failed), "failed plans never write text")
}

@MainActor
func checkExecutionGate() async {
    group("Pause and cancellation")
    let gate = ExecutionGate()
    check(await gate.wait(), "unpaused work continues immediately")
    gate.pause()
    let cancelled = Task { @MainActor in await gate.wait() }
    let survivor = Task { @MainActor in await gate.wait() }
    await Task.yield()
    cancelled.cancel()
    let result = await cancelled.value
    check(!result && gate.isPaused, "cancelling one suspended turn leaves the rest paused")
    gate.resume()
    check(await survivor.value, "resume wakes a suspended turn")
    gate.pause()
    let old = Task { @MainActor in await gate.wait() }
    await Task.yield()
    old.cancel()
    gate.resume()
    gate.pause()
    let stale = await old.value
    check(!stale && gate.isPaused, "a stale cancellation cannot resume a later turn")
    gate.resume()
}

func checkConversationStore() {
    group("Conversation storage")
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: directory) }
    let file = directory.appendingPathComponent("conversation.json")
    let store = ConversationStore(file: file)
    check(store.load().isEmpty, "missing history starts empty")
    let history = (0..<120).map { ChatMessage(role: .user, content: "message \($0)") }
    store.save(history)
    check(store.load() == Array(history.suffix(80)), "history keeps the last 80 messages in order")
    store.save(history)
    store.save([])
    store.flush()
    check(ConversationStore(file: file).load().isEmpty, "a queued write cannot restore cleared history")
    store.save([history[0]])
    store.flush()
    check(ConversationStore(file: file).load() == [history[0]], "shutdown barrier persists the latest snapshot")
}
