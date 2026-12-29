import SwiftUI
import VelaCore

struct SettingsSection<Content: View>: View {
    let title: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(.system(size: 20, weight: .semibold))
                .padding(.bottom, 22)
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct PermissionRow: View {
    let icon: String
    let title: String
    let detail: String
    let granted: Bool
    let denied: Bool
    let action: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 15))
                .foregroundStyle(VelaTheme.ink)
                .frame(width: 24, height: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(VelaTheme.ink)
                Text(detail)
                    .font(.system(size: 12))
                    .foregroundStyle(VelaTheme.inkSoft)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            if granted {
                Label("已允许", systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Color(hex: 0x067647))
            } else {
                Button(denied ? "打开设置" : "授权", action: action)
                    .buttonStyle(.borderedProminent)
                    .tint(VelaTheme.ink)
                    .controlSize(.small)
            }
        }
        .padding(.vertical, 9)
    }
}

struct ModelStatusRow: View {
    let title: String
    let subtitle: String
    let state: String
    let icon: String

    private var stateLabel: String {
        switch state {
        case "ready": return "已就绪"
        case "sleeping": return "待机"
        case "loading", "starting": return "加载中"
        case "error": return "错误"
        default: return "不可用"
        }
    }
    private var stateColor: Color {
        switch state {
        case "ready": return Color(hex: 0x087B52)
        case "loading", "starting": return Color(hex: 0xE59A23)
        case "error": return Color(hex: 0xD92D20)
        default: return VelaTheme.inkFaint
        }
    }

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 15))
                .foregroundStyle(VelaTheme.inkSoft)
                .frame(width: 24, height: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(VelaTheme.ink)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                Text(subtitle)
                    .font(.system(size: 11.5))
                    .foregroundStyle(VelaTheme.inkSoft)
                    .lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 8)
            HStack(spacing: 5) {
                Circle().fill(stateColor).frame(width: 6, height: 6)
                Text(stateLabel).font(.system(size: 12, weight: .medium)).foregroundStyle(stateColor)
            }
        }
        .padding(.vertical, 9)
    }
}

struct SettingsToggleRow: View {
    let title: String
    var subtitle: String? = nil
    @Binding var isOn: Bool

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.system(size: 13.5))
                if let subtitle {
                    Text(subtitle)
                        .font(.system(size: 11.5))
                        .foregroundStyle(VelaTheme.inkSoft)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 12)
            Toggle(title, isOn: $isOn)
                .labelsHidden()
                .toggleStyle(.switch)
                .tint(VelaTheme.ink)
                .controlSize(.small)
                .accessibilityHint(subtitle ?? "")
        }
        .frame(minHeight: subtitle == nil ? 39 : 54)
    }
}
