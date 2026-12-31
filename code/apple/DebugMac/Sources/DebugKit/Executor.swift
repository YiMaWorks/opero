import Foundation

/// 执行任务时的现场（开关、设备、工具）。每个任务开始时现取一次（排着队的任务等到了，开关可能已经关了）
public struct ExecContext: @unchecked Sendable {
    public var allowControl: Bool
    public var allowBuild: Bool
    public var ownerBusy: Bool
    public var devices: [DeviceInfo]
    public var tools: Toolbox
    public var chromeMax: Int
    public init(allowControl: Bool, allowBuild: Bool, ownerBusy: Bool, devices: [DeviceInfo], tools: Toolbox, chromeMax: Int) {
        self.allowControl = allowControl; self.allowBuild = allowBuild; self.ownerBusy = ownerBusy
        self.devices = devices; self.tools = tools; self.chromeMax = chromeMax
    }
}

/// 执行过程中给界面的消息
public enum ExecEvent: @unchecked Sendable {
    case started(DebugTask, what: String)
    case finished(DebugTask, TaskOutcome, ms: Int, what: String)
    /// 员工点了哪里（实时画面上画点击圈）
    case tap(device: String, emp: EmpRef, x: Int, y: Int)
    /// 新截图（实时画面、时间线）
    case shot(device: String, emp: EmpRef, shot: Shot, what: String)
    /// 这台设备在测哪个应用（看日志、看性能用）
    case package(device: String, name: String)
    case build(BuildRecord)
    case buildLines([String])
    /// 设备变了（开关了模拟器），马上重新扫一遍
    case devicesChanged
}

/// 只执行协议里列的 op（不提供任意命令）；同一台设备上的任务一个接一个做，不同设备可以同时做；编译同时只一个
public final class Executor: @unchecked Sendable {
    public static let owner = EmpRef(id: "owner", name: "你", avatar: "你")

    let api: OperoAPI
    let context: @Sendable () async -> ExecContext
    let onEvent: @Sendable (ExecEvent) -> Void
    public let chrome = ChromePool()
    public let builds = JSONLStore<BuildRecord>("builds.jsonl", keep: 50)

    private let lock = NSLock()
    private var running: [String: (task: DebugTask, job: Task<Void, Never>)] = [:]
    private var tails: [String: Task<Void, Never>] = [:]
    private var lastPackage: [String: String] = [:]
    private var building = false

    public init(api: OperoAPI, context: @escaping @Sendable () async -> ExecContext, onEvent: @escaping @Sendable (ExecEvent) -> Void) {
        self.api = api; self.context = context; self.onEvent = onEvent
    }

    // MARK: 收任务、取消

    /// Opero 派来的任务：排进这台设备的队，做完把结果交回去
    public func submit(_ t: DebugTask) {
        // 排队的单位：编译一条；Chrome 按「设备 + 员工」（每人一个窗口，别人打开慢不耽误你）；其它按设备
        let key: String
        if t.op == "build" { key = "build" }
        else if t.needsBuildSwitch { key = "tool" }                                      // TestFlight、小程序：一个接一个，不跟编译抢
        else if t.op.hasPrefix("browser.") { key = "\(t.device ?? "browser")|\(t.emp.id)" }
        else if t.op == "ble.scan" || t.op == "serial.list" { key = t.op }
        else if t.op.hasPrefix("serial.") || t.op.hasPrefix("esp.") { key = "serial:\(t.args.str("port") ?? t.device ?? "")" }
        else if t.isOwnerView { key = "view|\(t.device ?? "")" }                         // 主人看画面不排在员工后面
        else { key = t.device ?? "-" }
        lock.lock()
        let prev = tails[key]
        let job = Task { [weak self] in
            await prev?.value
            guard let self else { return }
            let outcome: TaskOutcome
            let what = Self.describe(t)
            let start = Date()
            if Task.isCancelled {
                outcome = .fail("已经停了", "CANCELLED")
            } else {
                self.onEvent(.started(t, what: what))
                outcome = await self.perform(t)
            }
            let ms = Int(Date().timeIntervalSince(start) * 1000)
            await self.report(t.id, outcome)
            self.onEvent(.finished(t, outcome, ms: ms, what: what))
            self.lock.lock(); self.running[t.id] = nil; self.lock.unlock()
        }
        running[t.id] = (t, job)
        tails[key] = job
        lock.unlock()
    }

    public func cancel(_ id: String) {
        lock.lock(); let j = running[id]?.job; lock.unlock()
        j?.cancel()
    }

    /// 按条件停：关「允许员工控制」只停设备和浏览器的，关「允许员工编译」只停编译，「停止」只停那个员工在那台设备上的
    public func cancel(where match: (DebugTask) -> Bool) {
        lock.lock(); let jobs = running.values.filter { match($0.task) }.map { $0.job }; lock.unlock()
        jobs.forEach { $0.cancel() }
    }

    public func cancelAll() { cancel(where: { _ in true }) }

    public var busyCount: Int { lock.lock(); defer { lock.unlock() }; return running.count }

    func report(_ id: String, _ r: TaskOutcome) async {
        for i in 0..<3 {
            do { try await api.result(id, r); return } catch {
                if let e = error as? APIError, e.status >= 400 && e.status < 500 { return }   // 任务已经没了
                try? await Task.sleep(nanoseconds: UInt64(i + 1) * 2_000_000_000)
            }
        }
    }

