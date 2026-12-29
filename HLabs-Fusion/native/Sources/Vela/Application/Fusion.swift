import AppKit
import VelaCore

// Only the parent process owns the pipe. No HTTP endpoint accepts desktop actions.
@MainActor
final class Fusion {
    static let shared = Fusion()
    let enabled = ProcessInfo.processInfo.environment["HLABS_FUSION"] == "1"
    weak var model: AppModel?
    var job = ""
    private var pendingVoice: Task<Void, Never>?
    private func startVoice(_ model: AppModel) {
        model.showPanel()
        guard pendingVoice == nil, !model.continuousListening, !model.state.isBusy else { return }
        send("warm")
        pendingVoice = Task { [weak model] in
            let deadline = ContinuousClock.now.advanced(by: .seconds(22))
            defer {
                if !Task.isCancelled {
                    pendingVoice = nil
                    if model?.continuousListening != true { send("muted") }
                }
            }
            while ContinuousClock.now < deadline {
                guard !Task.isCancelled, let model, model.isFloatingVisible,
                      !model.continuousListening, !model.state.isBusy else { return }
                let ready = await model.checkVoiceReady()
                guard !Task.isCancelled, model.isFloatingVisible,
                      !model.continuousListening, !model.state.isBusy else { return }
                if ready {
                    model.startContinuousListening(fromJarvisIcon: true)
                    return
                }
                try? await Task.sleep(for: .milliseconds(250))
            }
            if !Task.isCancelled {
                model?.onReply?("Jarvis 语音未就绪，请检查本机模型与麦克风权限。", true)
            }
        }
    }
    func cancelVoiceRequest() {
        guard let pendingVoice else { return }
        pendingVoice.cancel()
        self.pendingVoice = nil
        send("muted")
    }
    var approvalID = ""
    var approvalReason = ""
    var selectionPath = ""
    var pendingCommand: (String, InputSource)?
    var analysisInFlight = false
    func finishAnalysis(success: Bool) {
        analysisInFlight = false
        let request = pendingCommand
        pendingCommand = nil
        if success, let (text,source) = request {
            _ = route(text, source:source)
        }
    }
    var regionSummary = ""
    var regionDate = Date.distantPast
    private var buffer = Data()
    private var lastMic: Bool?

    func start(_ model: AppModel) {
        guard enabled else { return }
        self.model = model
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let bytes = handle.availableData
            if bytes.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { self?.receive(bytes) }
        }
        send("ready")
    }

    func send(_ kind: String, _ text: String = "", path: String = "") {
        guard enabled, var data = try? JSONSerialization.data(withJSONObject:
            ["kind":kind,"text":String(text.prefix(4000)),"path":path]) else { return }
        data.append(10)
        try? FileHandle.standardOutput.write(contentsOf: data)
    }

    func mic(_ active: Bool) {
        guard enabled, lastMic != active else { return }
        lastMic = active
        send(active ? "listening" : "muted")
    }

    private func receive(_ bytes: Data) {
        if bytes.isEmpty { NSApp.terminate(nil); return }
        guard let model else { return }
        buffer.append(bytes)
        while let i = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<i])
            buffer.removeSubrange(...i)
            guard let packet = try? JSONSerialization.jsonObject(with: line) as? [String:String],
                  let kind = packet["kind"] else { continue }
            let text = packet["text"] ?? ""
            switch kind {
            case "quit": NSApp.terminate(nil)
            case "show": model.showPanel()
            case "voice": startVoice(model)
            case "settings": model.openSettings()
            case "select": model.beginRegionSelection()
            case "toggle": model.stopListening()
            case "stop": model.emergencyStop()
            case "approval":
                approvalID = packet["id"] ?? ""
                approvalReason = text
                if approvalID.isEmpty { model.onDismissReply?() }
                else { model.onReply?("等待确认 · " + String(text.prefix(120)), false) }
            case "progress", "done":
                job = kind == "done" ? "" : text
                model.activityText = text
                model.onReply?(text, false)
            default: break
            }
        }
    }

    func document() -> String {
        guard AXIsProcessTrusted(), let target = model?.axReader.targetApplication() else { return "" }
        let app = AXUIElementCreateApplication(target.processIdentifier)
        var window: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &window) == .success, let window,
              CFGetTypeID(window) == AXUIElementGetTypeID() else { return "" }
        var document: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window as! AXUIElement, kAXDocumentAttribute as CFString, &document) == .success,
              let path = document as? String else { return "" }
        if path.hasPrefix("/") { return path }
        guard let url = URL(string:path), url.isFileURL else { return "" }
        return url.path
    }

    func route(_ text: String, source: InputSource) -> Bool {
        guard enabled, let model else { return false }
        if ["任务中心","打开任务中心","打开 HLabs"].contains(text) { send("open"); model.enterRest(); return true }
        let code = text.range(of: #"(?i)^(/code\s|编程[：: ]|代码[：: ])|(修复|修好|改好|修改|检查|优化|重构|编辑|新建|创建|读取|整理|运行|执行|实现|开发|写一个|写个|写入|调试).{0,22}(项目|代码|文件|报错|错误|测试|脚本|函数|程序|目录|组件|接口|bug|页面|模块|仓库|单元测试|编译)|^(请|帮我)?(修好它|修复它|修一下这个)"#, options:.regularExpression) != nil
        guard code else { return false }
        if analysisInFlight && model.selectedRegion != nil {
            pendingCommand = (text,source)
            model.activityText = "正在等待圈选结果…"
            return true
        }
        let current = document()
        let doc = model.selectedRegion == nil || current == selectionPath ? current : ""
        let context = model.selectedRegion != nil && Date().timeIntervalSince(regionDate) < 120 ? regionSummary : ""
        if source == .text && context.isEmpty {
            send("code", text, path:doc)
            model.enterRest(activity: "已交给 HLabs")
            return true
        }
        model.cancelCurrentTurn()
        let turn = model.turnCounter
        model.state = .thinking
        model.activityText = "正在本机整理任务…"
        model.turnTask = Task { [weak self, weak model] in
            guard let self, let model else { return }
            do {
                let summary = try await model.backend.taskBrief(text: text + (context.isEmpty ? "" : "\n屏幕参考：" + context))
                guard model.isCurrent(turn) else { return }
                guard !summary.isEmpty, summary != "NONE", source != .voice || !summary.contains(text) else {
                    model.enterRest(activity:"请确认任务要求")
                    self.send("draft", "", path:doc)
                    model.onReply?("无法准确提炼任务，请在任务中心补充要求。", true)
                    return
                }
                self.send("brief",summary,path:doc)
                model.enterRest(activity: "任务摘要已就绪")
            } catch {
                if model.isCurrent(turn) {
                    model.enterRest(activity:"本地整理失败")
                    model.onReply?("本地模型暂不可用，没有发送语音或屏幕内容。", true)
                }
            }
        }
        return true
    }
}
