import AppKit
import VelaCore

struct ApplicationChoice: Error {
    let names: [String]
    private let expires = Date().addingTimeInterval(15)

    func selection(_ answer: String) -> String? {
        guard Date() < expires else { return nil }
        let key = answer.trimmingCharacters(in: CharacterSet(charactersIn: "。.!！"))
            .lowercased().filter { !$0.isWhitespace }
        let matches = names.filter { $0.lowercased().filter { !$0.isWhitespace } == key }
        return matches.count == 1 ? matches[0] : nil
    }
}

extension ActionExecutor {
    // MARK: Applications

    private static let aliasBundleIDs: [String: String] = [
        "safari": "com.apple.Safari", "safari浏览器": "com.apple.Safari", "浏览器": "com.apple.Safari",
        "calculator": "com.apple.calculator", "计算器": "com.apple.calculator",
        "notes": "com.apple.Notes", "备忘录": "com.apple.Notes",
        "finder": "com.apple.finder", "访达": "com.apple.finder",
        "terminal": "com.apple.Terminal", "终端": "com.apple.Terminal",
        "system settings": "com.apple.systempreferences", "system preferences": "com.apple.systempreferences",
        "系统设置": "com.apple.systempreferences", "设置": "com.apple.systempreferences",
        "mail": "com.apple.mail", "邮件": "com.apple.mail",
        "calendar": "com.apple.iCal", "日历": "com.apple.iCal",
        "reminders": "com.apple.reminders", "提醒事项": "com.apple.reminders",
        "music": "com.apple.Music", "音乐": "com.apple.Music",
        "photos": "com.apple.Photos", "照片": "com.apple.Photos",
        "maps": "com.apple.Maps", "地图": "com.apple.Maps",
        "messages": "com.apple.MobileSMS", "信息": "com.apple.MobileSMS",
        "textedit": "com.apple.TextEdit", "文本编辑": "com.apple.TextEdit",
        "preview": "com.apple.Preview", "预览": "com.apple.Preview",
        "clock": "com.apple.clock", "时钟": "com.apple.clock",
        "photo booth": "com.apple.PhotoBooth", "拍照": "com.apple.PhotoBooth",
        "activity monitor": "com.apple.ActivityMonitor", "活动监视器": "com.apple.ActivityMonitor",
        "disk utility": "com.apple.DiskUtility", "磁盘工具": "com.apple.DiskUtility",
        "app store": "com.apple.AppStore",
        "facetime": "com.apple.FaceTime",
        "wechat": "com.tencent.xinWeChat", "微信": "com.tencent.xinWeChat",
        "google chrome": "com.google.Chrome", "chrome": "com.google.Chrome",
        "microsoft edge": "com.microsoft.edgemac", "edge": "com.microsoft.edgemac",
        "teams": "com.microsoft.teams2", "microsoft teams": "com.microsoft.teams2",
        "chatgpt": "com.openai.chat", "kimi": "com.moonshot.kimi",
        "qq音乐": "com.tencent.QQMusicMac", "qqmusic": "com.tencent.QQMusicMac", "qq music": "com.tencent.QQMusicMac",
        "spotify": "com.spotify.client"
    ]

    private static let speechAliases: [String: String] = [
        "克劳克": "clock", "team": "teams",
        "teams app": "teams", "微 信": "微信",
        "谷歌浏览器": "chrome", "谷歌 浏览器": "chrome", "chrome 浏览器": "chrome",
        "chrome浏览器": "chrome", "safari 浏览器": "safari", "苹果浏览器": "safari",
        "edge浏览器": "edge", "edge 浏览器": "edge", "访 达": "访达"
    ]

    private static func lookupName(_ name: String) -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let base = trimmed.hasSuffix(".app") ? String(trimmed.dropLast(4)) : trimmed
        return speechAliases[base] ?? base
    }

    func resolveApplication(named rawName: String) -> NSRunningApplication? {
        let name = Self.lookupName(rawName)
        if let id = Self.aliasBundleIDs[name],
           let app = NSRunningApplication.runningApplications(withBundleIdentifier: id).first {
            return app
        }
        let key = name.filter { !$0.isWhitespace }
        guard !key.isEmpty else { return nil }
        let apps = NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }
        // A renamed .app can have an unrelated CFBundleDisplayName. Match its file first.
        let files = apps.filter { app in
            app.bundleURL?.deletingPathExtension().lastPathComponent.lowercased().filter { !$0.isWhitespace } == key
        }
        if !files.isEmpty { return files.count == 1 ? files[0] : nil }
        let matches = apps.filter { $0.localizedName?.lowercased().filter { !$0.isWhitespace } == key }
        return matches.count == 1 ? matches[0] : nil
    }

    func resolveOrLaunchApplication(named rawName: String) async throws -> NSRunningApplication {
        let name = Self.lookupName(rawName)
        let key = name.filter { !$0.isWhitespace }
        guard !key.isEmpty else { throw VelaError.execution("请说出应用名。") }
        if let running = resolveApplication(named: name) { return running }
        if let id = Self.aliasBundleIDs[name], let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) {
            return try await launch(url: url)
        }

        let directories = [
            "/Applications", "/System/Applications", "/System/Applications/Utilities",
            "/Applications/Utilities", "/System/Library/CoreServices",
            ("~/Applications" as NSString).expandingTildeInPath
        ]
        var named: [URL] = []
        var partial: [URL] = []
        for directory in directories {
            guard let entries = try? FileManager.default.contentsOfDirectory(
                at: URL(fileURLWithPath: directory), includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
            ) else { continue }
            for entry in entries where entry.pathExtension.lowercased() == "app" {
                let file = entry.deletingPathExtension().lastPathComponent.lowercased()
                if file.filter({ !$0.isWhitespace }) == key { return try await launch(url: entry) }
                let display = FileManager.default.displayName(atPath: entry.path)
                if Self.lookupName(display).filter({ !$0.isWhitespace }) == key {
                    named.append(entry)
                } else if key.count >= 2 && file.hasPrefix(name + " ") && directory != "/System/Library/CoreServices" {
                    partial.append(entry)
                }
            }
        }
        let matches = named.isEmpty ? partial : named
        if matches.count == 1 { return try await launch(url: matches[0]) }
        if matches.count > 1 {
            let names = matches.map { $0.deletingPathExtension().lastPathComponent }.sorted()
            if names.count == 2, names[0] != names[1], names.joined().count <= 32,
               names.joined().allSatisfy({ $0.isLetter || $0.isNumber || $0 == " " }) {
                throw ApplicationChoice(names: names)
            }
            throw VelaError.execution("有多个匹配，请说完整的应用名。")
        }
        let url = URL(fileURLWithPath: (rawName as NSString).expandingTildeInPath)
        if url.pathExtension.lowercased() == "app", FileManager.default.fileExists(atPath: url.path) {
            return try await launch(url: url)
        }
        throw VelaError.execution("没找到应用，请说完整的应用名。")
    }

    private func launch(url: URL) async throws -> NSRunningApplication {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        do {
            let app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
            return app
        } catch {
            throw VelaError.execution("应用启动失败，请在访达中检查。")
        }
    }

    @discardableResult
    func activate(_ app: NSRunningApplication) -> Bool {
        app.activate(options: [.activateAllWindows])
    }
}