    /// 主人在 Mac 上自己点的（截屏、返回、主页、重启应用、看日志）：不受开关限制，不交给 Opero
    public func runLocal(op: String, device: String, args: JSONObject = [:]) async -> TaskOutcome {
        let t = DebugTask(id: "local-\(UUID().uuidString.prefix(8))", op: op, device: device, emp: Self.owner, args: args)
        let what = Self.describe(t)
        let start = Date()
        let r = await perform(t, local: true)
        onEvent(.finished(t, r, ms: Int(Date().timeIntervalSince(start) * 1000), what: what))
        return r
    }

    public func testedPackage(on device: String) -> String? { lock.lock(); defer { lock.unlock() }; return lastPackage[device] }
    func setPackage(_ device: String, _ p: String) {
        lock.lock(); lastPackage[device] = p; lock.unlock()
        onEvent(.package(device: device, name: p))
    }

    // MARK: 执行

    func perform(_ t: DebugTask, local: Bool = false) async -> TaskOutcome {
        let ctx = await context()
        // 主人本人看画面不受开关限制；小程序、TestFlight 归「允许员工编译」；烧固件、串口、蓝牙归「允许员工控制」
        if !local && !t.isOwnerView {
            if t.needsBuildSwitch {
                if !ctx.allowBuild { return .fail("主人没打开「允许员工编译」", "NOT_ALLOWED") }
            } else if t.op != "devices" && t.op != "serial.list" && !ctx.allowControl {
                return .fail("主人没打开「允许员工控制」", "NOT_ALLOWED")
            }
            if ctx.ownerBusy && t.op != "devices" { return .fail("主人在用调试机，先等等", "OWNER_BUSY") }
        }
        do {
            if t.op == "build" { return try await build(t, ctx) }
            if t.op == "testflight.upload" { return try await job(t, ctx, kind: "testflight") { b, _ in try await b.testflight() } }
            if t.op.hasPrefix("miniprogram.") { return try await job(t, ctx, kind: "小程序") { b, rec in try await b.miniprogram(record: &rec) } }
            if t.op.hasPrefix("browser.") { return try await browser(t, ctx) }
            if t.op.hasPrefix("serial.") || t.op.hasPrefix("esp.") || t.op == "ble.scan" { return try await hardware(t, ctx) }
            if let id = t.device, let d = ctx.devices.first(where: { $0.id == id }), d.isIOS { return try await ios(t, ctx, d, local: local) }
            if let id = t.device, id.hasPrefix("ios:") || id.hasPrefix("sim:") { throw DebugError("调试机上没有这台设备（\(id)）", "NO_DEVICE") }
            return try await phone(t, ctx, local: local)
        } catch is CancellationError {
            return .fail("已经停了", "CANCELLED")
        } catch let e as DebugError {
            return .fail(e.message, e.code)
        } catch let e as APIError {
            return .fail(e.message, e.code.isEmpty ? "OPERO" : e.code)
        } catch {
            if Task.isCancelled { return .fail("已经停了", "CANCELLED") }
            return .fail(error.localizedDescription, "FAILED")
        }
    }

    // MARK: 手机 / 模拟器

    func makeADB(_ ctx: ExecContext) throws -> ADB {
        guard let p = ctx.tools.adb else { throw DebugError("这台 Mac 没有 adb：装 Android Studio 或者 Android SDK Platform-Tools", "NO_ADB") }
        return ADB(adb: p, emulator: ctx.tools.emulator)
    }

    /// 找到设备的序列号；模拟器没开就先开（要用时自动开）
    func serial(_ t: DebugTask, _ ctx: ExecContext, _ adb: ADB) async throws -> (String, DeviceInfo) {
        guard let id = t.device, let d = ctx.devices.first(where: { $0.id == id }) else {
            throw DebugError("调试机上没有这台设备（\(t.device ?? "没指定")）", "NO_DEVICE")
        }
        if d.kind == .emulator && (!d.online || d.serial == nil) {
            let s = try await adb.startEmulator(d.name, logPath: AppInfo.dir("logs").appendingPathComponent("emulator-\(d.name).log").path)
            onEvent(.devicesChanged)
            return (s, d)
        }
        switch d.state {
        case "online": break
        case "unauthorized": throw DebugError("\(d.name) 还没授权：手机上点「允许 USB 调试」", "UNAUTHORIZED")
        default: throw DebugError("\(d.name) 现在连不上（\(d.state)）", "OFFLINE")
        }
        guard let s = d.serial else { throw DebugError("\(d.name) 现在连不上", "OFFLINE") }
        return (s, d)
    }

