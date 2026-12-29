import Foundation
import Security

public struct AppSettings: Codable, Equatable {
    /// Silent by default. Read-aloud is opt-in.
    public var speakReplies: Bool = false
    public var autoApproveNonDangerous: Bool = false
    public var wakeWordEnabled: Bool = false
    public var wakeWord: String = "jarvis"
    public var asrLanguage: String = "auto"
    public var routingPreference: RoutingPreference = .auto
    public var cloudEnabled: Bool = false
    public var cloudBaseURL: String = ""
    public var cloudModel: String = ""
    public var cloudSendScreenshot: Bool = false
    public var continuousListeningOnLaunch: Bool = false
    public var ttsRate: Double = 0.5
    public var autoInsertReplies: Bool = false

    public init() {}

    private enum CodingKeys: String, CodingKey {
        case speakReplies, autoApproveNonDangerous, wakeWordEnabled, wakeWord, asrLanguage
        case routingPreference, cloudEnabled, cloudBaseURL, cloudModel, cloudSendScreenshot
        case continuousListeningOnLaunch, ttsRate, autoInsertReplies
    }

    public init(from decoder: Decoder) throws {
        self.init()
        let container = try decoder.container(keyedBy: CodingKeys.self)
        speakReplies = try container.decodeIfPresent(Bool.self, forKey: .speakReplies) ?? speakReplies
        autoApproveNonDangerous = try container.decodeIfPresent(Bool.self, forKey: .autoApproveNonDangerous) ?? autoApproveNonDangerous
        wakeWordEnabled = try container.decodeIfPresent(Bool.self, forKey: .wakeWordEnabled) ?? wakeWordEnabled
        wakeWord = try container.decodeIfPresent(String.self, forKey: .wakeWord) ?? wakeWord
        asrLanguage = try container.decodeIfPresent(String.self, forKey: .asrLanguage) ?? asrLanguage
        routingPreference = try container.decodeIfPresent(RoutingPreference.self, forKey: .routingPreference) ?? routingPreference
        cloudEnabled = try container.decodeIfPresent(Bool.self, forKey: .cloudEnabled) ?? cloudEnabled
        cloudBaseURL = try container.decodeIfPresent(String.self, forKey: .cloudBaseURL) ?? cloudBaseURL
        cloudModel = try container.decodeIfPresent(String.self, forKey: .cloudModel) ?? cloudModel
        cloudSendScreenshot = try container.decodeIfPresent(Bool.self, forKey: .cloudSendScreenshot) ?? cloudSendScreenshot
        continuousListeningOnLaunch = try container.decodeIfPresent(Bool.self, forKey: .continuousListeningOnLaunch) ?? continuousListeningOnLaunch
        ttsRate = try container.decodeIfPresent(Double.self, forKey: .ttsRate) ?? ttsRate
        autoInsertReplies = try container.decodeIfPresent(Bool.self, forKey: .autoInsertReplies) ?? autoInsertReplies
    }
}

public enum KeychainStore {
    public static let defaultService = "local.henrylin.vela.cloud"
    public static let defaultAccount = "api-key"

    public static func read(service: String = defaultService, account: String = defaultAccount) -> String {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data,
              let value = String(data: data, encoding: .utf8) else { return "" }
        return value
    }

    @discardableResult
    public static func write(_ value: String, service: String = defaultService, account: String = defaultAccount) -> Bool {
        let data = Data(value.utf8)
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        if value.isEmpty {
            SecItemDelete(baseQuery as CFDictionary)
            return true
        }
        let attributes: [String: Any] = [kSecValueData as String: data]
        let status = SecItemUpdate(baseQuery as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var create = baseQuery
            create[kSecValueData as String] = data
            create[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            return SecItemAdd(create as CFDictionary, nil) == errSecSuccess
        }
        return status == errSecSuccess
    }
}

public final class SettingsStore {
    public static let didChangeNotification = Notification.Name("vela.settings.didChange")
    private let defaults: UserDefaults
    private let storageKey = "vela.appSettings.v1"
    public private(set) var settings: AppSettings

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        if let data = defaults.data(forKey: storageKey),
           let decoded = try? JSONDecoder().decode(AppSettings.self, from: data) {
            self.settings = decoded
        } else {
            self.settings = AppSettings()
        }
        // One-time migration for existing installs: the user explicitly asked
        // that assistant answers stay silent. Keep the TTS option available,
        // but never enable it implicitly.
        let migrationKey = "vela.migration.silentReplies.v1"
        if !defaults.bool(forKey: migrationKey) {
            settings.speakReplies = false
            if let data = try? JSONEncoder().encode(settings) {
                defaults.set(data, forKey: storageKey)
            }
            defaults.set(true, forKey: migrationKey)
        }
        // The assistant was renamed from Vela to Jarvis. Carry an untouched
        // legacy default forward once; an explicitly chosen wake word is kept.
        let renameMigrationKey = "vela.migration.jarvisWakeWord.v1"
        if !defaults.bool(forKey: renameMigrationKey) {
            if settings.wakeWord.lowercased() == "vela" {
                settings.wakeWord = "jarvis"
                if let data = try? JSONEncoder().encode(settings) {
                    defaults.set(data, forKey: storageKey)
                }
            }
            defaults.set(true, forKey: renameMigrationKey)
        }
    }

    public func update(_ mutate: (inout AppSettings) -> Void) {
        var next = settings
        mutate(&next)
        settings = next
        if let data = try? JSONEncoder().encode(next) {
            defaults.set(data, forKey: storageKey)
        }
        NotificationCenter.default.post(name: SettingsStore.didChangeNotification, object: self)
    }

    public func reset() {
        settings = AppSettings()
        defaults.removeObject(forKey: storageKey)
        NotificationCenter.default.post(name: SettingsStore.didChangeNotification, object: self)
    }
}
