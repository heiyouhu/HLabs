import AppKit
import VelaCore

extension ActionExecutor {
    // MARK: Keyboard

    func sendKeyboardInput(_ action: PlanAction, approvedRisk: RiskLevel) async throws {
        guard let target = NSWorkspace.shared.frontmostApplication, target.processIdentifier != getpid() else {
            throw VelaError.execution("没有可用的前台输入目标。")
        }
        func verifyTarget() async throws {
            try await checkInputAllowed()
            guard !target.isTerminated, NSWorkspace.shared.frontmostApplication?.processIdentifier == target.processIdentifier else {
                throw VelaError.execution("前台应用已改变，已停止输入。")
            }
            if approvedRisk != .dangerous {
                guard let reader = axReader else { throw VelaError.execution("无法检查当前输入目标。") }
                let context = reader.inputContext(of: target)
                guard SafetyPolicy.shared.permitsInput(action, approvedRisk: approvedRisk, current: context) else {
                    throw VelaError.execution("当前输入位置的风险已升高，已停止输入。请重新发出指令。")
                }
            }
        }
        if action.actionType == .type {
            try await postText(action.params.string("text") ?? "", verify: verifyTarget)
        } else {
            let modifiers = (action.params["modifiers"]?.stringArray ?? []).map { $0.lowercased() }
            try await verifyTarget()
            try postKey(key: action.params.string("key") ?? "", modifiers: modifiers)
            try await sleep(milliseconds: 65)
        }
    }

    private func postText(_ text: String, verify: () async throws -> Void) async throws {
        var chunk = ""
        var chunkUnits = 0
        func flush() async throws {
            guard !chunk.isEmpty else { return }
            try await verify()
            let utf16 = Array(chunk.utf16)
            guard let down = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: false) else {
                throw VelaError.execution("无法创建键盘事件")
            }
            down.flags = []
            up.flags = []
            down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
            for event in [down, up] {
                event.setIntegerValueField(.eventSourceUserData, value: CoordinateMapper.aiEventMagic)
                event.post(tap: .cghidEventTap)
            }
            chunk = ""
            chunkUnits = 0
            try await sleep(milliseconds: 8)
        }

        for character in text {
            if character == "\n" || character == "\r" || character == "\r\n" || character == "\t" {
                try await flush()
                try await verify()
                try postKey(key: character == "\t" ? "tab" : "return", modifiers: [])
                try await sleep(milliseconds: 65)
                continue
            }
            let units = character.utf16.count
            if chunkUnits + units > 18 {
                try await flush()
            }
            chunk.append(character)
            chunkUnits += units
        }
        try await flush()
        try await sleep(milliseconds: 40)
    }

    private func postKey(key: String, modifiers: [String]) throws {
        let lowered = key.lowercased()
        guard let code = Self.keyCode(for: lowered) else {
            throw VelaError.unsupported("按键“\(key)”没有对应键码")
        }
        var flags: CGEventFlags = []
        for modifier in modifiers {
            switch modifier {
            case "cmd", "command": flags.insert(.maskCommand)
            case "ctrl", "control": flags.insert(.maskControl)
            case "alt", "option": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            default: throw VelaError.unsupported("未知修饰键 \(modifier)")
            }
        }
        guard let down = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: true),
              let up = CGEvent(keyboardEventSource: eventSource, virtualKey: code, keyDown: false) else {
            throw VelaError.execution("无法创建键盘事件")
        }
        down.flags = flags
        up.flags = flags
        for event in [down, up] {
            event.setIntegerValueField(.eventSourceUserData, value: CoordinateMapper.aiEventMagic)
            event.post(tap: .cghidEventTap)
        }
    }

    private static func keyCode(for key: String) -> CGKeyCode? {
        if let code = keyMap[key] { return code }
        if key.count == 1, let ascii = key.uppercased().unicodeScalars.first {
            // Virtual key codes for US layout digits and letters.
            switch ascii {
            case "A": return 0; case "S": return 1; case "D": return 2; case "F": return 3
            case "H": return 4; case "G": return 5; case "Z": return 6; case "X": return 7
            case "C": return 8; case "V": return 9; case "B": return 11; case "Q": return 12
            case "W": return 13; case "E": return 14; case "R": return 15; case "Y": return 16
            case "T": return 17; case "1": return 18; case "2": return 19; case "3": return 20
            case "4": return 21; case "6": return 22; case "5": return 23; case "=": return 24
            case "9": return 25; case "7": return 26; case "-": return 27; case "8": return 28
            case "0": return 29; case "]": return 30; case "O": return 31; case "U": return 32
            case "[": return 33; case "I": return 34; case "P": return 35; case "L": return 37
            case "J": return 38; case "'": return 39; case "K": return 40; case ";": return 41
            case "\\": return 42; case ",": return 43; case "/": return 44; case "N": return 45
            case "M": return 46; case ".": return 47; case "`": return 50
            default: return nil
            }
        }
        return nil
    }

    private static let keyMap: [String: CGKeyCode] = [
        "return": 36, "enter": 36, "tab": 48, "space": 49, "delete": 51, "backspace": 51,
        "escape": 53, "forwarddelete": 117, "home": 115, "pageup": 116, "end": 119, "pagedown": 121,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111
    ]
}

private extension JSONValue {
    var stringArray: [String]? {
        guard case .array(let values) = self else { return nil }
        let strings = values.compactMap { $0.stringValue }
        return strings.count == values.count ? strings : nil
    }
}
