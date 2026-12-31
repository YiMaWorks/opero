import Foundation

/// iPhone 真机和 iOS 模拟器。
/// - 模拟器：`xcrun simctl`（装、启动、截屏、录屏、日志），点击输入用 idb。
/// - 真机：`xcrun devicectl`（装、启动、卸载），截屏点击要 idb；都做不到的回 NOT_SUPPORTED。
/// 坐标：员工给的是截图的像素（原始分辨率）；idb 要的是「点」，按屏幕倍数换算。
public struct IOS: Sendable {
    public let idb: String?
    public init(idb: String?) { self.idb = idb }

    static let xcrun = "/usr/bin/xcrun"

    // MARK: 设备列表

    /// 模拟器：开着的全报；关着的只报最新 iOS 版本的前 6 个（几十个全报总览会很乱）
    public static func simulators() async -> [DeviceInfo] {
        guard FileManager.default.fileExists(atPath: "/Applications/Xcode.app"),
              let r = try? await Shell.run(xcrun, ["simctl", "list", "devices", "available", "--json"], timeout: 30), r.ok,
              let o = JSON.object(r.out), let runtimes = o.obj("devices") else { return [] }
        var booted: [DeviceInfo] = []
        var off: [(String, DeviceInfo)] = []
        for (runtime, value) in runtimes {
            guard runtime.contains(".iOS-"), let list = value as? [JSONObject] else { continue }
            let os = runtime.components(separatedBy: ".iOS-").last?.replacingOccurrences(of: "-", with: ".")
            for d in list {
                guard let udid = d.str("udid"), let name = d.str("name"), d.bool("isAvailable") != false else { continue }
                let on = d.str("state") == "Booted"
                let size = sizes.get(udid)
                let info = DeviceInfo(id: "sim:\(udid)", kind: .iosSimulator, name: name, os: os, w: size?.0, h: size?.1, state: on ? "online" : "off", serial: udid)
                if on { booted.append(info) } else { off.append((runtime, info)) }
            }
        }
        let newest = off.map { $0.0 }.max { $0.compare($1, options: .numeric) == .orderedAscending }
        let shown = off.filter { $0.0 == newest }.map { $0.1 }.filter { $0.name.hasPrefix("iPhone") }.prefix(6)
        return booted + Array(shown)
    }

