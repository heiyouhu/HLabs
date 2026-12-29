import Foundation

public struct BackendErrorPayload: Codable, Equatable {
    public struct Detail: Codable, Equatable {
        public var code: String?
        public var message: String?
    }
    public var error: Detail?
}

public enum VelaError: LocalizedError, Equatable {
    case invalidURL(String)
    case offline(String)
    case http(status: Int, code: String?, message: String)
    case decoding(String)
    case permission(String)
    case cancelled
    case unsupported(String)
    case execution(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let value): return "地址无效：\(value)"
        case .offline(let detail): return "本地模型服务未连接：\(detail)"
        case .http(_, let code, let message):
            return [code, message].compactMap { $0 }.joined(separator: " · ").ifEmpty("服务请求失败")
        case .decoding(let detail): return "服务响应无法解析：\(detail)"
        case .permission(let detail): return "缺少权限：\(detail)"
        case .cancelled: return "已取消"
        case .unsupported(let detail): return "不支持的操作：\(detail)"
        case .execution(let detail): return "操作失败：\(detail)"
        }
    }
}

private extension String {
    func ifEmpty(_ fallback: String) -> String { isEmpty ? fallback : self }
}
