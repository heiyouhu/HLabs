import Foundation
import AVFoundation
import VelaCore

@MainActor
final class SpeechController: NSObject, ObservableObject, AVSpeechSynthesizerDelegate {
    enum CaptureMode {
        case continuous
        case pushToTalk
    }

    @Published private(set) var microphoneStatus: AVAuthorizationStatus = AVCaptureDevice.authorizationStatus(for: .audio)
    @Published private(set) var isCapturing = false
    @Published private(set) var isSpeaking = false
    var onLevel: ((Float) -> Void)?

    var onFinal: ((String) -> Void)?
    var onFinalizationStarted: (() -> Void)?
    var onEmptyFinal: (() -> Void)?
    var onCaptureStarted: (() -> Void)?
    var onCaptureStopped: (() -> Void)?
    var onSpeechEnergy: (() -> Void)?
    var onSpeakingFinished: (() -> Void)?
    var onError: ((String) -> Void)?
    var language: String = "auto"
    var ttsRate: Double = 0.5
    var backend: BackendClient?

    private let engine = AVAudioEngine()
    private let synthesizer = AVSpeechSynthesizer()
    private let outputFormat: AVAudioFormat
    private var converter: AVAudioConverter?
    private var tapInstalled = false
    private var activeMode: CaptureMode = .continuous

    private enum Input: Sendable {
        case samples([Int16])
        case speaking(Bool)
    }

    private var inputStream: AsyncStream<Input>.Continuation?
    private var processing: Task<Void, Never>?
    private var finalRequest: Task<Void, Never>?
    private var captureGeneration = 0
    private var activeSpeech: AVSpeechUtterance?
    private var activeSpeechGeneration = 0

