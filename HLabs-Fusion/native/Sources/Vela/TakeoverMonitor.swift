import Foundation
import AppKit
import ApplicationServices
import CoreGraphics
import VelaCore

/// Observes real pointer movement using a listen-only CGEvent tap. Synthetic
/// events posted by ActionExecutor carry CoordinateMapper.aiEventMagic in
/// eventSourceUserData and are ignored.
@MainActor
final class TakeoverMonitor {
    var onUserPointerMove: ((CGPoint) -> Void)?
    private(set) var isMonitoring = false
    private(set) var lastFailure: String?

    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var lastTriggerTime = Date.distantPast
    nonisolated(unsafe) private var lastTapPoint: CGPoint = .zero
    nonisolated(unsafe) private var lastTapNotify: TimeInterval = 0

    func start() {
        if isMonitoring { return }
        stop()
        let initialPoint = CGEvent(source: nil)?.location ?? .zero
        lastTapPoint = initialPoint
        lastTapNotify = 0
        let mask: CGEventMask = (1 << CGEventType.mouseMoved.rawValue)
            | (1 << CGEventType.leftMouseDragged.rawValue)
            | (1 << CGEventType.rightMouseDragged.rawValue)
            | (1 << CGEventType.otherMouseDragged.rawValue)
        let userInfo = Unmanaged.passUnretained(self).toOpaque()
        let callback: CGEventTapCallBack = { _, type, event, userInfo in
            guard let userInfo else { return Unmanaged.passUnretained(event) }
            let monitor = Unmanaged<TakeoverMonitor>.fromOpaque(userInfo).takeUnretainedValue()
            let magic = event.getIntegerValueField(.eventSourceUserData)
            let point = event.location
            if magic == CoordinateMapper.aiEventMagic {
                // Synthesized moves carry our magic marker and never trigger takeover.
                return Unmanaged.passUnretained(event)
            }
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                DispatchQueue.main.async { monitor.enableTapAgain() }
                return Unmanaged.passUnretained(event)
            }
            // Cheap pre-filter on the tap callback thread: mouse movement during
            // normal use generates hundreds of events/sec, and only moves after
            // an AI action should ever schedule main-queue work.
            let dx = point.x - monitor.lastTapPoint.x
            let dy = point.y - monitor.lastTapPoint.y
            let now = Date().timeIntervalSinceReferenceDate
            guard dx * dx + dy * dy >= 36, now - monitor.lastTapNotify >= 0.45 else {
                return Unmanaged.passUnretained(event)
            }
            monitor.lastTapPoint = point
            monitor.lastTapNotify = now
            DispatchQueue.main.async { monitor.considerUserMove(point) }
            return Unmanaged.passUnretained(event)
        }
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: userInfo
        ) else {
            lastFailure = "无法创建全局鼠标监听（需要辅助功能权限）"
            EventLog.shared.event("takeover.monitorUnavailable")
            return
        }
        eventTap = tap
        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        runLoopSource = source
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        isMonitoring = true
        lastFailure = nil
        EventLog.shared.event("takeover.monitorStarted")
    }

    func stop() {
        if let eventTap {
            CGEvent.tapEnable(tap: eventTap, enable: false)
            if let runLoopSource {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
            }
            self.runLoopSource = nil
            self.eventTap = nil
        }
        isMonitoring = false
    }

    private func enableTapAgain() {
        if let eventTap {
            CGEvent.tapEnable(tap: eventTap, enable: true)
        }
    }

    private func considerUserMove(_ point: CGPoint) {
        let now = Date()
        guard now.timeIntervalSince(lastTriggerTime) >= 0.45 else { return }
        lastTriggerTime = now
        onUserPointerMove?(point)
    }
}
