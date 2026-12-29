import SwiftUI
import AppKit
import VelaCore

struct CursorLayerView: View {
    @ObservedObject var model: CursorOverlayModel
    let screenCGOrigin: CGPoint
    let screenSize: CGSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 45.0, paused: reduceMotion || model.position == nil)) { timeline in
            Canvas { context, _ in
                let now = timeline.date.timeIntervalSinceReferenceDate
                draw(context: &context, now: now)
            }
        }
        .allowsHitTesting(false)
    }

    private func draw(context: inout GraphicsContext, now: TimeInterval) {
        guard let global = model.position else { return }
        let local = CGPoint(x: global.x - screenCGOrigin.x, y: global.y - screenCGOrigin.y)
        let canvasBounds = CGRect(origin: .zero, size: screenSize)
        guard canvasBounds.insetBy(dx: -90, dy: -90).contains(local) else { return }

        // Anchor the tip of the same rounded pointer used inside the cloud.
        let scale: CGFloat = model.pressed ? 0.51 : 0.62
        var pointer = context
        pointer.translateBy(x: local.x, y: local.y)
        pointer.scaleBy(x: scale, y: scale)
        pointer.translateBy(x: -41, y: -40)
        pointer.drawLayer { layer in
            layer.addFilter(.shadow(color: .black.opacity(0.25), radius: 4, y: 2))
            layer.stroke(FluidOrbView.pointer, with: .color(.white), lineWidth: 5)
            layer.fill(FluidOrbView.pointer, with: .linearGradient(
                Gradient(colors: [Color(hex: 0x286CE3), Color(hex: 0x65A6FF)]),
                startPoint: .init(x: 43, y: 42), endPoint: .init(x: 65, y: 67)))
        }

        // Ripple animation.
        if let started = model.rippleStarted, let rippleGlobal = model.rippleAt {
            let rippleLocal = CGPoint(x: rippleGlobal.x - screenCGOrigin.x, y: rippleGlobal.y - screenCGOrigin.y)
            let age = reduceMotion ? 1 : now - started.timeIntervalSinceReferenceDate
            if age >= 0, age <= 0.62 {
                let progress = CGFloat(age / 0.62)
                let eased = 1 - pow(1 - progress, 2.2)
                for (delay, scale) in [(0.0, 1.0), (0.14, 0.78)] {
                    let localProgress = max(0, min(1, (progress - delay) / (1 - delay)))
                    guard localProgress > 0 else { continue }
                    let r = 10 + eased * 44 * scale
                    let alpha = (1 - localProgress) * 0.80
                    context.stroke(
                        Path(ellipseIn: CGRect(x: rippleLocal.x - r, y: rippleLocal.y - r, width: r * 2, height: r * 2)),
                        with: .color(AnnotationTint.cyan.color.opacity(alpha)),
                        lineWidth: 2.4 - localProgress * 1.2
                    )
                }
            }
        }

        if let label = model.label, !label.isEmpty {
            drawCursorLabel(&context, text: label, around: local, canvas: canvasBounds)
        }
    }

    private func drawCursorLabel(_ context: inout GraphicsContext, text: String, around point: CGPoint, canvas: CGRect) {
        let resolved = context.resolve(
            Text(String(text.prefix(19)))
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundColor(VelaTheme.ink)
        )
        let measured = resolved.measure(in: CGSize(width: 235, height: 40))
        let width = min(max(measured.width + 22, 54), 258)
        let height: CGFloat = 26
        var x = point.x + 25
        if x + width > canvas.maxX - 12 { x = point.x - width - 25 }
        x = max(8, min(x, canvas.maxX - width - 8))
        let y = max(8, point.y - 45)
        let rect = CGRect(x: x, y: y, width: width, height: height)
        let path = Path(roundedRect: rect, cornerRadius: 13, style: .circular)
        context.drawLayer { layer in
            layer.addFilter(.shadow(color: .black.opacity(0.17), radius: 8, x: 0, y: 3))
            layer.fill(path, with: .color(Color.white.opacity(0.95)))
        }
        context.fill(path, with: .color(Color.white.opacity(0.95)))
        context.stroke(path, with: .color(VelaTheme.line), lineWidth: 0.7)
        context.draw(resolved, at: CGPoint(x: rect.midX, y: rect.midY), anchor: .center)
    }
}

