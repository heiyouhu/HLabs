import Foundation

public final class BackendClient: @unchecked Sendable {
    public static let defaultBaseURL: URL = {
        let port = UInt16(ProcessInfo.processInfo.environment["VELA_GATEWAY_PORT"] ?? "") ?? 17870
        return URL(string: "http://127.0.0.1:\(port == 0 ? 17870 : port)")!
    }()

    public let baseURL: URL
    private let session: URLSession
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    public init(baseURL: URL = BackendClient.defaultBaseURL) {
        self.baseURL = baseURL
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 120
        configuration.timeoutIntervalForResource = 180
        configuration.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        configuration.waitsForConnectivity = false
        configuration.httpMaximumConnectionsPerHost = 4
        configuration.httpShouldUsePipelining = false
        self.session = URLSession(configuration: configuration)
        self.encoder = JSONEncoder()
        self.encoder.outputFormatting = [.withoutEscapingSlashes]
        self.decoder = JSONDecoder()
    }

    // MARK: Public API

    public func health(timeout: TimeInterval = 1.5) async throws -> HealthResponse {
        try await request(path: "/health", method: "GET", timeout: timeout)
    }

    public func transcribe(audioWav: Data, language: String = "auto", partial: Bool = false, timeout: TimeInterval = 60) async throws -> ASRResponse {
        let payload = ASRRequest(audioWavBase64: audioWav, language: language, partial: partial)
        return try await request(path: "/v1/asr", method: "POST", body: payload, timeout: timeout)
    }

    public func plan(_ request: PlanRequest, timeout: TimeInterval = 100) async throws -> PlanResponse {
        try await self.request(path: "/v1/plan", method: "POST", body: request, timeout: timeout)
    }

    public func taskBrief(text: String) async throws -> String {
        struct Response: Decodable { let summary: String }
        let result: Response = try await request(path: "/v1/brief", method: "POST", body:["text":text], timeout:120)
        return result.summary
    }

    public enum InitialRoute {
        case answer(PlanResponse)
        case focus
        case observe
    }

    /// Older gateways can still handle the normal observation + planning request.
    /// Never retry a timeout or infer a desktop action from a text-only reply.
    public func initialRoute(text: String, history: [HistoryMessage]) async throws -> InitialRoute {
        struct Input: Encodable {
            let text: String
            let history: [HistoryMessage]
        }
        struct Reply: Decodable {
            let needs_observation: Bool
            let observation: String?
            let plan: PlanResponse?
        }
        do {
            let reply: Reply = try await request(path: "/v1/quick-chat", method: "POST",
                                                 body: Input(text: text, history: history), timeout: 110)
            if reply.needs_observation { return reply.observation == "focus" ? .focus : .observe }
            guard let plan = reply.plan, plan.actions.isEmpty, !plan.requiresConfirmation,
                  (plan.intent == "chat" && plan.route == "deskforge") ||
                  (["clock", "app_clarification"].contains(plan.intent) && plan.route == "rules") else {
                throw VelaError.decoding("纯文字回复格式无效，已停止。")
            }
            return .answer(plan)
        } catch VelaError.http(status: 404, code: _, message: _) {
            return .observe
        }
    }

    public func ground(_ request: GroundRequest) async throws -> GroundResponse {
        try await self.request(path: "/v1/ground", method: "POST", body: request, timeout: 90)
    }

    public func analyze(_ request: AnalyzeRequest) async throws -> AnalyzeResponse {
        try await self.request(path: "/v1/analyze", method: "POST", body: request, timeout: 90)
    }

    public func rawMetrics() async throws -> Data {
        try await dataRequest(path: "/metrics", method: "GET", timeout: 3)
    }

    public func selfTest(timeout: TimeInterval = 60) async throws -> SelfTestResponse {
        try await request(path: "/v1/self-test", method: "GET", timeout: timeout)
    }

    // MARK: Transport

    private func request<Response: Decodable, Body: Encodable>(
        path: String,
        method: String,
        body: Body?,
        timeout: TimeInterval
    ) async throws -> Response {
        let bodyData: Data?
        if let body {
            do {
                bodyData = try encoder.encode(body)
            } catch {
                throw VelaError.decoding("无法编码请求：\(error.localizedDescription)")
            }
        } else {
            bodyData = nil
        }
        let responseData = try await dataRequest(path: path, method: method, body: bodyData, timeout: timeout)
        do {
            return try decoder.decode(Response.self, from: responseData)
        } catch {
            let snippet = String(data: responseData.prefix(300), encoding: .utf8) ?? ""
            throw VelaError.decoding("\(error.localizedDescription) (\(snippet))")
        }
    }

    private func request<Response: Decodable>(
        path: String,
        method: String,
        timeout: TimeInterval
    ) async throws -> Response {
        let data = try await dataRequest(path: path, method: method, timeout: timeout)
        do {
            return try decoder.decode(Response.self, from: data)
        } catch {
            throw VelaError.decoding(error.localizedDescription)
        }
    }

    private func dataRequest(path: String, method: String, body: Data? = nil, timeout: TimeInterval) async throws -> Data {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw VelaError.invalidURL(baseURL.absoluteString)
        }
        components.path = (components.path.hasSuffix("/") ? String(components.path.dropLast()) : components.path) + path
        guard let url = components.url else { throw VelaError.invalidURL(baseURL.absoluteString) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = timeout
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch let error as URLError {
            if error.code == .cancelled { throw VelaError.cancelled }
            throw VelaError.offline(error.localizedDescription)
        } catch is CancellationError {
            throw VelaError.cancelled
        } catch {
            throw VelaError.offline(error.localizedDescription)
        }

        guard let http = response as? HTTPURLResponse else {
            throw VelaError.decoding("缺少 HTTP 响应")
        }
        guard (200..<300).contains(http.statusCode) else {
            let payload = try? decoder.decode(BackendErrorPayload.self, from: data)
            let fallback = String(data: data.prefix(240), encoding: .utf8) ?? "HTTP \(http.statusCode)"
            throw VelaError.http(status: http.statusCode, code: payload?.error?.code, message: payload?.error?.message ?? fallback)
        }
        return data
    }
}