    /// local = 主人在这台 Mac 上自己点的（runLocal 传进来；不看 emp.id，Opero 派来的任务冒充不了）
    func phone(_ t: DebugTask, _ ctx: ExecContext, local: Bool) async throws -> TaskOutcome {
        let a = t.args
        var out = TaskOutcome()
        if t.op == "devices" {
            out.data = ["devices": ctx.devices.map(\.wire)]
            out.text = ctx.devices.isEmpty ? "没有设备" : ctx.devices.map { "\($0.name)（\($0.state)）" }.joined(separator: "、")
            return out
        }
        let adb = try makeADB(ctx)
        let dev = t.device ?? ""

        // 不用先连上设备的
        switch t.op {
        case "emulator.start":
            let name = a.str("avd") ?? (dev.hasPrefix("avd:") ? String(dev.dropFirst(4)) : "")
            if name.isEmpty { throw DebugError("要给 avd（模拟器名字）", "BAD_ARGS") }
            let s = try await adb.startEmulator(name, logPath: AppInfo.dir("logs").appendingPathComponent("emulator-\(name).log").path)
            onEvent(.devicesChanged)
            out.text = "模拟器 \(name) 开好了（\(s)）"
            return out
        case "emulator.stop":
            if let d = ctx.devices.first(where: { $0.id == dev }), d.kind == .emulator, !d.online || d.serial == nil {
                out.text = "模拟器 \(d.name) 本来就没开"
                return out
            }
            let (s, d) = try await serial(t, ctx, adb)
            try await adb.stopEmulator(s)
            onEvent(.devicesChanged)
            out.text = "模拟器 \(d.name) 关了"
            return out
        default: break
        }

        let (s, d) = try await serial(t, ctx, adb)
        let pkgArg = a.str("package")
        if let p = pkgArg, !p.isEmpty, !Self.validPackage(p) { throw DebugError("包名不对：\(p)", "BAD_ARGS") }
        if let act = a.str("activity"), !act.isEmpty, act.range(of: #"^[A-Za-z0-9_.$/]+$"#, options: .regularExpression) == nil || act.hasPrefix("-") {
            throw DebugError("activity 不对：\(act)", "BAD_ARGS")
        }
        func pkg() throws -> String {
            if let p = pkgArg, !p.isEmpty { return p }
            if let p = testedPackage(on: dev) { return p }
            throw DebugError("要给 package（应用包名）", "BAD_ARGS")
        }
        func after() async {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if let shot = try? await adb.screenshot(s) {
                out.images = [shot]
                onEvent(.shot(device: dev, emp: t.emp, shot: shot, what: Self.describe(t)))
            }
        }
        func xy(_ kx: String, _ ky: String) throws -> (Int, Int) {
            guard let x = a.int(kx), let y = a.int(ky) else { throw DebugError("要给 \(kx)、\(ky)（按原始分辨率的坐标）", "BAD_ARGS") }
            if let w = d.w, let h = d.h, x < 0 || y < 0 || x > max(w, h) || y > max(w, h) {
                throw DebugError("坐标 (\(x), \(y)) 超出屏幕（\(w)×\(h)）", "BAD_ARGS")
            }
            return (x, y)
        }

        switch t.op {
        case "install":
            let apk: String
            if local, let lp = a.str("localPath") {
                apk = lp   // 主人在「编译」里点「装到…」：这台编出来的包
            } else {
                guard let fileId = a.str("fileId") else { throw DebugError("要给 fileId（Opero 上的安装包）", "BAD_ARGS") }
                apk = try await localApk(fileId)
            }
            let info = await Self.apkInfo(apk, ctx.tools)
            try await adb.install(s, apk: apk, replace: a.bool("replace") ?? true)
            var data: JSONObject = [:]
            if let p = info.package ?? pkgArg, Self.validPackage(p) {
                data["package"] = p
                setPackage(dev, p)
                if let v = await adb.versionName(s, package: p) ?? info.version { data["version"] = v }
            }
            out.data = data
            out.text = "装好了 \(URL(fileURLWithPath: apk).lastPathComponent)" + (data["version"].map { "（\($0)）" } ?? "")
        case "launch":
            let p = try pkg()
            try await adb.launch(s, package: p, activity: a.str("activity"))
            setPackage(dev, p)
            await after()
            out.text = "启动了 \(p)"
        case "stop":
            let p = try pkg(); try await adb.forceStop(s, package: p); out.text = "停了 \(p)"
        case "clear":
            let p = try pkg(); try await adb.clear(s, package: p); out.text = "清了 \(p) 的数据"
        case "uninstall":
            let p = try pkg(); try await adb.uninstall(s, package: p); out.text = "卸载了 \(p)"
        case "screenshot":
            let shot = try await adb.screenshot(s)
            out.images = [shot]
            onEvent(.shot(device: dev, emp: t.emp, shot: shot, what: "截屏"))
            out.text = "截图 \(shot.w)×\(shot.h)"
        case "tap":
            let (x, y) = try xy("x", "y")
            onEvent(.tap(device: dev, emp: t.emp, x: x, y: y))
            try await adb.tap(s, x: x, y: y)
            await after()
        case "swipe":
            let (x1, y1) = try xy("x1", "y1"), (x2, y2) = try xy("x2", "y2")
            try await adb.swipe(s, x1: x1, y1: y1, x2: x2, y2: y2, ms: a.int("ms") ?? 300)
            await after()
        case "longpress":
            let (x, y) = try xy("x", "y")
            onEvent(.tap(device: dev, emp: t.emp, x: x, y: y))
            try await adb.swipe(s, x1: x, y1: y, x2: x, y2: y, ms: a.int("ms") ?? 800)
            await after()
        case "text":
            guard let txt = a.str("text") else { throw DebugError("要给 text", "BAD_ARGS") }
            try await adb.text(s, txt)
            await after()
        case "key":
            try await adb.key(s, a.str("key") ?? "back")
            await after()
        case "ui":
            let tree = try await adb.uiTree(s)
            out.data = ["tree": tree]
            out.text = tree.isEmpty ? "没拿到界面元素（游戏引擎画的界面拿不到，用截图 + 坐标）" : "\(tree.count) 个界面元素"
        case "logs":
            let p = pkgArg ?? testedPackage(on: dev)
            let r = try await adb.logs(s, package: p, since: a.int("since") ?? 120, level: a.str("level"), grep: a.str("grep"))
            out.text = r.text.isEmpty ? "这段时间没有相关日志" : r.text
            if let c = r.crash { out.data = ["crash": c] }
        case "perf":
            out.data = try await adb.perf(s, package: try pkg())
            out.text = Self.perfText(out.data)
        case "record":
            let sec = min(max(a.int("sec") ?? 10, 1), 30)
            let f = AppInfo.dir("tmp").appendingPathComponent("rec-\(t.id).mp4")
            defer { try? FileManager.default.removeItem(at: f) }
            try await adb.record(s, sec: sec, to: f)
            if local {
                // 主人自己点的录屏：放进「下载」，不交给 Opero
                let dst = Self.downloads("opero-\(d.name)-\(Self.stamp()).mp4")
                try FileManager.default.moveItem(at: f, to: dst)
                out.data = ["path": dst.path]
                out.text = "录好了，在「下载」里：\(dst.lastPathComponent)"
                return out
            }
            let id = try await api.upload(taskId: t.id, file: f, name: "record-\(sec)s.mp4")
            out.data = ["files": [["fileId": id, "name": "record-\(sec)s.mp4"]]]
            out.text = "录了 \(sec) 秒"
        case "push":
            guard let path = a.str("path"), ADB.allowedPhonePath(path) else {
                throw DebugError("只能传到 /sdcard/Download/ 或 /sdcard/Android/data/<包名>/ 下面", "NOT_ALLOWED")
            }
            guard let fileId = a.str("fileId") else { throw DebugError("要给 fileId", "BAD_ARGS") }
            let src = try await localFile(fileId)
            try await adb.push(s, local: src, remote: path)
            out.text = "传好了 \(path)"
        case "pull":
            guard let path = a.str("path"), ADB.allowedPhonePath(path) else {
                throw DebugError("只能取 /sdcard/Download/ 或 /sdcard/Android/data/<包名>/ 下面的文件", "NOT_ALLOWED")
            }
            let name = OperoAPI.safeName(URL(fileURLWithPath: path).lastPathComponent)
            let f = AppInfo.dir("tmp").appendingPathComponent("pull-\(t.id)-\(name)")
            defer { try? FileManager.default.removeItem(at: f) }
            try await adb.pull(s, remote: path, local: f.path)
            let id = try await api.upload(taskId: t.id, file: f, name: name)
            out.data = ["files": [["fileId": id, "name": name]]]
            out.text = "取到了 \(name)"
        default:
            throw DebugError("调试机不认识 \(t.op)（只执行协议里列的操作）", "UNKNOWN_OP")
        }
        return out
    }

