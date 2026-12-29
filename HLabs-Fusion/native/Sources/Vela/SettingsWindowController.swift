import AppKit
import SwiftUI
import VelaCore

@MainActor
final class SettingsWindowController: NSObject, NSWindowDelegate {
    private let model: AppModel
    private var window: NSWindow?

    init(model: AppModel) {
        self.model = model
        super.init()
        model.onOpenSettings = { [weak self] in self?.show() }
        model.onCloseSettings = { [weak self] in self?.close() }
    }

    func show() {
        if window == nil {
            let hosting = NSHostingView(rootView: SettingsView(model: model))
            let panel = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 706, height: 524),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                backing: .buffered,
                defer: false
            )
            panel.title = "Jarvis"
            panel.contentView = hosting
            panel.isReleasedWhenClosed = false
            panel.titlebarAppearsTransparent = true
            panel.titleVisibility = .hidden
            panel.isMovableByWindowBackground = true
            panel.appearance = NSAppearance(named: .aqua)
            panel.backgroundColor = .white
            panel.delegate = self
            panel.minSize = NSSize(width: 660, height: 490)
            panel.center()
            window = panel
        }
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        EventLog.shared.event("settings.windowShown")
    }

    func close() {
        window?.orderOut(nil)
        EventLog.shared.event("settings.windowClosed")
    }
}
