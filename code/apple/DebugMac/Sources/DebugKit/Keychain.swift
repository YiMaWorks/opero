import Foundation
import Security

/// 设备令牌、本机 deviceId 存钥匙串（不落盘）
public enum Keychain {
    static let service = "com.opero.debug"

    public static func get(_ key: String) -> String? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return String(data: d, encoding: .utf8)
    }

    /// 存进钥匙串；没存上（主人在弹窗里点了拒绝）回 false
    @discardableResult
    public static func set(_ key: String, _ value: String) -> Bool {
        delete(key)
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        return SecItemAdd(q as CFDictionary, nil) == errSecSuccess
    }

    public static func delete(_ key: String) {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(q as CFDictionary)
    }

    /// 本机的 deviceId：第一次生成后一直用这个（同一台 Mac 再登录就是换令牌，不会多出一台设备）。
    /// 它不是密钥，放在偏好设置里：重新编译（临时签名）后钥匙串可能读不到，不能因此变成一台新设备
    public static func deviceId() -> String {
        let d = UserDefaults.standard
        if let id = d.string(forKey: "deviceId"), !id.isEmpty { return id }
        let id = get("deviceId") ?? ("mac-" + String(UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "").prefix(16)))
        d.set(id, forKey: "deviceId")
        return id
    }
}