    override init() {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true) else {
            fatalError("Unable to create 16 kHz mono PCM format")
        }
        outputFormat = format
        super.init()
        synthesizer.delegate = self
    }

    // MARK: Permission

    func refreshPermission() {
        microphoneStatus = AVCaptureDevice.authorizationStatus(for: .audio)
    }

    func requestMicrophonePermission() async -> Bool {
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        if status == .authorized {
            refreshPermission()
            return true
        }
        if status == .denied || status == .restricted {
            refreshPermission()
            return false
        }
        let granted = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            AVCaptureDevice.requestAccess(for: .audio) { allowed in
                continuation.resume(returning: allowed)
            }
        }
        refreshPermission()
        return granted
    }

    // MARK: Capture lifecycle

    func startContinuousListening() {
        startListening(mode: .continuous)
    }

    func beginPushToTalk() {
        startListening(mode: .pushToTalk)
    }

    func endPushToTalk() {
        guard activeMode == .pushToTalk else { return }
        guard isCapturing else {
            // Permission may still be in flight when the hotkey is released.
            stopListening()
            onEmptyFinal?()
            return
        }
        onFinalizationStarted?()
        teardownHardware()
        inputStream?.finish()
        inputStream = nil
        isCapturing = false
        onLevel?(0)
        onCaptureStopped?()
    }

    private func invalidateCapture() {
        captureGeneration += 1
        processing?.cancel()
        inputStream?.finish()
        inputStream = nil
        processing = nil
        finalRequest?.cancel()
        finalRequest = nil
        teardownHardware()
        isCapturing = false
        onLevel?(0)
    }

    func stopListening() {
        invalidateCapture()
        onCaptureStopped?()
    }

    /// A single consumer owns each detector. Finishing drains buffered input,
    /// whereas invalidation also discards pending ASR results.
    private func makeStream(pushToTalk: Bool) -> AsyncStream<Input>.Continuation {
        let (stream, input) = AsyncStream<Input>.makeStream()
        inputStream = input
        let generation = captureGeneration
        processing = Task.detached(priority: .userInitiated) { [weak self] in
            var detector = VoiceActivityDetector(pushToTalk: pushToTalk)
            var emittedFinal = false
            for await item in stream {
                guard !Task.isCancelled else { return }
                switch item {
                case .speaking(let value):
                    detector.isSpeaking = value
                case .samples(let samples):
                    for event in detector.process(samples) {
                        if case .final = event { emittedFinal = true }
                        await self?.receive(event, generation: generation)
                    }
                }
            }
            guard !Task.isCancelled else { return }
            let last = detector.finishStream()
            if !last.isEmpty || !emittedFinal {
                await self?.receive(.final(last), generation: generation)
            }
        }
        return input
    }

    private func receive(_ event: VoiceActivityDetector.Event, generation: Int) {
        guard generation == captureGeneration else { return }
        switch event {
        case .level(let level):
            if isCapturing { onLevel?(level) }
        case .speechBegan:
            EventLog.shared.event("voice.speechBegan")
            onSpeechEnergy?()
        case .partial:
            break // No partial transcription or on-screen dictation.
        case .final(let samples):
            EventLog.shared.event("voice.final", ["samples": samples.count])
            // Long dictations may generate several segments before ASR responds.
            let previous = finalRequest
            finalRequest = Task { [weak self] in
                await previous?.value
                guard let self, self.captureGeneration == generation, !Task.isCancelled else { return }
                await self.finishUtterance(samples: samples, generation: generation)
            }
        }
    }

    /// Test hook: feeds a real 16 kHz mono PCM fixture through the exact same
    /// energy VAD and finalization pipeline used for the
    /// microphone. It does not open the microphone itself. The caller logs this
    /// as a fixture run so it is never mistaken for live speech.
    func runFixture(pcm16 input: [Int16], name: String) {
        guard !input.isEmpty else {
            onError?("语音夹具为空")
            return
        }
        EventLog.shared.event("voice.fixture.capture", ["file": name])
        invalidateCapture()
        stopSpeaking()
        activeMode = .continuous
        let stream = makeStream(pushToTalk: false)
        let generation = captureGeneration
        // Match the microphone cadence and flush naturally at end of file.
        Task { [weak self] in
            for start in stride(from: 0, to: input.count, by: 640) {
                guard self?.captureGeneration == generation else { return }
                stream.yield(.samples(Array(input[start..<min(input.count, start + 640)])))
                try? await Task.sleep(for: .milliseconds(40))
            }
            guard let self, self.captureGeneration == generation else { return }
            stream.finish()
            self.inputStream = nil
            await self.processing?.value
            guard self.captureGeneration == generation else { return }
            self.onCaptureStopped?()
        }
    }

    private func startListening(mode: CaptureMode) {
        if isCapturing && activeMode == mode && mode == .continuous { return }
        invalidateCapture()
        activeMode = mode
        let generation = captureGeneration
        stopSpeaking()
        let status = AVCaptureDevice.authorizationStatus(for: .audio)
        if status == .notDetermined {
            Task { @MainActor [weak self] in
                guard let self else { return }
                let granted = await self.requestMicrophonePermission()
                guard self.captureGeneration == generation else { return }
                if granted { self.startHardware(mode: mode) }
                else { self.onError?("麦克风权限未开启。请在“系统设置 → 隐私与安全性 → 麦克风”中允许 Jarvis，然后重试。") }
            }
            return
        }
        guard status == .authorized else {
            refreshPermission()
            onError?("麦克风权限未开启。请在“系统设置 → 隐私与安全性 → 麦克风”中允许 Jarvis，然后重试。")
            return
        }
        startHardware(mode: mode)
    }

    private func startHardware(mode: CaptureMode) {
        do {
            teardownHardware()
            activeMode = mode
            let input = engine.inputNode
            // Voice processing on macOS 27 switches the mic node to a 7–9 channel
            // multichannel layout where bus 0 converts to digital silence.
            // Keep the native mono microphone stream; VAD works reliably on it.
            try? input.setVoiceProcessingEnabled(false)
            let inputFormat = input.outputFormat(forBus: 0)
            guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
                throw NSError(domain: "VelaSpeech", code: 10, userInfo: [NSLocalizedDescriptionKey: "没有可用的麦克风输入"])
            }
            guard let audioConverter = AVAudioConverter(from: inputFormat, to: outputFormat) else {
                throw NSError(domain: "VelaSpeech", code: 11, userInfo: [NSLocalizedDescriptionKey: "无法创建音频转换器"])
            }
            audioConverter.sampleRateConverterQuality = AVAudioQuality.medium.rawValue
            converter = audioConverter
            let stream = makeStream(pushToTalk: mode == .pushToTalk)
            let format = outputFormat
            input.installTap(onBus: 0, bufferSize: 2_048, format: inputFormat) { buffer, _ in
                if let samples = Self.convert(buffer: buffer, using: audioConverter, outputFormat: format) {
                    stream.yield(.samples(samples))
                }
            }
            tapInstalled = true
            engine.prepare()
            try engine.start()
            isCapturing = true
            EventLog.shared.event("voice.captureStarted", [
                "sampleRate": inputFormat.sampleRate,
                "channels": Int(inputFormat.channelCount)
            ])
            onCaptureStarted?()
        } catch {
            invalidateCapture()
            EventLog.shared.event("voice.captureFailed", ["error": error.localizedDescription])
            onError?("无法启动麦克风：\(error.localizedDescription)")
        }
    }

    private func teardownHardware() {
        if engine.isRunning { engine.stop() }
        if tapInstalled {
            engine.inputNode.removeTap(onBus: 0)
            tapInstalled = false
        }
        converter = nil
    }

    nonisolated private static func convert(buffer: AVAudioPCMBuffer, using converter: AVAudioConverter, outputFormat: AVAudioFormat) -> [Int16]? {
        let ratio = outputFormat.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return nil }
        var supplied = false
        var conversionError: NSError?
        let status = converter.convert(to: output, error: &conversionError) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return buffer
        }
        guard status != .error, output.frameLength > 0, let channel = output.int16ChannelData?[0] else { return nil }
        return Array(UnsafeBufferPointer(start: channel, count: Int(output.frameLength)))
    }

    // MARK: Backend transcription

    private func finishUtterance(samples: [Int16], generation: Int) async {
        guard samples.count >= 3_200 else {
            onEmptyFinal?()
            return
        }
        guard let backend else {
            onError?("本地转写服务未配置")
            return
        }
        let wav = WAVEncoder.encodePCM16(samples: samples)
        do {
            let response = try await backend.transcribe(audioWav: wav, language: language, partial: false)
            guard generation == captureGeneration, !Task.isCancelled else { return }
            let text = Self.cleanTranscript(response.text)
            if !text.isEmpty {
                onFinal?(text)
            } else {
                onEmptyFinal?()
            }
        } catch VelaError.cancelled {
            return
        } catch {
            guard generation == captureGeneration, !Task.isCancelled else { return }
            if case VelaError.http(let status, _, _) = error, status == 409 {
                onEmptyFinal?()
                return
            }
            if case VelaError.http(let status, let code, _) = error, status == 422 {
                // Background noise that triggered VAD but contained no speech:
                // do not surface a scary error or change state; keep listening.
                EventLog.shared.event("voice.emptyIgnored", ["code": code ?? "no_speech"])
                onEmptyFinal?()
                return
            }
            onError?("本地语音识别失败：\(error.localizedDescription)")
        }
    }

    nonisolated static func cleanTranscript(_ text: String) -> String {
        var value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefixes = ["<asr_text>", "</asr_text>", "<|im_start|>", "<|im_end|>"]
        for prefix in prefixes {
            while value.hasPrefix(prefix) { value.removeFirst(prefix.count) }
        }
        for suffix in ["</asr_text>", "<|im_end|>"] {
            while value.hasSuffix(suffix) { value.removeLast(suffix.count) }
        }
        return value.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: Speech synthesis

    func speak(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let spoken = SpeechTextSummarizer.summarize(trimmed)
        guard !spoken.isEmpty else { return }
        synthesizer.stopSpeaking(at: .immediate)
        activeSpeech = nil
        activeSpeechGeneration += 1
        let generation = activeSpeechGeneration
        let utterance = AVSpeechUtterance(string: spoken)
        let hasCJK = spoken.unicodeScalars.contains { (0x4E00...0x9FFF).contains($0.value) }
        utterance.voice = AVSpeechSynthesisVoice(language: hasCJK ? "zh-CN" : "en-US")
        utterance.rate = Float(max(0.35, min(0.65, ttsRate)))
        utterance.pitchMultiplier = 1.03
        utterance.volume = 0.92
        utterance.preUtteranceDelay = 0.02
        activeSpeech = utterance
        isSpeaking = true
        inputStream?.yield(.speaking(true))
        synthesizer.speak(utterance)
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 500_000_000)
            guard let self, self.activeSpeechGeneration == generation, self.isSpeaking else { return }
            // Barge-in guard for synthesis engines that fail to emit a callback.
            if !self.synthesizer.isSpeaking {
                self.inputStream?.yield(.speaking(false))
                self.isSpeaking = false
                self.activeSpeech = nil
                self.onSpeakingFinished?()
            }
        }
    }

    func stopSpeaking() {
        activeSpeechGeneration += 1
        activeSpeech = nil
        inputStream?.yield(.speaking(false))
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        if isSpeaking {
            isSpeaking = false
            onSpeakingFinished?()
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        synthesisEnded(utterance)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        synthesisEnded(utterance)
    }

    nonisolated private func synthesisEnded(_ utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, self.activeSpeech === utterance else { return }
            self.activeSpeech = nil
            self.isSpeaking = false
            self.inputStream?.yield(.speaking(false))
            self.onSpeakingFinished?()
        }
    }
}
