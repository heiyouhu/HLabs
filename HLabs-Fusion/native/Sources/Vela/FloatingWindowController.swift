import Foundation
import AppKit
import SwiftUI
import VelaCore

enum VelaLayout {
    // Visible geometry is shared by SwiftUI layout, window sizing and hit testing.
    static let bar = CGRect(x: 20, y: 10, width: 232, height: 38)
    static let pill = CGRect(x: 18, y: 53, width: 89, height: 28.5)
    static let orbCenter = CGPoint(x: pill.midX, y: 32)
    static let barSize = CGSize(width: bar.midX * 2, height: 64)
    static let voiceSize = CGSize(width: pill.midX * 2, height: 97)
    static func closeCenter(voice: Bool) -> CGPoint {
        voice ? CGPoint(x: 25, y: 13) : CGPoint(x: 20, y: 13)
    }
}

final class FloatingPanel: NSPanel {
    var onMouseEvent: ((NSEvent) -> Bool)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func sendEvent(_ event: NSEvent) {
        if let onMouseEvent, onMouseEvent(event) { return }
        super.sendEvent(event)
    }

    init(contentRect: NSRect) {
        super.init(contentRect: contentRect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.statusWindow)) + 3)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isReleasedWhenClosed = false
        isMovableByWindowBackground = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        animationBehavior = .none
        appearance = NSAppearance(named: .aqua)
        acceptsMouseMovedEvents = true
        isRestorable = false
    }

    override func cancelOperation(_ sender: Any?) {
        makeFirstResponder(nil)
    }
}

final class PassthroughHostingView<Content: View>: NSHostingView<Content> {
    var hitRegionProvider: ((CGSize, CGPoint) -> Bool)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let hitRegionProvider, let superview else { return super.hitTest(point) }
        let local = convert(point, from: superview)
        let topY = isFlipped ? local.y : bounds.height - local.y
        guard hitRegionProvider(bounds.size, CGPoint(x: local.x, y: topY)) else { return nil }
        return super.hitTest(point)
    }
}

@MainActor
final class FloatingWindowController: NSObject, NSWindowDelegate {
    let panel: FloatingPanel
    let hostingView: PassthroughHostingView<FloatingRootView>
    private let model: AppModel
    private let reply = ReplyPanelController()
    private var dock: Dock = .center
    private enum Dock { case left, center, right }

    init(model: AppModel) {
        self.model = model
        let initialFrame = NSRect(origin: .zero, size: VelaLayout.barSize)
        panel = FloatingPanel(contentRect: initialFrame)
        hostingView = PassthroughHostingView(rootView: FloatingRootView(model: model))
        super.init()
        hostingView.hitRegionProvider = { [weak self] size, point in
            self?.hitRegion(size: size, point: point) ?? true
        }
        model.onLayoutChanged = { [weak self] in self?.updatePanelSize() }
        model.onReply = { [weak self] text, error in
            guard let self, self.model.isFloatingVisible else { return }
            var targets = self.model.overlays.annotations.marks.compactMap { mark -> CGRect? in
                if case .box(let rect) = mark.kind { return rect }
                return nil
            }
            if let region = self.model.selectedRegion { targets.append(region) }
            self.reply.show(text: text, error: error, parent: self.panel, targets: targets) { [weak self] in
                self?.model.openHistory()
            }
        }
        model.onDismissReply = { [weak self] in self?.reply.dismiss() }
        hostingView.sizingOptions = []
        panel.contentView = hostingView
        panel.onMouseEvent = { [weak self] event in
            self?.handleDragEvent(event) ?? false
        }
        panel.delegate = self
        panel.setFrame(initialFrame, display: false)
        resetPlacement()
        if model.isFloatingVisible { panel.orderFrontRegardless() }

        model.onVisibilityChanged = { [weak self] visible in
            self?.setVisible(visible)
        }
    }

    private func currentSize() -> CGSize {
        model.showsVoiceUI ? VelaLayout.voiceSize : VelaLayout.barSize
    }

    private func updatePanelSize() {
        guard let screen = panel.screen ?? NSScreen.main else { return }
        place(on: screen)
    }