struct AnnotationLayerView: View {
    @ObservedObject var model: AnnotationOverlayModel
    let screenCGOrigin: CGPoint
    let screenSize: CGSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion || model.marks.isEmpty)) { timeline in
            Canvas { context, _ in
                let now = timeline.date
                let time = reduceMotion ? 0 : now.timeIntervalSinceReferenceDate
                let canvas = CGRect(origin: .zero, size: screenSize)
                if let region = model.pinnedRegion {
                    drawPinnedRegion(&context, region: region, canvas: canvas, time: time)
                }
                for mark in model.marks {
                    let age = now.timeIntervalSince(mark.createdAt)
                    guard age >= 0, age <= mark.duration else { continue }
                    let fadeIn = min(1.0, age / 0.13)
                    let fadeOut = min(1.0, max(0.0, (mark.duration - age) / 0.32))
                    let alpha = CGFloat(fadeIn * fadeOut)
                    var localContext = context
                    localContext.opacity = reduceMotion ? 1 : alpha
                    draw(mark, context: &localContext, canvas: canvas, time: time)
                }
            }
        }
        .allowsHitTesting(false)
    }

    private func draw(_ mark: AnnotationMark, context: inout GraphicsContext, canvas: CGRect, time: TimeInterval) {
        let tint = mark.tint.color
        switch mark.kind {
        case .box(let globalRect):
            let rect = globalRect.offsetBy(dx: -screenCGOrigin.x, dy: -screenCGOrigin.y)
            guard rect.intersects(canvas.insetBy(dx: -120, dy: -120)) else { return }
            let path = Path(roundedRect: rect, cornerRadius: 12, style: .continuous)
            context.fill(path, with: .color(tint.opacity(0.06)))
            context.stroke(path, with: .color(.white.opacity(0.88)), lineWidth: 4.5)
            context.stroke(path, with: .color(tint), lineWidth: 2.5)
            if let text = mark.text, !text.isEmpty {
                drawLabel(&context, text: text, anchor: CGPoint(x: rect.minX + 4, y: rect.maxY + 9), above: false, tint: tint, canvas: canvas)
            }
        case .arrow(let fromGlobal, let toGlobal):
            let from = CGPoint(x: fromGlobal.x - screenCGOrigin.x, y: fromGlobal.y - screenCGOrigin.y)
            let to = CGPoint(x: toGlobal.x - screenCGOrigin.x, y: toGlobal.y - screenCGOrigin.y)
            guard CGRect(origin: .zero, size: screenSize).insetBy(dx: -200, dy: -200).contains(from) || CGRect(origin: .zero, size: screenSize).insetBy(dx: -200, dy: -200).contains(to) else { return }
            let dx = to.x - from.x
            let dy = to.y - from.y
            let length = max(1, sqrt(dx * dx + dy * dy))
            let bend = min(62, max(22, length * 0.16))
            let normal = CGPoint(x: -dy / length, y: dx / length)
            let control = CGPoint(x: (from.x + to.x) / 2 + normal.x * bend, y: (from.y + to.y) / 2 + normal.y * bend)
            var path = Path()
            path.move(to: from)
            path.addQuadCurve(to: to, control: control)
            context.stroke(path, with: .color(.white.opacity(0.9)), style: StrokeStyle(lineWidth: 5, lineCap: .round))
            context.stroke(path, with: .color(tint), style: StrokeStyle(lineWidth: 3, lineCap: .round))

            let angle = atan2(to.y - control.y, to.x - control.x)
            let tip = to
            let headLength: CGFloat = 15
            let headSpread: CGFloat = 0.45
            var head = Path()
            head.move(to: tip)
            head.addLine(to: CGPoint(x: tip.x - cos(angle - headSpread) * headLength, y: tip.y - sin(angle - headSpread) * headLength))
            head.addLine(to: CGPoint(x: tip.x - cos(angle) * headLength * 0.62, y: tip.y - sin(angle) * headLength * 0.62))
            head.addLine(to: CGPoint(x: tip.x - cos(angle + headSpread) * headLength, y: tip.y - sin(angle + headSpread) * headLength))
            head.closeSubpath()
            context.fill(head, with: .color(tint))
            context.stroke(head, with: .color(tint.opacity(0.95)), lineWidth: 1.2)

            let anchor = CGPoint(x: control.x + normal.x * 16, y: control.y + normal.y * 16)
            if let text = mark.text, !text.isEmpty {
                drawLabel(&context, text: text, anchor: anchor, above: false, tint: tint, canvas: canvas)
            }
        case .point(let globalPoint):
            let point = CGPoint(x: globalPoint.x - screenCGOrigin.x, y: globalPoint.y - screenCGOrigin.y)
            guard CGRect(origin: .zero, size: screenSize).insetBy(dx: -40, dy: -40).contains(point) else { return }
            let pulse = 0.5 + 0.5 * sin(time * 3.2)
            let outer: CGFloat = 26 + CGFloat(pulse) * 5
            context.stroke(Path(ellipseIn: CGRect(x: point.x - outer, y: point.y - outer, width: outer * 2, height: outer * 2)), with: .color(tint.opacity(0.5)), lineWidth: 1.8)
            context.fill(Path(ellipseIn: CGRect(x: point.x - 8, y: point.y - 8, width: 16, height: 16)), with: .color(tint.opacity(0.30)))
            context.stroke(Path(ellipseIn: CGRect(x: point.x - 11, y: point.y - 11, width: 22, height: 22)), with: .color(.white.opacity(0.95)), lineWidth: 2.0)
            if let text = mark.text, !text.isEmpty {
                drawLabel(&context, text: text, anchor: CGPoint(x: point.x + 28, y: point.y - 37), above: false, tint: tint, canvas: canvas)
            }
        case .label(let globalOrigin, let text):
            let origin = CGPoint(x: globalOrigin.x - screenCGOrigin.x, y: globalOrigin.y - screenCGOrigin.y)
            guard CGRect(origin: .zero, size: screenSize).insetBy(dx: -260, dy: -50).contains(origin) else { return }
            drawLabel(&context, text: text, anchor: origin, above: false, tint: tint, canvas: canvas)
        }
    }

    private func drawPinnedRegion(_ context: inout GraphicsContext, region globalRect: CGRect, canvas: CGRect, time: TimeInterval) {
        let rect = globalRect.offsetBy(dx: -screenCGOrigin.x, dy: -screenCGOrigin.y)
        guard rect.intersects(canvas) else { return }
        let path = Path(roundedRect: rect, cornerRadius: 9, style: .continuous)
        context.fill(path, with: .color(AnnotationTint.cyan.color.opacity(0.035)))
        context.stroke(path, with: .color(AnnotationTint.cyan.color.opacity(0.78)), style: StrokeStyle(lineWidth: 1.7, lineCap: .round, dash: [7, 5], dashPhase: -CGFloat(time * 10)))
        drawLabel(&context, text: "区域焦点", anchor: CGPoint(x: rect.minX, y: rect.minY - 34), above: false, tint: AnnotationTint.cyan.color, canvas: canvas)
    }

    private func drawLabel(_ context: inout GraphicsContext, text: String, anchor: CGPoint, above: Bool, tint: Color, canvas: CGRect) {
        let resolved = context.resolve(
            Text(String(text.prefix(23)))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundColor(VelaTheme.ink)
        )
        let measured = resolved.measure(in: CGSize(width: 320, height: 44))
        let width = min(max(measured.width + 22, 48), 340)
        let height: CGFloat = 27
        var x = anchor.x
        var y = anchor.y
        if above { y = anchor.y - height }
        x = max(8, min(x, canvas.maxX - width - 8))
        y = max(8, min(y, canvas.maxY - height - 8))
        let rect = CGRect(x: x, y: y, width: width, height: height)
        let path = Path(roundedRect: rect, cornerRadius: 13.5, style: .circular)
        context.drawLayer { layer in
            layer.addFilter(.shadow(color: .black.opacity(0.24), radius: 8, x: 0, y: 3))
            layer.fill(path, with: .color(Color.white.opacity(0.97)))
        }
        context.stroke(path, with: .color(VelaTheme.line), lineWidth: 0.7)
        context.fill(Path(ellipseIn: CGRect(x: rect.minX + 7, y: rect.midY - 2.3, width: 4.6, height: 4.6)), with: .color(tint))
        let textX = rect.minX + 17 + (min(measured.width, width - 26)) / 2
        context.draw(resolved, at: CGPoint(x: textX, y: rect.midY), anchor: .center)
    }
}

