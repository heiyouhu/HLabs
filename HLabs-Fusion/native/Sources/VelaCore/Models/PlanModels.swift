import Foundation
import CoreGraphics

public struct HistoryMessage: Codable, Equatable {
    public var role: String
    public var content: String

    public init(role: String, content: String) {
        self.role = role
        self.content = content
    }
}

public struct ScreenContext: Codable, Equatable {
    public var appName: String
    public var bundleId: String
    public var windowTitle: String
    public var axSummary: String
    public var focusedRole: String
    public var isSecureField: Bool

    enum CodingKeys: String, CodingKey {
        case appName = "app_name"
        case bundleId = "bundle_id"
        case windowTitle = "window_title"
        case axSummary = "ax_summary"
        case focusedRole = "focused_role"
        case isSecureField = "is_secure_field"
    }

    public static func isSecureRole(_ role: String, subrole: String?) -> Bool {
        let protected = ["AXSecureTextField", "AXPasswordField"]
        return protected.contains(role) || protected.contains(subrole ?? "")
    }

    public init(appName: String = "", bundleId: String = "", windowTitle: String = "", axSummary: String = "", focusedRole: String = "", isSecureField: Bool = false) {
        self.appName = appName
        self.bundleId = bundleId
        self.windowTitle = windowTitle
        self.axSummary = axSummary
        self.focusedRole = focusedRole
        self.isSecureField = isSecureField
    }
}

public struct CaptureGeometry: Codable, Equatable {
    public var originX: Double
    public var originY: Double
    public var widthPoints: Double
    public var heightPoints: Double
    public var scale: Double

    enum CodingKeys: String, CodingKey {
        case originX = "origin_x"
        case originY = "origin_y"
        case widthPoints = "width_points"
        case heightPoints = "height_points"
        case scale
    }

    public init(originX: Double, originY: Double, widthPoints: Double, heightPoints: Double, scale: Double) {
        self.originX = originX
        self.originY = originY
        self.widthPoints = widthPoints
        self.heightPoints = heightPoints
        self.scale = scale
    }

    public init(frame: CGRect, scale: Double) {
        self.originX = frame.origin.x
        self.originY = frame.origin.y
        self.widthPoints = frame.width
        self.heightPoints = frame.height
        self.scale = scale
    }

    public var pixelWidth: Int { max(1, Int((widthPoints * scale).rounded())) }
    public var pixelHeight: Int { max(1, Int((heightPoints * scale).rounded())) }
}

public struct CloudRequestConfig: Codable, Equatable {
    public var enabled: Bool
    public var baseURL: String
    public var apiKey: String
    public var model: String
    public var sendScreenshot: Bool

    enum CodingKeys: String, CodingKey {
        case enabled, model
        case baseURL = "base_url"
        case apiKey = "api_key"
        case sendScreenshot = "send_screenshot"
    }

    public init(enabled: Bool, baseURL: String, apiKey: String, model: String, sendScreenshot: Bool) {
        self.enabled = enabled
        self.baseURL = baseURL
        self.apiKey = apiKey
        self.model = model
        self.sendScreenshot = sendScreenshot
    }
}

public struct PlanAttempt: Codable, Equatable {
    public var description: String
    public var nx: Double?
    public var ny: Double?
    public var observedChange: Bool

    enum CodingKeys: String, CodingKey {
        case description, nx, ny
        case observedChange = "observed_change"
    }

    public init(description: String, nx: Double? = nil, ny: Double? = nil, observedChange: Bool = false) {
        self.description = description
        self.nx = nx
        self.ny = ny
        self.observedChange = observedChange
    }
}

public struct PlanRequest: Codable {
    public var text: String
    public var history: [HistoryMessage]
    public var context: ScreenContext
    public var screenshotBase64: Data?
    public var capture: CaptureGeometry?
    public var cloud: CloudRequestConfig?
    public var routingPreference: String
    public var isReplan: Bool
    public var attempts: [PlanAttempt]

    enum CodingKeys: String, CodingKey {
        case text, history, context, capture, cloud, attempts
        case screenshotBase64 = "screenshot_base64"
        case routingPreference = "routing_preference"
        case isReplan = "is_replan"
    }

    public init(
        text: String,
        history: [HistoryMessage] = [],
        context: ScreenContext = ScreenContext(),
        screenshotBase64: Data? = nil,
        capture: CaptureGeometry? = nil,
        cloud: CloudRequestConfig? = nil,
        routingPreference: String = "auto",
        isReplan: Bool = false,
        attempts: [PlanAttempt] = []
    ) {
        self.text = text
        self.history = history
        self.context = context
        self.screenshotBase64 = screenshotBase64
        self.capture = capture
        self.cloud = cloud
        self.routingPreference = routingPreference
        self.isReplan = isReplan
        self.attempts = attempts
    }
}

public struct GroundingInfo: Codable, Equatable {
    public var raw: String?
    public var confidence: Double?
}

public struct PlanAction: Codable, Equatable, Identifiable {
    public var id: String
    public var type: String
    public var description: String
    public var params: [String: JSONValue]
    public var dangerous: Bool
    public var dangerReason: String?
    public var grounding: GroundingInfo?

    enum CodingKeys: String, CodingKey {
        case id, type, description, params, dangerous, grounding
        case dangerReason = "danger_reason"
    }

    public init(id: String = UUID().uuidString, type: String, description: String, params: [String: JSONValue] = [:], dangerous: Bool = false, dangerReason: String? = nil, grounding: GroundingInfo? = nil) {
        self.id = id
        self.type = type
        self.description = description
        self.params = params
        self.dangerous = dangerous
        self.dangerReason = dangerReason
        self.grounding = grounding
    }

    public var actionType: ActionType? { ActionType(rawValue: type) }
}

public struct PlanResponse: Codable, Equatable {
    public var requestId: String?
    public var intent: String
    public var spoken: String
    public var route: String
    public var model: String?
    public var actions: [PlanAction]
    public var requiresConfirmation: Bool
    public var confidence: Double?
    public var latencyMs: Double?
    public var error: String?

    enum CodingKeys: String, CodingKey {
        case intent, spoken, route, model, actions, confidence, error
        case requestId = "request_id"
        case requiresConfirmation = "requires_confirmation"
        case latencyMs = "latency_ms"
    }

    public init(intent: String, spoken: String, route: String, model: String? = nil, actions: [PlanAction] = [], requiresConfirmation: Bool = false, confidence: Double? = nil, latencyMs: Double? = nil, error: String? = nil) {
        self.intent = intent
        self.spoken = spoken
        self.route = route
        self.model = model
        self.actions = actions
        self.requiresConfirmation = requiresConfirmation
        self.confidence = confidence
        self.latencyMs = latencyMs
        self.error = error
    }
}
