import Foundation

public enum AssistantState: String, Codable, Equatable {
    case idle
    case listening
    case transcribing
    case thinking
    case awaitingConfirmation
    case working
    case speaking
    case pausedByUser
    case offline
    case error

    public var title: String {
        switch self {
        case .idle: return "Idle"
        case .listening: return "Listening"
        case .transcribing: return "Listening"
        case .thinking: return "Thinking"
        case .awaitingConfirmation: return "Confirm"
        case .working: return "Working"
        case .speaking: return "Speaking"
        case .pausedByUser: return "Paused"
        case .offline: return "Offline"
        case .error: return "Attention"
        }
    }

    public var chineseTitle: String {
        switch self {
        case .idle: return "随时待命"
        case .listening: return "我在听"
        case .transcribing: return "正在理解"
        case .thinking: return "正在思考"
        case .awaitingConfirmation: return "等待确认"
        case .working: return "正在操作"
        case .speaking: return "正在回答"
        case .pausedByUser: return "已由你接管"
        case .offline: return "本地服务离线"
        case .error: return "需要处理"
        }
    }

    public var isBusy: Bool {
        switch self {
        case .thinking, .working, .speaking, .transcribing, .awaitingConfirmation, .pausedByUser:
            return true
        default:
            return false
        }
    }
}

public enum ChatRole: String, Codable {
    case user
    case assistant
    case system
}

public struct ChatMessage: Codable, Equatable, Identifiable {
    public var id: String
    public var role: ChatRole
    public var content: String
    public var timestamp: Date
    public var route: String?
    public var model: String?
    public var latencyMs: Double?
    public var isError: Bool

    public init(id: String = UUID().uuidString, role: ChatRole, content: String, timestamp: Date = Date(), route: String? = nil, model: String? = nil, latencyMs: Double? = nil, isError: Bool = false) {
        self.id = id
        self.role = role
        self.content = content
        self.timestamp = timestamp
        self.route = route
        self.model = model
        self.latencyMs = latencyMs
        self.isError = isError
    }
}

public enum RoutingPreference: String, Codable, CaseIterable {
    case auto
    case local
    case cloud

    public var title: String {
        switch self {
        case .auto: return "自动（复杂任务用云端）"
        case .local: return "仅本地"
        case .cloud: return "优先云端"
        }
    }
}
