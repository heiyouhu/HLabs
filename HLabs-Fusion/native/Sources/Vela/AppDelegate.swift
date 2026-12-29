import Foundation
import AppKit
import Carbon
import Combine
import VelaCore

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var model: AppModel!
    private var floatingController: FloatingWindowController!
    private var settingsController: SettingsWindowController!
    private var statusItem: NSStatusItem!
    private var pendingURLs: [URL] = []
    private var lastHandledURL: (url: String, date: Date)?
    private var activationObserver: NSObjectProtocol?
    private var terminationSignals: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        model = AppModel()
        floatingController = FloatingWindowController(model: model)
        settingsController = SettingsWindowController(model: model)
        model.onShowMenu = { [weak self] in self?.showContextMenu() }
        installEditingMenu()
        setupStatusItem()
        HotKeyCenter.shared.install(allowPushToTalk: !Fusion.shared.enabled)
        if Fusion.shared.enabled && NSRunningApplication.runningApplications(withBundleIdentifier: "local.henrylin.vela").contains(where: { !$0.isTerminated }) {
            model.onReply?("检测到旧的独立语音助手正在运行，可能占用快捷键。退出它后重新打开 HLabs 即可。", true)
        }
        if !Fusion.shared.enabled { installURLEventHandler() }
        installTerminationSignalHandlers()

        activationObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.model.refreshPermissions() }
        }

        Fusion.shared.start(model)
        model.start()
        let urls = pendingURLs
        pendingURLs.removeAll()
        for url in urls { handle(url: url) }
        EventLog.shared.event("app.launched")
    }

    private func installTerminationSignalHandlers() {
        for number in [SIGTERM, SIGINT] {
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { [weak self] in
                Task { @MainActor in
                    self?.model?.shutdown()
                    NSApp.terminate(nil)
                }
            }
            source.resume()
            terminationSignals.append(source)
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        model?.shutdown()
        return .terminateNow
    }

    func applicationWillTerminate(_ notification: Notification) {
        model?.shutdown()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        model?.showPanel()
        return true
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard model != nil else {
            pendingURLs.append(contentsOf: urls)
            return
        }
        for url in urls { handle(url: url) }
    }

    // MARK: URL scheme (vela://…)

    private func installURLEventHandler() {
        NSAppleEventManager.shared().setEventHandler(
            self,
            andSelector: #selector(handleGetURLEvent(_:withReplyEvent:)),
            forEventClass: AEEventClass(kInternetEventClass),
            andEventID: AEEventID(kAEGetURL)
        )
    }

    @objc private func handleGetURLEvent(_ event: NSAppleEventDescriptor, withReplyEvent replyEvent: NSAppleEventDescriptor) {
        guard let string = event.paramDescriptor(forKeyword: AEKeyword(keyDirectObject))?.stringValue,
              let url = URL(string: string) else { return }
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.model == nil {
                self.pendingURLs.append(url)
            } else {
                self.handle(url: url)
            }
        }
    }

    private func handle(url: URL) {
        let now = Date()
        if let last = lastHandledURL, last.url == url.absoluteString, now.timeIntervalSince(last.date) < 0.35 { return }
        lastHandledURL = (url.absoluteString, now)
        model.handleDeepLink(url)
    }

    // MARK: Menu bar

    // Accessory apps do not automatically get the Edit menu. Let the field
    // editor handle shortcuts, including selection and IME composition.
    private func installEditingMenu() {
        let bar = NSMenu()
        bar.addItem(withTitle: "Jarvis", action: nil, keyEquivalent: "").submenu = NSMenu(title: "Jarvis")
        let edit = NSMenu(title: "编辑")
        bar.addItem(withTitle: "编辑", action: nil, keyEquivalent: "").submenu = edit
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        NSApp.mainMenu = bar
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            let shape = FluidOrbView.cloud.cgPath
            let pointer = FluidOrbView.pointer.cgPath
            let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
                guard let context = NSGraphicsContext.current?.cgContext else { return false }
                context.translateBy(x: 0.75, y: 0.9)
                context.scaleBy(x: 0.15, y: 0.15)
                context.addPath(shape)
                context.addPath(pointer)
                context.fillPath(using: .evenOdd)
                return true
            }
            image.isTemplate = true
            button.image = image
            button.toolTip = "Jarvis"
        }
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        guard model != nil else { return }
        if Fusion.shared.enabled {
            add(menu, "HLabs · 任务中心", "rectangle.stack", action: #selector(menuHub))
            add(menu, "打开主窗口", "macwindow", action: #selector(menuMain))
            if !Fusion.shared.approvalID.isEmpty {
                let item = NSMenuItem(title: "查看待审批操作…", action:#selector(menuApproval), keyEquivalent:"")
                item.target = self
                item.representedObject = Fusion.shared.approvalID
                menu.addItem(item)
            }
            if !Fusion.shared.job.isEmpty { add(menu, "停止编程任务", "stop.circle", action: #selector(menuJobStop)) }
            menu.addItem(.separator())
        }
        if model.showsVoiceUI {
            add(menu, "停止当前任务", "stop.circle", ".", [.option, .command], action: #selector(menuStop))
            menu.addItem(.separator())
        }
        // The input bar already has a text field and a microphone.
        if menu === statusItem.menu || model.showsVoiceUI {
            add(menu, "输入文字", "keyboard", action: #selector(menuType))
            let listening = model.continuousListening || model.state == .listening
            if listening || !Fusion.shared.enabled {
                add(menu, listening ? "停止聆听" : "开始聆听", listening ? "mic.slash" : "mic", action: #selector(menuToggleListening))
            }
        }
        add(menu, "解读屏幕", "macwindow", "s", [.control, .option], action: #selector(menuReadScreen))
        if model.selectedRegion != nil {
            add(menu, "清除选区", "xmark.rectangle", action: #selector(menuClearRegion))
        }
        add(menu, "圈选区域", "viewfinder", "r", [.control, .option], action: #selector(menuRegion))
        menu.addItem(.separator())
        add(menu, "最近对话…", "clock.arrow.circlepath", "l", [.control, .option], action: #selector(menuHistory))
        add(menu, "设置与权限…", "gearshape", ",", [.command], action: #selector(menuOpenSettings))
        menu.addItem(.separator())
        add(menu, "移回顶部中央", "rectangle.topthird.inset.filled", action: #selector(menuReset))
        add(menu, model.isFloatingVisible ? "隐藏悬浮窗" : "显示悬浮窗", model.isFloatingVisible ? "eye.slash" : "eye", "v", [.control, .option], action: #selector(menuToggleFloating))
        add(menu, "退出 HLabs", "power", "q", [.command], action: #selector(menuQuit))
    }

    private func add(_ menu: NSMenu, _ title: String, _ symbol: String, _ key: String = "",
                     _ modifiers: NSEvent.ModifierFlags = [], action: Selector) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        item.target = self
        item.isEnabled = true
        menu.addItem(item)
    }

    @objc private func menuStop() { model.emergencyStop() }
    @objc private func menuType() { model.showTypingInput() }
    @objc private func menuReset() { floatingController.resetPlacement(); model.showPanel() }
    @objc private func menuToggleFloating() { model.toggleFloatingVisibility() }
    @objc private func menuToggleListening() { model.showPanel(); model.toggleListening() }
    @objc private func menuReadScreen() { model.showPanel(); model.runScreenAnalysis() }
    @objc private func menuClearRegion() { model.clearSelectedRegion() }
    @objc private func menuRegion() { model.showPanel(); model.beginRegionSelection() }
    @objc private func menuHistory() { model.openHistory() }
    @objc private func menuOpenSettings() { model.openSettings() }
    @objc private func menuApproval(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String, id == Fusion.shared.approvalID else { return }
        let prompt = NSAlert()
        prompt.messageText = "确认本次 Code 操作"
        prompt.informativeText = Fusion.shared.approvalReason
        prompt.addButton(withTitle: "拒绝")
        prompt.addButton(withTitle: "允许一次")
        let allow = prompt.runModal() == .alertSecondButtonReturn
        if Fusion.shared.approvalID == id { Fusion.shared.send(allow ? "allow" : "deny", id) }
    }
    @objc private func menuHub() { Fusion.shared.send("open") }
    @objc private func menuMain() { Fusion.shared.send("main") }
    @objc private func menuJobStop() { Fusion.shared.send("cancel") }
    @objc private func menuQuit() {
        if Fusion.shared.enabled { Fusion.shared.send("quit") } else { NSApp.terminate(nil) }
    }

    func showContextMenu() {
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        menu.popUp(positioning: nil, at: NSEvent.mouseLocation, in: nil)
    }
}
