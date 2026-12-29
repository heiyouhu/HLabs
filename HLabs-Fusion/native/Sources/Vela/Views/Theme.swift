import SwiftUI
import VelaCore

/// Small observable helpers stand in for @State, whose macro plugin is not
/// included with this machine's Command Line Tools installation.
final class HoverFlag: ObservableObject {
    @Published var isOn = false
}

extension Color {
    init(hex: UInt32, opacity: Double = 1.0) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: opacity
        )
    }
}

enum VelaTheme {
    static let ink = Color(hex: 0x1D1D1F)
    static let inkSoft = Color(hex: 0x626265)
    static let inkFaint = Color(hex: 0x737377)
    static let rose = Color(hex: 0xB32E2A)
    static let paper = Color(hex: 0xF6F6F6)
    static let line = Color.black.opacity(0.105)
}

struct PressableButtonStyle: ButtonStyle {
    var scale: CGFloat = 0.94
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? scale : 1.0)
            .opacity(configuration.isPressed ? 0.86 : 1.0)
            .animation(.spring(response: 0.24, dampingFraction: 0.72), value: configuration.isPressed)
    }
}

/// A circular end cap without the vertical seams of a continuous capsule
/// stroke on some versions of macOS.
struct PillBorder: View {
    let color: Color
    var width: CGFloat = 0.5

    var body: some View {
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size).insetBy(dx: width / 2, dy: width / 2)
            let path = Path(roundedRect: rect, cornerRadius: rect.height / 2, style: .circular)
            context.stroke(path, with: .color(color), lineWidth: width)
        }
        .allowsHitTesting(false)
    }
}

struct CopyMessageButton: View {
    let text: String
    @StateObject private var copied = HoverFlag()

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            copied.isOn = NSPasteboard.general.setString(text, forType: .string)
        } label: {
            Image(systemName: copied.isOn ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(copied.isOn ? Color(hex: 0x087B52) : VelaTheme.inkSoft)
                .frame(width: 18, height: 18)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(copied.isOn ? "已复制" : "复制完整消息")
        .accessibilityLabel(copied.isOn ? "已复制" : "复制完整消息")
        .task(id: copied.isOn) {
            guard copied.isOn else { return }
            try? await Task.sleep(for: .seconds(1.4))
            if !Task.isCancelled { copied.isOn = false }
        }
    }
}
