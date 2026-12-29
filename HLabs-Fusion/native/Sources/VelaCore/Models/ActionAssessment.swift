import Foundation

public enum ActionType: String, Codable, CaseIterable {
    case click
    case doubleClick = "double_click"
    case rightClick = "right_click"
    case move
    case drag
    case scroll
    case type
    case key
    case openApp = "open_app"
    case closeApp = "close_app"
    case switchApp = "switch_app"
    case focusWindow = "focus_window"
    case openFolder = "open_folder"
    case openURL = "open_url"
    case wait
    case hideUI = "hide_ui"
    case done

    public var isPointer: Bool {
        switch self {
        case .click, .doubleClick, .rightClick, .move, .drag: return true
        default: return false
        }
    }

    public var dependsOnFrontApp: Bool {
        switch self {
        case .click, .doubleClick, .rightClick, .move, .drag, .scroll, .type, .key, .focusWindow: return true
        case .openApp, .switchApp, .closeApp, .openFolder, .openURL, .wait, .hideUI, .done: return false
        }
    }

    public var isGuarded: Bool {
        switch self {
        case .move, .scroll, .wait, .hideUI, .done: return false
        default: return true
        }
    }

    public var title: String {
        switch self {
        case .click: return "点击"
        case .doubleClick: return "双击"
        case .rightClick: return "右键点击"
        case .move: return "移动"
        case .drag: return "拖动"
        case .scroll: return "滚动"
        case .type: return "输入"
        case .key: return "按键"
        case .openApp: return "打开应用"
        case .closeApp: return "退出应用"
        case .switchApp: return "切换应用"
        case .focusWindow: return "聚焦窗口"
        case .openFolder: return "打开文件夹"
        case .openURL: return "打开链接"
        case .wait: return "等待"
        case .hideUI: return "隐藏界面"
        case .done: return "完成"
        }
    }
}

public enum RiskLevel: String, Codable, Equatable {
    case safe
    case guarded
    case dangerous

    public var label: String {
        switch self {
        case .safe: return "安全"
        case .guarded: return "需确认"
        case .dangerous: return "高风险"
        }
    }
}

public struct ActionAssessment: Equatable {
    public var actionID: String
    public var valid: Bool
    public var risk: RiskLevel
    public var reason: String?
    public var error: String?
}

public struct AssessedPlan: Equatable {
    public var plan: PlanResponse
    public var actions: [PlanAction]
    public var assessments: [String: ActionAssessment]
    public var rejected: [ActionAssessment]

    public var hasDangerousAction: Bool {
        actions.contains { risk(for: $0) == .dangerous }
    }

    public var hasGuardedAction: Bool {
        actions.contains { risk(for: $0) != .safe }
    }

    public var requiresUserConfirmation: Bool {
        hasGuardedAction || (!actions.isEmpty && !rejected.isEmpty)
    }

    public var highRiskCount: Int {
        actions.filter { risk(for: $0) == .dangerous }.count
    }

    public func risk(for action: PlanAction) -> RiskLevel {
        assessments[action.id]?.risk ?? .dangerous
    }
}
