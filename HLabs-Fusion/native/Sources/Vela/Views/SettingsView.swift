import SwiftUI
import AppKit
import VelaCore

enum SettingsPage: String, CaseIterable {
    case general = "通用"
    case permissions = "系统权限"
    case local = "本地模型"
    case cloud = "云端模型"
    case shortcuts = "快捷键"
    case history = "最近对话"

    var symbol: String {
        switch self {
        case .general: return "gearshape"
        case .permissions: return "lock"
        case .local: return "cpu"
        case .cloud: return "cloud"
        case .shortcuts: return "keyboard"
        case .history: return "clock.arrow.circlepath"
        }
    }
}

struct SettingsView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    FluidOrbView(state: .idle, level: 0).frame(width: 28, height: 28)
                    Text("Jarvis").font(.system(size: 17, weight: .semibold))
                }
                .padding(.leading, 6).padding(.bottom, 19)
                ForEach(SettingsPage.allCases, id: \.self) { page in
                    if page == .history { Color.clear.frame(height: 9) }
                    SidebarItem(page: page, selected: page == model.settingsPage) {
                        model.settingsPage = page
                    }
                }
                Spacer()
                Button { model.settingsPage = .local } label: {
                    HStack(spacing: 7) {
                        Circle().fill(statusColor).frame(width: 7, height: 7)
                        Text(model.backendStatusLabel).font(.system(size: 11.5))
                            .foregroundStyle(VelaTheme.inkSoft)
                        Spacer()
                        Image(systemName: "chevron.right").font(.system(size: 9))
                            .foregroundStyle(VelaTheme.inkFaint)
                    }
                    .padding(.trailing, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("查看本地模型")
                .padding(.leading, 11).padding(.bottom, 20)
            }
            .padding(.horizontal, 10).padding(.top, 43)
            .frame(width: 162)
            .background(VelaTheme.paper)
            VelaTheme.line.frame(width: 0.5)
            if model.settingsPage == .history {
                ConversationHistoryView(messages: model.messages, clear: model.clearConversation)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        switch model.settingsPage {
                        case .general: interactionSection
                        case .permissions: permissionsSection
                        case .local: localModelsSection
                        case .cloud:
                            if Fusion.shared.enabled {
                                Text("Jarvis 模型与隐私").font(.headline)
                                Text("语音、屏幕识别和桌面操作在本机处理。聊天与编程模型由主窗口管理。").padding(.vertical)
                                Button("打开任务中心") { Fusion.shared.send("open") }
                            } else { CloudSettingsView(model: model) }
                        case .shortcuts: shortcutsSection
                        case .history: EmptyView()
                        }
                    }
                    .frame(maxWidth: 650, alignment: .leading)
                    .padding(.horizontal, 32).padding(.top, 43).padding(.bottom, 28)
                    .frame(maxWidth: .infinity)
                }
                .id(model.settingsPage)
            }
        }
        .foregroundStyle(VelaTheme.ink)
        .background(.white)
        .ignoresSafeArea(.container, edges: .top)
        .environment(\.colorScheme, .light)
        .onAppear { model.refreshPermissions() }
    }

    private var statusColor: Color {
        switch model.connectivity {
        case .online:
            if model.health?.modelFailure == true { return VelaTheme.rose }
            return model.health?.isUsable == true ? Color(hex: 0x15A476) : .orange
        case .connecting: return .orange
        case .offline: return VelaTheme.rose
        }
    }

    private var permissionsSection: some View {
        SettingsSection(title: "系统权限") {
            VStack(spacing: 5) {
                PermissionRow(
                    icon: "mic.fill",
                    title: "麦克风",
                    detail: "在本机识别语音指令。",
                    granted: model.permissions.microphoneGranted,
                    denied: model.permissions.microphone == .denied || model.permissions.microphone == .restricted,
                    action: {
                        if model.permissions.microphone == .denied || model.permissions.microphone == .restricted {
                            model.openPermissionSettings(.microphone)
                        } else {
                            model.requestPermission(.microphone)
                        }
                    }
                )
                VelaTheme.line.frame(height: 0.5)
                PermissionRow(
                    icon: "rectangle.dashed.badge.record",
                    title: "屏幕录制",
                    detail: "让 Jarvis 看到屏幕或你圈选的区域。",
                    granted: model.permissions.screenRecording,
                    denied: false,
                    action: { model.requestPermission(.screenRecording) }
                )
                VelaTheme.line.frame(height: 0.5)
                PermissionRow(
                    icon: "accessibility",
                    title: "辅助功能",
                    detail: "读取控件并执行点击、输入等操作。",
                    granted: model.permissions.accessibility,
                    denied: false,
                    action: { model.requestPermission(.accessibility) }
                )
            }
            if !model.permissions.allGranted {
                Text("如 macOS 提示重新启动，请退出并重新打开 Jarvis。")
                    .font(.system(size: 12))
                    .foregroundStyle(VelaTheme.inkSoft)
                    .padding(.top, 2)
            }
        }
    }

    private var localModelsSection: some View {
        SettingsSection(title: "本地模型") {
            VStack(alignment: .leading, spacing: 10) {
                ModelStatusRow(
                    title: model.asrModelLabel,
                    subtitle: "语音识别",
                    state: model.health?.asr.state ?? "unavailable",
                    icon: "waveform"
                )
                VelaTheme.line.frame(height: 0.5)
                ModelStatusRow(
                    title: model.localModelLabel,
                    subtitle: "对话、读屏与操作规划",
                    state: model.health?.deskforge.state ?? "unavailable",
                    icon: "eye"
                )

                if model.connectivity == .offline {
                    Label("本地服务离线。重新连接后即可继续使用。", systemImage: "wifi.exclamationmark")
                        .font(.system(size: 12))
                        .foregroundStyle(VelaTheme.rose)
                }
                if let health = model.health, health.modelFailure {
                    ForEach([health.asr, health.deskforge], id: \.model) { item in
                        if let error = item.error, !error.isEmpty {
                            Text(verbatim: error)
                                .font(.system(size: 12))
                                .foregroundStyle(VelaTheme.rose)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }

                HStack(spacing: 10) {
                    Button {
                        model.runModelSelfTest()
                    } label: {
                        HStack(spacing: 6) {
                            if model.isSelfTesting {
                                ProgressView().controlSize(.small)
                            }
                            Text(model.isSelfTesting ? "正在检查…" : "检查模型")
                        }
                        .font(.system(size: 13, weight: .semibold))
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(VelaTheme.ink)
                    .disabled(model.isSelfTesting || model.isReconnecting || model.health?.isUsable != true)

                    Button {
                        model.manualReconnect()
                    } label: {
                        HStack(spacing: 4) {
                            if model.isReconnecting { ProgressView().controlSize(.mini) }
                            Text(model.isReconnecting ? "重连中…" : "重新连接")
                        }
                        .font(.system(size: 12.5, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .disabled(model.isReconnecting || model.isSelfTesting || model.state.isBusy || model.continuousListening)

                    Spacer()
                }
                .padding(.top, 4)

                if let error = model.selfTestError {
                    Text(error)
                        .font(.system(size: 12))
                        .foregroundStyle(VelaTheme.rose)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(RoundedRectangle(cornerRadius: 10).fill(Color(hex: 0xFEF3F2)))
                }

                if let result = model.selfTestResult {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Image(systemName: result.ok ? "checkmark.seal.fill" : "exclamationmark.triangle.fill")
                            Text(result.ok ? "模型检查通过" : "部分模型检查未通过")
                                .font(.system(size: 13, weight: .semibold))
                        }
                        .foregroundStyle(result.ok ? Color(hex: 0x067647) : Color(hex: 0xB42318))
                        ForEach(result.checks, id: \.name) { check in
                            HStack(spacing: 6) {
                                Image(systemName: check.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                                    .foregroundStyle(check.ok ? Color(hex: 0x12B76A) : Color(hex: 0xD92D20))
                                Text(check.label)
                                    .font(.system(size: 12, weight: .medium))
                                Text(String(format: "%.0f ms", check.latencyMs))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(VelaTheme.inkFaint)
                                Spacer()
                                Text(check.detail)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(VelaTheme.inkSoft)
                                    .lineLimit(1)
                                    .truncationMode(.tail)
                            }
                        }
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 12).fill(Color.white))
                    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(VelaTheme.line, lineWidth: 1))
                }
            }
        }
    }

    private func setting<Value>(_ key: WritableKeyPath<AppSettings, Value>) -> Binding<Value> {
        Binding(
            get: { model.settings[keyPath: key] },
            set: { value in model.updateSettings { $0[keyPath: key] = value } }
        )
    }

    private func groupTitle(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(VelaTheme.inkSoft)
            .padding(.bottom, 6)
            .accessibilityAddTraits(.isHeader)
    }

    private var interactionSection: some View {
        SettingsSection(title: "通用") {
            groupTitle("语音")
            HStack {
                Text("识别语言").font(.system(size: 13.5))
                Spacer()
                Picker("识别语言", selection: setting(\.asrLanguage)) {
                    Text("自动").tag("auto")
                    Text("中文").tag("zh")
                    Text("English").tag("en")
                }
                .labelsHidden()
                .pickerStyle(.menu)
                .frame(width: 108)
                .help("中英混合时建议选择自动")
            }
            .frame(height: 39)
            if Fusion.shared.enabled {
                Text("点击 HLabs 侧栏的 Jarvis 图标开始聆听，关闭悬浮窗即可停止。")
                    .font(.callout).foregroundStyle(.secondary)
            } else {
                SettingsToggleRow(title: "启动时开始聆听", isOn: setting(\.continuousListeningOnLaunch))
            }
            SettingsToggleRow(title: "使用唤醒词", isOn: setting(\.wakeWordEnabled))
                .help("持续聆听时，先说唤醒词再下达指令")
            if model.settings.wakeWordEnabled {
                HStack {
                    Text("唤醒词")
                    Spacer()
                    TextField("jarvis", text: Binding(
                        get: { model.settings.wakeWord },
                        set: { value in model.updateSettings { $0.wakeWord = String(value.prefix(20)) } }
                    ))
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 160)
                    .accessibilityLabel("唤醒词")
                }
                .frame(height: 34)
            }
            SettingsToggleRow(title: "朗读回答", isOn: setting(\.speakReplies))
            VelaTheme.line.frame(height: 0.5).padding(.vertical, 18)
            groupTitle("桌面操作")
            SettingsToggleRow(title: "自动插入回答", subtitle: "仅插入纯文字，跳过敏感应用和密码框。",
                              isOn: setting(\.autoInsertReplies))
            SettingsToggleRow(title: "自动执行普通操作", subtitle: "点击和输入无需确认，高风险操作仍需确认。",
                              isOn: setting(\.autoApproveNonDangerous))
        }
    }

    private var shortcutsSection: some View {
        SettingsSection(title: "快捷键") {
            VStack(spacing: 0) {
                if !Fusion.shared.enabled { shortcutItem("⌃⌥Space", "按住说话") }
                shortcutItem("⌥⌘.", "紧急中断")
                shortcutItem("⌃⌥S", "看屏幕")
                shortcutItem("⌃⌥R", "圈选区域")
                shortcutItem("⌃⌥V", "隐藏 / 显示")
                shortcutItem("⌃⌥L", "最近对话")
                shortcutItem("⌘D", "切换输入方式（悬浮窗内）")
            }
        }
    }

    private func shortcutItem(_ keys: String, _ title: String) -> some View {
        HStack {
            Text(title).font(.system(size: 13.5))
            Spacer()
            Text(keys).font(.system(size: 13, weight: .medium))
                .padding(.horizontal, 9).padding(.vertical, 4)
                .background(VelaTheme.paper, in: RoundedRectangle(cornerRadius: 6))
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(VelaTheme.line, lineWidth: 0.5))
        }
        .padding(.vertical, 10)
    }
}

private struct SidebarItem: View {
    let page: SettingsPage
    let selected: Bool
    let action: () -> Void
    @StateObject private var hover = HoverFlag()

    var body: some View {
        Button(action: action) {
            HStack(spacing: 9) {
                Image(systemName: page.symbol).frame(width: 18)
                    .foregroundStyle(selected ? VelaTheme.ink : VelaTheme.inkSoft)
                Text(page.rawValue)
                Spacer()
            }
            .font(.system(size: 13.5, weight: selected ? .medium : .regular))
            .padding(.horizontal, 10)
            .frame(height: 34)
            .background(.black.opacity(selected ? 0.06 : hover.isOn ? 0.03 : 0), in: RoundedRectangle(cornerRadius: 9))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover.isOn = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}
