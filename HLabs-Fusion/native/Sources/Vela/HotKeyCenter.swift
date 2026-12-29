import Foundation
import Carbon.HIToolbox
import VelaCore

final class HotKeyCenter {
    enum Action: UInt32, CaseIterable {
        case emergencyStop = 1
        case pushToTalk = 2
        case togglePanel = 3
        case selectRegion = 4
        case readScreen = 5
        case history = 6
    }

    static let shared = HotKeyCenter()
    static let signature: OSType = 0x56454C41 // 'VELA'

    var onPressed: ((Action) -> Void)?
    var onReleased: ((Action) -> Void)?

    private var handlerRef: EventHandlerRef?
    private var hotKeyRefs: [EventHotKeyRef] = []
    private var installed = false

    private init() {}

    func install(allowPushToTalk: Bool) {
        guard !installed else { return }
        installed = true
        var eventTypes = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased))
        ]
        let callback: EventHandlerUPP = { _, event, userData in
            guard let event, let userData else { return OSStatus(eventNotHandledErr) }
            let center = Unmanaged<HotKeyCenter>.fromOpaque(userData).takeUnretainedValue()
            var hotKeyID = EventHotKeyID()
            let status = GetEventParameter(
                event,
                EventParamName(kEventParamDirectObject),
                EventParamType(typeEventHotKeyID),
                nil,
                MemoryLayout<EventHotKeyID>.size,
                nil,
                &hotKeyID
            )
            guard status == noErr, hotKeyID.signature == HotKeyCenter.signature,
                  let action = HotKeyCenter.Action(rawValue: hotKeyID.id) else {
                return OSStatus(eventNotHandledErr)
            }
            let kind = GetEventKind(event)
            DispatchQueue.main.async {
                if kind == UInt32(kEventHotKeyPressed) { center.onPressed?(action) }
                else if kind == UInt32(kEventHotKeyReleased) { center.onReleased?(action) }
            }
            return noErr
        }
        InstallEventHandler(
            GetApplicationEventTarget(),
            callback,
            eventTypes.count,
            &eventTypes,
            Unmanaged.passUnretained(self).toOpaque(),
            &handlerRef
        )

        // ⌥⌘. — emergency stop. ⌃⌥Space — hold to talk. ⌃⌥V — hide/show.
        // ⌃⌥R — select a screen region.
        register(.emergencyStop, keyCode: UInt32(kVK_ANSI_Period), modifiers: UInt32(optionKey | cmdKey))
        if allowPushToTalk {
            register(.pushToTalk, keyCode: UInt32(kVK_Space), modifiers: UInt32(controlKey | optionKey))
        }
        register(.togglePanel, keyCode: UInt32(kVK_ANSI_V), modifiers: UInt32(controlKey | optionKey))
        register(.selectRegion, keyCode: UInt32(kVK_ANSI_R), modifiers: UInt32(controlKey | optionKey))
        register(.readScreen, keyCode: UInt32(kVK_ANSI_S), modifiers: UInt32(controlKey | optionKey))
        register(.history, keyCode: UInt32(kVK_ANSI_L), modifiers: UInt32(controlKey | optionKey))
    }

    private func register(_ action: Action, keyCode: UInt32, modifiers: UInt32) {
        var reference: EventHotKeyRef?
        let hotKeyID = EventHotKeyID(signature: HotKeyCenter.signature, id: action.rawValue)
        let status = RegisterEventHotKey(keyCode, modifiers, hotKeyID, GetApplicationEventTarget(), 0, &reference)
        if status == noErr, let reference {
            hotKeyRefs.append(reference)
            EventLog.shared.event("hotkey.registered", ["action": String(describing: action)])
        } else {
            EventLog.shared.event("hotkey.registrationFailed", ["action": String(describing: action), "status": Int(status)])
        }
    }

    func uninstall() {
        for reference in hotKeyRefs { UnregisterEventHotKey(reference) }
        hotKeyRefs.removeAll()
        if let handlerRef {
            RemoveEventHandler(handlerRef)
            self.handlerRef = nil
        }
        installed = false
    }
}
