import AppKit
import AVFoundation
import VelaCore

extension AppModel {
    func toggleListening() {
        if continuousListening || (speech.isCapturing && state != .thinking && state != .working) {
            stopListening()
        } else {
            startContinuousListening()
        }
    }

    func startContinuousListening(fromJarvisIcon: Bool = false) {
        // Fusion.startVoice owns the cancellable model warm-up for an icon click.
        guard !Fusion.shared.enabled || (fromJarvisIcon && isFloatingVisible) else { return }
        guard health?.speechReady == true else {
            appendAssistant("语音识别尚未就绪，请稍后再试或在设置中检查本地模型。", isError: true)
            return
        }
        if state.isBusy { cancelCurrentTurn() }
        activeVoiceSourceIsPushToTalk = false
        state = .listening
        activityText = "持续监听中 · 直接说话即可"
        continuousListening = true
        speech.startContinuousListening()
        refreshPermissions()
        EventLog.shared.event("listening.started", ["mode": "continuous"])
    }

    func stopListening() {
        Fusion.shared.cancelVoiceRequest()
        continuousListening = false
        activeVoiceSourceIsPushToTalk = false
        speech.stopListening()
        if !state.isBusy {
            enterRest(activity: "已停止聆听")
        }
        EventLog.shared.event("listening.stopped")
    }

    func beginPushToTalk() {
        guard !Fusion.shared.enabled else { return }
        guard health?.speechReady == true else {
            onReply?("语音识别尚未就绪，请稍后再试。", true)
            return
        }
        let wasContinuous = continuousListening || speech.isCapturing
        if wasContinuous {
            continuousListening = false
            speech.stopListening()
        }
        activeVoiceSourceIsPushToTalk = true
        if state == .working {
            pauseByUser(reason: "voice")
        } else if state == .thinking || state == .awaitingConfirmation {
            cancelCurrentTurn()
        }
        state = .listening
        activityText = "正在聆听 · 松开快捷键后发送"
        speech.beginPushToTalk()
        refreshPermissions()
        EventLog.shared.event("listening.started", ["mode": "pushToTalk"])
    }

    func endPushToTalk() {
        guard activeVoiceSourceIsPushToTalk else { return }
        activityText = "正在识别你的语音…"
        state = .transcribing
        speech.endPushToTalk()
        EventLog.shared.event("listening.ended", ["mode": "pushToTalk"])
    }

    func handleUserPointerMove() {
        guard state == .working, !isPausedByUser else { return }
        pauseByUser(reason: "mouse")
    }

    func handleSpeechEnergy() {
        // Only explicit voice commands ("停止"/"继续") or PTT interrupt thinking;
        // background speech/noise while the model thinks must not cancel it.
        if settings.speakReplies, state == .speaking {
            speech.stopSpeaking()
            state = .listening
            activityText = "正在听你说…"
            EventLog.shared.event("speech.bargeIn")
        }
    }

    // MARK: Voice transcript routing

    func handleVoiceFinal(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let wasPushToTalk = activeVoiceSourceIsPushToTalk
        activeVoiceSourceIsPushToTalk = false

        // Stopping an active task never requires repeating a wake word.
        if state.isBusy && !wasPushToTalk && isStopCommand(text) {
            enqueueUserText(text, source: .voice)
            return
        }
        if settings.wakeWordEnabled, !wasPushToTalk {
            let stripped = stripWakeWord(from: text)
            if let stripped {
                let command = stripped.isEmpty ? nil : stripped
                followUpExpiresAt = Date().addingTimeInterval(25)
                guard let command else {
                    guard !state.isBusy else { return }
                    state = .listening
                    activityText = "我在，请说指令"
                    EventLog.shared.event("wake.detected")
                    return
                }
                enqueueUserText(command, source: .voice)
            } else if let expires = followUpExpiresAt, expires > Date() {
                followUpExpiresAt = Date().addingTimeInterval(25)
                enqueueUserText(text, source: .voice)
            } else {
                if continuousListening && !state.isBusy {
                    state = .listening
                    activityText = "说“\(settings.wakeWord)”唤醒我"
                } else if !state.isBusy {
                    enterRest(activity: "说“\(settings.wakeWord)”唤醒我")
                }
                EventLog.shared.event("wake.ignoredUtterance")
            }
        } else {
            if settings.wakeWordEnabled, wasPushToTalk { followUpExpiresAt = Date().addingTimeInterval(25) }
            enqueueUserText(text, source: .voice)
        }
    }