    /// 包名：字母开头，字母数字下划线点（防止被 pm / am 当成选项）
    public static func validPackage(_ p: String) -> Bool {
        p.count <= 255 && p.range(of: #"^[A-Za-z][A-Za-z0-9_.]*$"#, options: .regularExpression) != nil
    }

    /// fileId → 本地文件：这台编出来的直接用，不然从 Opero 下
    func localFile(_ fileId: String) async throws -> String {
        try await LocalFiles.shared.fetch(api: api, fileId: fileId)
    }

    func localApk(_ fileId: String) async throws -> String {
        let p = try await localFile(fileId)
        let lower = p.lowercased()
        if lower.hasSuffix(".apk") { return p }
        if lower.hasSuffix(".aab") { throw DebugError("aab 不能直接装到手机上，要 apk", "BAD_FILE") }
        // adb install 要 .apk 结尾（复制一份放在 files/ 里，跟着一起清理）
        let apk = AppInfo.dir("files").appendingPathComponent("\(fileId)-copy.apk").path
        if !FileManager.default.fileExists(atPath: apk) { try FileManager.default.copyItem(atPath: p, toPath: apk) }
        return apk
    }

    /// 读 apk 的包名和版本（Android SDK 的 aapt2 / aapt；没有就不读）
    static func apkInfo(_ apk: String, _ tools: Toolbox) async -> (package: String?, version: String?) {
        guard let sdk = tools.env.androidSdk else { return (nil, nil) }
        let bt = "\(sdk)/build-tools"
        let vers = ((try? FileManager.default.contentsOfDirectory(atPath: bt)) ?? []).sorted { $0.compare($1, options: .numeric) == .orderedDescending }
        for v in vers {
            for tool in ["aapt2", "aapt"] {
                let exe = "\(bt)/\(v)/\(tool)"
                guard FileManager.default.isExecutableFile(atPath: exe) else { continue }
                guard let r = try? await Shell.run(exe, ["dump", "badging", apk], timeout: 60) else { continue }
                if let line = r.stdout.split(whereSeparator: \.isNewline).first(where: { $0.hasPrefix("package:") }) {
                    return (Self.attr(line, "name"), Self.attr(line, "versionName"))
                }
            }
        }
        return (nil, nil)
    }

    static func attr(_ line: Substring, _ k: String) -> String? {
        guard let r = line.range(of: " \(k)='") else { return nil }
        let rest = line[r.upperBound...]
        return rest.firstIndex(of: "'").map { String(rest[..<$0]) }
    }

    /// 「下载」目录里的一个文件名
    public static func downloads(_ name: String) -> URL {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first ?? URL(fileURLWithPath: NSHomeDirectory() + "/Downloads")
        return dir.appendingPathComponent(OperoAPI.safeName(name.replacingOccurrences(of: " ", with: "_")))
    }

    public static func stamp() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f.string(from: Date())
    }

