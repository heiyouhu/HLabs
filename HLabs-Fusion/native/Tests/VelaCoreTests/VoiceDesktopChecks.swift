import Foundation
import VelaCore

func checkVoiceDesktop() {
    group("Voice commands and desktop guidance")
    let command = ControlCommand("请帮我点击一下“登 录”按钮。")
    check(command?.guideOnly == false && command?.matches("登录") == true, "spoken click matches the entire button")
    check(command?.matches("登录并支付") == false, "button name must not be a substring")
    check(ControlCommand("输入“点击登录”") == nil, "dictation never becomes a button command")
    check(ControlCommand("点击登录然后输入文字") == nil, "compound request is not a single press")
    for phrase in ["指出登录按钮", "登录按钮在哪里？", "请标出登录按钮。", "点击登录按钮？"] {
        let hint = ControlCommand(phrase)
        check(hint?.guideOnly == true && hint?.matches("登录") == true, "only guide for \(phrase)")
    }
    let blank = [Int16](repeating: 0, count: 320)
    let quiet = [Int16](repeating: 115, count: 320)
    var detector = VoiceActivityDetector(pushToTalk: false)
    var start = 0, final = 0, partial = 0, peak = 0
    for i in 0..<78 {
        let frame = i < 16 || i >= 36 ? blank : (i.isMultiple(of: 3) ? quiet : quiet.map { $0 / 3 })
        for event in detector.process(frame) {
            switch event {
            case .speechBegan: start += 1
            case .final(let audio): final += 1; peak = Int(audio.max() ?? 0)
            case .partial: partial += 1
            case .level: break
            }
        }
    }
    check(start == 1 && final == 1 && peak > 115, "quiet short phrase gets one boosted final within 840 ms")
    check(partial == 0 && detector.finishStream().isEmpty, "no partial or duplicated voice result")
    var held = VoiceActivityDetector(pushToTalk: true)
    _ = held.process(Array(repeating: 0, count: 6000))
    check(held.finishPushToTalk().isEmpty, "silent push-to-talk never goes to recognition")
    _ = held.process(Array(repeating: 100, count: 9600))
    check(held.finishPushToTalk().isEmpty, "do not boost a steady low hum")
    _ = held.process(Array(repeating: 1700, count: 3500))
    check(held.finishPushToTalk().count == 4000, "pad short speech to gateway minimum")
    group("Compact voice replies")
    let first = "我可以操作电脑、查资料、整理文档和画图。"
    let second = "比如打开应用、搜索网页、编辑文件。"
    let third = "直接告诉我你想做什么就好。"
    check(ReplyPreview.pages(first + second + third, width: 348) == [first, second + "\n" + third],
          "complete opening sentence precedes two compact lines")
    check(ReplyPreview.pages("已打开 Grok Build。", width: 348) == ["已打开 Grok Build。"],
          "short completion stays one line")
    check(ReplyPreview.pages("  \n  ", width: 180).isEmpty, "no empty captions")
    let many = ReplyPreview.pages(String(repeating: "这里有一条很长的回答。", count: 80), width: 210)
    check(many.count == 3 && many.last?.hasSuffix("…") == true &&
          many.allSatisfy { $0.components(separatedBy: "\n").count <= 2 }, "long reply has bounded preview")
    let mixed = "先看这里👩‍💻，再选Grok Build。"
    let pages = ReplyPreview.pages(mixed, width: 85)
    check(pages.joined().filter { !$0.isWhitespace } == mixed.filter { !$0.isWhitespace },
          "preserve emoji and mixed scripts across narrow lines")
    group("Reply placement")
    let display = CGRect(x: -1600, y: -400, width: 1440, height: 810)
    let protected = CGRect(x: -1010, y: -100, width: 220, height: 180)
    var previous: CGRect?
    var contained = true
    var avoided = true
    for _ in 0..<300 {
        let frame = ReplyPlacement.frame(size: CGSize(width: 340, height: 90), in: display,
                                         avoiding: [protected], previous: previous)
        contained = contained && display.contains(frame)
        avoided = avoided && !frame.intersects(protected) && frame != previous
        previous = frame
    }
    check(contained, "random replies stay within negative-origin screens")
    check(avoided, "random replies avoid the target and previous origin")
    let small = CGRect(x: 40, y: 60, width: 250, height: 90)
    check(ReplyPlacement.frame(size: CGSize(width: 400,height: 130), in: small, avoiding: [small]) == small,
          "bounded placement on a crowded small display")
}
