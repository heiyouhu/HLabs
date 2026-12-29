import SwiftUI
import VelaCore

/// Draw in the coordinate space of the 2× Listening reference. The outer
/// contour drifts independently of the pointer, which stays legible at 1×.
struct FluidOrbView: View, Animatable {
    let state: AssistantState
    var level: Float
    var animatableData: Float {
        get { level }
        set { level = newValue }
    }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static var cloud: Path {
        Path { p in
            p.move(to: CGPoint(x: 65, y: 10))
            p.addCurve(to: CGPoint(x: 101, y: 42), control1: .init(x: 87, y: 3), control2: .init(x: 105, y: 19))
            p.addCurve(to: CGPoint(x: 89, y: 84), control1: .init(x: 117, y: 57), control2: .init(x: 110, y: 78))
            p.addCurve(to: CGPoint(x: 46, y: 100), control1: .init(x: 84, y: 107), control2: .init(x: 63, y: 113))
            p.addCurve(to: CGPoint(x: 9, y: 69), control1: .init(x: 24, y: 107), control2: .init(x: 5, y: 91))
            p.addCurve(to: CGPoint(x: 20, y: 24), control1: .init(x: -7, y: 55), control2: .init(x: -1, y: 30))
            p.addCurve(to: CGPoint(x: 65, y: 10), control1: .init(x: 24, y: 1), control2: .init(x: 49, y: -5))
            p.closeSubpath()
        }
    }

    static var pointer: Path {
        Path { p in
            p.move(to: .init(x: 40, y: 47))
            p.addCurve(to: .init(x: 49, y: 39), control1: .init(x: 38, y: 40), control2: .init(x: 43, y: 36))
            p.addLine(to: .init(x: 69, y: 46))
            p.addCurve(to: .init(x: 68, y: 60), control1: .init(x: 77, y: 49), control2: .init(x: 76, y: 58))
            p.addCurve(to: .init(x: 60, y: 67), control1: .init(x: 62, y: 61), control2: .init(x: 61, y: 62))
            p.addCurve(to: .init(x: 46, y: 67), control1: .init(x: 59, y: 76), control2: .init(x: 48, y: 76))
            p.closeSubpath()
        }
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion || state == .idle || state == .pausedByUser)) { timeline in
            let t = reduceMotion || state == .idle ? 0 : timeline.date.timeIntervalSinceReferenceDate
            Canvas { context, size in
                let unit = min(size.width, size.height) / 120
                context.translateBy(x: size.width / 2, y: size.height / 2)
                let energy = state == .listening ? min(1, max(0, (Double(level) - 0.06) / 0.43)) : 0
                let blue = state == .speaking ? 0.9 + 0.1 * sin(t * 4.5) : sqrt(energy)
                let breathing = reduceMotion ? 1 : 1 + 0.01 * sin(t * 2.1) + 0.024 * blue
                context.scaleBy(x: unit * breathing, y: unit * breathing)
                let busy = state == .thinking || state == .working
                var body = context
                body.rotate(by: .radians(busy ? t * 0.64 : 0.08 * sin(t * 1.45)))
                body.translateBy(x: -55, y: -54)
                let path = Self.cloud
                let center = CGPoint(x: 55 + 6 * sin(t), y: 55 + 4 * sin(t * 1.3))
                body.drawLayer { layer in
                    layer.addFilter(.shadow(color: .black.opacity(0.17), radius: 4, y: 2))
                    layer.fill(path, with: .color(.white.opacity(0.94)))
                }
                body.fill(path, with: .linearGradient(Gradient(colors: [
                    Color(hex: 0xD6EBFD), Color(hex: 0xB1D6F1), Color(hex: 0xB0BFDF), Color(hex: 0xD7E5F7)
                ]), startPoint: .init(x: 33, y: 4), endPoint: .init(x: 75, y: 104)))
                body.fill(path, with: .radialGradient(Gradient(colors: [
                    Color(hex: busy ? 0x558BD9 : 0x7394AE).opacity(0.58),
                    Color(hex: 0x829CC9).opacity(0.24), .white.opacity(0.09), .white.opacity(0.78)
                ]), center: center, startRadius: 10, endRadius: 55))
                if blue > 0 {
                    var voice = body
                    voice.opacity = blue
                    voice.fill(path, with: .linearGradient(Gradient(colors: [
                        Color(hex: 0x92EDFF), Color(hex: 0x50C9FF), Color(hex: 0x52A3FF)
                    ]), startPoint: .init(x: 45, y: 5), endPoint: .init(x: 60, y: 100)))
                    voice.fill(path, with: .radialGradient(Gradient(colors: [
                        Color(hex: 0x3483FF).opacity(0.54), .clear
                    ]), center: CGPoint(x: center.x + 9, y: 84), startRadius: 1, endRadius: 47))
                }
                body.drawLayer { layer in
                    layer.clip(to: path)
                    layer.addFilter(.blur(radius: 4))
                    layer.stroke(path, with: .color(.white.opacity(0.85)), lineWidth: 8)
                }
                body.stroke(path, with: .color(.white.opacity(0.94)), style: StrokeStyle(lineWidth: 2.4, lineJoin: .round))
                body.stroke(path, with: .color(.black.opacity(0.12)), lineWidth: 0.65)
                context.rotate(by: .degrees(state == .working ? 12 * sin(t * 2) : 0))
                context.translateBy(x: -55, y: -54)
                let dark = busy || state == .idle
                context.fill(Self.pointer, with: .linearGradient(Gradient(colors: [
                    Color(hex: dark ? 0x244C80 : 0x414E5A), Color(hex: dark ? 0x183561 : 0x323A48)
                ]), startPoint: .init(x: 55, y: 39), endPoint: .init(x: 55, y: 74)))
                if blue > 0 {
                    context.fill(Self.pointer, with: .color(Color(hex: 0x1D4260).opacity(blue)))
                }
            }
        }
        .accessibilityHidden(true)
    }
}
