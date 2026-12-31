import Foundation

/// 主人在设置里手动选的路径（自动找不到时）
public struct PathOverrides: Codable, Equatable, Sendable {
    public var androidSdk: String?
    public var unityHubEditors: String?   // 放各版本 Unity 的目录（…/Hub/EditorApp）
    public var cocosDir: String?          // 放各版本 Cocos Creator 的目录，或者某个 CocosCreator.app
    public var javaHome: String?
    public init() {}
}

/// 一个编辑器（Unity / Cocos 的某个版本）
public struct EditorApp: Hashable, Sendable {
    public var version: String
    public var app: String        // …/Unity.app
    public var exe: String        // …/Contents/MacOS/Unity
}

/// 找这台 Mac 上的工具：Android SDK、Unity、Cocos、Xcode、Java、Chrome、scrcpy
public struct Toolbox: Sendable, Equatable {
    public var env = EnvInfo()
    public var adb: String?
    public var emulator: String?
    public var unity: [EditorApp] = []
    public var cocos: [EditorApp] = []
    public var javaHome: String?
    public var git: String?

    public init() {}

    public static func discover(_ o: PathOverrides) async -> Toolbox {
        var t = Toolbox()
        let fm = FileManager.default
        let home = NSHomeDirectory()

        // Android SDK
        let sdkCands = [o.androidSdk, ProcessInfo.processInfo.environment["ANDROID_HOME"], ProcessInfo.processInfo.environment["ANDROID_SDK_ROOT"],
                        "\(home)/Library/Android/sdk", "/opt/homebrew/share/android-commandlinetools", "/usr/local/share/android-sdk"].compactMap { $0 }
        let sdk = sdkCands.first { fm.fileExists(atPath: "\($0)/platform-tools/adb") }
        t.env.androidSdk = sdk
        t.adb = sdk.map { "\($0)/platform-tools/adb" } ?? Shell.which("adb")
        if let sdk, fm.isExecutableFile(atPath: "\(sdk)/emulator/emulator") { t.emulator = "\(sdk)/emulator/emulator" }

        // Unity：Hub 装的在 /Applications/Unity/Hub/EditorApp/<版本>/Unity.app；Hub 里改过安装位置的读它的配置
        var unityDirs = ["/Applications/Unity/Hub/EditorApp"]
        if let d = o.unityHubEditors { unityDirs.insert(d, at: 0) }
        if let s = try? String(contentsOfFile: "\(home)/Library/Application Support/UnityHub/secondaryInstallPath", encoding: .utf8) {
            let p = s.trimmingCharacters(in: CharacterSet(charactersIn: "\" \n"))
            if !p.isEmpty { unityDirs.append(p) }
        }
        for dir in unityDirs {
            for v in (try? fm.contentsOfDirectory(atPath: dir)) ?? [] {
                let app = "\(dir)/\(v)/Unity.app"
                let exe = "\(app)/Contents/MacOS/Unity"
                if fm.isExecutableFile(atPath: exe), !t.unity.contains(where: { $0.version == v }) { t.unity.append(EditorApp(version: v, app: app, exe: exe)) }
            }
        }
        if t.unity.isEmpty, fm.isExecutableFile(atPath: "/Applications/Unity/Unity.app/Contents/MacOS/Unity") {
            let app = "/Applications/Unity/Unity.app"
            t.unity.append(EditorApp(version: bundleVersion(app) ?? "?", app: app, exe: "\(app)/Contents/MacOS/Unity"))
        }
        t.unity.sort { $0.version.compare($1.version, options: .numeric) == .orderedDescending }

        // Cocos Creator：Dashboard 装的在 /Applications/Cocos/Creator/<版本>/CocosCreator.app
        var cocosApps: [String] = []
        for dir in [o.cocosDir, "/Applications/Cocos/Creator"].compactMap({ $0 }) {
            if dir.hasSuffix(".app") { cocosApps.append(dir); continue }
            for v in (try? fm.contentsOfDirectory(atPath: dir)) ?? [] { cocosApps.append("\(dir)/\(v)/CocosCreator.app") }
        }
        for v in (try? fm.contentsOfDirectory(atPath: "/Applications")) ?? [] where v.hasPrefix("CocosCreator") && v.hasSuffix(".app") {
            cocosApps.append("/Applications/\(v)")
        }
        for app in cocosApps {
            let exe = "\(app)/Contents/MacOS/CocosCreator"
            guard fm.isExecutableFile(atPath: exe) else { continue }
            let v = bundleVersion(app) ?? URL(fileURLWithPath: app).deletingLastPathComponent().lastPathComponent
            if !t.cocos.contains(where: { $0.app == app }) { t.cocos.append(EditorApp(version: v, app: app, exe: exe)) }
        }
        t.cocos.sort { $0.version.compare($1.version, options: .numeric) == .orderedDescending }
        t.env.unity = t.unity.map(\.version)
        t.env.cocos = t.cocos.map(\.version)

        // Xcode（第二期才用，先报版本）
        if fm.fileExists(atPath: "/Applications/Xcode.app"),
           let r = try? await Shell.run("/usr/bin/xcodebuild", ["-version"], timeout: 20), r.ok {
            t.env.xcode = r.stdout.split(separator: "\n").first.map { $0.replacingOccurrences(of: "Xcode ", with: "") }
        }

        // Java（gradle 要）：手动选的 → JAVA_HOME → Android Studio 自带的 → 系统装的
        let javaCands = [o.javaHome, ProcessInfo.processInfo.environment["JAVA_HOME"],
                         "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
                         "/Applications/Android Studio.app/Contents/jre/Contents/Home"].compactMap { $0 }
        t.javaHome = javaCands.first { fm.isExecutableFile(atPath: "\($0)/bin/java") }
        if t.javaHome == nil, let r = try? await Shell.run("/usr/libexec/java_home", [], timeout: 10), r.ok {
            let p = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            if fm.isExecutableFile(atPath: "\(p)/bin/java") { t.javaHome = p }
        }
        t.env.gradle = t.javaHome != nil

        // Chrome、scrcpy、git
        let chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        let userChrome = "\(home)/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        t.env.chrome = [chrome, userChrome].first { fm.isExecutableFile(atPath: $0) }
        t.env.scrcpy = Shell.which("scrcpy")
        // iOS 点击输入用的 idb（fb-idb，另要 idb-companion）
        t.env.idb = Shell.which("idb", also: ["\(home)/Library/Python/3.9/bin/idb", "\(home)/Library/Python/3.11/bin/idb", "\(home)/Library/Python/3.12/bin/idb", "\(home)/.local/bin/idb"])
        let cli = "/Applications/wechatwebdevtools.app/Contents/MacOS/cli"
        if fm.isExecutableFile(atPath: cli) { t.env.wechatCli = cli }
        // esptool：esptool.py / esptool 命令，都没有就看 python3 -m esptool 能不能跑
        if let e = Shell.which("esptool.py") ?? Shell.which("esptool") {
            t.env.esptool = [e]
        } else if let py = Shell.which("python3"), let r = try? await Shell.run(py, ["-m", "esptool", "version"], timeout: 20), r.ok {
            t.env.esptool = [py, "-m", "esptool"]
        }
        t.git = Shell.which("git", also: ["/usr/bin/git"])
        return t
    }