// MARK: - Region selection (AppKit for precise mouse/keyboard handling)

final class RegionSelectionNSView: NSView {
    var onComplete: ((CGRect?) -> Void)?
    private var startPoint: CGPoint? // top-left local coordinates
    private var currentPoint: CGPoint?
    private var finished = false

    override var acceptsFirstResponder: Bool { true }
    override var isOpaque: Bool { false }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .crosshair)
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        let point = topLeftPoint(event)
        startPoint = point
        currentPoint = point
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        guard startPoint != nil else { return }
        currentPoint = topLeftPoint(event)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard let startPoint else { return }
        currentPoint = topLeftPoint(event)
        let rect = selectionRect(start: startPoint, current: currentPoint ?? startPoint)
        needsDisplay = true
        if rect.width >= 16, rect.height >= 16 {
            finish(rect)
        } else {
            self.startPoint = nil
            self.currentPoint = nil
            needsDisplay = true
        }
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 {
            finish(nil)
        } else {
            super.keyDown(with: event)
        }
    }

    override func cancelOperation(_ sender: Any?) {
        finish(nil)
    }

    override func rightMouseDown(with event: NSEvent) {
        finish(nil)
    }

    private func finish(_ rect: CGRect?) {
        guard !finished else { return }
        finished = true
        onComplete?(rect)
    }

    private func topLeftPoint(_ event: NSEvent) -> CGPoint {
        let local = convert(event.locationInWindow, from: nil)
        return CGPoint(x: local.x, y: bounds.height - local.y)
    }

    private func selectionRect(start: CGPoint, current: CGPoint) -> CGRect {
        CGRect(x: min(start.x, current.x), y: min(start.y, current.y), width: abs(current.x - start.x), height: abs(current.y - start.y))
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        let full = bounds
        let selection: CGRect? = {
            guard let start = startPoint, let current = currentPoint else { return nil }
            let rect = selectionRect(start: start, current: current)
            return rect.width > 1 && rect.height > 1 ? rect : nil
        }()

        // Dim everything except the selection using an even-odd path.
        let dim = NSBezierPath(rect: full)
        if let selection {
            let appKitRect = CGRect(x: selection.minX, y: full.height - selection.maxY, width: selection.width, height: selection.height)
            dim.appendRect(appKitRect)
        }
        dim.windingRule = .evenOdd
        NSColor(calibratedRed: 0.02, green: 0.05, blue: 0.11, alpha: 0.42).setFill()
        dim.fill()

        if let selection {
            let appKitRect = CGRect(x: selection.minX, y: full.height - selection.maxY, width: selection.width, height: selection.height).insetBy(dx: 0.5, dy: 0.5)
            let path = NSBezierPath(roundedRect: appKitRect, xRadius: 8, yRadius: 8)
            context.saveGState()
            context.setShadow(offset: .zero, blur: 16, color: NSColor(calibratedRed: 0.12, green: 0.36, blue: 0.75, alpha: 0.22).cgColor)
            NSColor(calibratedRed: 0.22, green: 0.51, blue: 0.91, alpha: 1).setStroke()
            path.lineWidth = 2.2
            path.stroke()
            context.restoreGState()
            NSColor.white.withAlphaComponent(0.9).setStroke()
            let inner = NSBezierPath(roundedRect: appKitRect.insetBy(dx: 2.5, dy: 2.5), xRadius: 6, yRadius: 6)
            inner.lineWidth = 0.8
            inner.stroke()

            // Corner handles.
            for point in [
                CGPoint(x: appKitRect.minX, y: appKitRect.minY), CGPoint(x: appKitRect.maxX, y: appKitRect.minY),
                CGPoint(x: appKitRect.minX, y: appKitRect.maxY), CGPoint(x: appKitRect.maxX, y: appKitRect.maxY)
            ] {
                let dot = NSBezierPath(ovalIn: CGRect(x: point.x - 3.5, y: point.y - 3.5, width: 7, height: 7))
                NSColor.white.setFill()
                dot.fill()
                NSColor(calibratedRed: 0.22, green: 0.51, blue: 0.91, alpha: 1).setStroke()
                dot.lineWidth = 1.4
                dot.stroke()
            }

            let sizeText = "\(Int(selection.width)) × \(Int(selection.height))"
            let attributes: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: NSColor(calibratedRed: 0.06, green: 0.11, blue: 0.20, alpha: 1)
            ]
            let textSize = (sizeText as NSString).size(withAttributes: attributes)
            let badgeWidth = textSize.width + 20
            let badgeY: CGFloat = appKitRect.maxY + 10 > full.height - 34 ? appKitRect.minY - 34 : appKitRect.maxY + 10
            let badgeX = max(8, min(appKitRect.minX, full.width - badgeWidth - 8))
            let badgeRect = CGRect(x: badgeX, y: badgeY, width: badgeWidth, height: 25)
            NSColor(calibratedRed: 1, green: 1, blue: 1, alpha: 0.96).setFill()
            NSBezierPath(roundedRect: badgeRect, xRadius: 12.5, yRadius: 12.5).fill()
            (sizeText as NSString).draw(at: CGPoint(x: badgeRect.minX + 10, y: badgeRect.minY + 5), withAttributes: attributes)
        }

        // Top hint pill.
        let hint = selection == nil ? "拖动选择区域     Esc 取消" : "松开鼠标，解读选区"
        let hintAttributes: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: 13, weight: .medium),
            .foregroundColor: NSColor(calibratedRed: 0.07, green: 0.13, blue: 0.22, alpha: 1)
        ]
        let hintSize = (hint as NSString).size(withAttributes: hintAttributes)
        let pillRect = CGRect(x: (full.width - hintSize.width - 36) / 2, y: full.height - 62, width: hintSize.width + 36, height: 34)
        NSColor(calibratedRed: 1, green: 1, blue: 1, alpha: 0.95).setFill()
        NSBezierPath(roundedRect: pillRect, xRadius: 17, yRadius: 17).fill()
        (hint as NSString).draw(at: CGPoint(x: pillRect.minX + 18, y: pillRect.minY + 8), withAttributes: hintAttributes)
    }
}
