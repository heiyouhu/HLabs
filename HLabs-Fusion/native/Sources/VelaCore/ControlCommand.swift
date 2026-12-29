import Foundation

/// A request to point at something never authorizes a click.
public struct ControlCommand: Equatable {
    public let label: String
    public let guideOnly: Bool

    public init?(_ text: String) {
        let ends = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "。，！,.!"))
        var value = text.trimmingCharacters(in: ends)
        for prefix in ["请你帮我", "麻烦帮我", "请帮我", "帮我", "请", "麻烦"] where value.hasPrefix(prefix) {
            value = String(value.dropFirst(prefix.count)).trimmingCharacters(in: ends)
            break
        }
        let guide = ["指出", "标出", "标记一下", "指给我看", "高亮", "圈出", "指一下", "找到"]
        let press = ["点击", "点一下", "单击"]
        let query = value.hasSuffix("?") || value.hasSuffix("？")
        value = value.trimmingCharacters(in: CharacterSet(charactersIn: "?？"))
        if let prefix = (guide + press).first(where: { value.hasPrefix($0) }) {
            guideOnly = guide.contains(prefix) || query || value.contains("不要点") || value.contains("别点")
            value.removeFirst(prefix.count)
        } else if let suffix = ["按钮在哪里", "按钮在哪儿", "按钮在哪"].first(where: { value.hasSuffix($0) }) {
            guideOnly = true
            value.removeLast(suffix.count)
        } else {
            return nil
        }
        value = value.trimmingCharacters(in: ends)
        if value.hasPrefix("一下") { value.removeFirst(2) }
        if !guideOnly {
            guard !value.isEmpty, value.count <= 60,
                  !["然后", "接着", "并且", "再点", "并输入", "坐标", "不要", "如何", "怎么", "，", ","].contains(where: value.contains)
            else { return nil }
        }
        if value.hasSuffix("按钮") && value.count > 2 { value.removeLast(2) }
        label = value.trimmingCharacters(in: ends.union(CharacterSet(charactersIn: "“”「」\"")))
    }

    public func matches(_ name: String) -> Bool {
        func normalized(_ string: String) -> String {
            string.lowercased().filter { !$0.isWhitespace }
        }
        return !label.isEmpty && normalized(name) == normalized(label)
    }
}
