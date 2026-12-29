import Foundation

/// All coordinates here are AppKit points, including displays left of the main one.
public enum ReplyPlacement {
    public static func frame(size: CGSize, in visible: CGRect, avoiding obstacles: [CGRect],
                             previous: CGRect? = nil) -> CGRect {
        let margin = min(18, max(0, min(visible.width - size.width, visible.height - size.height) / 2))
        let area = visible.insetBy(dx: margin, dy: margin)
        let width = min(area.width, size.width)
        let height = min(area.height, size.height)
        var best = CGRect(origin: area.origin, size: CGSize(width: width, height: height))
        var least = CGFloat.infinity
        // Prefer a fresh spot, relaxing that preference before overlapping controls.
        for i in 0..<52 {
            let x = i < 48 ? CGFloat.random(in: 0...1) : CGFloat(i % 2)
            let y = i < 48 ? CGFloat.random(in: 0...1) : CGFloat((i / 2) % 2)
            let frame = CGRect(x: area.minX + x * (area.width - width),
                               y: area.minY + y * (area.height - height), width: width, height: height)
            let covered = obstacles.reduce(CGFloat(0)) { sum, rect in
                let overlap = rect.intersection(frame)
                return sum + (overlap.isNull ? 0 : overlap.width * overlap.height)
            }
            let cost = covered + (previous?.insetBy(dx: -20, dy: -20).intersects(frame) == true ? 0.1 : 0)
            if cost == 0 { return frame }
            if cost < least { least = cost; best = frame }
        }
        return best
    }
}
