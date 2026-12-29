import SwiftUI
import AppKit
import VelaCore

struct FloatingRootView: View {
    @ObservedObject var model: AppModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var hover = HoverFlag()

    var body: some View {
        ZStack(alignment: .topLeading) {
            if model.showsVoiceUI {
                VoiceCoreView(model: model)
                    .transition(.opacity.combined(with: .scale(scale: reduceMotion ? 1 : 0.92, anchor: .top)))
            } else {
                TalkOrTypeBar(model: model)
                    .position(x: VelaLayout.bar.midX, y: VelaLayout.bar.midY)
                    .transition(.opacity)
            }
            if hover.isOn {
                Button(action: model.hideFloatingPanel) {
                    Image(systemName: "xmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(.black.opacity(0.76))
                        .frame(width: 17, height: 17)
                        .background(.white, in: Circle())
                        .overlay(Circle().strokeBorder(.black.opacity(0.12), lineWidth: 0.5))
                        .shadow(color: .black.opacity(0.15), radius: 3, y: 1)
                }
                .buttonStyle(PressableButtonStyle())
                .help("隐藏悬浮窗  ⌃⌥V")
                .accessibilityLabel("隐藏悬浮窗")
                .position(VelaLayout.closeCenter(voice: model.showsVoiceUI))
                .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        .onHover { hover.isOn = $0 }
        .environment(\.colorScheme, .light)
        .animation(.easeOut(duration: 0.12), value: hover.isOn)
        .animation(.easeInOut(duration: reduceMotion ? 0 : 0.16), value: model.showsVoiceUI)
    }
}

private struct MeteredOrb: View {
    @ObservedObject var meter: AudioMeter
    let state: AssistantState

    var body: some View {
        let level = state == .listening ? meter.level : 0
        FluidOrbView(state: state, level: level)
            .animation(.easeOut(duration: level < 0.1 ? 0.26 : 0.09), value: level)
    }
}

private struct VoiceCoreView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        let pill = VelaLayout.pill
        ZStack(alignment: .topLeading) {
            HStack(spacing: 2) {
                Text(model.state == .listening ? "Listening" : (model.state == .pausedByUser ? "已暂停" : model.state.chineseTitle))
                    .font(.system(size: 12, weight: .semibold))
                    .tracking(-0.12)
                    .foregroundStyle(Color(hex: 0x242424))
                    .lineLimit(1).minimumScaleFactor(0.88)
                    .contentTransition(.opacity)
                Spacer(minLength: 0)
                Button(action: model.primaryPillAction) {
                    ZStack {
                        Circle().fill(.black)
                        if model.primaryControlIcon == "play.fill" {
                            Image(systemName: "play.fill").font(.system(size: 7.5)).offset(x: 0.5)
                        } else {
                            stopGlyph(size: 6)
                        }
                    }
                    .foregroundStyle(.white)
                    .frame(width: 16, height: 16)
                    .padding(5)
                    .contentShape(Circle())
                }
                .buttonStyle(PressableButtonStyle())
                .help(model.primaryControlHelp)
                .accessibilityLabel(model.primaryControlHelp)
            }
            .padding(.leading, 10.5).padding(.trailing, 1.5)
            .frame(width: pill.width, height: pill.height)
            .background(.white.opacity(0.98), in: Capsule())
            .overlay(PillBorder(color: .black.opacity(0.14)))
            .shadow(color: .black.opacity(0.13), radius: 7, y: 3)
            .position(x: pill.midX, y: pill.midY)

            Button(action: model.orbTapped) {
                MeteredOrb(meter: model.meter, state: model.state)
                    .frame(width: 60, height: 60)
                    .contentShape(Circle())
            }
            .buttonStyle(PressableButtonStyle())
            .accessibilityLabel(model.state == .awaitingConfirmation ? "等待确认" : "\(model.state.chineseTitle)，\(model.primaryControlHelp)")
            .position(VelaLayout.orbCenter)
        }
        .contextMenu {
            if model.state == .listening {
                Button("切换到文字输入", action: model.showTypingInput)
            } else {
                Button("停止当前任务", action: model.emergencyStop)
            }
            if Fusion.shared.enabled { Button("HLabs 任务中心") { Fusion.shared.send("open") } }
            Button("最近对话…", action: model.openHistory)
            Button("设置与权限…", action: model.openSettings)
        }
    }
}

private func stopGlyph(size: CGFloat) -> some View {
    RoundedRectangle(cornerRadius: size * 0.23, style: .continuous)
        .fill(.white).frame(width: size, height: size)
}

private struct TalkOrTypeBar: View {
    @ObservedObject var model: AppModel
    @FocusState private var fieldFocused: Bool
    @StateObject private var menuHover = HoverFlag()