    /// 坐标：有限、不离谱（给个 1e20 不能把 App 弄崩）
    static func coord(_ v: Double?, allowNegative: Bool = false) -> Double? {
        guard let v, v.isFinite, abs(v) <= 100_000, allowNegative || v >= 0 else { return nil }
        return v
    }

    static func perfText(_ d: JSONObject) -> String {
        var parts: [String] = []
        if let f = d.int("fps") { parts.append("帧率 \(f)") }
        if let m = d.int("memMb") { parts.append("内存 \(m) MB") }
        if let c = d.num("cpu") { parts.append("CPU \(Int(c))%") }
        return parts.isEmpty ? "没读到性能数据" : parts.joined(separator: " · ")
    }

    // MARK: 浏览器

    func browser(_ t: DebugTask, _ ctx: ExecContext) async throws -> TaskOutcome {
        let a = t.args
        var out = TaskOutcome()
        let dev = t.device ?? "browser:chrome"
        if dev.hasPrefix("browser:safari") { throw DebugError("Safari 第二期才做", "NOT_SUPPORTED") }
        if t.op == "browser.close" {
            await chrome.close(emp: t.emp.id)
            out.text = "关了 \(t.emp.name) 的 Chrome 窗口"
            return out
        }
        guard let exe = ctx.tools.env.chrome else { throw DebugError("这台 Mac 没装 Chrome", "NO_CHROME") }
        let w = try await chrome.window(for: t.emp, chrome: exe, max: ctx.chromeMax, size: (a.int("width") ?? 1280, a.int("height") ?? 800))
        func shot() async {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if let s = try? await Browser.screenshot(w) {
                out.images = [s]
                onEvent(.shot(device: dev, emp: t.emp, shot: s, what: Self.describe(t)))
            }
            let since = w.opened
            let (c, n) = w.summary(since: since)
            if c + n > 0 { out.data["errors"] = ["console": c, "network": n] }
        }
        switch t.op {
        case "browser.open":
            guard let url = a.str("url") else { throw DebugError("要给 url", "BAD_ARGS") }
            try await Browser.open(w, url: url, width: a.int("width"), height: a.int("height"), mobile: a.bool("mobile") ?? false)
            await shot()
            out.text = "打开了 \(w.url.isEmpty ? url : w.url)"
        case "browser.click":
            let pt = try await Browser.click(w, selector: a.str("selector"), x: Self.coord(a.num("x")), y: Self.coord(a.num("y")))
            onEvent(.tap(device: dev, emp: t.emp, x: Int(Self.coord(pt.0) ?? 0), y: Int(Self.coord(pt.1) ?? 0)))
            await shot()
        case "browser.type":
            guard let txt = a.str("text") else { throw DebugError("要给 text", "BAD_ARGS") }
            try await Browser.type(w, selector: a.str("selector"), text: txt)
            await shot()
        case "browser.scroll":
            // dy：CSS 像素，正往下负往上；x、y 只是鼠标停在哪
            try await Browser.scroll(w, selector: a.str("selector"), x: Self.coord(a.num("x")), y: Self.coord(a.num("y")), dy: max(-100_000, min(100_000, Self.coord(a.num("dy"), allowNegative: true) ?? 600)))
            await shot()
        case "browser.screenshot":
            let shotImg = try await Browser.screenshot(w)
            out.images = [shotImg]
            onEvent(.shot(device: dev, emp: t.emp, shot: shotImg, what: "截图"))
            out.text = "截图 \(shotImg.w)×\(shotImg.h)（CSS 像素）"
        case "browser.eval":
            guard let js = a.str("js") else { throw DebugError("要给 js", "BAD_ARGS") }
            let v = try await Browser.evalReadOnly(w, js)
            out.data = ["value": v ?? NSNull()]
            out.text = v.map { JSONSerialization.isValidJSONObject([$0]) ? JSON.string([$0]) : "\($0)" } ?? "null"
        case "browser.console":
            let since = Date().addingTimeInterval(-Double(a.int("since") ?? 300))
            let lines = w.console(since: since)
            out.text = lines.isEmpty ? "控制台没有报错" : lines.suffix(200).joined(separator: "\n")
            out.data = ["count": lines.count]
        case "browser.network":
            let since = Date().addingTimeInterval(-Double(a.int("since") ?? 300))
            let lines = w.network(since: since)
            out.text = lines.isEmpty ? "没有失败的请求" : lines.suffix(200).joined(separator: "\n")
            out.data = ["count": lines.count]
        default:
            throw DebugError("调试机不认识 \(t.op)", "UNKNOWN_OP")
        }
        return out
    }

    // MARK: 编译

    func build(_ t: DebugTask, _ ctx: ExecContext) async throws -> TaskOutcome {
        lock.lock()
        if building { lock.unlock(); throw DebugError("这台正在编别的，同时只编一个", "BUSY") }
        building = true
        lock.unlock()
        defer { lock.lock(); building = false; lock.unlock() }
        return try await job(t, ctx, kind: t.args.str("kind") ?? "gradle") { b, rec in try await b.run(record: &rec) }
    }