    /// USB / Wi‑Fi 连着的 iPhone（devicectl，Xcode 15+）
    public static func devices() async -> [DeviceInfo] {
        guard FileManager.default.fileExists(atPath: "/Applications/Xcode.app") else { return [] }
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("opero-devicectl-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: out) }
        guard let r = try? await Shell.run(xcrun, ["devicectl", "list", "devices", "--quiet", "--json-output", out.path], timeout: 30), r.ok,
              let d = try? Data(contentsOf: out), let o = JSON.object(d) else { return [] }
        return parseDevicectl(o)
    }

    public static func parseDevicectl(_ o: JSONObject) -> [DeviceInfo] {
        var r: [DeviceInfo] = []
        for d in o.obj("result")?.arr("devices") ?? [] {
            let hw = d.obj("hardwareProperties") ?? [:], dp = d.obj("deviceProperties") ?? [:], cp = d.obj("connectionProperties") ?? [:]
            guard hw.str("platform") == "iOS", let udid = hw.str("udid") else { continue }
            let tunnel = cp.str("tunnelState") ?? ""
            let paired = (cp.str("pairingState") ?? "paired") == "paired"
            let state = !paired ? "unauthorized" : (tunnel == "connected" || cp.str("transportType") == "wired") ? "online" : "offline"
            let size = sizes.get(udid)
            r.append(DeviceInfo(id: "ios:\(udid)", kind: .ios, name: dp.str("name") ?? hw.str("marketingName") ?? "iPhone",
                                via: cp.str("transportType") == "localNetwork" ? "wifi" : "usb",
                                os: dp.str("osVersionNumber"), w: size?.0, h: size?.1, state: state, serial: udid))
        }
        return r
    }

    /// 截过图就知道分辨率（像素）；idb describe 知道屏幕倍数
    static let sizes = SizeCache()

    // MARK: 模拟器开关

    public static func boot(_ udid: String) async throws {
        _ = try? await Shell.run(xcrun, ["simctl", "boot", udid], timeout: 60)   // 已经开着会报错，不管
        let r = try await Shell.run(xcrun, ["simctl", "bootstatus", udid, "-b"], timeout: 240)
        if !r.ok { throw DebugError("模拟器开不起来：\(r.brief)", "SIMULATOR") }
        // 把模拟器窗口打开，主人能看到
        _ = try? await Shell.run("/usr/bin/open", ["-g", "-a", "Simulator"], timeout: 20)
    }

    public static func shutdown(_ udid: String) async throws {
        let r = try await Shell.run(xcrun, ["simctl", "shutdown", udid], timeout: 60)
        if !r.ok && !r.stderr.contains("current state: Shutdown") { throw DebugError("关模拟器失败：\(r.brief)", "SIMULATOR") }
    }

    // MARK: 应用

    /// 装：模拟器要 .app（或压缩的 .app.zip）；真机要 .ipa（或签好的 .app）。回 bundle id 和版本
    public func install(_ d: DeviceInfo, file: String) async throws -> (bundle: String?, version: String?) {
        guard let udid = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        let fm = FileManager.default
        var path = file
        var tmp: URL?
        defer { if let tmp { try? fm.removeItem(at: tmp) } }
        let lower = file.lowercased()
        if lower.hasSuffix(".zip") {
            let dir = AppInfo.dir("tmp").appendingPathComponent("unzip-\(UUID().uuidString)")
            tmp = dir
            let r = try await Shell.run("/usr/bin/ditto", ["-x", "-k", file, dir.path], timeout: 300)
            if !r.ok { throw DebugError("解压失败：\(r.brief)", "BAD_FILE") }
            guard let app = Self.findApp(in: dir) else { throw DebugError("压缩包里没有 .app", "BAD_FILE") }
            path = app.path
        } else if lower.hasSuffix(".ipa") && d.kind == .iosSimulator {
            throw DebugError("模拟器装不了 ipa：要编给模拟器的 .app（编译加 simulator: true）", "BAD_FILE")
        }
        let info = Self.bundleInfo(path)
        let r: Shell.Result
        if d.kind == .iosSimulator {
            r = try await Shell.run(Self.xcrun, ["simctl", "install", udid, path], timeout: 600)
        } else {
            r = try await Shell.run(Self.xcrun, ["devicectl", "device", "install", "app", "--device", udid, path], timeout: 900)
        }
        if !r.ok {
            let why = r.brief
            if why.contains("signature") || why.contains("provision") || why.contains("0xe8008015") || why.contains("0xe800801c") {
                throw DebugError("装不上：签名 / 描述文件里没有这台 iPhone（\(why)）", "SIGNATURE")
            }
            throw DebugError("安装失败：\(why)", "INSTALL")
        }
        return info
    }

    static func findApp(in dir: URL) -> URL? {
        guard let e = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil) else { return nil }
        for case let u as URL in e where u.pathExtension == "app" { return u }
        return nil
    }

    /// .app / .ipa 的 bundle id 和版本
    static func bundleInfo(_ path: String) -> (bundle: String?, version: String?) {
        var plist: Data?
        if path.lowercased().hasSuffix(".ipa") {
            // ipa 里 Payload/<名字>.app/Info.plist：用 unzip -p 读出来
            let p = Process()
            p.executableURL = URL(fileURLWithPath: "/usr/bin/unzip")
            p.arguments = ["-p", path, "Payload/*.app/Info.plist"]
            let pipe = Pipe()
            p.standardOutput = pipe
            p.standardError = FileHandle.nullDevice
            if (try? p.run()) != nil {
                plist = pipe.fileHandleForReading.readDataToEndOfFile()
                p.waitUntilExit()
            }
            try? pipe.fileHandleForReading.close()
        } else {
            plist = FileManager.default.contents(atPath: "\(path)/Info.plist")
        }
        guard let plist, let o = try? PropertyListSerialization.propertyList(from: plist, format: nil) as? [String: Any] else { return (nil, nil) }
        return (o["CFBundleIdentifier"] as? String, o["CFBundleShortVersionString"] as? String)
    }

    public func launch(_ d: DeviceInfo, bundle: String) async throws {
        guard let udid = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        let r: Shell.Result
        if d.kind == .iosSimulator {
            r = try await Shell.run(Self.xcrun, ["simctl", "launch", "--terminate-running-process", udid, bundle], timeout: 60)
        } else {
            r = try await Shell.run(Self.xcrun, ["devicectl", "device", "process", "launch", "--device", udid, "--terminate-existing", bundle], timeout: 90)
        }
        if !r.ok {
            if r.brief.contains("locked") { throw DebugError("iPhone 锁屏了，解锁后再试", "LOCKED") }
            throw DebugError("启动失败：\(r.brief)", "LAUNCH")
        }
    }