    private var reconnect: Bool {
        if model.connectivity == .offline { return true }
        guard let health = model.health, health.modelFailure else { return false }
        return !health.textReady || (!health.speechReady && !canSend)
    }

    private var waiting: Bool {
        model.isReconnecting || model.connectivity == .connecting ||
            (model.health?.textReady == false && model.health?.deskforge.state != "sleeping" && model.health?.modelFailure != true)
    }

    private var prompt: String {
        if waiting { return "连接中…" }
        if model.connectivity == .offline { return "已离线" }
        if model.health?.textReady == false && model.health?.deskforge.state != "sleeping" { return "模型不可用" }
        return model.selectedRegion == nil ? "问问 Jarvis" : "询问选区内容"
    }

    private var primaryHelp: String {
        if waiting { return "本地模型正在加载" }
        if reconnect { return "重新连接本地服务" }
        if Fusion.shared.enabled && !canSend { return "点击 HLabs 侧栏的 Jarvis 图标开始聆听" }
        return canSend ? "发送  ↩" : (model.continuousListening ? "暂停聆听" : "开始聆听  ⌘D")
    }

    private var canSend: Bool {
        !model.draftInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        HStack(spacing: 0) {
            Button(action: model.showContextMenu) {
                ZStack {
                    FluidOrbView(state: .idle, level: 0)
                        .frame(width: 26, height: 26)
                        .opacity(menuHover.isOn ? 0 : 1)
                    if menuHover.isOn {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(VelaTheme.ink)
                            .frame(width: 24, height: 24)
                            .background(VelaTheme.paper, in: Circle())
                    }
                }
                .frame(width: 30, height: 30)
                .contentShape(Circle())
            }
            .buttonStyle(PressableButtonStyle())
            .padding(.leading, 4)
            .onHover { menuHover.isOn = $0 }
            .help("更多选项 · 读屏、对话与设置")
            .accessibilityLabel("更多选项")

            TextField("", text: $model.draftInput, prompt: Text(prompt).foregroundStyle(Color(hex: 0x787878)))
                .textFieldStyle(.plain)
                .focusEffectDisabled()
                .font(.system(size: 13.5))
                .foregroundStyle(VelaTheme.ink)
                .tint(.blue)
                .focused($fieldFocused)
                .autocorrectionDisabled(true)
                .onSubmit {
                    if reconnect { model.manualReconnect() }
                    else if !waiting { model.sendDraft() }
                }
                .padding(.horizontal, 5)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .accessibilityLabel("输入问题或指令")

            Button {
                if reconnect { model.manualReconnect() }
                else if canSend { model.sendDraft() }
                else { model.primaryPillAction() }
            } label: {
                ZStack {
                    Circle().fill(waiting ? VelaTheme.inkFaint : (model.continuousListening && !canSend ? Color(hex: 0x2866CB) : VelaTheme.ink))
                    if waiting {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 13, weight: .bold))
                            .foregroundStyle(.white)
                            .symbolEffect(.variableColor.iterative, isActive: waiting)
                    } else if reconnect {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 12, weight: .semibold)).foregroundStyle(.white)
                    } else {
                        Image(systemName: canSend || Fusion.shared.enabled ? "arrow.up" : "mic.fill")
                            .font(.system(size: 12, weight: .semibold)).foregroundStyle(.white)
                    }
                }
                .frame(width: 24, height: 24)
                .padding(3).contentShape(Circle())
            }
            .buttonStyle(PressableButtonStyle())
            .padding(.trailing, 4)
            .disabled(waiting || (Fusion.shared.enabled && !canSend && !reconnect))
            .help(primaryHelp)
            .accessibilityLabel(primaryHelp)
        }
        .frame(width: VelaLayout.bar.width, height: VelaLayout.bar.height)
        .background(.white, in: Capsule(style: .circular))
        .overlay {
            PillBorder(color: reconnect ? Color(hex: 0xD2A05D) :
                        (fieldFocused ? Color(hex: 0xA4BBD5) : .black.opacity(0.14)),
                       width: fieldFocused || reconnect ? 1 : 0.5)
        }
        .shadow(color: .black.opacity(0.12), radius: 8, y: 3)
        .shadow(color: .black.opacity(0.04), radius: 2, y: 1)
        .onAppear { focusIfRequested() }
        .onChange(of: model.focusInputRequested) { _, _ in focusIfRequested() }
    }

    private func focusIfRequested() {
        guard model.focusInputRequested else { return }
        DispatchQueue.main.async {
            fieldFocused = true
            model.focusInputRequested = false
        }
    }
}
