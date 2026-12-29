import AppKit
import SwiftUI
import VelaCore

/// Keep replies separate from the full-screen, click-through drawing layer.
/// This panel never steals keyboard focus or stretches across desktop controls.
@MainActor
final class ReplyPanelController {
    private let panel: NSPanel = {
        let window = NSPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isOpaque = false
        window.backgroundColor = .clear
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        window.hasShadow = true
        return window
    }()
    private var timeout: Task<Void, Never>?
    private var captions: [NSHostingView<ReplyView>] = []
    private var index = 0
    private var anchor = CGPoint.zero
    private var previousFrame: CGRect?

    func show(text: String, error: Bool, parent: NSPanel, targets: [CGRect], open: @escaping () -> Void) {
        dismiss()
        let prefix = "操作失败："
        let detail = error && text.hasPrefix(prefix) ? String(text.dropFirst(prefix.count)) : text
        let brief = detail.count <= 32 && !detail.contains("\n") && (error || detail.hasPrefix("已"))
        let mouse = NSEvent.mouseLocation
        guard let screen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? parent.screen ?? NSScreen.main else { return }
        let width = min(348, screen.visibleFrame.width - 80)
        captions = ReplyPreview.pages(detail, width: width).map { caption in
            let host = NSHostingView(rootView: ReplyView(text: caption, fullText: text, error: error, brief: brief, open: { [weak self] in
                self?.dismiss()
                open()
            }, close: { [weak self] in self?.dismiss() }, hover: { [weak self] inside in
                if inside { self?.timeout?.cancel() } else if self?.panel.isVisible == true { self?.scheduleAdvance() }
            }))
            return host
        }
        guard !captions.isEmpty else { return }
        // Reserve the largest footprint for placement, but only the visible text receives clicks.
        let size = captions.map(\.fittingSize).reduce(CGSize.zero) {
            CGSize(width: max($0.width, $1.width), height: max($0.height, $1.height))
        }
        let cg = DisplaySpace.cgFrame(for: screen)
        let protected = targets.map { rect in
            CGRect(x: screen.frame.minX + rect.minX - cg.minX,
                   y: screen.frame.maxY - (rect.maxY - cg.minY), width: rect.width, height: rect.height)
                .insetBy(dx: -24, dy: -28)
        }
        var obstacles = [
            parent.frame.insetBy(dx: -88, dy: -48),
            CGRect(x: mouse.x - 84, y: mouse.y - 66, width: 168, height: 132)
        ] + protected
        if brief {
            let area = screen.visibleFrame
            obstacles.append(area.insetBy(dx: area.width * 0.18, dy: area.height * 0.23))
        }
        let frame = ReplyPlacement.frame(size: size, in: screen.visibleFrame,
                                         avoiding: obstacles, previous: previousFrame)
        previousFrame = frame
        panel.level = parent.level
        anchor = CGPoint(x: frame.minX, y: frame.maxY)
        index = 0
        presentCaption()
    }

    private func presentCaption() {
        let host = captions[index]
        let size = host.fittingSize
        let origin = CGPoint(x: anchor.x, y: anchor.y - size.height)
        panel.contentView = host
        panel.setFrame(CGRect(origin: origin, size: size), display: true)
        panel.orderFrontRegardless()
        scheduleAdvance()
    }

    func dismissIfOffscreen() {
        if panel.isVisible && !NSScreen.screens.contains(where: { $0.visibleFrame.contains(panel.frame) }) {
            dismiss()
        }
    }

    private func scheduleAdvance() {
        timeout?.cancel()
        guard captions.indices.contains(index) else { return }
        let view = captions[index].rootView
        let duration = view.brief ? (view.error ? 4.5 : 2.6) : min(7.5, max(3.2, Double(view.text.count) * 0.18))
        timeout = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(duration))
            guard !Task.isCancelled, let self else { return }
            self.index += 1
            if self.index < self.captions.count { self.presentCaption() }
            else { self.dismiss() }
        }
    }

    func dismiss() {
        timeout?.cancel()
        panel.orderOut(nil)
        panel.contentView = nil
        captions.removeAll()
    }
}

private struct ReplyView: View {
    let text: String
    let fullText: String
    let error: Bool
    let brief: Bool
    let open: () -> Void
    let close: () -> Void
    let hover: (Bool) -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 6) {
                if error {
                    Image(systemName: "exclamationmark.circle.fill")
                        .font(.system(size: 12)).foregroundStyle(VelaTheme.rose)
                }
                Text(verbatim: text)
                    .font(Font(ReplyPreview.font))
                    .foregroundStyle(.black)
                    .lineSpacing(4)
                    .multilineTextAlignment(.leading)
                    .fixedSize()
            }
            .padding(.horizontal, 13).padding(.vertical, 7)
            .background(.white.opacity(0.98), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .contentShape(RoundedRectangle(cornerRadius: 18))
        }
        .buttonStyle(.plain)
        .accessibilityHint("查看完整对话")
        .contextMenu {
            Button("复制完整回答") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(fullText, forType: .string)
            }
            Button("查看完整对话", action: open)
            Button("关闭", action: close)
        }
        .environment(\.colorScheme, .light)
        .onHover(perform: hover)
    }
}
