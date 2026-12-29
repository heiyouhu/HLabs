import Foundation
import CoreGraphics

public enum CoordinateMapper {
    /// Converts a normalized screenshot coordinate into a global top-left
    /// CoreGraphics event coordinate. `capture` describes the exact window or
    /// screen region that was sent to the grounding model.
    public static func globalPoint(nx: Double, ny: Double, capture: CaptureGeometry) -> CGPoint? {
        guard nx.isFinite, ny.isFinite, (0...1).contains(nx), (0...1).contains(ny),
              capture.widthPoints > 0, capture.heightPoints > 0 else { return nil }
        return CGPoint(
            x: capture.originX + nx * capture.widthPoints,
            y: capture.originY + ny * capture.heightPoints
        )
    }

    public static func normalizedPoint(global: CGPoint, capture: CaptureGeometry) -> CGPoint? {
        guard capture.widthPoints > 0, capture.heightPoints > 0 else { return nil }
        let nx = (Double(global.x) - capture.originX) / capture.widthPoints
        let ny = (Double(global.y) - capture.originY) / capture.heightPoints
        guard (0...1).contains(nx), (0...1).contains(ny) else { return nil }
        return CGPoint(x: nx, y: ny)
    }

    public static func intersects(_ capture: CaptureGeometry, globalPoint: CGPoint) -> Bool {
        normalizedPoint(global: globalPoint, capture: capture) != nil
    }

    public static let aiEventMagic: Int64 = 0x56454C41 // "VELA"
}