    /// 长任务（编译、TestFlight、小程序）：记一条编译记录、日志边跑边报、主窗口「编译」里看得到
    func job(_ t: DebugTask, _ ctx: ExecContext, kind: String, _ work: (Builder, inout BuildRecord) async throws -> TaskOutcome) async throws -> TaskOutcome {
        let a = t.args
        let logURL = AppInfo.dir("buildlogs").appendingPathComponent("\(t.id).log")
        let title = a.str("projectName") ?? a.str("project").flatMap { $0.isEmpty ? nil : $0 }
            ?? (a.str("repo").map { Builder.projectKey(project: nil, repo: $0) } ?? Self.describe(t))
        var rec = BuildRecord(id: t.id, project: title, repo: a.str("repo") ?? "", commit: a.str("commit") ?? "", branch: a.str("branch"),
                              kind: kind, emp: t.emp.name, started: Date(), step: "排队", logPath: logURL.path)
        builds.put(rec)
        onEvent(.build(rec))
        let pump = LogPump(api: api, taskId: t.id, file: logURL) { [onEvent = self.onEvent] lines in onEvent(.buildLines(lines)) }
        pump.start()
        let stepBox = StepBox()
        let b = Builder(api: api, tools: ctx.tools, task: t, onLine: { pump.add($0) }, onStep: { [onEvent = self.onEvent, builds = self.builds] step in
            stepBox.step = step
            pump.add("== \(step) ==")
            if var r = builds.all.first(where: { $0.id == t.id }) { r.step = step; builds.put(r); onEvent(.build(r)) }
        })
        do {
            let out = try await work(b, &rec)
            if let txt = out.text { pump.add(txt) }
            await pump.stop()
            rec.step = "完成"; rec.ok = true; rec.ended = Date()
            builds.put(rec)
            onEvent(.build(rec))
            return out
        } catch {
            pump.add("✗ \(error.localizedDescription)")
            await pump.stop()
            rec.step = stepBox.step; rec.ok = false; rec.ended = Date()
            rec.error = Task.isCancelled ? "停了" : error.localizedDescription
            builds.put(rec)
            onEvent(.build(rec))
            throw error
        }
    }

    // MARK: iPhone / iOS 模拟器

    func ios(_ t: DebugTask, _ ctx: ExecContext, _ dev: DeviceInfo, local: Bool) async throws -> TaskOutcome {
        let a = t.args
        var out = TaskOutcome()
        let io = IOS(idb: ctx.tools.env.idb)
        var d = dev
        // 模拟器：关 / 开
        if t.op == "emulator.stop" {
            guard d.kind == .iosSimulator, let udid = d.serial else { throw DebugError("真机关不了", "NOT_SUPPORTED") }
            if d.online { try await IOS.shutdown(udid) }
            onEvent(.devicesChanged)
            out.text = "模拟器 \(d.name) 关了"
            return out
        }
        if d.kind == .iosSimulator && !d.online {
            guard let udid = d.serial else { throw DebugError("模拟器不对", "NO_DEVICE") }
            try await IOS.boot(udid)
            d.state = "online"
            onEvent(.devicesChanged)
        }
        if t.op == "emulator.start" { out.text = "模拟器 \(d.name) 开好了"; return out }
        switch d.state {
        case "online": break
        case "unauthorized": throw DebugError("\(d.name) 还没信任这台 Mac：iPhone 上点「信任」，Xcode 里配对一次", "UNAUTHORIZED")
        default: throw DebugError("\(d.name) 现在连不上（\(d.state)）：插上线、解锁", "OFFLINE")
        }
        let devId = d.id
        let bundleArg = a.str("package")
        if let b = bundleArg, !b.isEmpty, !Self.validBundle(b) { throw DebugError("bundle id 不对：\(b)", "BAD_ARGS") }
        func bundle() throws -> String {
            if let b = bundleArg, !b.isEmpty { return b }
            if let b = testedPackage(on: devId) { return b }
            throw DebugError("要给 package（bundle id，比如 com.demo.game）", "BAD_ARGS")
        }
        func after() async {
            try? await Task.sleep(nanoseconds: 800_000_000)
            if let shot = try? await io.screenshot(d) {
                out.images = [shot]
                onEvent(.shot(device: devId, emp: t.emp, shot: shot, what: Self.describe(t)))
            }
        }
        func xy(_ kx: String, _ ky: String) throws -> (Int, Int) {
            guard let x = a.int(kx), let y = a.int(ky), x >= 0, y >= 0, x <= 20_000, y <= 20_000 else {
                throw DebugError("要给 \(kx)、\(ky)（按截图的像素坐标）", "BAD_ARGS")
            }
            return (x, y)
        }
        switch t.op {
        case "install":
            let file: String
            if local, let lp = a.str("localPath") { file = lp } else {
                guard let fileId = a.str("fileId") else { throw DebugError("要给 fileId（.ipa 或 .app.zip）", "BAD_ARGS") }
                file = try await localFile(fileId)
            }
            let info = try await io.install(d, file: file)
            var data: JSONObject = [:]
            if let b = info.bundle, Self.validBundle(b) { data["package"] = b; setPackage(devId, b) }
            if let v = info.version { data["version"] = v }
            out.data = data
            out.text = "装好了 \(URL(fileURLWithPath: file).lastPathComponent)" + (info.version.map { "（\($0)）" } ?? "")
        case "launch":
            let b = try bundle()
            try await io.launch(d, bundle: b)
            setPackage(devId, b)
            await after()
            out.text = "启动了 \(b)"
        case "stop":
            let b = try bundle(); try await io.stop(d, bundle: b); out.text = "停了 \(b)"
        case "uninstall":
            let b = try bundle(); try await io.uninstall(d, bundle: b); out.text = "卸载了 \(b)"
        case "clear":
            throw DebugError("iOS 没有「清数据」：卸载再装", "NOT_SUPPORTED")
        case "screenshot":
            let shot = try await io.screenshot(d)
            out.images = [shot]
            if !t.isOwnerView { onEvent(.shot(device: devId, emp: t.emp, shot: shot, what: "截屏")) }
            out.text = "截图 \(shot.w)×\(shot.h)"
        case "tap":
            let (x, y) = try xy("x", "y")
            onEvent(.tap(device: devId, emp: t.emp, x: x, y: y))
            try await io.tap(d, x: x, y: y)
            await after()
        case "longpress":
            let (x, y) = try xy("x", "y")
            onEvent(.tap(device: devId, emp: t.emp, x: x, y: y))
            try await io.tap(d, x: x, y: y, holdMs: min(max(a.int("ms") ?? 800, 100), 10_000))
            await after()
        case "swipe":
            let (x1, y1) = try xy("x1", "y1"), (x2, y2) = try xy("x2", "y2")
            try await io.swipe(d, x1: x1, y1: y1, x2: x2, y2: y2, ms: min(max(a.int("ms") ?? 300, 50), 10_000))
            await after()
        case "text":
            guard let txt = a.str("text") else { throw DebugError("要给 text", "BAD_ARGS") }
            try await io.text(d, txt)
            await after()
        case "key":
            try await io.key(d, a.str("key") ?? "home")
            await after()
        case "logs":
            let r = try await io.logs(d, bundle: bundleArg ?? testedPackage(on: devId), since: min(max(a.int("since") ?? 120, 1), 3600), grep: a.str("grep"))
            out.text = r.text.isEmpty ? "这段时间没有相关日志" : r.text
            if let c = r.crash { out.data = ["crash": c] }
        case "record":
            let sec = min(max(a.int("sec") ?? 10, 1), 30)
            let f = AppInfo.dir("tmp").appendingPathComponent("rec-\(t.id).mp4")
            defer { try? FileManager.default.removeItem(at: f) }
            try await io.record(d, sec: sec, to: f)
            if local {
                let dst = Self.downloads("opero-\(d.name)-\(Self.stamp()).mp4")
                try FileManager.default.moveItem(at: f, to: dst)
                out.data = ["path": dst.path]
                out.text = "录好了，在「下载」里：\(dst.lastPathComponent)"
                return out
            }
            let id = try await api.upload(taskId: t.id, file: f, name: "record-\(sec)s.mp4")
            out.data = ["files": [["fileId": id, "name": "record-\(sec)s.mp4"]]]
            out.text = "录了 \(sec) 秒"
        case "ui", "perf", "push", "pull":
            throw DebugError("iOS 第一版还不支持 \(t.op)", "NOT_SUPPORTED")
        default:
            throw DebugError("调试机不认识 \(t.op)", "UNKNOWN_OP")
        }
        return out
    }

