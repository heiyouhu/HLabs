import Foundation

public struct ModelHealth: Codable, Equatable {
    public var state: String
    public var model: String?
    public var error: String?
    public var baseURL: String?

    enum CodingKeys: String, CodingKey {
        case state, model, error
        case baseURL = "base_url"
    }

    public init(state: String, model: String? = nil, error: String? = nil, baseURL: String? = nil) {
        self.state = state
        self.model = model
        self.error = error
        self.baseURL = baseURL
    }
}

public struct HealthResponse: Codable, Equatable {
    public var status: String
    public var app: String?
    public var version: String?
    public var models: [String: ModelHealth]?
    public var uptimeS: Double?

    enum CodingKeys: String, CodingKey {
        case status, app, version, models
        case uptimeS = "uptime_s"
    }

    public init(status: String, app: String? = nil, version: String? = nil, models: [String: ModelHealth]? = nil, uptimeS: Double? = nil) {
        self.status = status
        self.app = app
        self.version = version
        self.models = models
        self.uptimeS = uptimeS
    }

    public var asr: ModelHealth { models?["asr"] ?? ModelHealth(state: "unknown") }
    public var deskforge: ModelHealth { models?["deskforge"] ?? ModelHealth(state: "unknown") }
    public var speechReady: Bool { app == "vela-gateway" && asr.state == "ready" }
    public var textReady: Bool { app == "vela-gateway" && deskforge.state == "ready" }
    public var isUsable: Bool { status == "ok" && speechReady && textReady }

    /// Uptime changes on every poll and should never cause a SwiftUI redraw.
    public func sameServiceState(as other: HealthResponse) -> Bool {
        app == other.app && status == other.status && models == other.models && version == other.version
    }

    public var modelFailure: Bool {
        [asr, deskforge].contains { $0.state == "error" || $0.state == "unavailable" }
    }
}

public struct ASRResponse: Codable, Equatable {
    public var text: String
    public var language: String?
    public var latencyMs: Double?
    public var model: String?

    enum CodingKeys: String, CodingKey {
        case text, language, model
        case latencyMs = "latency_ms"
    }
}

public struct GroundRequest: Codable {
    public var screenshotBase64: Data
    public var instruction: String
    public var action: String

    public init(screenshotBase64: Data, instruction: String, action: String) {
        self.screenshotBase64 = screenshotBase64
        self.instruction = instruction
        self.action = action
    }

    enum CodingKeys: String, CodingKey {
        case instruction, action
        case screenshotBase64 = "screenshot_base64"
    }
}

public struct GroundResponse: Codable, Equatable {
    public var type: String
    public var nx: Double
    public var ny: Double
    public var raw: String?
    public var latencyMs: Double?
    public var model: String?

    enum CodingKeys: String, CodingKey {
        case type, nx, ny, raw, model
        case latencyMs = "latency_ms"
    }
}

public struct AnalyzeRequest: Codable {
    public var screenshotBase64: Data
    public var question: String
    public var context: ScreenContext

    enum CodingKeys: String, CodingKey {
        case question, context
        case screenshotBase64 = "screenshot_base64"
    }

    public init(screenshotBase64: Data, question: String, context: ScreenContext) {
        self.screenshotBase64 = screenshotBase64
        self.question = question
        self.context = context
    }
}

public struct AnalyzeResponse: Codable, Equatable {
    public var summary: String
    public var latencyMs: Double?
    public var model: String?
    public var route: String?

    enum CodingKeys: String, CodingKey {
        case summary, model, route
        case latencyMs = "latency_ms"
    }
}

public struct SelfTestCheck: Codable, Equatable {
    public var name: String
    public var label: String
    public var ok: Bool
    public var latencyMs: Double
    public var detail: String

    enum CodingKeys: String, CodingKey {
        case name, label, ok, detail
        case latencyMs = "latency_ms"
    }
}

public struct SelfTestResponse: Codable, Equatable {
    public var ok: Bool
    public var checks: [SelfTestCheck]
}

public struct ASRRequest: Codable {
    public var audioWavBase64: Data
    public var language: String
    public var partial: Bool

    enum CodingKeys: String, CodingKey {
        case language, partial
        case audioWavBase64 = "audio_wav_base64"
    }
}