    public func stop(_ d: DeviceInfo, bundle: String) async throws {
        guard let udid = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        if d.kind == .iosSimulator {
            _ = try await Shell.run(Self.xcrun, ["simctl", "terminate", udid, bundle], timeout: 30)   // 没在跑也算停了
            return
        }
        let idb = try needIdb()
        let r = try await Shell.run(idb, ["terminate", "--udid", udid, bundle], timeout: 30)
        if !r.ok && !r.brief.contains("not running") { throw DebugError("停止失败：\(r.brief)", "STOP") }
    }

    public func uninstall(_ d: DeviceInfo, bundle: String) async throws {
        guard let udid = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        let r: Shell.Result
        if d.kind == .iosSimulator {
            r = try await Shell.run(Self.xcrun, ["simctl", "uninstall", udid, bundle], timeout: 60)
        } else {
            r = try await Shell.run(Self.xcrun, ["devicectl", "device", "uninstall", "app", "--device", udid, bundle], timeout: 90)
        }
        if !r.ok { throw DebugError("卸载失败：\(r.brief)", "UNINSTALL") }
    }

    // MARK: 截屏

    public func screenshotPNG(_ d: DeviceInfo) async throws -> Data {
        guard let udid = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        let f = AppInfo.dir("tmp").appendingPathComponent("ios-shot-\(UUID().uuidString).png")
        defer { try? FileManager.default.removeItem(at: f) }
        let r: Shell.Result
        if d.kind == .iosSimulator {
            r = try await Shell.run(Self.xcrun, ["simctl", "io", udid, "screenshot", "--type=png", f.path], timeout: 30)
        } else {
            guard let idb else { throw DebugError("真机截屏要 idb（fb-idb + idb-companion，见 README）", "NO_IDB") }
            r = try await Shell.run(idb, ["screenshot", "--udid", udid, f.path], timeout: 30)
        }
        guard r.ok, let data = try? Data(contentsOf: f), data.count > 100 else { throw DebugError("截屏失败：\(r.brief)", "SCREENSHOT") }
        if let s = Images.size(data) { Self.sizes.set(udid, s) }
        return data
    }

    public func screenshot(_ d: DeviceInfo) async throws -> Shot {
        try Images.shot(fromImageData: try await screenshotPNG(d))
    }

    // MARK: 点击、滑动、输入（idb）

    func needIdb() throws -> String {
        guard let idb else { throw DebugError("iPhone / 模拟器的点击输入要 idb：装 idb-companion 和 fb-idb（见 README）", "NO_IDB") }
        return idb
    }

    /// 屏幕倍数（像素 / 点）：idb describe 读，读不到按 3
    func scale(_ udid: String) async -> Double {
        if let s = Self.sizes.scale(udid) { return s }
        if let idb, let r = try? await Shell.run(idb, ["describe", "--udid", udid, "--json"], timeout: 30), r.ok,
           let o = JSON.object(r.out), let dim = o.obj("screen_dimensions"), let density = dim.num("density"), density > 0 {
            Self.sizes.setScale(udid, density)
            if let w = dim.int("width"), let h = dim.int("height") { Self.sizes.set(udid, (w, h)) }
            return density
        }
        return 3
    }

    func pt(_ v: Int, _ scale: Double) -> String { String(Int((Double(v) / scale).rounded())) }

    public func tap(_ d: DeviceInfo, x: Int, y: Int, holdMs: Int? = nil) async throws {
        let idb = try needIdb(), udid = d.serial ?? ""
        let s = await scale(udid)
        var args = ["ui", "tap", "--udid", udid, pt(x, s), pt(y, s)]
        if let holdMs { args += ["--duration", String(format: "%.2f", Double(holdMs) / 1000)] }
        let r = try await Shell.run(idb, args, timeout: 30)
        if !r.ok { throw DebugError("点击失败：\(r.brief)", "IDB") }
    }

    public func swipe(_ d: DeviceInfo, x1: Int, y1: Int, x2: Int, y2: Int, ms: Int) async throws {
        let idb = try needIdb(), udid = d.serial ?? ""
        let s = await scale(udid)
        let r = try await Shell.run(idb, ["ui", "swipe", "--udid", udid, pt(x1, s), pt(y1, s), pt(x2, s), pt(y2, s), "--duration", String(format: "%.2f", Double(max(ms, 50)) / 1000)], timeout: 30)
        if !r.ok { throw DebugError("滑动失败：\(r.brief)", "IDB") }
    }

    public func text(_ d: DeviceInfo, _ s: String) async throws {
        let idb = try needIdb()
        let r = try await Shell.run(idb, ["ui", "text", "--udid", d.serial ?? "", s], timeout: 60)
        if !r.ok { throw DebugError("输入失败：\(r.brief)", "IDB") }
    }

