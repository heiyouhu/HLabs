import AppKit
import VelaCore

extension AppModel {
    // MARK: Settings

    func updateSettings(_ body: (inout AppSettings) -> Void) {
        settingsStore.update(body)
        settings = settingsStore.settings
        speech.language = settings.asrLanguage
        speech.ttsRate = settings.ttsRate
        refreshPermissions()
    }

    func saveCloudConfiguration(
        enabled: Bool,
        baseURL: String,
        model: String,
        apiKey: String?,
        sendScreenshot: Bool,
        routing: RoutingPreference,
        test: Bool
    ) async {
        let cleanURL = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        var problem: String?
        if enabled || test {
            if cloudChatURL(from: cleanURL) == nil {
                problem = "请填写有效的 http/https 接口地址（OpenAI 兼容，例如 https://…/v1）。"
            } else if cleanModel.isEmpty {
                problem = "请填写云端模型名称。"
            }
        }
        if let problem {
            cloudTestOK = false
            cloudTestMessage = problem
            return
        }
        if let apiKey {
            let saved = KeychainStore.write(apiKey)
            if !saved {
                cloudTestOK = false
                cloudTestMessage = "无法写入 macOS 钥匙串，请检查钥匙串访问权限。"
                return
            }
        }
        updateSettings {
            $0.cloudEnabled = enabled
            $0.cloudBaseURL = cleanURL
            $0.cloudModel = cleanModel
            $0.cloudSendScreenshot = sendScreenshot
            $0.routingPreference = routing
        }
        if test {
            await testCloudConnection(baseURL: cleanURL, model: cleanModel)
        } else {
            cloudTestOK = nil
            cloudTestMessage = enabled ? "云端配置已保存到本机与钥匙串。" : "云端已关闭；已有配置仍安全保留。"
        }
        EventLog.shared.event("settings.cloudSaved", ["enabled": enabled, "test": test, "routing": routing.rawValue])
    }

    func clearCloudAPIKey() {
        KeychainStore.write("")
        cloudTestOK = nil
        cloudTestMessage = "已从钥匙串删除云端 API Key。"
    }

    func testCurrentCloudConfiguration() {
        guard cloudConfigReady else {
            cloudTestOK = false
            cloudTestMessage = "请先填写接口地址与模型名称并保存。"
            return
        }
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.testCloudConnection(baseURL: self.settings.cloudBaseURL, model: self.settings.cloudModel)
        }
    }

    private func testCloudConnection(baseURL: String, model: String) async {
        guard let url = cloudChatURL(from: baseURL) else {
            cloudTestOK = false
            cloudTestMessage = "云端接口地址无效。"
            return
        }
        isTestingCloud = true
        cloudTestMessage = "正在连接云端接口（不会发送屏幕内容）…"
        cloudTestOK = nil
        defer { isTestingCloud = false }
        let key = KeychainStore.read()
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 22
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !key.isEmpty {
            request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        }
        let body: [String: Any] = [
            "model": model,
            "messages": [
                ["role": "user", "content": "Reply with OK."]
            ],
            "max_tokens": 8,
            "temperature": 0
        ]
        guard let requestData = try? JSONSerialization.data(withJSONObject: body) else {
            cloudTestOK = false
            cloudTestMessage = "无法构造测试请求。"
            return
        }
        request.httpBody = requestData
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                cloudTestOK = false
                cloudTestMessage = "云端返回了无效响应。"
                return
            }
            if (200..<300).contains(http.statusCode) {
                cloudTestOK = true
                cloudTestMessage = "云端连接成功（HTTP \(http.statusCode)）。复杂任务才会按需调用它。"
                EventLog.shared.event("settings.cloudTest", ["ok": true, "status": http.statusCode])
            } else {
                let snippet = String(data: data.prefix(180), encoding: .utf8)?
                    .replacingOccurrences(of: "\n", with: " ") ?? ""
                cloudTestOK = false
                cloudTestMessage = "云端返回 HTTP \(http.statusCode)：\(snippet)"
                EventLog.shared.event("settings.cloudTest", ["ok": false, "status": http.statusCode])
            }
        } catch {
            cloudTestOK = false
            cloudTestMessage = "云端连接失败：\(error.localizedDescription)"
            EventLog.shared.event("settings.cloudTest", ["ok": false])
        }
    }

    private func cloudChatURL(from raw: String) -> URL? {
        CloudEndpoint.chatCompletionsURL(from: raw)
    }
}
