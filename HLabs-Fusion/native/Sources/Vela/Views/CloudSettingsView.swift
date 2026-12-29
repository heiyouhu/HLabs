import SwiftUI
import AppKit
import VelaCore

@MainActor
final class CloudFormState: ObservableObject {
    @Published var cloudEnabled: Bool
    @Published var cloudBaseURL: String
    @Published var cloudModel: String
    @Published var apiKey: String = ""
    @Published var cloudSendScreenshot: Bool
    @Published var routing: RoutingPreference
    @Published var hasStoredKey: Bool = false
    @Published var isSavingCloud = false
    @Published var expanded = false

    init(model: AppModel) {
        cloudEnabled = model.settings.cloudEnabled
        cloudBaseURL = model.settings.cloudBaseURL
        cloudModel = model.settings.cloudModel
        cloudSendScreenshot = model.settings.cloudSendScreenshot
        routing = model.settings.routingPreference
        hasStoredKey = !KeychainStore.read().isEmpty
    }
}

struct CloudSettingsView: View {
    @ObservedObject var model: AppModel
    @StateObject private var form: CloudFormState

    init(model: AppModel) {
        self.model = model
        _form = StateObject(wrappedValue: CloudFormState(model: model))
    }

    var body: some View {
        SettingsSection(title: "云端模型") {
            VStack(alignment: .leading, spacing: 6) {
                SettingsToggleRow(
                    title: "启用云端规划",
                    subtitle: form.cloudEnabled ? "使用 OpenAI 兼容接口处理任务。" : "关闭后，任务在本机处理。",
                    isOn: $form.cloudEnabled
                )
                if form.cloudEnabled {
                    connectionFields
                } else {
                    DisclosureGroup("连接设置", isExpanded: $form.expanded) {
                        connectionFields.padding(.top, 10)
                    }
                    .tint(VelaTheme.inkSoft)
                    .padding(.vertical, 6)
                }
                if form.cloudEnabled || form.expanded || model.settings.cloudEnabled {
                    HStack(spacing: 10) {
                        Spacer()
                        Button("保存配置") { saveCloud(test: false) }
                            .buttonStyle(.bordered)
                        if form.cloudEnabled || form.expanded {
                            Button {
                                saveCloud(test: true)
                            } label: {
                                HStack(spacing: 5) {
                                    if model.isTestingCloud { ProgressView().controlSize(.mini) }
                                    Text(model.isTestingCloud ? "正在测试…" : "保存并测试")
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(VelaTheme.ink)
                        }
                    }
                    .disabled(form.isSavingCloud || model.isTestingCloud)
                    .padding(.top, 6)
                }
                if let message = model.cloudTestMessage {
                    HStack(alignment: .top, spacing: 5) {
                        Image(systemName: model.cloudTestOK == true ? "checkmark.circle.fill" : (model.cloudTestOK == false ? "exclamationmark.circle.fill" : "info.circle.fill"))
                            .font(.system(size: 11, weight: .semibold))
                        Text(message)
                            .font(.system(size: 13, weight: .regular))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(model.cloudTestOK == true ? Color(hex: 0x198576) : (model.cloudTestOK == false ? VelaTheme.rose : VelaTheme.inkSoft))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 7)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.54)))
                }
            }
        }
        .onAppear { syncFieldsFromModel() }
    }

    private var connectionFields: some View {
        VStack(alignment: .leading, spacing: 6) {
            settingsFieldLabel("接口地址")
            settingsTextField("Base URL 或完整的 chat/completions 地址", text: $form.cloudBaseURL)
            settingsFieldLabel("模型名称")
            settingsTextField("输入模型名称", text: $form.cloudModel)
            settingsFieldLabel("API Key")
            HStack(spacing: 6) {
                SecureField(form.hasStoredKey ? "已保存在钥匙串 · 留空保持不变" : "输入 API Key（可选）", text: $form.apiKey)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13, weight: .regular))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 7)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(VelaTheme.paper))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(VelaTheme.line, lineWidth: 0.8))
                if form.hasStoredKey {
                    Button("清除") {
                        form.apiKey = ""
                        model.clearCloudAPIKey()
                        form.hasStoredKey = false
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 10.8, weight: .semibold))
                    .foregroundStyle(VelaTheme.rose)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 7)
                    .background(Capsule().fill(Color.white.opacity(0.62)))
                }
            }
            Text("密钥仅存于本机钥匙串。")
                .font(.system(size: 11.5))
                .foregroundStyle(VelaTheme.inkFaint)
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("模型选择")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(VelaTheme.ink)
                }
                Spacer()
                Picker("", selection: $form.routing) {
                    ForEach(RoutingPreference.allCases, id: \.self) { value in
                        Text(value.title).tag(value)
                    }
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .frame(width: 190)
            }
            SettingsToggleRow(
                title: "允许上传屏幕截图",
                subtitle: "关闭后，云端仍可接收指令、应用名和控件摘要。",
                isOn: $form.cloudSendScreenshot
            )
        }
    }

    private func settingsFieldLabel(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(VelaTheme.inkSoft)
            .padding(.top, 1)
    }

    private func settingsTextField(_ placeholder: String, text: Binding<String>) -> some View {
        TextField(placeholder, text: text)
            .textFieldStyle(.plain)
            .font(.system(size: 13, weight: .regular))
            .foregroundStyle(VelaTheme.ink)
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(VelaTheme.paper))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(VelaTheme.line, lineWidth: 0.8))
    }

    private func saveCloud(test: Bool) {
        guard !form.isSavingCloud else { return }
        form.isSavingCloud = true
        let keyToWrite: String? = form.apiKey.isEmpty ? nil : form.apiKey
        Task { @MainActor in
            await model.saveCloudConfiguration(
                enabled: form.cloudEnabled,
                baseURL: form.cloudBaseURL,
                model: form.cloudModel,
                apiKey: keyToWrite,
                sendScreenshot: form.cloudSendScreenshot,
                routing: form.routing,
                test: test
            )
            if keyToWrite != nil, model.cloudTestOK != false || model.settings.cloudModel == form.cloudModel {
                form.apiKey = ""
                form.hasStoredKey = !KeychainStore.read().isEmpty
            }
            form.isSavingCloud = false
        }
    }

    private func syncFieldsFromModel() {
        form.cloudEnabled = model.settings.cloudEnabled
        form.cloudBaseURL = model.settings.cloudBaseURL
        form.cloudModel = model.settings.cloudModel
        form.cloudSendScreenshot = model.settings.cloudSendScreenshot
        form.routing = model.settings.routingPreference
        form.hasStoredKey = !KeychainStore.read().isEmpty
    }
}
