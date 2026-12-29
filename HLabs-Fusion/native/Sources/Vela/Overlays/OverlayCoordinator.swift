import Foundation
import AppKit
import SwiftUI
import Combine
import VelaCore

@MainActor
final class OverlayCoordinator {
    let cursor = CursorOverlayModel()
    let annotations = AnnotationOverlayModel()
    let regionSelector = RegionSelectionController()
    private var windows: [NonInteractiveOverlayPanel] = []
    private var observations = Set<AnyCancellable>()

    init() {
        // No full-screen windows or display links while the assistant is idle.
        Publishers.CombineLatest3(cursor.$position, annotations.$marks, annotations.$pinnedRegion)
            .map { point, marks, pin in point != nil || !marks.isEmpty || pin != nil }
            .removeDuplicates()
            .sink { [weak self] active in
                if active { self?.showWindows() } else { self?.hideWindows() }
            }
            .store(in: &observations)

        NotificationCenter.default.publisher(for: NSApplication.didChangeScreenParametersNotification)
            .receive(on: RunLoop.main)
            .sink { [weak self] _ in
                guard let self, !self.windows.isEmpty else { return }
                self.hideWindows()
                self.showWindows()
            }
            .store(in: &observations)
    }

    private func hideWindows() {
        for panel in windows { panel.orderOut(nil); panel.close() }
        windows.removeAll()
    }

    private func showWindows() {
        guard windows.isEmpty else { return }
        for screen in NSScreen.screens {
            let frame = DisplaySpace.panelFrame(for: screen)
            let origin = DisplaySpace.cgFrame(for: screen).origin
            let panel = NonInteractiveOverlayPanel(frame: frame, level: .floating)
            let host = NSHostingView(rootView: ZStack {
                AnnotationLayerView(model: annotations, screenCGOrigin: origin, screenSize: frame.size)
                CursorLayerView(model: cursor, screenCGOrigin: origin, screenSize: frame.size)
            })
            host.sizingOptions = []
            panel.contentView = host
            panel.setFrame(frame, display: false)
            windows.append(panel)
            panel.orderFrontRegardless()
        }
    }

    func hideCursor(after delay: Double = 0.8) {
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.cursor.hide()
        }
    }

    /// Builds a visual highlight for a planned / executing action using the
    /// same capture geometry the model saw.
    func marks(for action: PlanAction, geometry: CaptureGeometry, risk: RiskLevel, titlePrefix: String? = nil) -> [AnnotationMark] {
        guard let type = action.actionType else { return [] }
        let tint: AnnotationTint = risk == .dangerous ? .rose : (risk == .guarded ? .amber : .cyan)
        let title = titlePrefix ?? "\(type.title) · \(action.description)"
        switch type {
        case .click, .doubleClick, .rightClick, .move:
            guard let nx = action.params.double("nx"), let ny = action.params.double("ny"),
                  let point = CoordinateMapper.globalPoint(nx: nx, ny: ny, capture: geometry) else { return [] }
            let boxWidth: CGFloat = 86
            let boxHeight: CGFloat = 46
            let rect = CGRect(x: point.x - boxWidth / 2, y: point.y - boxHeight / 2, width: boxWidth, height: boxHeight)
            return [
                AnnotationMark(kind: .box(rect: rect), text: title, tint: tint, duration: 4.6),
                AnnotationMark(kind: .arrow(from: CGPoint(x: rect.maxX + 36, y: rect.maxY + 42), to: CGPoint(x: rect.maxX - 8, y: rect.maxY - 8)), text: nil, tint: tint, duration: 4.6)
            ]
        case .drag:
            guard let nx = action.params.double("nx"), let ny = action.params.double("ny"),
                  let start = CoordinateMapper.globalPoint(nx: nx, ny: ny, capture: geometry),
                  let nx2 = action.params.double("nx2"), let ny2 = action.params.double("ny2"),
                  let end = CoordinateMapper.globalPoint(nx: nx2, ny: ny2, capture: geometry) else { return [] }
            let rect = CGRect(x: min(start.x, end.x) - 16, y: min(start.y, end.y) - 16,
                              width: abs(end.x - start.x) + 32, height: abs(end.y - start.y) + 32)
            return [
                AnnotationMark(kind: .box(rect: rect), text: title, tint: tint, duration: 4.6),
                AnnotationMark(kind: .arrow(from: start, to: end), text: nil, tint: tint, duration: 4.6)
            ]
        case .focusWindow:
            return [AnnotationMark(kind: .label(origin: CGPoint(x: geometry.originX + 40, y: geometry.originY + 70), text: title), tint: tint, duration: 3.8)]
        default:
            return []
        }
    }

    func highlight(action: PlanAction, geometry: CaptureGeometry, risk: RiskLevel) {
        annotations.show(marks(for: action, geometry: geometry, risk: risk))
    }

    func clearAnnotations() {
        annotations.clear()
    }
}

@MainActor
final class RegionSelectionController {
    private(set) var isSelecting = false
    private var panels: [KeyableOverlayPanel] = []
    private var completion: ((CGRect?) -> Void)?
    private var previousApp: NSRunningApplication?
    private var escapeMonitor: Any?

    func begin(previousApp: NSRunningApplication?, onComplete: @escaping (CGRect?) -> Void) {
        if isSelecting { cancel() }
        self.previousApp = previousApp
        self.completion = onComplete
        isSelecting = true
        NSApp.activate(ignoringOtherApps: true)
        let level = NSWindow.Level(rawValue: NSWindow.Level.screenSaver.rawValue + 2)
        for (index, screen) in NSScreen.screens.enumerated() {
            let frame = DisplaySpace.panelFrame(for: screen)
            let cgFrame = DisplaySpace.cgFrame(for: screen)
            let panel = KeyableOverlayPanel(frame: frame, level: level, interactive: true)
            panel.hasShadow = false
            panel.ignoresMouseEvents = false
            panel.acceptsMouseMovedEvents = true
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
            let view = RegionSelectionNSView(frame: CGRect(origin: .zero, size: frame.size))
            view.autoresizingMask = [.width, .height]
            view.onComplete = { [weak self] localTopLeftRect in
                guard let self else { return }
                let global: CGRect? = localTopLeftRect.map {
                    CGRect(x: cgFrame.minX + $0.minX, y: cgFrame.minY + $0.minY, width: $0.width, height: $0.height)
                }
                self.finish(with: global)
            }
            panel.contentView = view
            panel.orderFrontRegardless()
            if index == 0 {
                panel.makeKeyAndOrderFront(nil)
                panel.makeFirstResponder(view)
            }
            panels.append(panel)
        }
        escapeMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            if event.keyCode == 53 {
                self?.cancel()
                return nil
            }
            return event
        }
        EventLog.shared.event("region.selecting")
    }

    func cancel() {
        finish(with: nil)
    }

    private func finish(with rect: CGRect?) {
        guard isSelecting else { return }
        isSelecting = false
        if let escapeMonitor {
            NSEvent.removeMonitor(escapeMonitor)
            self.escapeMonitor = nil
        }
        for panel in panels {
            panel.orderOut(nil)
            panel.close()
        }
        panels.removeAll()
        let callback = completion
        completion = nil
        let app = previousApp
        previousApp = nil
        if let app, !app.isTerminated {
            app.activate(options: [.activateAllWindows])
        }
        EventLog.shared.event("region.selected", ["ok": rect != nil])
        DispatchQueue.main.async {
            callback?(rect)
        }
    }
}
