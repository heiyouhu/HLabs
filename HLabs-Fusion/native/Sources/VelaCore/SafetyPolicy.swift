import Foundation

/// Final, local authority over what may be executed. The model (local or
/// cloud) can only propose actions; this policy validates their schema and
/// classifies their risk. No executor accepts un-assessed actions.
public struct SafetyPolicy: Sendable {
    public static let shared = SafetyPolicy()

    public static let maxActions = 8
    public static let maxTypedLength = 2000
    public static let maxWaitSeconds = 10.0

    private let dangerousKeywords: [String] = [
        "删除", "删掉", "清空", "格式化", "抹掉", "卸载", "关机", "重启", "注销", "恢复出厂",
        "发送", "提交", "发布", "购买", "支付", "付款", "转账", "确认订单", "下单", "充值",
        "密码", "验证码", "授权登录", "修改设置", "修改系统设置", "安全设置", "重置", "覆盖", "替换原文件",
        "终端", "命令行", "执行命令", "运行脚本", "管理员权限",
        "delete", "erase", "format disk", "wipe", "uninstall", "shutdown", "restart", "log out",
        "send message", "send email", "submit", "publish", "purchase", "checkout", "pay now", "transfer money",
        "password", "verification code", "one-time code", "reset all", "overwrite", "replace file",
        "sudo", "rm -rf", "terminal", "command line", "run script", "system settings"
    ]

    private let sensitiveBundleIDs: Set<String> = [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "com.apple.systempreferences",
        "com.apple.SecurityAgent", "com.apple.keychainaccess", "com.1password.1password", "com.apple.Passwords"
    ]

    private let sensitiveAppNames: [String] = [
        "terminal", "iterm", "warp", "ghostty", "系统设置", "system settings", "钥匙串", "keychain", "1password", "passwords", "终端"
    ]

    private let dangerousTargetApps: [String] = [
        "terminal", "iterm", "warp", "ghostty", "system settings", "系统设置", "终端", "命令行", "disk utility", "磁盘工具"
    ]

    public init() {}

    // MARK: Public API

    public func assess(plan: PlanResponse, context: ScreenContext, userText: String) -> AssessedPlan {
        let capped = Array(plan.actions.prefix(SafetyPolicy.maxActions))
        var validActions: [PlanAction] = []
        var assessments: [String: ActionAssessment] = [:]
        var rejected: [ActionAssessment] = []

        // An ID also keys the confirmation UI. Never let a second action
        // overwrite the classification of the first.
        let counts = Dictionary(grouping: capped, by: \.id)
        for action in capped {
            guard !action.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  counts[action.id]?.count == 1 else {
                rejected.append(invalid(action, "动作编号为空或重复"))
                continue
            }
            let assessment = assess(action: action, context: context, userText: userText)
            assessments[action.id] = assessment
            if assessment.valid {
                validActions.append(action)
            } else {
                rejected.append(assessment)
            }
        }

        if plan.actions.count > SafetyPolicy.maxActions {
            let overflow = ActionAssessment(
                actionID: "limit-\(UUID().uuidString)",
                valid: false,
                risk: .dangerous,
                reason: "动作数量超过上限",
                error: "计划超过 \(SafetyPolicy.maxActions) 个动作，已拒绝多余步骤"
            )
            rejected.append(overflow)
        }

        var evaluated = plan
        evaluated.actions = validActions
        evaluated.requiresConfirmation = (!rejected.isEmpty && !validActions.isEmpty) || validActions.contains {
            assessments[$0.id]?.risk == .guarded || assessments[$0.id]?.risk == .dangerous
        }
        return AssessedPlan(plan: evaluated, actions: validActions, assessments: assessments, rejected: rejected)
    }

    public func assess(action: PlanAction, context: ScreenContext, userText: String) -> ActionAssessment {
        guard let type = action.actionType else {
            return invalid(action, "模型返回了不在白名单内的动作：\(action.type)")
        }
        let schema = ActionSchema.error(type: type, params: action.params)
        if let schema {
            return invalid(action, schema)
        }

        var risk: RiskLevel = type.isGuarded ? .guarded : .safe
        var reason: String?

        if action.dangerous {
            risk = .dangerous
            reason = action.dangerReason?.isEmpty == false ? action.dangerReason : "模型将这一步标记为高风险"
        }

        // Rules can only escalate risk, never downgrade a server/model warning.
        let textToScan = [userText, action.description, scanText(for: action)]
            .compactMap { $0 }.joined(separator: " ")
        if risk != .dangerous, let keyword = firstDangerKeyword(in: textToScan) {
            risk = .dangerous
            reason = "涉及“\(keyword)”：需要你明确确认"
        }

        let isSensitiveContext = isSensitive(context)
        if risk != .dangerous, isSensitiveContext, type != .hideUI, type != .done, type != .wait, type != .move {
            risk = .dangerous
            reason = "当前应用（\(context.appName.isEmpty ? "受保护应用" : context.appName)）可执行系统级或敏感操作"
        }

        switch type {
        case .type, .key:
            if risk != .dangerous, context.isSecureField {
                risk = .dangerous
                reason = "当前焦点是安全输入框，输入内容可能需要你确认"
            }
            if type == .key, risk != .dangerous, let keyReason = dangerousKeyReason(action.params) {
                risk = .dangerous
                reason = keyReason
            }
        case .openApp, .closeApp, .switchApp:
            let name = (action.params.string("name") ?? "").lowercased().filter { !$0.isWhitespace }
            if risk != .dangerous, dangerousTargetApps.contains(where: { name.contains($0.filter { !$0.isWhitespace }) }) {
                risk = .dangerous
                reason = "目标应用可执行系统级操作或修改敏感设置"
            }
        case .openURL:
            // Protocol was checked by schemaError; request text was already scanned.
            break
        default:
            break
        }

        return ActionAssessment(actionID: action.id, valid: true, risk: risk, reason: reason, error: nil)
    }

