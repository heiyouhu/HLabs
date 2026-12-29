import AppKit
import SwiftUI
import VelaCore

private final class HistoryFilter: ObservableObject {
    @Published var query = ""
    @Published var confirmingClear = false
}

struct ConversationHistoryView: View {
    let messages: [ChatMessage]
    let clear: () -> Void
    @StateObject private var filter = HistoryFilter()
    @FocusState private var searchFocused: Bool

    private var matches: [ChatMessage] {
        let query = filter.query.trimmingCharacters(in: .whitespacesAndNewlines)
        return messages.filter { query.isEmpty || $0.content.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        let results = matches
        VStack(spacing: 18) {
            HStack(spacing: 10) {
                Text("最近对话").font(.system(size: 20, weight: .semibold))
                Spacer(minLength: 4)
                if !filter.query.isEmpty {
                    Text("\(results.count) 条").font(.system(size: 11.5))
                        .foregroundStyle(VelaTheme.inkSoft)
                }
                HStack(spacing: 7) {
                    Button { searchFocused = true } label: { Image(systemName: "magnifyingglass") }
                        .buttonStyle(.plain).keyboardShortcut("f", modifiers: .command)
                        .accessibilityLabel("搜索最近对话")
                    TextField("搜索", text: $filter.query)
                        .textFieldStyle(.plain)
                        .focusEffectDisabled()
                        .focused($searchFocused)
                        .onExitCommand { filter.query = ""; searchFocused = false }
                        .foregroundStyle(VelaTheme.ink)
                    if !filter.query.isEmpty {
                        Button { filter.query = "" } label: { Image(systemName: "xmark.circle.fill") }
                            .buttonStyle(.plain)
                            .accessibilityLabel("清除搜索")
                    }
                }
                .font(.system(size: 12.5))
                .foregroundStyle(VelaTheme.inkSoft)
                .padding(.horizontal, 11)
                .frame(width: 172, height: 29)
                .background(VelaTheme.paper, in: Capsule())
                .overlay(PillBorder(color: searchFocused ? Color(hex: 0xA4BBD5) : .clear, width: 1))
                Button(role: .destructive) { filter.confirmingClear = true } label: {
                    Image(systemName: "trash")
                        .frame(width: 25, height: 29).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(VelaTheme.inkSoft)
                .help("清空对话记录")
                .accessibilityLabel("清空对话记录")
                .disabled(messages.isEmpty)
                .alert("清空本机的全部对话记录？", isPresented: $filter.confirmingClear) {
                    Button("取消", role: .cancel) {}
                    Button("清空", role: .destructive) {
                        filter.query = ""
                        clear()
                    }
                }
            }
            if results.isEmpty {
                ContentUnavailableView(
                    messages.isEmpty ? "还没有对话" : "没有匹配的消息",
                    systemImage: messages.isEmpty ? "text.bubble" : "magnifyingglass",
                    description: Text(messages.isEmpty ? "通过悬浮输入条或按住 ⌃⌥Space 开始对话。" : "试试其他关键词。")
                )
                .frame(maxHeight: .infinity)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 12) {
                            ForEach(results) { message in
                                HistoryEntry(message: message)
                            }
                        }
                    }
                    .onChange(of: results.last?.id, initial: true) { _, id in
                        if let id { proxy.scrollTo(id, anchor: .bottom) }
                    }
                }
            }
            Text("仅在本机保留最近 \(ConversationStore.limit) 条消息")
                .font(.system(size: 11.5))
                .foregroundStyle(VelaTheme.inkFaint)
        }
        .padding(.horizontal, 32)
        .padding(.top, 42)
        .padding(.bottom, 20)
    }
}

private struct HistoryEntry: View {
    let message: ChatMessage
    @StateObject private var hover = HoverFlag()

    private var author: String {
        if message.isError { return "操作提示" }
        switch message.role {
        case .user: return "你"
        case .assistant: return "Jarvis"
        case .system: return "系统"
        }
    }

    private var source: String? {
        switch message.route {
        case "cloud": return "云端"
        case "deskforge": return "本地模型"
        case "fallback": return "已切回本地"
        case "rules": return "本地规则"
        default: return nil
        }
    }

    var body: some View {
        let user = message.role == .user
        VStack(alignment: user ? .trailing : .leading, spacing: 6) {
            Text(verbatim: message.content)
                .font(.system(size: 14))
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .foregroundStyle(message.isError ? VelaTheme.rose : VelaTheme.ink)
                .padding(.horizontal, user ? 15 : 0)
                .padding(.vertical, user ? 10 : 0)
                .background(user ? VelaTheme.paper : .clear, in: RoundedRectangle(cornerRadius: 18))
            HStack(spacing: 7) {
                if message.isError || message.role == .system { Text(author) }
                if !user { CopyMessageButton(text: message.content) }
                if let source, message.route == "cloud" || message.route == "fallback" || hover.isOn {
                    Text(source)
                }
                if hover.isOn {
                    Text(message.timestamp, format: .dateTime.month().day().hour().minute())
                }
                if user { CopyMessageButton(text: message.content) }
            }
            .font(.system(size: 11.5))
            .foregroundStyle(VelaTheme.inkFaint)
        }
        .padding(.leading, user ? 44 : 0)
        .frame(maxWidth: .infinity, alignment: user ? .trailing : .leading)
        .contentShape(Rectangle())
        .onHover { hover.isOn = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel([author, source, message.timestamp.formatted()].compactMap { $0 }.joined(separator: "，"))
    }
}
