import Foundation

/// Strict input contract before risk assessment or event creation.
enum ActionSchema {
    private static let allowedKeys: Set<String> = [
        "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m",
        "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z",
        "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
        "return", "enter", "tab", "space", "escape", "delete", "backspace", "forwarddelete",
        "left", "right", "up", "down", "home", "end", "pageup", "pagedown",
        "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
        "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/", "`"
    ]

    private static let allowedModifiers: Set<String> = ["cmd", "command", "ctrl", "control", "alt", "option", "shift"]

    // MARK: Schema validation

    static func error(type: ActionType, params: [String: JSONValue]) -> String? {
        let keys = Set(params.keys)
        switch type {
        case .click, .doubleClick, .rightClick, .move:
            if let extra = keys.subtracting(["nx", "ny"]).first {
                return "\(type.rawValue) 含未识别参数：\(extra)"
            }
            guard let nx = params.double("nx"), let ny = params.double("ny"),
                  nx.isFinite, ny.isFinite, (0...1).contains(nx), (0...1).contains(ny) else {
                return "\(type.rawValue) 坐标必须是 0 到 1 的有限数"
            }
        case .drag:
            if let extra = keys.subtracting(["nx", "ny", "nx2", "ny2", "duration_ms"]).first {
                return "drag 含未识别参数：\(extra)"
            }
            for key in ["nx", "ny", "nx2", "ny2"] {
                guard let value = params.double(key), value.isFinite, (0...1).contains(value) else {
                    return "drag 的 \(key) 必须是 0 到 1 的有限数"
                }
            }
            if params["duration_ms"] != nil, !(50...2000).contains(params.double("duration_ms") ?? -1) {
                return "drag 的 duration_ms 必须在 50 到 2000 之间"
            }
        case .scroll:
            if let extra = keys.subtracting(["delta_x", "delta_y"]).first {
                return "scroll 含未识别参数：\(extra)"
            }
            for key in keys where params.double(key) == nil {
                return "scroll 的行数必须是数字"
            }
            let dx = params.double("delta_x") ?? 0
            let dy = params.double("delta_y") ?? 0
            guard dx.isFinite, dy.isFinite, abs(dx) <= 60, abs(dy) <= 60, dx != 0 || dy != 0 else {
                return "scroll 的幅度必须在 -60 到 60 之间且至少一项非零"
            }
            guard dx == dx.rounded(), dy == dy.rounded() else {
                return "scroll 的行数必须是整数"
            }
        case .type:
            if let extra = keys.subtracting(["text"]).first {
                return "type 含未识别参数：\(extra)"
            }
            guard let text = params.string("text"), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  text.unicodeScalars.count <= SafetyPolicy.maxTypedLength,
                  !text.unicodeScalars.contains(where: { $0.value == 0 }) else {
                return "type 的文本为空、过长或含非法字符"
            }
        case .key:
            if let extra = keys.subtracting(["key", "modifiers"]).first {
                return "key 含未识别参数：\(extra)"
            }
            guard let key = params.string("key")?.lowercased(), allowedKeys.contains(key) else {
                return "key 不在支持的按键白名单内"
            }
            if let modifiersValue = params["modifiers"], modifiersValue != .null {
                guard case .array(let modifiers) = modifiersValue else {
                    return "key 的 modifiers 必须是字符串数组"
                }
                let lowered = modifiers.compactMap { $0.stringValue?.lowercased() }
                guard lowered.count == modifiers.count, lowered.allSatisfy({ allowedModifiers.contains($0) }) else {
                    return "key 的修饰键不在白名单内"
                }
            }
        case .openApp, .closeApp, .switchApp:
            if let extra = keys.subtracting(["name"]).first {
                return "\(type.rawValue) 含未识别参数：\(extra)"
            }
            guard let name = params.string("name"), validShortText(name, max: 120) else {
                return "\(type.rawValue) 的应用名称为空或无效"
            }
        case .focusWindow:
            if let extra = keys.subtracting(["title"]).first {
                return "focus_window 含未识别参数：\(extra)"
            }
            guard let title = params.string("title"), validShortText(title, max: 200) else {
                return "focus_window 的窗口标题为空或无效"
            }
        case .openFolder:
            guard keys == ["folder"], let value = params.string("folder"),
                  StandardFolder(rawValue: value) != nil else {
                return "open_folder 只允许指定系统常用文件夹"
            }
        case .openURL:
            if let extra = keys.subtracting(["url"]).first {
                return "open_url 含未识别参数：\(extra)"
            }
            guard let raw = params.string("url"), raw.count <= 2048,
                  !raw.contains(where: { $0.isWhitespace || $0.isNewline }),
                  let components = URLComponents(string: raw),
                  components.user == nil, components.password == nil,
                  (1...65535).contains(components.port ?? 80),
                  let scheme = components.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let host = components.host, !host.isEmpty else {
                return "open_url 只允许有效的 http/https 地址"
            }
        case .wait:
            if let extra = keys.subtracting(["seconds"]).first {
                return "wait 含未识别参数：\(extra)"
            }
            guard let seconds = params.double("seconds"), seconds.isFinite, (0...SafetyPolicy.maxWaitSeconds).contains(seconds) else {
                return "wait 的 seconds 必须在 0 到 10 之间"
            }
        case .hideUI:
            if !keys.isEmpty { return "hide_ui 不接受参数" }
        case .done:
            guard params.string("summary") != nil else { return "done 缺少文字总结" }
            if let extra = keys.subtracting(["summary"]).first {
                return "done 含未识别参数：\(extra)"
            }
        }
        return nil
    }

    private static func validShortText(_ value: String, max: Int) -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty && value.count <= max && !value.unicodeScalars.contains(where: { $0.value == 0 || $0.value < 0x20 })
    }
}
