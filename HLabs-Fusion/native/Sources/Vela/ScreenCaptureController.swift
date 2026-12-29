import Foundation
import AppKit
import ScreenCaptureKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import VelaCore

struct CaptureSnapshot {
    let image: CGImage
    let geometry: CaptureGeometry
    let signature: ImageSignature?
    let capturedAt: Date
    private let pngBox = PNGDataBox()

    /// Encodes PNG once on first access; verification-only captures that only
    /// read `signature` never pay the PNG encoding cost.
    var pngData: Data {
        if let cached = pngBox.value { return cached }
        let data = (try? ScreenCaptureController.pngData(from: image)) ?? Data()
        pngBox.value = data
        return data
    }

    init(image: CGImage, geometry: CaptureGeometry, signature: ImageSignature?, capturedAt: Date) {
        self.image = image
        self.geometry = geometry
        self.signature = signature
        self.capturedAt = capturedAt
    }
}

private final class PNGDataBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Data?

    var value: Data? {
        get { lock.lock(); defer { lock.unlock() }; return stored }
        set { lock.lock(); stored = newValue; lock.unlock() }
    }
}

@MainActor
final class ScreenCaptureController: ObservableObject {
    @Published private(set) var hasPermission: Bool = CGPreflightScreenCaptureAccess()
    @Published private(set) var lastError: String?

    func refreshPermission() {
        hasPermission = CGPreflightScreenCaptureAccess()
    }

    @discardableResult
    func requestPermission() -> Bool {
        let granted = CGRequestScreenCaptureAccess()
        refreshPermission()
        return granted
    }

    /// Captures the main display, excluding all Jarvis windows. A `region` is in
    /// global CoreGraphics coordinates (top-left origin, points). The returned
    /// geometry always describes the exact cropped region sent to a model.
    func captureMainScreen(region: CGRect? = nil) async throws -> CaptureSnapshot {
        refreshPermission()
        guard hasPermission else {
            throw VelaError.permission("屏幕录制。请到“系统设置 → 隐私与安全性 → 屏幕与系统音频录制”允许 Jarvis，然后重新打开应用。")
        }
        let content: SCShareableContent
        do {
            content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        } catch {
            throw VelaError.permission("ScreenCaptureKit 无法读取屏幕：\(error.localizedDescription)")
        }
        guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
            throw VelaError.execution("没有找到可捕获的显示器")
        }
        let excluded = content.applications.filter { app in
            app.processID == getpid() || app.bundleIdentifier == Bundle.main.bundleIdentifier
        }
        let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
        let configuration = SCStreamConfiguration()
        configuration.width = display.width
        configuration.height = display.height
        configuration.showsCursor = false
        configuration.capturesAudio = false
        configuration.queueDepth = 1
        configuration.scalesToFit = false

        let image: CGImage
        do {
            image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
        } catch {
            lastError = error.localizedDescription
            throw VelaError.permission("截屏失败：\(error.localizedDescription)")
        }

        let displayBounds = CGDisplayBounds(display.displayID)
        guard displayBounds.width > 0, displayBounds.height > 0 else {
            throw VelaError.execution("显示器尺寸无效")
        }
        let pixelScale = Double(image.width) / Double(displayBounds.width)
        var targetImage = image
        var targetGeometry = CaptureGeometry(frame: displayBounds, scale: pixelScale)

        if let region {
            let clippedRegion = region.intersection(displayBounds)
            guard clippedRegion.width >= 16, clippedRegion.height >= 16 else {
                throw VelaError.execution("圈选区域无效或没有位于主显示器上")
            }
            let cropRect = CGRect(
                x: (clippedRegion.minX - displayBounds.minX) * pixelScale,
                y: (clippedRegion.minY - displayBounds.minY) * pixelScale,
                width: clippedRegion.width * pixelScale,
                height: clippedRegion.height * pixelScale
            ).integral.intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height))
            guard cropRect.width >= 8, cropRect.height >= 8, let cropped = image.cropping(to: cropRect) else {
                throw VelaError.execution("无法裁剪圈选区域")
            }
            targetImage = cropped
            let actualScale = Double(cropped.width) / Double(clippedRegion.width)
            targetGeometry = CaptureGeometry(frame: clippedRegion, scale: actualScale)
        }

        let signature = ImageSignature(image: targetImage)
        lastError = nil
        return CaptureSnapshot(image: targetImage, geometry: targetGeometry, signature: signature, capturedAt: Date())
    }

    nonisolated static func pngData(from image: CGImage) throws -> Data {
        let output = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil) else {
            throw VelaError.execution("无法创建 PNG 编码器")
        }
        CGImageDestinationAddImage(destination, image, nil)
        guard CGImageDestinationFinalize(destination) else {
            throw VelaError.execution("PNG 编码失败")
        }
        return output as Data
    }
}