    private func stripWakeWord(from text: String) -> String? {
        let wake = settings.wakeWord.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !wake.isEmpty else { return nil }
        let names: [String]
        switch wake {
        case "jarvis": names = [wake, "贾维斯"]
        case "vela": names = [wake, "维拉", "薇拉", "维啦"]
        default: names = [wake]
        }
        let variants = names.flatMap { name in ["嘿 ", "嘿", "嘿，", "hi ", "hey ", "hello ", ""].map { $0 + name } }
        for variant in variants.sorted(by: { $0.count > $1.count }) where !variant.isEmpty {
            guard let match = text.range(of: variant, options: [.anchored, .caseInsensitive]) else { continue }
            let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",，:：。！!、"))
            let remainder = String(text[match.upperBound...].drop(while: { $0.unicodeScalars.allSatisfy(separators.contains) }))
            return remainder
        }
        return nil
    }

    // MARK: Voice fixture test hook

    /// Injects a real 16 kHz PCM16 WAV through SpeechController's production
    /// VAD → Qwen ASR → plan → TTS path. Exposed via
    /// `vela://voice-test?fixture=/absolute/path.wav` for automated regression.
    func runVoiceFixture(path: String) {
        guard health?.speechReady == true else {
            appendAssistant("本地模型服务未连接，无法运行语音夹具测试。", isError: true)
            return
        }
        let url = URL(fileURLWithPath: path).standardizedFileURL
        let fixturesDirectory = VelaPaths.supportDirectory.appendingPathComponent("Fixtures", isDirectory: true).standardizedFileURL
        do {
            // Only read our own fixture folder. This avoids triggering macOS
            // Documents/Desktop TCC prompts and keeps the test hook contained.
            guard url.path.hasPrefix(fixturesDirectory.path + "/") else {
                throw VelaError.unsupported("语音夹具必须放在 \(fixturesDirectory.path)")
            }
            let file = try AVAudioFile(forReading: url)
            let format = file.processingFormat
            guard Int(format.sampleRate.rounded()) == 16_000, format.channelCount == 1,
                  let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false) else {
                throw VelaError.unsupported("语音夹具必须是 16 kHz 单声道 WAV")
            }
            let length = AVAudioFrameCount(file.length)
            guard length > 0, let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: length) else {
                throw VelaError.execution("无法读取语音夹具")
            }
            try file.read(into: buffer)
            guard let channel = buffer.floatChannelData?[0] else { throw VelaError.execution("语音夹具没有音频数据") }
            let samples: [Int16] = (0..<Int(buffer.frameLength)).map { index in
                let clamped = max(-1.0 as Float, min(1.0 as Float, channel[index]))
                return Int16(clamping: Int((clamped * 32767.0).rounded()))
            }
            cancelCurrentTurn()
            continuousListening = false
            activeVoiceSourceIsPushToTalk = true // fixtures are explicit, never wake-word gated
            state = .transcribing
            activityText = "语音夹具 · 正在通过真实 VAD 与 Qwen3-ASR 处理"
            EventLog.shared.event("voice.fixtureStarted", ["file": url.lastPathComponent, "samples": samples.count])
            speech.runFixture(pcm16: samples, name: url.lastPathComponent)
        } catch {
            appendAssistant("无法加载语音夹具：\(error.localizedDescription)", isError: true)
            state = .error
        }
    }

    func handleSpeechError(_ message: String) {
        activeVoiceSourceIsPushToTalk = false
        if !speech.isCapturing { continuousListening = false }
        EventLog.shared.event("speech.error", ["message": String(message.prefix(200))])
        if connectivity == .offline || message.contains("本地语音识别失败") {
            failTurn(message, offline: message.contains("未连接"))
        } else {
            appendAssistant(message, isError: true)
            state = .error
            activityText = String(message.prefix(60))
        }
    }
}