    public func key(_ d: DeviceInfo, _ key: String) async throws {
        let idb = try needIdb(), udid = d.serial ?? ""
        let r: Shell.Result
        switch key.lowercased() {
        case "home": r = try await Shell.run(idb, ["ui", "button", "--udid", udid, "HOME"], timeout: 30)
        case "enter": r = try await Shell.run(idb, ["ui", "key", "--udid", udid, "40"], timeout: 30)   // HID Return
        case "lock", "power": r = try await Shell.run(idb, ["ui", "button", "--udid", udid, "LOCK"], timeout: 30)
        default: throw DebugError("iPhone 没有「\(key)」键（只有 home / enter / lock）；返回用滑动或点左上角", "NOT_SUPPORTED")
        }
        if !r.ok { throw DebugError("按键失败：\(r.brief)", "IDB") }
    }

    // MARK: 日志、录屏

    /// 日志：模拟器用 log show（按应用的进程名 / bundle id 过滤），崩溃从 DiagnosticReports 找；真机不支持
    public func logs(_ d: DeviceInfo, bundle: String?, since: Int, grep: String?) async throws -> (text: String, crash: String?) {
        guard d.kind == .iosSimulator, let udid = d.serial else { throw DebugError("真机日志第一版还不支持（Xcode 里看）", "NOT_SUPPORTED") }
        var exe: String?
        if let bundle, let r = try? await Shell.run(Self.xcrun, ["simctl", "get_app_container", udid, bundle], timeout: 20), r.ok {
            let app = r.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
            if let o = NSDictionary(contentsOfFile: "\(app)/Info.plist") { exe = o["CFBundleExecutable"] as? String }
        }
        let r = try await Shell.run(Self.xcrun, ["simctl", "spawn", udid, "log", "show", "--last", "\(max(since, 1))s", "--style", "compact"], timeout: 90)
        if !r.ok { throw DebugError("抓日志失败：\(r.brief)", "LOGS") }
        let keys = [exe, bundle].compactMap { $0 }
        var lines = r.stdout.split(whereSeparator: \.isNewline).filter { l in keys.isEmpty || keys.contains { l.contains($0) } }
        if let g = grep, !g.isEmpty { lines = lines.filter { $0.localizedCaseInsensitiveContains(g) } }
        let text = lines.suffix(400).joined(separator: "\n")
        // 崩溃报告：这段时间里新出现的、提到这个应用的 .ips
        var crash: String?
        let dir = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Logs/DiagnosticReports")
        let after = Date().addingTimeInterval(-Double(max(since, 1)))
        if let names = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) {
            for u in names where u.pathExtension == "ips" {
                guard let m = try? u.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, m >= after,
                      let s = try? String(contentsOf: u, encoding: .utf8), keys.contains(where: { s.contains($0) }) else { continue }
                crash = s.split(whereSeparator: \.isNewline).prefix(80).joined(separator: "\n")
                break
            }
        }
        return (text, crash)
    }

    /// 录屏：模拟器 simctl io recordVideo，真机 idb record-video；到时间发 SIGINT 让它把文件写完
    public func record(_ d: DeviceInfo, sec: Int, to file: URL) async throws {
        guard let udid = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        let p: Process
        if d.kind == .iosSimulator {
            p = try Shell.spawn(Self.xcrun, ["simctl", "io", udid, "recordVideo", "--codec=h264", "--force", file.path])
        } else {
            p = try Shell.spawn(try needIdb(), ["record-video", "--udid", udid, file.path])
        }
        try? await Task.sleep(nanoseconds: UInt64(min(max(sec, 1), 30)) * 1_000_000_000)
        p.interrupt()
        for _ in 0..<40 where p.isRunning { try? await Task.sleep(nanoseconds: 250_000_000) }
        if p.isRunning { Shell.killTree(p.processIdentifier) }
        guard FileManager.default.fileExists(atPath: file.path) else { throw DebugError("录屏失败", "RECORD") }
    }
}

/// 设备分辨率和屏幕倍数的缓存（多个任务同时读写）
final class SizeCache: @unchecked Sendable {
    private let lock = NSLock()
    private var px: [String: (Int, Int)] = [:]
    private var sc: [String: Double] = [:]
    func get(_ id: String) -> (Int, Int)? { lock.lock(); defer { lock.unlock() }; return px[id] }
    func set(_ id: String, _ s: (Int, Int)) { lock.lock(); px[id] = s; lock.unlock() }
    func scale(_ id: String) -> Double? { lock.lock(); defer { lock.unlock() }; return sc[id] }
    func setScale(_ id: String, _ s: Double) { lock.lock(); sc[id] = s; lock.unlock() }
}