    /// bundle id：字母开头，字母数字 . -
    public static func validBundle(_ b: String) -> Bool {
        b.count <= 255 && b.range(of: #"^[A-Za-z][A-Za-z0-9.-]*$"#, options: .regularExpression) != nil
    }

    // MARK: 硬件（串口、ESP32、蓝牙）

    func hardware(_ t: DebugTask, _ ctx: ExecContext) async throws -> TaskOutcome {
        let a = t.args
        var out = TaskOutcome()
        // 端口：args.port，没给就用设备 id（serial:/dev/cu.xxx）
        func port() throws -> String {
            let p = a.str("port") ?? t.device.flatMap { $0.hasPrefix("serial:") ? String($0.dropFirst(7)) : nil }
            return try Serial.checkPort(p)
        }
        switch t.op {
        case "serial.list":
            let ports = Serial.list()
            out.data = ["ports": ports.map { ["port": $0.port, "desc": $0.desc] }]
            out.text = ports.isEmpty ? "没有串口（板子插上了吗？线能传数据吗？）" : ports.map { "\($0.port)（\($0.desc)）" }.joined(separator: "\n")
        case "esp.flash":
            let p = try port()
            guard let fileId = a.str("fileId") else { throw DebugError("要给 fileId（.bin 固件）", "BAD_ARGS") }
            let file = try await localFile(fileId)
            out.text = try await ESP.flash(esptool: ctx.tools.env.esptool, port: p, file: file, baud: a.int("baud") ?? 460_800,
                                           offset: a.str("offset") ?? "0x0", chip: a.str("chip") ?? "auto", onLine: { _ in })
        case "serial.read":
            let p = try port()
            let baud = a.int("baud") ?? 115_200
            guard (300...3_000_000).contains(baud) else { throw DebugError("baud 不对：\(baud)", "BAD_ARGS") }
            let r = try await Serial.read(port: p, baud: baud, sec: a.int("sec") ?? 10, reset: a.bool("reset") == true, grep: a.str("grep"))
            out.text = r.text.isEmpty ? "这段时间串口没有输出（波特率对吗？）" : r.text
            if let c = r.crash { out.data = ["crash": c] }
        case "ble.scan":
            let list = try await BLEScanner().scan(sec: a.int("sec") ?? 8)
            out.data = ["devices": list]
            var lines: [String] = []
            for x in list.prefix(30) {
                let name = x.str("name") ?? ""
                lines.append("\(name.isEmpty ? "（没名字）" : name) \(x.int("rssi") ?? 0) dBm")
            }
            out.text = list.isEmpty ? "没扫到蓝牙设备" : lines.joined(separator: "\n")
        default:
            throw DebugError("调试机不认识 \(t.op)", "UNKNOWN_OP")
        }
        return out
    }

    // MARK: 给人看的一句

    public static func describe(_ t: DebugTask) -> String {
        let a = t.args
        func pt(_ x: String, _ y: String) -> String { "(\(a.int(x) ?? 0), \(a.int(y) ?? 0))" }
        switch t.op {
        case "devices": return "看设备"
        case "emulator.start": return "开模拟器 \(a.str("avd") ?? t.device ?? "")"
        case "emulator.stop": return "关模拟器"
        case "install": return "安装 \(a.str("name") ?? a.str("fileId") ?? "")"
        case "launch": return "启动 \(a.str("package") ?? "")"
        case "stop": return "停止 \(a.str("package") ?? "应用")"
        case "clear": return "清数据 \(a.str("package") ?? "")"
        case "uninstall": return "卸载 \(a.str("package") ?? "")"
        case "screenshot": return t.isOwnerView ? "看画面" : "截屏"
        case "tap": return "点了 \(pt("x", "y"))"
        case "swipe": return "滑动 \(pt("x1", "y1")) → \(pt("x2", "y2"))"
        case "longpress": return "长按 \(pt("x", "y"))"
        case "text": return "输入「\((a.str("text") ?? "").prefix(30))」"
        case "key": return "按 \(a.str("key") ?? "back")"
        case "ui": return "读界面结构"
        case "logs": return "抓日志"
        case "perf": return "看性能"
        case "record": return "录屏 \(a.int("sec") ?? 10) 秒"
        case "push": return "传文件到 \(a.str("path") ?? "")"
        case "pull": return "取文件 \(a.str("path") ?? "")"
        case "testflight.upload": return "传 TestFlight"
        case "miniprogram.preview": return "小程序预览"
        case "miniprogram.upload": return "小程序上传 \(a.str("version") ?? "")"
        case "miniprogram.test": return "小程序测试"
        case "serial.list": return "看串口"
        case "esp.flash": return "烧固件"
        case "serial.read": return "读串口 \(a.int("sec") ?? 10) 秒"
        case "ble.scan": return "扫蓝牙"
        case "browser.open": return "打开 \(a.str("url") ?? "")"
        case "browser.click": return a.str("selector").map { "点 \($0)" } ?? "点了 \(pt("x", "y"))"
        case "browser.type": return "输入「\((a.str("text") ?? "").prefix(30))」"
        case "browser.scroll": return "滚动"
        case "browser.screenshot": return "截图"
        case "browser.eval": return "读页面的值"
        case "browser.console": return "看控制台"
        case "browser.network": return "看接口"
        case "browser.close": return "关浏览器窗口"
        case "build": return "编译 \(a.str("kind") ?? "") \(a.str("commit") ?? a.str("branch") ?? "")"
        default: return t.op
        }
    }
}

final class StepBox: @unchecked Sendable { var step = "拉代码" }

/// 编译日志：每秒最多报一次给 Opero，同时写本地文件、给主窗口
final class LogPump: @unchecked Sendable {
    let api: OperoAPI
    let taskId: String
    let handle: FileHandle?
    let onLines: @Sendable ([String]) -> Void
    private let lock = NSLock()
    private var buf = ""            // 还没报给 Opero 的
    private var ui: [String] = []   // 还没给主窗口的
    private var loop: Task<Void, Never>?

