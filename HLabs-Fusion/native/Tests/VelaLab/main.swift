import AppKit
import Foundation

/// A small, real AppKit window used as a deterministic desktop-automation test
/// target. It is NOT part of Vela.app. Every real control event is appended to
/// a JSONL log so end-to-end tests can assert clicks, typing, keys and scrolling.

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

final class LabWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

final class LabController: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    let logURL: URL
    var window: LabWindow!
    var statusLabel: NSTextField!
    var emailField: NSTextField!
    var notesField: NSTextField!
    var scrollView: NSScrollView!
    var counter = 0
    var lastAction = "none"
    var lastScrollY: CGFloat = 0
    var lastScrollLog = Date.distantPast
    var keyMonitor: Any?

    override init() {
        let env = ProcessInfo.processInfo.environment["VELA_LAB_LOG"] ?? "/tmp/vela_lab_events.jsonl"
        logURL = URL(fileURLWithPath: env)
        super.init()
        try? FileManager.default.removeItem(at: logURL)
    }

    func log(_ type: String, _ extra: [String: Any] = [:]) {
        var payload = extra
        payload["type"] = type
        payload["ts"] = ISO8601DateFormatter().string(from: Date())
        payload["counter"] = counter
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
        var line = data
        line.append(0x0A)
        do {
            try FileManager.default.createDirectory(at: logURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: logURL.path) {
                let handle = try FileHandle(forWritingTo: logURL)
                try handle.seekToEnd()
                try handle.write(contentsOf: line)
                try handle.close()
            } else {
                try line.write(to: logURL, options: .atomic)
            }
        } catch {
            FileHandle.standardError.write(Data("VelaLab log error: \(error.localizedDescription)\n".utf8))
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let screen = NSScreen.main ?? NSScreen.screens[0]
        let full = screen.frame
        let size = NSSize(width: 900, height: 650)
        // Top-left in CoreGraphics coordinates (150 pt from the top, 60 pt from left).
        let topLeft = CGPoint(x: 60, y: 150)
        let frame = NSRect(x: topLeft.x, y: full.height - topLeft.y - size.height, width: size.width, height: size.height)
        window = LabWindow(contentRect: frame, styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "VelaLab · Desktop Automation Sandbox"
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .aqua)

        let root = FlippedView(frame: NSRect(x: 0, y: 0, width: 900, height: 622))
        root.wantsLayer = true
        root.layer?.backgroundColor = NSColor(calibratedWhite: 0.975, alpha: 1).cgColor
        window.contentView = root

        let title = NSTextField(labelWithString: "VelaLab — Desktop Automation Sandbox")
        title.frame = NSRect(x: 32, y: 22, width: 830, height: 30)
        title.font = .systemFont(ofSize: 23, weight: .bold)
        title.textColor = NSColor(calibratedRed: 0.06, green: 0.10, blue: 0.17, alpha: 1)
        root.addSubview(title)

        let subtitle = NSTextField(labelWithString: "Real AppKit window used only for Vela end-to-end tests. Controls append events to a local JSONL log.")
        subtitle.frame = NSRect(x: 32, y: 56, width: 830, height: 20)
        subtitle.font = .systemFont(ofSize: 12.5, weight: .medium)
        subtitle.textColor = .secondaryLabelColor
        root.addSubview(subtitle)

        statusLabel = NSTextField(labelWithString: "")
        statusLabel.frame = NSRect(x: 32, y: 84, width: 830, height: 24)
        statusLabel.font = .systemFont(ofSize: 14, weight: .semibold)
        statusLabel.textColor = .labelColor
        root.addSubview(statusLabel)

        let emailLabel = NSTextField(labelWithString: "Email")
        emailLabel.frame = NSRect(x: 32, y: 112, width: 120, height: 18)
        emailLabel.font = .systemFont(ofSize: 11.5, weight: .semibold)
        emailLabel.textColor = .secondaryLabelColor
        root.addSubview(emailLabel)
        emailField = NSTextField(frame: NSRect(x: 32, y: 132, width: 330, height: 30))
        emailField.placeholderString = "name@example.com"
        emailField.identifier = NSUserInterfaceItemIdentifier("emailField")
        emailField.font = .systemFont(ofSize: 14)
        emailField.delegate = self
        root.addSubview(emailField)

        let notesLabel = NSTextField(labelWithString: "Notes")
        notesLabel.frame = NSRect(x: 412, y: 112, width: 120, height: 18)
        notesLabel.font = .systemFont(ofSize: 11.5, weight: .semibold)
        notesLabel.textColor = .secondaryLabelColor
        root.addSubview(notesLabel)
        notesField = NSTextField(frame: NSRect(x: 412, y: 132, width: 456, height: 30))
        notesField.placeholderString = "Focus this field to test typing"
        notesField.identifier = NSUserInterfaceItemIdentifier("notesField")
        notesField.font = .systemFont(ofSize: 14)
        notesField.delegate = self
        root.addSubview(notesField)

        let loginButton = NSButton(title: "Login", target: self, action: #selector(loginPressed))
        loginButton.frame = NSRect(x: 32, y: 184, width: 122, height: 42)
        loginButton.bezelStyle = .rounded
        loginButton.controlSize = .large
        loginButton.font = .systemFont(ofSize: 15, weight: .semibold)
        loginButton.bezelColor = NSColor(calibratedRed: 0.16, green: 0.43, blue: 0.98, alpha: 1)
        loginButton.contentTintColor = .white
        loginButton.identifier = NSUserInterfaceItemIdentifier("loginButton")
        root.addSubview(loginButton)

        let secondaryButton = NSButton(title: "Secondary", target: self, action: #selector(secondaryPressed))
        secondaryButton.frame = NSRect(x: 166, y: 184, width: 136, height: 42)
        secondaryButton.bezelStyle = .rounded
        secondaryButton.controlSize = .large
        secondaryButton.identifier = NSUserInterfaceItemIdentifier("secondaryButton")
        root.addSubview(secondaryButton)

        let counterButton = NSButton(title: "Increment Counter", target: self, action: #selector(counterPressed))
        counterButton.frame = NSRect(x: 314, y: 184, width: 172, height: 42)
        counterButton.bezelStyle = .rounded
        counterButton.controlSize = .large
        counterButton.identifier = NSUserInterfaceItemIdentifier("counterButton")
        root.addSubview(counterButton)

        let resetButton = NSButton(title: "Reset Lab", target: self, action: #selector(resetPressed))
        resetButton.frame = NSRect(x: 748, y: 184, width: 122, height: 42)
        resetButton.bezelStyle = .rounded
        resetButton.controlSize = .large
        resetButton.identifier = NSUserInterfaceItemIdentifier("resetButton")
        root.addSubview(resetButton)

        let scrollCaption = NSTextField(labelWithString: "Scrollable workspace")
        scrollCaption.frame = NSRect(x: 32, y: 244, width: 300, height: 18)
        scrollCaption.font = .systemFont(ofSize: 11.5, weight: .semibold)
        scrollCaption.textColor = .secondaryLabelColor
        root.addSubview(scrollCaption)

        scrollView = NSScrollView(frame: NSRect(x: 32, y: 268, width: 838, height: 320))
        scrollView.hasVerticalScroller = true
        scrollView.autohidesScrollers = false
        scrollView.borderType = .bezelBorder
        scrollView.drawsBackground = true
        scrollView.backgroundColor = .textBackgroundColor
        let document = FlippedView(frame: NSRect(x: 0, y: 0, width: 818, height: 34 * 46 + 20))
        document.wantsLayer = true
        document.layer?.backgroundColor = NSColor.textBackgroundColor.cgColor
        for index in 1...34 {
            let row = NSTextField(labelWithString: String(format: "Row %02d  ·  Vela automation test content at scroll offset %d", index, (index - 1) * 46))
            row.frame = NSRect(x: 16, y: CGFloat(index - 1) * 46 + 10, width: 780, height: 24)
            row.font = .systemFont(ofSize: 13.5, weight: .medium)
            row.textColor = .labelColor
            row.identifier = NSUserInterfaceItemIdentifier("labRow\(index)")
            document.addSubview(row)
            let separator = NSBox(frame: NSRect(x: 12, y: CGFloat(index - 1) * 46 + 44, width: 794, height: 1))
            separator.boxType = .separator
            document.addSubview(separator)
        }
        scrollView.documentView = document
        root.addSubview(scrollView)
        scrollView.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(clipBoundsChanged(_:)), name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
        scrollView.contentView.scroll(to: NSPoint(x: 0, y: 0))
        scrollView.reflectScrolledClipView(scrollView.contentView)

        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown]) { [weak self] event in
            guard let self else { return event }
            var modifiers: [String] = []
            if event.modifierFlags.contains(.command) { modifiers.append("cmd") }
            if event.modifierFlags.contains(.shift) { modifiers.append("shift") }
            if event.modifierFlags.contains(.option) { modifiers.append("alt") }
            if event.modifierFlags.contains(.control) { modifiers.append("ctrl") }
            self.log("keyDown", ["keyCode": Int(event.keyCode), "characters": event.charactersIgnoringModifiers ?? "", "modifiers": modifiers])
            return event
        }

        refreshStatus()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
            guard let self else { return }
            self.window.makeKeyAndOrderFront(nil)
            self.window.makeFirstResponder(self.emailField)
            self.log("started", [
                "window": ["x": self.window.frame.minX, "y": self.window.frame.minY, "w": self.window.frame.width, "h": self.window.frame.height],
                "screen": ["w": screen.frame.width, "h": screen.frame.height],
                "app": "VelaLab"
            ])
        }
    }

    func refreshStatus() {
        statusLabel.stringValue = "Counter: \(counter)    ·    Last action: \(lastAction)"
    }

    @objc func loginPressed() {
        lastAction = "login clicked"
        log("loginClicked", ["source": "NSButton action"])
        refreshStatus()
    }

    @objc func secondaryPressed() {
        lastAction = "secondary clicked"
        log("secondaryClicked")
        refreshStatus()
    }

    @objc func counterPressed() {
        counter += 1
        lastAction = "counter incremented"
        log("counterClicked")
        refreshStatus()
    }

    @objc func resetPressed() {
        counter = 0
        lastAction = "reset"
        refreshStatus()
        log("resetClicked")
        log("started", ["window": ["x": window.frame.minX, "y": window.frame.minY, "w": window.frame.width, "h": window.frame.height]])
    }

    func controlTextDidBeginEditing(_ obj: Notification) {
        guard let field = obj.object as? NSTextField else { return }
        log("fieldBeginEditing", ["field": field.identifier?.rawValue ?? "unknown"])
    }

    func controlTextDidChange(_ obj: Notification) {
        guard let field = obj.object as? NSTextField else { return }
        log("textChanged", ["field": field.identifier?.rawValue ?? "unknown", "value": field.stringValue])
    }

    @objc func clipBoundsChanged(_ notification: Notification) {
        let y = scrollView.contentView.bounds.origin.y
        guard abs(y - lastScrollY) > 3 else { return }
        let now = Date()
        guard now.timeIntervalSince(lastScrollLog) > 0.08 else { return }
        lastScrollLog = now
        lastScrollY = y
        log("scroll", ["y": Double(y)])
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        if let keyMonitor { NSEvent.removeMonitor(keyMonitor) }
        log("terminated")
    }
}

@main
struct VelaLabMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = LabController()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}
