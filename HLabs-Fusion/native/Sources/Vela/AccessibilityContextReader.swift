import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import Combine
import VelaCore

/// Kept in-process only. A model response cannot manufacture a control handle.
struct PressTarget {
    let pid: pid_t
    let window: AXUIElement
    let element: AXUIElement
    let frame: CGRect
    let label: String
    let enabled: Bool
}

struct AccessibilityObservation {
    let context: ScreenContext
    let targetPID: pid_t?
    let focusedElement: AXUIElement?
    let axDigest: String
    let trusted: Bool
    var buttons: [PressTarget] = []
}

@MainActor
final class AccessibilityContextReader {
    private static let interactiveRoles: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton",
        "AXPopUpButton", "AXComboBox", "AXMenuItem", "AXTab", "AXSlider", "AXSwitch",
        "AXMenuButton", "AXDisclosureTriangle"
    ]
    private static let summaryRoles: Set<String> = ["AXStaticText", "AXHeading", "AXImage", "AXCell", "AXWindow", "AXSheet"]

    @Published private(set) var isTrusted: Bool = AXIsProcessTrusted()
    private var lastExternalApp: NSRunningApplication?
    private var observer: NSObjectProtocol?

    init() {
        if let app = NSWorkspace.shared.frontmostApplication, !isOwn(app) {
            lastExternalApp = app
        }
        observer = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            Task { @MainActor [weak self] in
                guard let self, !self.isOwn(app) else { return }
                self.lastExternalApp = app
            }
        }
    }

    deinit {
        if let observer { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    }

    func refreshPermission() {
        isTrusted = AXIsProcessTrusted()
    }

    @discardableResult
    func requestPermission() -> Bool {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        let trusted = AXIsProcessTrustedWithOptions(options)
        isTrusted = trusted
        return trusted
    }

    private func isOwn(_ app: NSRunningApplication) -> Bool {
        app.processIdentifier == getpid() || app.bundleIdentifier == Bundle.main.bundleIdentifier
    }

    /// Returns the real app the user was using. When Jarvis becomes key (for
    /// example to type in the chat box), the previous external app stays the
    /// target so a command never accidentally operates on Jarvis itself.
    func targetApplication() -> NSRunningApplication? {
        if let front = NSWorkspace.shared.frontmostApplication, !isOwn(front) {
            lastExternalApp = front
            return front
        }
        if let lastExternalApp, !lastExternalApp.isTerminated {
            return lastExternalApp
        }
        return nil
    }

    func observe(region: CGRect? = nil, maxNodes: Int = 170, timeout: TimeInterval = 0.45) -> AccessibilityObservation {
        refreshPermission()
        guard let app = targetApplication() else {
            return AccessibilityObservation(
                context: ScreenContext(appName: "", bundleId: "", windowTitle: "", axSummary: "没有可识别的前台应用", focusedRole: "", isSecureField: false),
                targetPID: nil, focusedElement: nil, axDigest: "none", trusted: isTrusted
            )
        }
        let appName = app.localizedName ?? ""
        let bundleID = app.bundleIdentifier ?? ""
        guard isTrusted else {
            return AccessibilityObservation(
                context: ScreenContext(
                    appName: appName, bundleId: bundleID, windowTitle: "",
                    axSummary: "（辅助功能权限未开启：无法读取窗口、按钮与文字结构）",
                    focusedRole: "", isSecureField: false
                ),
                targetPID: app.processIdentifier, focusedElement: nil, axDigest: "untrusted", trusted: false
            )
        }

        let appElement = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(appElement, 0.3)
        let focusedWindow = axElement(attribute(appElement, kAXFocusedWindowAttribute as String))
        let windowTitle = focusedWindow.flatMap { attribute($0, kAXTitleAttribute as String) as? String } ?? ""
        let focusedUI = axElement(attribute(appElement, kAXFocusedUIElementAttribute as String))
        let focusedRoleRaw = focusedUI.flatMap { attribute($0, kAXRoleAttribute as String) as? String } ?? ""
        let focusedSubrole = focusedUI.flatMap { attribute($0, kAXSubroleAttribute as String) as? String } ?? ""
        let isSecure = ScreenContext.isSecureRole(focusedRoleRaw, subrole: focusedSubrole)
        let focusedRole = focusedSubrole.isEmpty ? focusedRoleRaw : focusedSubrole

        var queue: [(element: AXUIElement, depth: Int)] = []
        if let focusedWindow {
            queue.append((focusedWindow, 0))
        } else if let windows = attribute(appElement, kAXWindowsAttribute as String) as? [AXUIElement] {
            queue.append(contentsOf: windows.prefix(3).map { ($0, 0) })
        } else {
            queue.append((appElement, 0))
        }

        var buttons: [PressTarget] = []
        var summaryLines: [String] = []
        var cursor = 0
        let deadline = Date().addingTimeInterval(timeout)
        let maximumCharacterCount = 7_500
        var characterCount = 0

        while cursor < queue.count, cursor < maxNodes, characterCount < maximumCharacterCount, Date() < deadline {
            let (element, depth) = queue[cursor]
            cursor += 1
            AXUIElementSetMessagingTimeout(element, 0.15)

            let role = (attribute(element, kAXRoleAttribute as String) as? String ?? "")
            // Keep traversing containers, but avoid querying their text, frame
            // and actions when they cannot contribute a line to the prompt.
            if depth < 12, queue.count < maxNodes, let children = attribute(element, kAXChildrenAttribute as String) as? [AXUIElement] {
                for child in children.prefix(min(80, maxNodes - queue.count)) {
                    queue.append((child, depth + 1))
                }
            }
            let interactive = Self.interactiveRoles.contains(role)
            guard interactive || Self.summaryRoles.contains(role) else { continue }
            let frame = rectFromAX(element)
            if let region, !frame.isEmpty, !region.insetBy(dx: -12, dy: -12).intersects(frame) { continue }
            var title = clean(attribute(element, kAXTitleAttribute as String) as? String)
            let desc = clean(attribute(element, kAXDescriptionAttribute as String) as? String)
            let placeholder = clean(attribute(element, kAXPlaceholderValueAttribute as String) as? String)
            // Secure fields can also be exposed as AXTextField with a secure subrole.
            let subrole = role == "AXTextField" ? attribute(element, kAXSubroleAttribute as String) as? String : nil
            let protected = ScreenContext.isSecureRole(role, subrole: subrole)
            let displayValue = protected ? "" : stringValue(attribute(element, kAXValueAttribute as String))
            let identifier = clean(attribute(element, kAXIdentifierAttribute as String) as? String)
            let enabled = (attribute(element, kAXEnabledAttribute as String) as? Bool) ?? true
            let focused = (attribute(element, kAXFocusedAttribute as String) as? Bool) ?? false

            if (role == "AXWindow" || role == "AXSheet"), title.isEmpty {
                title = windowTitle
            }

            guard interactive || !title.isEmpty || !displayValue.isEmpty || !desc.isEmpty ||
                  !placeholder.isEmpty || !identifier.isEmpty else { continue }
            let actions = role == "AXStaticText" ? [] : actionNames(element)
            if role == "AXButton", let focusedWindow, !frame.isEmpty, actions.contains(kAXPressAction as String),
               region?.contains(frame) != false {
                let label = title.isEmpty ? desc : title
                if !label.isEmpty {
                    buttons.append(PressTarget(pid: app.processIdentifier, window: focusedWindow,
                                               element: element, frame: frame, label: label, enabled: enabled))
                }
            }
            let pieces = [
                title.isEmpty ? nil : "“\(title)”",
                displayValue.isEmpty ? nil : "值“\(displayValue)”",
                desc.isEmpty ? nil : "说明“\(desc)”",
                placeholder.isEmpty ? nil : "占位“\(placeholder)”",
                identifier.isEmpty ? nil : "id=\(identifier)"
            ].compactMap { $0 }
            var line = role.replacingOccurrences(of: "AX", with: "")
            if !pieces.isEmpty { line += " " + pieces.joined(separator: " ") }
            if !frame.isEmpty {
                line += " @(\(Int(frame.minX)),\(Int(frame.minY)),\(Int(frame.width)),\(Int(frame.height)))"
            }
            if focused { line += " [焦点]" }
            if !enabled { line += " [禁用]" }
            if !actions.isEmpty {
                line += " ⟨" + actions.prefix(4).joined(separator: ",") + "⟩"
            }
            if characterCount + line.count <= maximumCharacterCount {
                summaryLines.append(line)
                characterCount += line.count + 1
            }
        }

        let summary = summaryLines.joined(separator: "\n")
        let digest = Self.digest(appName: appName, windowTitle: windowTitle, summary: summary, focusedRole: focusedRole)
        let context = ScreenContext(
            appName: appName,
            bundleId: bundleID,
            windowTitle: windowTitle,
            axSummary: summary,
            focusedRole: focusedRole,
            isSecureField: isSecure
        )
        return AccessibilityObservation(
            context: context,
            targetPID: app.processIdentifier,
            focusedElement: focusedUI,
            axDigest: digest,
            trusted: true, buttons: buttons
        )
    }

    /// Only press the approved element if its identity, label and hit target
    /// still agree. Never fall back to a second click after an AX error.
    func press(_ target: PressTarget) throws {
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.3)
        let title = clean(attribute(target.element, kAXTitleAttribute as String) as? String)
        let label = title.isEmpty ? clean(attribute(target.element, kAXDescriptionAttribute as String) as? String) : title
        var hit: AXUIElement?
        guard AXIsProcessTrusted(), target.enabled, label == target.label,
              let window = axElement(attribute(app, kAXFocusedWindowAttribute as String)),
              CFEqual(window, target.window),
              rectFromAX(target.element) == target.frame,
              (attribute(target.element, kAXEnabledAttribute as String) as? Bool) == true,
              (attribute(target.element, kAXRoleAttribute as String) as? String) == "AXButton",
              AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(target.frame.midX),
                                               Float(target.frame.midY), &hit) == .success,
              let hit, CFEqual(hit, target.element),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid else {
            throw VelaError.execution("按钮已变化、被遮挡或不可用，已停止点击。")
        }
        guard AXUIElementPerformAction(target.element, kAXPressAction as CFString) == .success else {
            throw VelaError.execution("没有收到按钮响应，已停止，未重复点击。")
        }
    }

    /// Avoid a full window traversal for every keyboard input chunk.
    func inputContext(of target: NSRunningApplication) -> ScreenContext {
        let app = AXUIElementCreateApplication(target.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.12)
        let field = axElement(attribute(app, kAXFocusedUIElementAttribute as String))
        let role = field.flatMap { attribute($0, kAXRoleAttribute as String) as? String } ?? ""
        let subrole = field.flatMap { attribute($0, kAXSubroleAttribute as String) as? String }
        return ScreenContext(
            appName: target.localizedName ?? "", bundleId: target.bundleIdentifier ?? "",
            focusedRole: subrole ?? role, isSecureField: ScreenContext.isSecureRole(role, subrole: subrole)
        )
    }

    /// Target a single AX element directly. Never synthesize Return or Tab from a reply.
    func insertReply(_ text: String, into observation: AccessibilityObservation) -> Bool {
        guard observation.trusted, !observation.context.isSecureField,
              let pid = observation.targetPID, let original = observation.focusedElement,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.2)
        guard let field = axElement(attribute(app, kAXFocusedUIElementAttribute as String)),
              CFEqual(field, original),
              let role = attribute(field, kAXRoleAttribute as String) as? String,
              ["AXTextField", "AXTextArea", "AXComboBox"].contains(role) else { return false }
        let subrole = attribute(field, kAXSubroleAttribute as String) as? String
        guard !ScreenContext.isSecureRole(role, subrole: subrole) else { return false }
        return AXUIElementSetAttributeValue(field, kAXSelectedTextAttribute as CFString, text as CFString) == .success
    }

    func raiseWindow(pid: pid_t, matching title: String) -> Bool {
        refreshPermission()
        guard isTrusted, !title.isEmpty else { return false }
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.4)
        guard let windows = attribute(appElement, kAXWindowsAttribute as String) as? [AXUIElement] else { return false }
        let wanted = title.lowercased()
        let match = windows.first(where: { element in
            let candidate = ((attribute(element, kAXTitleAttribute as String) as? String) ?? "").lowercased()
            return candidate == wanted || (!candidate.isEmpty && (candidate.contains(wanted) || wanted.contains(candidate)))
        })
        guard let match else { return false }
        if let minimized = attribute(match, kAXMinimizedAttribute as String) as? Bool, minimized {
            AXUIElementSetAttributeValue(match, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
        let raised = AXUIElementPerformAction(match, kAXRaiseAction as CFString) == .success
        let focused = AXUIElementSetAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, match) == .success
        return raised || focused
    }

    // MARK: AX helpers

    private func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        return result == .success ? value : nil
    }

    private func axElement(_ raw: CFTypeRef?) -> AXUIElement? {
        guard let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return unsafeBitCast(raw, to: AXUIElement.self)
    }

    private func actionNames(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
        return list
    }

    private func clean(_ raw: String?, limit: Int = 100) -> String {
        guard let raw else { return "" }
        let flattened = raw.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\t", with: " ")
            .split(whereSeparator: { $0 == " " }).joined(separator: " ")
        return flattened.count > limit ? String(flattened.prefix(limit)) + "…" : flattened
    }

    private func stringValue(_ raw: CFTypeRef?) -> String {
        guard let raw else { return "" }
        if let string = raw as? String { return clean(string, limit: 140) }
        if let number = raw as? NSNumber { return number.stringValue }
        return ""
    }

    private func rectFromAX(_ element: AXUIElement) -> CGRect {
        var point = CGPoint.zero
        var size = CGSize.zero
        if let posValue = attribute(element, kAXPositionAttribute as String),
           CFGetTypeID(posValue) == AXValueGetTypeID() {
            AXValueGetValue(posValue as! AXValue, .cgPoint, &point)
        }
        if let sizeValue = attribute(element, kAXSizeAttribute as String),
           CFGetTypeID(sizeValue) == AXValueGetTypeID() {
            AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
        }
        guard point.x.isFinite, point.y.isFinite, size.width.isFinite, size.height.isFinite,
              abs(point.x) < 1_000_000, abs(point.y) < 1_000_000,
              size.width >= 0, size.height >= 0, size.width < 20_000, size.height < 20_000 else {
            return .zero
        }
        return CGRect(origin: point, size: size)
    }

    private static func digest(appName: String, windowTitle: String, summary: String, focusedRole: String) -> String {
        var hash: UInt64 = 1469598103934665603
        for byte in "\(appName)\u{1F}\(windowTitle)\u{1F}\(focusedRole)\u{1F}\(summary)".utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 1099511628211
        }
        return String(hash, radix: 16)
    }
}
