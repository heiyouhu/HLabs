import Foundation
import AppKit
import SwiftUI
import Combine
import VelaCore

enum AnnotationTint {
    case cyan
    case amber
    case rose
    case mint

    var color: Color {
        switch self {
        case .cyan: return Color(hex: 0x3981E8)
        case .amber: return Color(hex: 0xDC861C)
        case .rose: return Color(hex: 0xDE424B)
        case .mint: return Color(hex: 0x16996F)
        }
    }
}

struct AnnotationMark: Identifiable {
    enum Kind {
        case box(rect: CGRect)
        case arrow(from: CGPoint, to: CGPoint)
        case point(center: CGPoint)
        case label(origin: CGPoint, text: String)
    }
    let id: UUID
    let kind: Kind
    var text: String?
    var tint: AnnotationTint
    var duration: TimeInterval
    let createdAt: Date

    init(id: UUID = UUID(), kind: Kind, text: String? = nil, tint: AnnotationTint = .cyan, duration: TimeInterval = 4.2, createdAt: Date = Date()) {
        self.id = id
        self.kind = kind
        self.text = text
        self.tint = tint
        self.duration = duration
        self.createdAt = createdAt
    }
}

@MainActor
final class CursorOverlayModel: ObservableObject {
    @Published var position: CGPoint?
    @Published var label: String?
    @Published var pressed = false
    @Published var rippleAt: CGPoint?
    @Published var rippleStarted: Date?

    func move(to point: CGPoint, label: String?) {
        position = point
        self.label = label
        pressed = false
    }

    func pulse(at point: CGPoint) {
        position = point
        rippleAt = point
        rippleStarted = Date()
        pressed = true
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 170_000_000)
            if self?.position == point { self?.pressed = false }
        }
    }

    func hide() {
        position = nil
        label = nil
        pressed = false
    }
}

@MainActor
final class AnnotationOverlayModel: ObservableObject {
    @Published var marks: [AnnotationMark] = []
    @Published var pinnedRegion: CGRect?
    private var cleanupTasks: [UUID: Task<Void, Never>] = [:]

    func show(_ newMarks: [AnnotationMark]) {
        for mark in newMarks {
            marks.append(mark)
            let id = mark.id
            let duration = max(0.6, mark.duration)
            cleanupTasks[id]?.cancel()
            cleanupTasks[id] = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(duration * 1_000_000_000))
                guard !Task.isCancelled else { return }
                self?.marks.removeAll { $0.id == id }
                self?.cleanupTasks[id] = nil
            }
        }
    }

    func clear() {
        cleanupTasks.values.forEach { $0.cancel() }
        cleanupTasks.removeAll()
        marks.removeAll()
    }

    func pin(region: CGRect?) {
        pinnedRegion = region
    }


}

enum DisplaySpace {
    static func displayID(for screen: NSScreen) -> CGDirectDisplayID? {
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
    }

    /// Screen frame in global CoreGraphics coordinates (top-left origin).
    static func cgFrame(for screen: NSScreen) -> CGRect {
        if let id = displayID(for: screen) {
            let bounds = CGDisplayBounds(id)
            if bounds.width > 0, bounds.height > 0 { return bounds }
        }
        let primaryHeight = NSScreen.screens.first?.frame.height ?? screen.frame.height
        return CGRect(x: screen.frame.minX, y: primaryHeight - screen.frame.maxY, width: screen.frame.width, height: screen.frame.height)
    }

    /// AppKit window frame that exactly covers a screen (bottom-left origin).
    static func panelFrame(for screen: NSScreen) -> CGRect {
        screen.frame
    }

    static func mainScreenCGSize() -> CGSize {
        CGDisplayBounds(CGMainDisplayID()).size
    }
}

class OverlayPanel: NSPanel {
    init(frame: CGRect, level: NSWindow.Level, interactive: Bool = false, shadow: Bool = false) {
        super.init(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        self.level = level
        isOpaque = false
        backgroundColor = .clear
        hasShadow = shadow
        ignoresMouseEvents = !interactive
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        animationBehavior = .none
        acceptsMouseMovedEvents = false
    }
}

final class NonInteractiveOverlayPanel: OverlayPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

final class KeyableOverlayPanel: OverlayPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}
