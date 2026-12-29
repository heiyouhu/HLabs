import Foundation

/// Turns a (possibly long, markdown-formatted) assistant answer into a short
/// plain-language utterance. Detailed content stays visible in the panel.
public enum SpeechTextSummarizer {
    public static func summarize(_ text: String, limit: Int = 150) -> String {
        var lines: [String] = []
        for rawLine in text.components(separatedBy: .newlines) {
            var line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { continue }
            while line.hasPrefix("#") { line.removeFirst() }
            let listPrefixes = ["* ", "- ", "• ", "+ "]
            if let prefix = listPrefixes.first(where: { line.hasPrefix($0) }) {
                line.removeFirst(prefix.count)
            }
            line = line.replacingOccurrences(of: "**", with: "")
                .replacingOccurrences(of: "__", with: "")
                .replacingOccurrences(of: "`", with: "")
                .trimmingCharacters(in: .whitespaces)
            if !line.isEmpty { lines.append(line) }
        }
        var plain = lines.joined(separator: "，")
        while plain.contains("，，") { plain = plain.replacingOccurrences(of: "，，", with: "，") }
        plain = plain.trimmingCharacters(in: .whitespacesAndNewlines)
        guard plain.count > limit, limit > 8 else { return plain }
        let prefix = String(plain.prefix(limit))
        let stopCharacters: Set<Character> = ["。", "！", "？", ".", "!", "?"]
        if let last = prefix.lastIndex(where: { stopCharacters.contains($0) }) {
            let end = prefix.index(after: last)
            let sentence = String(prefix[..<end])
            if sentence.count >= 24 {
                return sentence + (plain.count > sentence.count ? " 详细内容在面板里。" : "")
            }
        }
        return prefix + "…详细内容在面板里。"
    }
}