    private func place(on screen: NSScreen) {
        let area = screen.visibleFrame
        let size = currentSize()
        let x: CGFloat
        switch dock {
        case .left: x = area.minX + 4
        case .center: x = area.midX - size.width / 2
        case .right: x = area.maxX - size.width - 4
        }
        panel.setFrame(CGRect(origin: CGPoint(x: x.rounded(), y: area.maxY - size.height), size: size), display: true)
        reply.dismissIfOffscreen()
    }

    private func hitRegion(size: CGSize, point: CGPoint) -> Bool {
        let voice = model.showsVoiceUI
        let close = VelaLayout.closeCenter(voice: voice)
        if hypot(point.x - close.x, point.y - close.y) <= 11 { return true }
        if voice {
            let center = VelaLayout.orbCenter
            return hypot(point.x - center.x, point.y - center.y) <= 30 || VelaLayout.pill.contains(point)
        }
        return VelaLayout.bar.contains(point)
    }

    private func canStartDrag(at point: CGPoint, in size: CGSize) -> Bool {
        guard hitRegion(size: size, point: point) else { return false }
        if model.showsVoiceUI {
            return point.y < VelaLayout.pill.minY || point.x < VelaLayout.pill.maxX - 27
        }
        // Both ends are buttons. Keep native selection inside a populated field.
        let bar = VelaLayout.bar
        return point.x >= bar.minX + 36 && point.x < bar.maxX - 34 &&
            (model.draftInput.isEmpty || abs(point.y - bar.midY) > 11)
    }

    private var dragStartScreen = CGPoint.zero
    private var dragStartOrigin = CGPoint.zero
    private var isDraggingWindow = false
    private var candidateForDrag = false

    private func handleDragEvent(_ event: NSEvent) -> Bool {
        switch event.type {
        case .keyDown:
            if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command,
               event.charactersIgnoringModifiers == "d", !event.isARepeat {
                if model.state == .listening { model.showTypingInput() }
                else if !Fusion.shared.enabled && !model.showsVoiceUI { model.toggleListening() }
                return true
            }
            return false
        case .leftMouseDown:
            guard event.window === panel, let content = panel.contentView else { return false }
            let local = content.convert(event.locationInWindow, from: nil)
            let topLeft = CGPoint(x: local.x, y: content.isFlipped ? local.y : content.bounds.height - local.y)
            candidateForDrag = canStartDrag(at: topLeft, in: content.bounds.size)
            isDraggingWindow = false
            if candidateForDrag {
                dragStartScreen = NSEvent.mouseLocation
                dragStartOrigin = panel.frame.origin
            }
            return false
        case .leftMouseDragged:
            guard candidateForDrag else { return false }
            let current = NSEvent.mouseLocation
            let dx = current.x - dragStartScreen.x
            let dy = current.y - dragStartScreen.y
            if !isDraggingWindow {
                guard hypot(dx, dy) >= 4 else { return false }
                isDraggingWindow = true
                reply.dismiss()
            }
            panel.setFrameOrigin(CGPoint(x: dragStartOrigin.x + dx, y: dragStartOrigin.y + dy))
            return true
        case .leftMouseUp:
            let wasDragging = isDraggingWindow
            candidateForDrag = false
            isDraggingWindow = false
            if wasDragging, let screen = panel.screen ?? NSScreen.main {
                let area = screen.visibleFrame
                let fraction = (panel.frame.midX - area.minX) / area.width
                dock = fraction < 0.33 ? .left : (fraction > 0.67 ? .right : .center)
                place(on: screen)
            }
            return wasDragging
        default:
            return false
        }
    }

    func setVisible(_ visible: Bool) {
        if visible {
            updatePanelSize()
            panel.orderFrontRegardless()
        } else {
            reply.dismiss()
            panel.orderOut(nil)
        }
        EventLog.shared.event("ui.visibilityChanged", ["visible": visible])
    }

    func resetPlacement() {
        dock = .center
        if let screen = NSScreen.main ?? NSScreen.screens.first { place(on: screen) }
    }

    func windowDidChangeScreen(_ notification: Notification) {
        if !isDraggingWindow { updatePanelSize() }
    }
}
