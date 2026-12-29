import AppKit
import CoreText

/// Short captions use the real glyph widths, including mixed Chinese and English.
/// The complete answer remains available in history and on the clipboard.
public enum ReplyPreview {
    public static let font = NSFont.systemFont(ofSize: 16, weight: .medium)
    private static let stops = "。！？!?"
    private static let maxLines = 6

    public static func pages(_ text: String, width: CGFloat) -> [String] {
        let plain = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let attributed = NSAttributedString(string: plain, attributes: [.font: font])
        let typesetter = CTTypesetterCreateWithAttributedString(attributed)
        let limit = max(32, width)
        var start = plain.startIndex
        var lines: [String] = []
        while start < plain.endIndex && lines.count < maxLines {
            let offset = start.utf16Offset(in: plain)
            func lineEnd(_ available: CGFloat) -> String.Index {
                let length = CTTypesetterSuggestLineBreak(typesetter, offset, available)
                let end = String.Index(utf16Offset: offset + length, in: plain)
                return end > start ? end : plain.index(after: start)
            }
            var end = lineEnd(limit)
            let cut = lines.count == maxLines - 1 && end < plain.endIndex
            if cut {
                end = lineEnd(limit - font.pointSize)
            } else if end < plain.endIndex,
                      let stop = plain[start..<end].lastIndex(where: { stops.contains($0) }),
                      plain[start...stop].count >= 6 {
                end = plain.index(after: stop)
            }
            lines.append(plain[start..<end].trimmingCharacters(in: .whitespaces) + (cut ? "…" : ""))
            start = end
            while start < plain.endIndex && plain[start].isWhitespace { start = plain.index(after: start) }
        }

        // A complete opening sentence can stand alone instead of orphaning the last line.
        var pages: [String] = []
        if lines.count > 2, !lines.count.isMultiple(of: 2), let last = lines.first?.last, stops.contains(last) {
            pages.append(lines.removeFirst())
        }
        for i in stride(from: 0, to: lines.count, by: 2) {
            pages.append(lines[i...].prefix(2).joined(separator: "\n"))
        }
        return pages
    }
}