    static func bundleVersion(_ app: String) -> String? {
        guard let d = NSDictionary(contentsOfFile: "\(app)/Contents/Info.plist") else { return nil }
        return (d["CFBundleShortVersionString"] as? String) ?? (d["CFBundleVersion"] as? String)
    }

    /// 项目要的 Unity 版本（ProjectSettings/ProjectVersion.txt），找不到同版本就用最新的
    public func unityFor(project dir: String) -> EditorApp? {
        if let s = try? String(contentsOfFile: "\(dir)/ProjectSettings/ProjectVersion.txt", encoding: .utf8) {
            for line in s.split(separator: "\n") where line.hasPrefix("m_EditorVersion:") {
                let v = line.dropFirst("m_EditorVersion:".count).trimmingCharacters(in: .whitespaces)
                if let e = unity.first(where: { $0.version == v }) { return e }
            }
        }
        return unity.first
    }

    /// 项目要的 Cocos 版本（package.json 的 creator.version），找不到同版本就用最新的
    public func cocosFor(project dir: String) -> EditorApp? {
        if let d = FileManager.default.contents(atPath: "\(dir)/package.json"), let o = JSON.object(d),
           let v = o.obj("creator")?.str("version"), let e = cocos.first(where: { $0.version == v }) {
            return e
        }
        return cocos.first
    }
}
