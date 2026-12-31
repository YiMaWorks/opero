import Foundation

/// 安卓真机 / 模拟器：全部走 adb（不需要 macOS 的屏幕录制、辅助功能权限）
public struct ADB: Sendable {
    public let adb: String
    public let emulator: String?

    public init(adb: String, emulator: String?) { self.adb = adb; self.emulator = emulator }

    // MARK: 基础

    @discardableResult
    func run(_ args: [String], timeout: TimeInterval = 30) async throws -> Shell.Result {
        try await Shell.run(adb, args, timeout: timeout)
    }

    /// adb -s <序列号> …，失败抛人话
    @discardableResult
    func dev(_ serial: String, _ args: [String], timeout: TimeInterval = 30, what: String) async throws -> Shell.Result {
        let r = try await run(["-s", serial] + args, timeout: timeout)
        if !r.ok { throw DebugError("\(what)失败：\(r.brief)", "ADB") }
        return r
    }

    /// adb -s <序列号> shell …（参数在手机那边的 shell 里再拼一次，调用方负责引号）
    @discardableResult
    func shell(_ serial: String, _ cmd: String, timeout: TimeInterval = 30, what: String) async throws -> String {
        try await dev(serial, ["shell", cmd], timeout: timeout, what: what).stdout
    }

    /// 先起 adb 服务（以后的 adb 命令就不会再拉起常驻进程、占着输出管道）
    public func startServer() async {
        _ = try? await Shell.run(adb, ["start-server"], timeout: 20)
    }

    /// 手机 shell 里用的单引号转义
    public static func q(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }

    // MARK: 设备列表

    public struct Listed: Equatable, Sendable {
        public var serial: String
        public var state: String      // online / unauthorized / offline
        public var model: String?
        public var wifi: Bool
        public var emulator: Bool
    }

    /// 解析 `adb devices -l`
    public static func parseDevices(_ out: String) -> [Listed] {
        var r: [Listed] = []
        for line in out.split(whereSeparator: \.isNewline) {
            let parts = line.split(whereSeparator: { $0 == " " || $0 == "\t" }).map(String.init)
            guard parts.count >= 2, !line.hasPrefix("List of devices"), !line.hasPrefix("*") else { continue }
            let serial = parts[0]
            let st = parts[1] == "device" ? "online" : parts[1]
            let model = parts.first { $0.hasPrefix("model:") }.map { String($0.dropFirst(6)).replacingOccurrences(of: "_", with: " ") }
            let emu = serial.hasPrefix("emulator-")
            let wifi = !emu && (serial.contains(":") || serial.contains("._adb-tls-connect."))
            r.append(Listed(serial: serial, state: st, model: model, wifi: wifi, emulator: emu))
        }
        return r
    }

    public func listed() async -> [Listed] {
        guard let r = try? await run(["devices", "-l"], timeout: 15), r.ok else { return [] }
        return Self.parseDevices(r.stdout)
    }