    /// Re-evaluate the mutable part of the risk assessment at input time.
    public func permitsInput(_ action: PlanAction, approvedRisk: RiskLevel, current: ScreenContext) -> Bool {
        guard action.actionType == .type || action.actionType == .key else { return false }
        return approvedRisk == .dangerous || (!isSensitive(current) && !current.isSecureField)
    }

    /// Only a completed chat response may opt into text insertion.
    /// Status messages, retries, analysis and action previews never reach it.
    public func mayInsertReply(_ plan: PlanResponse, context: ScreenContext, isReplan: Bool) -> Bool {
        guard !isReplan, plan.actions.isEmpty, plan.error == nil, !plan.requiresConfirmation,
              !context.isSecureField, !isSensitive(context), !plan.spoken.isEmpty,
              plan.spoken.unicodeScalars.count <= Self.maxTypedLength else { return false }
        switch (plan.intent, plan.route) {
        case ("chat", "deskforge"), ("local_chat", "deskforge"), ("cloud_plan", "cloud"):
            return true
        default: return false
        }
    }

    /// True when a user click or confirmation is required before execution.
    public func needsConfirmation(for plan: AssessedPlan, autoApproveNonDangerous: Bool) -> Bool {
        if plan.hasDangerousAction || (!plan.rejected.isEmpty && !plan.actions.isEmpty) { return true }
        if plan.hasGuardedAction { return !autoApproveNonDangerous }
        return false
    }

    public func mayExecute(_ plan: AssessedPlan, autoApproveNonDangerous: Bool) -> Bool {
        !needsConfirmation(for: plan, autoApproveNonDangerous: autoApproveNonDangerous)
    }

    public func risk(for action: PlanAction, in plan: AssessedPlan) -> RiskLevel {
        plan.assessments[action.id]?.risk ?? .dangerous
    }

    // MARK: Heuristics

    private func scanText(for action: PlanAction) -> String? {
        var pieces: [String] = []
        for key in ["text", "name", "title", "url"] {
            if let value = action.params.string(key) { pieces.append(value) }
        }
        return pieces.isEmpty ? nil : pieces.joined(separator: " ")
    }

    private func firstDangerKeyword(in text: String) -> String? {
        let lowered = text.lowercased()
        return dangerousKeywords.first { lowered.contains($0.lowercased()) }
    }

    private func isSensitive(_ context: ScreenContext) -> Bool {
        if sensitiveBundleIDs.contains(context.bundleId) { return true }
        let name = context.appName.lowercased()
        return sensitiveAppNames.contains { name.contains($0) }
    }

    private func dangerousKeyReason(_ params: [String: JSONValue]) -> String? {
        guard let key = params.string("key")?.lowercased() else { return nil }
        let modifiers = Set((params["modifiers"]?.arrayValue ?? []).compactMap { $0.stringValue?.lowercased() })
        let hasCommand = modifiers.contains("cmd") || modifiers.contains("command")
        let hasControl = modifiers.contains("ctrl") || modifiers.contains("control")
        let hasAlt = modifiers.contains("alt") || modifiers.contains("option")
        if hasCommand && ["q", "w", "backspace", "delete", "forwarddelete"].contains(key) {
            return "快捷键 ⌘\(key.uppercased()) 可能关闭窗口、退出应用或删除内容"
        }
        if hasCommand && key == "s" {
            return "快捷键 ⌘S 可能覆盖保存文件"
        }
        if hasControl && hasAlt && key == "delete" {
            return "快捷键可能强制退出应用"
        }
        if hasCommand && hasAlt && key == "escape" {
            return "快捷键会打开系统强制退出窗口"
        }
        return nil
    }

    private func invalid(_ action: PlanAction, _ message: String) -> ActionAssessment {
        ActionAssessment(actionID: action.id, valid: false, risk: .dangerous, reason: message, error: message)
    }
}

private extension JSONValue {
    var arrayValue: [JSONValue]? {
        if case .array(let value) = self { return value }
        return nil
    }
}
