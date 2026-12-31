import Foundation

public enum AppInfo {
    /// 版本号：.app 里读 Info.plist；直接 swift run / Xcode 跑没有就用这里的
    public static let fallbackVersion = "0.3.0"   // 版本号只改这里；make-app.sh 从这里读
    public static var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? fallbackVersion
    }

    /// Mac 端自己的目录：~/Library/Application Support/Opero/
    public static var supportDir: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
        let u = base.appendingPathComponent("Opero", isDirectory: true)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }

    public static func dir(_ name: String) -> URL {
        let u = supportDir.appendingPathComponent(name, isDirectory: true)
        try? FileManager.default.createDirectory(at: u, withIntermediateDirectories: true)
        return u
    }
}