    /// 模拟器（AVD）名单
    public func avds() async -> [String] {
        guard let emulator, let r = try? await Shell.run(emulator, ["-list-avds"], timeout: 20), r.ok else { return [] }
        return r.stdout.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty && !$0.hasPrefix("INFO") && !$0.contains(" ") }
    }

    /// 开着的模拟器叫什么（emulator-5554 → Pixel_7_API_34）
    public func avdName(_ serial: String) async -> String? {
        guard let r = try? await run(["-s", serial, "emu", "avd", "name"], timeout: 10), r.ok else { return nil }
        return r.stdout.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }.first { !$0.isEmpty && $0 != "OK" }
    }

    /// 一台在线设备的详细：型号、安卓版本、屏幕分辨率
    public func details(_ serial: String) async -> (model: String?, os: String?, w: Int?, h: Int?) {
        let props = (try? await shell(serial, "getprop ro.product.model; getprop ro.build.version.release; wm size", timeout: 10, what: "读设备信息")) ?? ""
        let lines = props.split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
        let model = lines.first.flatMap { $0.isEmpty ? nil : $0 }
        let os = lines.count > 1 && !lines[1].isEmpty ? lines[1] : nil
        let size = Self.parseWmSize(props)
        return (model, os, size?.0, size?.1)
    }

    /// `wm size`：有 Override 用 Override（屏幕实际显示的分辨率）
    public static func parseWmSize(_ s: String) -> (Int, Int)? {
        var phys: (Int, Int)?, over: (Int, Int)?
        for line in s.split(whereSeparator: \.isNewline) {
            guard let r = line.range(of: #"(\d+)x(\d+)"#, options: .regularExpression) else { continue }
            let nums = line[r].split(separator: "x").compactMap { Int($0) }
            guard nums.count == 2 else { continue }
            if line.contains("Override") { over = (nums[0], nums[1]) } else if line.contains("Physical") { phys = (nums[0], nums[1]) }
        }
        return over ?? phys
    }

    // MARK: 模拟器

    /// 开模拟器，等开机完成（最多 3 分钟）。回序列号
    public func startEmulator(_ avd: String, logPath: String) async throws -> String {
        guard let emulator else { throw DebugError("没找到 Android 模拟器（Android SDK 里的 emulator）", "NO_EMULATOR") }
        guard await avds().contains(avd) else { throw DebugError("没有叫 \(avd) 的模拟器", "NOT_FOUND") }
        // 已经开着就直接用
        for l in await listed() where l.emulator {
            if await avdName(l.serial) == avd { return l.serial }
        }
        _ = try Shell.spawn(emulator, ["-avd", avd, "-no-snapshot-save", "-no-boot-anim"], logPath: logPath)
        let deadline = Date().addingTimeInterval(180)
        while Date() < deadline {
            try await Task.sleep(nanoseconds: 3_000_000_000)
            for l in await listed() where l.emulator && l.state == "online" {
                guard await avdName(l.serial) == avd else { continue }
                if let b = try? await run(["-s", l.serial, "shell", "getprop sys.boot_completed"], timeout: 10), b.stdout.trimmingCharacters(in: .whitespacesAndNewlines) == "1" {
                    return l.serial
                }
            }
        }
        throw DebugError("模拟器 \(avd) 3 分钟还没开好，日志在 \(logPath)", "TIMEOUT")
    }

    public func stopEmulator(_ serial: String) async throws {
        try await dev(serial, ["emu", "kill"], timeout: 20, what: "关模拟器")
    }

    // MARK: 应用

    public func install(_ serial: String, apk: String, replace: Bool) async throws {
        var args = ["install"]
        if replace { args.append("-r") }
        args += ["-t", apk]
        let r = try await run(["-s", serial] + args, timeout: 600)
        let out = r.stdout + r.stderr
        if !r.ok || out.contains("Failure") {
            let why = out.split(whereSeparator: \.isNewline).first { $0.contains("Failure") }.map(String.init) ?? r.brief
            if why.contains("INSTALL_FAILED_UPDATE_INCOMPATIBLE") {
                throw DebugError("签名和手机上已装的不一样，要先卸载再装（\(why)）", "SIGNATURE")
            }
            if why.contains("INSTALL_FAILED_USER_RESTRICTED") || why.contains("INSTALL_CANCELED_BY_USER") {
                throw DebugError("手机拦了安装：手机上要点「允许」，小米 / OPPO 等要在开发者选项里打开「USB 安装」（\(why)）", "USER_RESTRICTED")
            }
            throw DebugError("安装失败：\(why)", "INSTALL")
        }
    }

    /// 装好的包的版本
    public func versionName(_ serial: String, package: String) async -> String? {
        guard let s = try? await shell(serial, "dumpsys package \(Self.q(package)) | grep -m1 versionName", timeout: 15, what: "读版本") else { return nil }
        return s.components(separatedBy: "versionName=").dropFirst().first?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public func launch(_ serial: String, package: String, activity: String?) async throws {
        if let activity, !activity.isEmpty {
            let comp = activity.contains("/") ? activity : "\(package)/\(activity)"
            let out = try await shell(serial, "am start -n \(Self.q(comp))", timeout: 30, what: "启动")
            if out.contains("Error") { throw DebugError("启动失败：\(out.trimmingCharacters(in: .whitespacesAndNewlines))", "LAUNCH") }
        } else {
            let out = try await shell(serial, "monkey -p \(Self.q(package)) -c android.intent.category.LAUNCHER 1", timeout: 30, what: "启动")
            if out.contains("No activities found") || out.contains("monkey aborted") {
                throw DebugError("启动失败：手机上没装 \(package)，或者它没有启动页", "LAUNCH")
            }
        }
    }

    public func forceStop(_ serial: String, package: String) async throws {
        try await shell(serial, "am force-stop \(Self.q(package))", what: "停止应用")
    }

    public func clear(_ serial: String, package: String) async throws {
        let out = try await shell(serial, "pm clear \(Self.q(package))", what: "清数据")
        if !out.contains("Success") { throw DebugError("清数据失败：\(out.trimmingCharacters(in: .whitespacesAndNewlines))", "CLEAR") }
    }

    public func uninstall(_ serial: String, package: String) async throws {
        let r = try await run(["-s", serial, "uninstall", package], timeout: 60)
        if !r.stdout.contains("Success") { throw DebugError("卸载失败：\(r.brief)", "UNINSTALL") }
    }

    public func pids(_ serial: String, package: String) async -> [String] {
        let s = (try? await run(["-s", serial, "shell", "pidof \(Self.q(package))"], timeout: 10))?.stdout ?? ""
        return s.split(whereSeparator: { $0 == " " || $0.isNewline }).map(String.init).filter { Int($0) != nil }
    }

    // MARK: 截屏和操作

    /// 截屏：原图 PNG
    public func screencapPNG(_ serial: String) async throws -> Data {
        let r = try await dev(serial, ["exec-out", "screencap", "-p"], timeout: 20, what: "截屏")
        guard r.out.count > 100 else { throw DebugError("截屏没拿到图（手机锁屏了？）", "SCREENSHOT") }
        return r.out
    }

    public func screenshot(_ serial: String) async throws -> Shot {
        try Images.shot(fromImageData: try await screencapPNG(serial))
    }

    public func tap(_ serial: String, x: Int, y: Int) async throws {
        try await shell(serial, "input tap \(x) \(y)", what: "点击")
    }

    public func swipe(_ serial: String, x1: Int, y1: Int, x2: Int, y2: Int, ms: Int) async throws {
        try await shell(serial, "input swipe \(x1) \(y1) \(x2) \(y2) \(max(ms, 1))", timeout: Double(ms) / 1000 + 20, what: "滑动")
    }

    public static let keys: [String: Int] = ["back": 4, "home": 3, "enter": 66, "recents": 187, "menu": 82, "delete": 67, "tab": 61, "power": 26, "volume_up": 24, "volume_down": 25, "escape": 111]

    public func key(_ serial: String, _ key: String) async throws {
        let code: Int
        if let k = Self.keys[key.lowercased()] { code = k } else if let n = Int(key) { code = n } else {
            throw DebugError("不认识的按键 \(key)（可以用 back / home / enter / recents，或者 keycode 数字）", "BAD_ARGS")
        }
        try await shell(serial, "input keyevent \(code)", what: "按键")
    }

    /// `input text` 的转义：空格写成 %s，再整体单引号
    public static func inputTextArg(_ s: String) -> String {
        q(s.replacingOccurrences(of: "%", with: "\\%").replacingOccurrences(of: " ", with: "%s"))
    }

    public static let adbKeyboard = "com.android.adbkeyboard"

    /// 打字：英文数字直接 input text；中文等走 ADB Keyboard（手机上要装，见 README）
    public func text(_ serial: String, _ s: String) async throws {
        if s.allSatisfy({ $0.isASCII && !$0.isNewline }) {
            try await shell(serial, "input text \(Self.inputTextArg(s))", what: "输入文字")
            return
        }
        let pkgs = (try? await shell(serial, "pm list packages \(Self.adbKeyboard)", what: "查输入法")) ?? ""
        guard pkgs.contains(Self.adbKeyboard) else {
            throw DebugError("要输入中文等非英文字符，手机上要先装 ADB Keyboard（github.com/senzhk/ADBKeyBoard），装好再试；英文数字不用装", "NEED_ADB_KEYBOARD")
        }
        let prev = (try? await shell(serial, "settings get secure default_input_method", what: "查输入法"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let ime = "\(Self.adbKeyboard)/.AdbIME"
        try await shell(serial, "ime enable \(ime) >/dev/null 2>&1; ime set \(ime)", what: "切输入法")
        try await Task.sleep(nanoseconds: 300_000_000)
        let b64 = Data(s.utf8).base64EncodedString()
        try await shell(serial, "am broadcast -a ADB_INPUT_B64 --es msg \(b64)", what: "输入文字")
        try await Task.sleep(nanoseconds: 300_000_000)
        if !prev.isEmpty && prev != "null" && prev != ime { _ = try? await shell(serial, "ime set \(Self.q(prev))", what: "切回输入法") }
    }

    // MARK: 界面结构

    /// uiautomator dump：普通 App 能拿到按钮；Unity / Cocos 整屏是画出来的，基本拿不到（回空）
    public func uiTree(_ serial: String) async throws -> [JSONObject] {
        let path = "/sdcard/opero-ui.xml"
        let out = try await shell(serial, "uiautomator dump \(path) >/dev/null 2>&1; cat \(path); rm -f \(path)", timeout: 40, what: "读界面结构")
        return UITree.parse(Data(out.utf8))
    }

    // MARK: 日志

    /// 抓日志：since 秒内，按包的进程过滤，额外带上 Unity / cocos / 崩溃的标签；最多 400 行
    public func logs(_ serial: String, package: String?, since: Int, level: String?, grep: String?) async throws -> (text: String, crash: String?) {
        let now = (try? await shell(serial, "date +%s", what: "读手机时间"))?.trimmingCharacters(in: .whitespacesAndNewlines)
        var args = ["-s", serial, "logcat", "-d", "-v", "threadtime"]
        if let n = now.flatMap({ Int($0) }) { args += ["-t", "\(n - max(since, 1)).000"] } else { args += ["-t", "5000"] }
        let r = try await run(args, timeout: 60)
        if !r.ok { throw DebugError("抓日志失败：\(r.brief)", "ADB") }
        var pids = Set<String>()
        if let package { pids.formUnion(await self.pids(serial, package: package)) }
        return LogFilter.filter(r.stdout, package: package, pids: pids, level: level, grep: grep, max: 400)
    }

    // MARK: 性能

    public func perf(_ serial: String, package: String) async throws -> JSONObject {
        var data: JSONObject = [:]
        let pids = await self.pids(serial, package: package)
        if pids.isEmpty { throw DebugError("\(package) 没在运行", "NOT_RUNNING") }
        // 内存
        if let m = try? await shell(serial, "dumpsys meminfo \(Self.q(package))", timeout: 20, what: "读内存"), let kb = Perf.meminfoKB(m) {
            data["memMb"] = Int((Double(kb) / 1024).rounded())
        }
        // CPU（按一个核算的百分比，多核能超过 100）
        if let c = try? await shell(serial, "top -b -n 1 -q -p \(pids[0]) -o %CPU", timeout: 15, what: "读 CPU"),
           let v = c.split(whereSeparator: \.isNewline).compactMap({ Double($0.trimmingCharacters(in: .whitespaces)) }).last {
            data["cpu"] = v
        }
        // 帧率：先看 SurfaceFlinger（游戏的 SurfaceView 也算得到），不行再用 gfxinfo 一秒内画了几帧
        if let fps = await fpsSurfaceFlinger(serial, package: package) {
            data["fps"] = fps
        } else if let fps = await fpsGfx(serial, package: package) {
            data["fps"] = fps
        }
        return data
    }

    func fpsSurfaceFlinger(_ serial: String, package: String) async -> Int? {
        guard let list = try? await shell(serial, "dumpsys SurfaceFlinger --list", timeout: 15, what: "读图层") else { return nil }
        let layers = list.split(whereSeparator: \.isNewline).map(String.init).filter { $0.contains(package) }
        // SurfaceView（游戏）优先，其次 BLAST，再次随便一个
        let pick = layers.first { $0.contains("SurfaceView") && !$0.contains("Background") } ?? layers.first { $0.contains("BLAST") } ?? layers.first
        guard let layer = pick else { return nil }
        guard let lat = try? await shell(serial, "dumpsys SurfaceFlinger --latency \(Self.q(layer))", timeout: 15, what: "读帧") else { return nil }
        return Perf.fpsFromLatency(lat)
    }

    func fpsGfx(_ serial: String, package: String) async -> Int? {
        _ = try? await shell(serial, "dumpsys gfxinfo \(Self.q(package)) reset", timeout: 15, what: "读帧")
        try? await Task.sleep(nanoseconds: 1_000_000_000)
        guard let s = try? await shell(serial, "dumpsys gfxinfo \(Self.q(package))", timeout: 15, what: "读帧") else { return nil }
        return Perf.totalFrames(s)
    }

    // MARK: 录屏、文件

    public func record(_ serial: String, sec: Int, to local: URL) async throws {
        let remote = "/sdcard/opero-rec.mp4"
        let s = min(max(sec, 1), 30)
        try await shell(serial, "screenrecord --time-limit \(s) \(remote)", timeout: Double(s) + 30, what: "录屏")
        try await dev(serial, ["pull", remote, local.path], timeout: 120, what: "取录屏")
        _ = try? await shell(serial, "rm -f \(remote)", what: "删临时文件")
    }

    /// push / pull 只许 /sdcard/Android/data/<包>/ 和 /sdcard/Download/
    public static func allowedPhonePath(_ p: String) -> Bool {
        if p.contains("..") || p.contains("\n") { return false }
        let norm = p.replacingOccurrences(of: "/storage/emulated/0/", with: "/sdcard/")
        if norm.hasPrefix("/sdcard/Download/") { return true }
        if norm.hasPrefix("/sdcard/Android/data/") {
            let rest = norm.dropFirst("/sdcard/Android/data/".count)
            return rest.contains("/") && !rest.hasPrefix("/")
        }
        return false
    }

    public func push(_ serial: String, local: String, remote: String) async throws {
        try await dev(serial, ["push", local, remote], timeout: 600, what: "传到手机")
    }

    public func pull(_ serial: String, remote: String, local: String) async throws {
        try await dev(serial, ["pull", remote, local], timeout: 600, what: "从手机取")
    }
}

// MARK: - 解析（纯函数，有测试）

public enum UITree {
    /// uiautomator 的 XML → 精简的节点：文字、id、说明、能不能点、坐标框 [x1,y1,x2,y2]
    public static func parse(_ xml: Data) -> [JSONObject] {
        let d = Delegate()
        let p = XMLParser(data: xml)
        p.delegate = d
        p.parse()
        return d.nodes
    }

    final class Delegate: NSObject, XMLParserDelegate {
        var nodes: [JSONObject] = []
        func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?, attributes a: [String: String] = [:]) {
            guard name == "node" else { return }
            let text = a["text"] ?? "", id = a["resource-id"] ?? "", desc = a["content-desc"] ?? ""
            let click = a["clickable"] == "true"
            guard !text.isEmpty || !desc.isEmpty || !id.isEmpty || click else { return }
            var o: JSONObject = [:]
            if !text.isEmpty { o["text"] = text }
            if !id.isEmpty { o["id"] = id }
            if !desc.isEmpty { o["desc"] = desc }
            if click { o["click"] = true }
            if let b = a["bounds"] { o["box"] = UITree.bounds(b) }
            nodes.append(o)
        }
    }

    /// "[0,63][1080,210]" → [0,63,1080,210]
    public static func bounds(_ s: String) -> [Int] {
        s.split(whereSeparator: { "[],".contains($0) }).compactMap { Int($0) }
    }
}

public enum LogFilter {
    static let extraTags: Set<String> = ["Unity", "cocos", "cocos2d-x", "jswrapper", "AndroidRuntime", "CRASH", "DEBUG", "libc"]
    static let levels = ["V", "D", "I", "W", "E", "F"]

    /// threadtime 一行：MM-DD HH:MM:SS.mmm  PID  TID L TAG: msg
    public struct Line { public var pid: String; public var level: String; public var tag: String; public var raw: String }

    public static func parseLine(_ s: Substring) -> Line? {
        // 日期 时间 PID TID 级别 「TAG   : 内容」（TAG 后面可能有空格）
        let parts = s.split(separator: " ", maxSplits: 5, omittingEmptySubsequences: true)
        guard parts.count >= 6, parts[0].count == 5, parts[0].contains("-") else { return nil }
        let rest = parts[5]
        let tag = rest.split(separator: ":", maxSplits: 1).first.map { $0.trimmingCharacters(in: .whitespaces) } ?? ""
        return Line(pid: String(parts[2]), level: String(parts[4]), tag: tag, raw: String(s))
    }

    public static func filter(_ out: String, package: String?, pids: Set<String>, level: String?, grep: String?, max: Int) -> (text: String, crash: String?) {
        var pidSet = pids
        let all = out.split(whereSeparator: \.isNewline)
        // 这段时间里这个包起过的进程也算（闪退后 pid 就换了）："Start proc 12345:com.x/u0a1"
        if let package {
            for l in all where l.contains("Start proc ") && l.contains(":\(package)") {
                if let r = l.range(of: "Start proc ") {
                    let num = l[r.upperBound...].prefix { $0.isNumber }
                    if !num.isEmpty { pidSet.insert(String(num)) }
                }
            }
        }
        let minLevel = level.flatMap { levels.firstIndex(of: $0.uppercased().prefix(1).description) } ?? 0
        var kept: [String] = []
        var crash: [String] = []
        var inCrash = false
        for l in all {
            guard let p = parseLine(l) else { continue }
            let mine = package == nil || pidSet.contains(p.pid) || extraTags.contains(p.tag) || l.contains(package!)
            guard mine else { inCrash = false; continue }
            // 崩溃：Java 的 FATAL EXCEPTION 段、native 的 *** *** *** 段、Unity / cocos 的报错
            if p.tag == "AndroidRuntime" && l.contains("FATAL EXCEPTION") { inCrash = true }
            else if p.tag == "DEBUG" && l.contains("*** *** ***") { inCrash = true }
            else if !(p.tag == "AndroidRuntime" || p.tag == "DEBUG" || p.tag == "libc") { inCrash = false }
            if inCrash || ((p.tag == "Unity" || p.tag.hasPrefix("cocos") || p.tag == "jswrapper") && (p.level == "E" || p.level == "F")) {
                if crash.count < 120 { crash.append(p.raw) }
            }
            let li = levels.firstIndex(of: p.level) ?? 0
            if li < minLevel && !inCrash { continue }
            if let g = grep, !g.isEmpty, !l.localizedCaseInsensitiveContains(g) { continue }
            kept.append(p.raw)
        }
        let text = kept.suffix(max).joined(separator: "\n")
        return (text, crash.isEmpty ? nil : crash.joined(separator: "\n"))
    }
}

public enum Perf {
    /// dumpsys meminfo 的 TOTAL PSS（KB）
    public static func meminfoKB(_ s: String) -> Int? {
        for line in s.split(whereSeparator: \.isNewline) {
            let t = line.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("TOTAL PSS:") || t.hasPrefix("TOTAL:") || t.hasPrefix("TOTAL ") {
                let nums = t.split(whereSeparator: { $0 == " " || $0 == ":" }).compactMap { Int($0) }
                if let n = nums.first { return n }
            }
        }
        return nil
    }

    /// SurfaceFlinger --latency：第一行刷新周期，后面每行「期望 实际 就绪」三个纳秒；数最近一秒里真显示了的帧
    public static func fpsFromLatency(_ s: String) -> Int? {
        let lines = s.split(whereSeparator: \.isNewline).dropFirst()
        var times: [Int64] = []
        for l in lines {
            let n = l.split(whereSeparator: { $0 == " " || $0 == "\t" }).compactMap { Int64($0) }
            guard n.count >= 3 else { continue }
            let t = n[1]
            if t > 0 && t != Int64.max { times.append(t) }
        }
        guard let last = times.max(), times.count >= 2 else { return nil }
        // 最近一秒里的帧：(帧数 - 1) / 首尾间隔
        let recent = times.filter { last - $0 < 1_000_000_000 }
        guard recent.count >= 2, let first = recent.min(), last > first else { return nil }
        return Int((Double(recent.count - 1) / (Double(last - first) / 1e9)).rounded())
    }

    /// gfxinfo 的 Total frames rendered（reset 后一秒）
    public static func totalFrames(_ s: String) -> Int? {
        for line in s.split(whereSeparator: \.isNewline) where line.contains("Total frames rendered:") {
            return Int(line.split(separator: ":").last?.trimmingCharacters(in: .whitespaces) ?? "")
        }
        return nil
    }
}
