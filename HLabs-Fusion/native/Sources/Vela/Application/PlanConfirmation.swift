import AppKit
import VelaCore

@MainActor
final class PlanConfirmation {
    private weak var window: NSWindow?

    func cancel() {
        if let window, NSApp.modalWindow === window { NSApp.abortModal() }
    }

    func request(_ assessed: AssessedPlan) -> Bool {
        let hasDangerous = assessed.hasDangerousAction || !assessed.rejected.isEmpty
        let alert = NSAlert()
        alert.alertStyle = hasDangerous ? .critical : .warning
        alert.messageText = hasDangerous ? "允许 Jarvis 执行高风险操作？" : "允许 Jarvis 执行这个操作？"
        let actionLines = assessed.actions.enumerated().map { index, action in
            "\(index + 1). \(action.description)（\(assessed.risk(for: action).label)）"
        }.joined(separator: "\n")
        var text = (hasDangerous ? "以下步骤涉及高风险，只有你明确允许才会执行：\n\n" : "Jarvis 计划在你的 Mac 上执行：\n\n")
            + actionLines
        if !assessed.rejected.isEmpty {
            text += "\n\n有 \(assessed.rejected.count) 个步骤已被过滤，请确认剩余操作的顺序和目标。"
        }
        if hasDangerous {
            let reasons = assessed.actions.compactMap { action -> String? in
                guard assessed.risk(for: action) == .dangerous else { return nil }
                return assessed.assessments[action.id]?.reason
            }
            let uniqueReasons = Array(NSOrderedSet(array: reasons)) as? [String] ?? reasons
            if !uniqueReasons.isEmpty {
                text += "\n\n原因：" + uniqueReasons.prefix(2).joined(separator: "；")
            }
        }
        text += "\n\n执行中可移动鼠标暂停，或按 ⌥⌘. 紧急中断。"
        alert.informativeText = text
        if hasDangerous {
            // The default (Return) button is Cancel for high-risk steps; the
            // approving button must be explicitly clicked.
            alert.addButton(withTitle: "取消")
            let approve = alert.addButton(withTitle: "我了解风险，允许执行")
            approve.hasDestructiveAction = true
            approve.keyEquivalent = ""
        } else {
            alert.addButton(withTitle: "执行")
            let cancel = alert.addButton(withTitle: "取消")
            cancel.keyEquivalent = "\u{1b}"
        }
        window = alert.window
        defer { window = nil }
        NSApp.activate(ignoringOtherApps: true)
        let response = alert.runModal()
        return hasDangerous ? response == .alertSecondButtonReturn : response == .alertFirstButtonReturn
    }
}
