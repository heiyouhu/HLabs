import Foundation

/// One detector per 16 kHz mono stream. All counters belong to that stream.
public struct VoiceActivityDetector: Sendable {
    public enum Event: Sendable {
        case level(Float)
        case speechBegan
        case partial([Int16])
        case final([Int16])
    }

    private let pushToTalk: Bool
    private let emitPartials: Bool
    public var isSpeaking = false
    private var speechActive = false
    private var speechSamples: [Int16] = []
    private var preRoll: [Int16] = []
    private var silenceSamples = 0
    private var onsetSamples = 0
    private var ambientDB: Double = -62
    private var lastPartialAt = Date.distantPast
    private var lastLevelEmitAt = Date.distantPast
    private var lastSpeechEnergyAt = Date.distantPast

    public init(pushToTalk: Bool, emitPartials: Bool = false) {
        self.emitPartials = emitPartials
        self.pushToTalk = pushToTalk
    }

    public mutating func process(_ chunk: [Int16], now: Date = Date()) -> [Event] {
        guard !chunk.isEmpty else { return [] }
        var events: [Event] = []
        let rms = sqrt(chunk.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(chunk.count))
        let db = 20.0 * log10(max(rms, 1.0) / 32768.0)

        if now.timeIntervalSince(lastLevelEmitAt) > 0.055 {
            lastLevelEmitAt = now
            let normalized = Float(max(0.0, min(1.0, (db + 55.0) / 40.0)))
            events.append(.level(normalized))
        }

        if pushToTalk {
            speechSamples.append(contentsOf: chunk)
            if speechSamples.count > 16_000 * 40 { speechSamples.removeFirst(speechSamples.count - 16_000 * 40) }
            if emitPartials, let samples = partial(now: now) { events.append(.partial(samples)) }
            return events
        }

        // Below the old -46 dB floor, only accept speech clearly above
        // the learned noise floor. Don't learn the opening syllable as noise.
        let threshold = max(-54.0, min(-32.0, ambientDB + 10.0))
        let effectiveThreshold = isSpeaking ? max(-38, threshold + 8) : threshold
        if !speechActive && !isSpeaking && db < threshold {
            let weight = 1 - exp(-Double(chunk.count) / 12_800)
            ambientDB += weight * (max(-68, db) - ambientDB)
        }

        if !speechActive {
            // Keep ~0.4 seconds of pre-roll so word onsets are not clipped.
            preRoll.append(contentsOf: chunk)
            let maxPreRoll = 6_400
            if preRoll.count > maxPreRoll { preRoll.removeFirst(preRoll.count - maxPreRoll) }
            // Once an onset starts, allow quieter consonants between vowels.
            let onsetThreshold = onsetSamples == 0 ? effectiveThreshold : effectiveThreshold - 6
            if db > onsetThreshold {
                onsetSamples += chunk.count
                if onsetSamples >= 1_280 { // 80 ms, independent of microphone buffer size
                    speechActive = true
                    speechSamples = preRoll
                    preRoll = []
                    silenceSamples = 0
                    onsetSamples = 0
                    lastPartialAt = now
                    if now.timeIntervalSince(lastSpeechEnergyAt) > 0.3 {
                        lastSpeechEnergyAt = now
                        events.append(.speechBegan)
                    }
                }
            } else {
                onsetSamples = max(0, onsetSamples - chunk.count)
            }
            return events
        }

        speechSamples.append(contentsOf: chunk)
        if speechSamples.count > 16_000 * 40 {
            speechSamples.removeFirst(speechSamples.count - 16_000 * 40)
        }
        if db > threshold - 6.0 {
            silenceSamples = 0
        } else {
            silenceSamples += chunk.count
        }
        let voicedDuration = Double(speechSamples.count) / 16_000.0
        // Short requests don't need the longer pause allowed for dictation.
        let pause = speechSamples.count - silenceSamples <= 22_400 ? 12_800 : 19_200
        if (voicedDuration >= 0.5 && silenceSamples >= pause) || voicedDuration >= 20.0 {
            events.append(.final(finalAudio()))
            clearUtterance()
        } else if emitPartials, voicedDuration >= 0.75, let samples = partial(now: now) {
            events.append(.partial(samples))
        }
        return events
    }

    private mutating func clearUtterance() {
        speechActive = false
        speechSamples = []
        silenceSamples = 0
        onsetSamples = 0
        preRoll = []
    }

    /// End of input is an explicit boundary even without trailing silence.
    /// Never send ambient pre-roll or a segment that already emitted a final.
    public mutating func finishStream() -> [Int16] {
        defer { clearUtterance() }
        guard pushToTalk || speechActive, speechSamples.count >= 3_200 else { return [] }
        return finalAudio()
    }

    public mutating func finishPushToTalk() -> [Int16] {
        guard pushToTalk else { return [] }
        return finishStream()
    }

    private func finalAudio() -> [Int16] {
        var audio = trimmedSpeechSamples()
        let peak = audio.reduce(0) { max($0, abs(Int($1))) }
        guard peak >= 48 else { return [] }
        // Boost quiet clips without clipping peaks. Preserve normal recordings.
        if peak < 1_200 {
            // Don't amplify a stationary hum. Compare complete 20 ms windows,
            // ignoring digital silence around the recording.
            var low = Double.infinity
            var high = 0.0
            var activeWindows = 0
            for end in stride(from: 320, through: audio.count, by: 320) {
                let power = audio[(end - 320)..<end].reduce(0.0) { $0 + Double($1) * Double($1) } / 320
                if power < 12 * 12 { continue }
                low = min(low, power)
                high = max(high, power)
                activeWindows += 1
            }
            guard activeWindows >= 4, high > low * 2 else { return [] }
            let gain = min(12, 6_000 / peak)
            for i in audio.indices { audio[i] = Int16(Int(audio[i]) * gain) }
        }
        // The gateway accepts at least 250 ms. Keep brief push-to-talk commands.
        if audio.count < 4_000 { audio += repeatElement(0, count: 4_000 - audio.count) }
        return audio
    }

    private mutating func partial(now: Date) -> [Int16]? {
        guard now.timeIntervalSince(lastPartialAt) >= 1.25 else { return nil }
        let snapshot = trimmedSpeechSamples(limitSeconds: 11.0)
        guard snapshot.count >= 9_600 else { return nil }
        lastPartialAt = now
        return snapshot
    }

    private func trimmedSpeechSamples(limitSeconds: Double? = nil) -> [Int16] {
        var result = speechSamples
        if let limitSeconds {
            let maxCount = Int(limitSeconds * 16_000)
            if result.count > maxCount { result.removeFirst(result.count - maxCount) }
        }
        let minCount = 3_200
        if result.count > minCount {
            // Trim leading/trailing silence using 30 ms windows to improve ASR speed.
            let window = 480
            var leading = 0
            while leading + window < result.count {
                let slice = result[leading..<(leading + window)]
                let energy = slice.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(window)
                if energy > 36.0 * 36.0 { break }
                leading += window
            }
            let trimmedLeading = max(0, leading - window)
            var trailing = result.count
            while trailing - window > trimmedLeading + window {
                let slice = result[(trailing - window)..<trailing]
                let energy = slice.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(window)
                if energy > 36.0 * 36.0 { break }
                trailing -= window
            }
            let end = min(result.count, trailing + window)
            if end - trimmedLeading >= minCount {
                result = Array(result[trimmedLeading..<end])
            }
        }
        return result
    }
}