    /// onLines：每 200 毫秒给主窗口一批（Unity 日志一秒几百行，一行一刷界面会卡）
    init(api: OperoAPI, taskId: String, file: URL, onLines: @escaping @Sendable ([String]) -> Void) {
        self.api = api; self.taskId = taskId; self.onLines = onLines
        FileManager.default.createFile(atPath: file.path, contents: nil)
        handle = try? FileHandle(forWritingTo: file)
    }

    /// 编译输出的每一行（好几个线程会同时调：stdout、stderr、步骤）
    func add(_ line: String) {
        lock.lock()
        buf += line + "\n"
        if buf.utf8.count > 512 << 10 { buf = "…（前面太多，省略）\n" + String(buf.suffix(256 << 10)) }
        ui.append(line)
        if ui.count > 5000 { ui.removeFirst(ui.count - 5000) }
        try? handle?.write(contentsOf: Data((line + "\n").utf8))
        lock.unlock()
    }

    func start() {
        loop = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 200_000_000)
                guard let self else { return }
                self.flushUI()
                tick += 1
                if tick % 5 == 0 { await self.flush() }   // 报给 Opero：每秒最多一次
            }
        }
    }

    func flushUI() {
        lock.lock(); let lines = ui; ui = []; lock.unlock()
        if !lines.isEmpty { onLines(lines) }
    }

    func flush() async {
        lock.lock(); let text = buf; buf = ""; lock.unlock()
        // Opero 一次最多收 64K 字，分几次发
        var rest = Substring(text)
        while !rest.isEmpty {
            let piece = rest.prefix(30_000)
            rest = rest.dropFirst(piece.count)
            try? await api.log(taskId, String(piece))
        }
    }

    func stop() async {
        loop?.cancel()
        flushUI()
        await flush()
        lock.lock(); try? handle?.close(); lock.unlock()
    }
}
