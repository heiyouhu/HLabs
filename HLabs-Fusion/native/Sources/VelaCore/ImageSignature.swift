import Foundation
import CoreGraphics

/// A tiny grayscale signature used to detect whether an action produced a
/// visible change. It is deliberately coarse so antialiasing and a blinking
/// caret do not count as a change.
public struct ImageSignature: Equatable, Sendable {
    public let bytes: [UInt8]
    public let width: Int
    public let height: Int

    public init?(image: CGImage, width: Int = 32, height: Int = 24) {
        var pixels = [UInt8](repeating: 0, count: width * height)
        let colorSpace = CGColorSpaceCreateDeviceGray()
        guard let context = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.none.rawValue
        ) else { return nil }
        context.interpolationQuality = .medium
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        self.bytes = pixels
        self.width = width
        self.height = height
    }

    /// Mean absolute grayscale difference normalized to 0...1.
    public func difference(from other: ImageSignature) -> Double {
        guard width == other.width, height == other.height, bytes.count == other.bytes.count,
              !bytes.isEmpty else { return 1.0 }
        var total = 0
        for index in bytes.indices {
            total += abs(Int(bytes[index]) - Int(other.bytes[index]))
        }
        return Double(total) / Double(bytes.count) / 255.0
    }
}
