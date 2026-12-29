import CoreGraphics
import Foundation
import VelaCore

func checkReplanning() {
    group("Replanning")
    var retries = ReplanState()
    let target: [String: JSONValue] = ["nx": .number(0.5), "ny": .number(0.3)]
    let click = action(.click, target)
    let previous = PlanAttempt(description: "target", nx: 0.5, ny: 0.3)
    check(!retries.repeatsUnchangedClick(in: [click]), "first click has no prior attempt")
    check(retries.advance(after: previous), "first failed click allows replanning")
    let replan = policy.assess(plan: makePlan([click]), context: safari, userText: "点击")
    check(policy.needsConfirmation(for: replan, autoApproveNonDangerous: false), "replanned click requires confirmation")
    check(retries.repeatsUnchangedClick(in: replan.actions), "confirmed actions are checked against the same turn")
    let nearby = action(.rightClick, ["nx": .number(0.51), "ny": .number(0.29)])
    check(retries.repeatsUnchangedClick(in: [action(.move, target), nearby]), "a later step cannot repeat a nearby click")
    check(!retries.repeatsUnchangedClick(in: [action(.move, target)]), "cursor motion is not a click")
    let another = action(.doubleClick, ["nx": .number(0.55), "ny": .number(0.3)])
    check(!retries.repeatsUnchangedClick(in: [another]), "a different target is allowed")
    check(retries.advance(after: nil) && retries.depth == 2 && retries.attempts == [previous],
          "an execution error consumes a retry without dropping click history")
    check(!retries.advance(after: previous) && retries.depth == 2 && retries.attempts.count == 1,
          "third retry is rejected without mutating history")
    check(ReplanState().canRetry && ReplanState().attempts.isEmpty, "new user turn starts independently")
}

func checkSpeechProcessing() {
    group("Voice activity detection")
    let start = Date(timeIntervalSince1970: 0)
    let silence = [Int16](repeating: 0, count: 640)
    let signal = [Int16](repeating: 1500, count: 640)
    var detector = VoiceActivityDetector(pushToTalk: false, emitPartials: true)
    var starts = 0
    var partials = 0
    var finals: [[Int16]] = []
    var tick = 0
    func feed(_ chunk: [Int16], count: Int) {
        for _ in 0..<count {
            let now = start.addingTimeInterval(Double(tick) * 0.04)
            tick += 1
            for event in detector.process(chunk, now: now) {
                switch event {
                case .speechBegan: starts += 1
                case .partial: partials += 1
                case .final(let samples): finals.append(samples)
                case .level: break
                }
            }
        }
    }
    feed(silence, count: 25)
    check(starts == 0 && finals.isEmpty, "silence never starts dictation")
    feed(signal, count: 1)
    check(starts == 0, "one noisy buffer is ignored")
    feed(signal, count: 39)
    check(starts == 1 && partials == 1, "sustained speech emits a throttled partial")
    feed(silence, count: 22)
    check(finals.isEmpty, "short pause does not end the utterance")
    feed(silence, count: 10)
    check(finals.count == 1 && finals[0].contains(1500), "trailing silence finalizes exactly once")
    check(detector.finishStream().isEmpty, "stream ending after silence does not duplicate the final")
    feed(silence, count: 25)
    check(detector.finishStream().isEmpty, "silent file has no speech to submit")
    feed(signal, count: 40)
    feed(silence, count: 25)
    check(finals.count == 1 && detector.finishStream().contains(1500), "end of file flushes speech after only one second of silence")
    check(detector.finishStream().isEmpty, "a second stream drain cannot repeat speech")
    feed(signal, count: 500)
    check(finals.count == 2, "long dictation splits at 20 seconds")
    var held = VoiceActivityDetector(pushToTalk: true)
    _ = held.process(signal)
    check(held.finishPushToTalk().isEmpty, "short push-to-talk is discarded")
    for _ in 0..<8 { _ = held.process(signal) }
    check(held.finishPushToTalk().count == 5120 && held.finishPushToTalk().isEmpty,
          "release drains one utterance and clears its buffer")
    let wav = WAVEncoder.encodePCM16(samples: [1, -2])
    check(wav.count == 48 && wav.prefix(4) == Data("RIFF".utf8) && wav.suffix(4) == Data([1, 0, 254, 255]),
          "16-bit sample bytes follow a 44-byte WAV header")
}

@MainActor
func checkPointerCancellation() async {
    group("Pointer release on cancellation")
    for button in [CGMouseButton.left, .right] {
        var events: [CGEventType] = []
        let task = Task { @MainActor in
            try await PointerGesture.click(at: .zero, button: button, count: 1) { type, _, _, _ in
                events.append(type)
                if events.count == 1 { withUnsafeCurrentTask { $0?.cancel() } }
            }
        }
        let result = await task.result
        let expected: [CGEventType] = button == .left ? [.leftMouseDown, .leftMouseUp] : [.rightMouseDown, .rightMouseUp]
        check(task.isCancelled && events == expected, "cancelled button \(button.rawValue) still releases")
        if case .success = result { check(false, "click cancellation must propagate") }
    }
    var events: [(CGEventType, CGPoint)] = []
    let target = CGPoint(x: 100, y: 100)
    let task = Task { @MainActor in
        try await PointerGesture.drag(from: .zero, to: target, durationMs: 100, interrupted: { false }) { type, point, _, _ in
            events.append((type, point))
            if type == .leftMouseDragged { withUnsafeCurrentTask { $0?.cancel() } }
        }
    }
    _ = await task.result
    check(task.isCancelled && events.map(\.0) == [.leftMouseDown, .leftMouseDragged, .leftMouseUp]
          && events[2].1 == events[1].1 && events[2].1 != target, "interrupted drag releases at the last posted location")
    events = []
    do {
        try await PointerGesture.drag(from: .zero, to: target, durationMs: 100, interrupted: { true }) { type, point, _, _ in
            events.append((type, point))
        }
        check(false, "takeover must interrupt dragging")
    } catch {
        check(events.map(\.0) == [.leftMouseDown, .leftMouseUp], "takeover during press prevents further movement")
    }
}
