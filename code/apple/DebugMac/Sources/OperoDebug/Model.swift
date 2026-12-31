import AppKit
import DebugKit
import Observation
import ServiceManagement
import SwiftUI

/// 时间线上的一步（实时画面右栏、导出报告）
struct Step: Identifiable {
    let id = UUID()
    var at: Date
    var emp: EmpRef
    var what: String
    var ok: Bool
    var error: String?
    var crash: String?
    var thumb: NSImage?
    var running = false
}

/// 一台设备上某个员工这一轮的调试
struct Session {
    var emp: EmpRef
    var started: Date
    var steps: [Step] = []
}

/// 实时画面上的点击圈
struct TapMark: Equatable {
    var emp: String
    var x: Int
    var y: Int
    var at: Date
}

enum Nav: Hashable {
    case overview, live, builds, oplog, settings
    case device(String)
}

/// 整个 App 的状态：登录、连接、开关、设备、排队、任务
@MainActor @Observable
final class DebugModel {
    static let shared = DebugModel()

    // MARK: 登录和连接
    var server: URL? = UserDefaults.standard.string(forKey: "server").flatMap(OperoAPI.normalize)
    var loggedIn = false
    var onboarded = UserDefaults.standard.bool(forKey: "onboarded")
    var connected = false
    var connectError: String?
    var lastHello: Date?

    // MARK: 两个开关（默认关；退出 = 都关；只在这台 Mac 上能开）
    var allowControl = false { didSet { if oldValue != allowControl { switched() } } }
    var allowBuild = false { didSet { if oldValue != allowBuild { switched() } } }
    /// 「我要用」：所有员工暂停
    var ownerBusy = false { didSet { if oldValue != ownerBusy { switched() } } }

    // MARK: 设备、工具、排队
    var devices: [DeviceInfo] = []
    var tools = Toolbox()
    var toolsScanned = false
    var overrides: PathOverrides = {
        guard let d = UserDefaults.standard.data(forKey: "overrides"), let o = try? JSONDecoder().decode(PathOverrides.self, from: d) else { return PathOverrides() }
        return o
    }() {
        didSet { if let d = try? JSONEncoder().encode(overrides) { UserDefaults.standard.set(d, forKey: "overrides") } }
    }
    var queue: [QueueEntry] = []
    var cfg = DebugCfg()

    // MARK: 任务、记录
    var active: [String: (task: DebugTask, what: String, at: Date)] = [:]
    var sessions: [String: Session] = [:]           // 设备 → 当前这一轮
    var taps: [String: TapMark] = [:]
    var frames: [String: NSImage] = [:]              // 设备 → 最新一张画面
    var packages: [String: String] = [:]
    var recent: [OpRecord] = []                      // 菜单栏「刚才做了什么」
    var opLog: [OpRecord] = []
    var builds: [BuildRecord] = []
    var buildLog: [String] = []
    var avatars: [String: AvatarInfo] = [:]

    var selection: Nav? = .overview
    var liveDevice: String?

    // MARK: 内部
    private(set) var api: OperoAPI?
    private(set) var executor: Executor?
    private var loops: [Task<Void, Never>] = []
    private var helloNow = false
    private var avdNames: [String: String] = [:]     // 模拟器序列号 → AVD 名字
    private var detailCache: [String: (model: String?, os: String?, w: Int?, h: Int?)] = [:]
    private var avdList: [String] = []
    private var avdScanned = Date.distantPast
    private var iosList: [DeviceInfo] = []
    private var iosScanned = Date.distantPast
    let opStore = JSONLStore<OpRecord>("oplog.jsonl", keep: 5000)

    init() {
        opLog = Array(opStore.all.reversed())
        if let s = server, let tok = Keychain.get("deviceToken") {
            start(api: OperoAPI(base: s, deviceToken: tok))
        }
    }

    // MARK: 登录 / 退出

    func didLogin(base: URL, token: String, deviceId: String?) {
        if !Keychain.set("deviceToken", token) {
            connectError = "登录令牌没存进钥匙串（弹窗时点「始终允许」），下次打开要重新登录"
        }
        if let deviceId { Keychain.set("serverDeviceId", deviceId) }
        UserDefaults.standard.set(base.absoluteString, forKey: "server")
        server = base
        start(api: OperoAPI(base: base, deviceToken: token))
    }

    private func start(api: OperoAPI) {
        self.api = api
        loggedIn = true
        let ex = Executor(api: api, context: { [weak self] in
            await MainActor.run { self?.execContext() } ?? ExecContext(allowControl: false, allowBuild: false, ownerBusy: true, devices: [], tools: Toolbox(), chromeMax: 0)
        }, onEvent: { [weak self] ev in
            Task { @MainActor in self?.handle(ev) }
        })
        executor = ex
        builds = Array(ex.builds.all.reversed())
        loops.forEach { $0.cancel() }
        loops = [
            Task { [weak self] in await self?.toolLoop() },
            Task { [weak self] in await self?.helloLoop() },
            Task { [weak self] in await self?.pollLoop() },
        ]
    }

    func logout() async {
        allowControl = false; allowBuild = false
        await sayHello()
        await api?.logout()
        stopAll()
        Keychain.delete("deviceToken")
        Keychain.delete("serverDeviceId")
    }

    /// 被 Opero 断开了（令牌不对）：回到登录
    private func kicked(_ why: String) {
        stopAll()
        Keychain.delete("deviceToken")
        connectError = why
    }

    private func stopAll() {
        loops.forEach { $0.cancel() }
        loops = []
        executor?.cancelAll()
        if let ex = executor { Task { await ex.chrome.closeAll() } }
        executor = nil
        api = nil
        loggedIn = false
        connected = false
        queue = []
        active = [:]
    }

    /// 退出 App：先告诉 Opero 两个开关都关了，再关掉员工的 Chrome 窗口
    func goodbye() async {
        allowControl = false; allowBuild = false; ownerBusy = false
        if api != nil { await sayHello() }
        executor?.cancelAll()
        if let ex = executor { await ex.chrome.closeAll() }
    }

    // MARK: 循环

    private func switched() {
        // 关「允许员工控制」停设备和浏览器的任务；关「允许员工编译」停编译；「我要用」两种都停
        if !allowControl || ownerBusy { executor?.cancel(where: { !$0.needsBuildSwitch && !$0.isOwnerView }) }
        if !allowBuild || ownerBusy { executor?.cancel(where: { $0.needsBuildSwitch }) }
        poke()
    }

    /// 设备 / 开关变了：马上发一次心跳
    func poke() { helloNow = true }

    private func toolLoop() async {
        await rescanTools()
        while !Task.isCancelled {
            await scanDevices()
            try? await Task.sleep(nanoseconds: 4_000_000_000)
        }
    }

    func rescanTools() async {
        let t = await Toolbox.discover(overrides)
        tools = t
        toolsScanned = true
        if let adb = t.adb { await ADB(adb: adb, emulator: t.emulator).startServer() }
        avdScanned = .distantPast
        await scanDevices()
    }

    private func helloLoop() async {
        while !Task.isCancelled {
            await sayHello()
            // 每 15 秒一次；中间有变化马上发
            for _ in 0..<30 {
                if Task.isCancelled || helloNow { break }
                try? await Task.sleep(nanoseconds: 500_000_000)
            }
            helloNow = false
        }
    }

    func sayHello() async {
        guard let api else { return }
        let body: JSONObject = [
            "allow": ["control": allowControl, "build": allowBuild],
            "ownerBusy": ownerBusy,
            "devices": devices.map(\.wire),
            "env": tools.env.wire,
            "load": Self.load(),
            "version": AppInfo.version,
        ]
        do {
            let r = try await api.hello(body)
            queue = QueueEntry.parse(r.arr("queue"))
            if let c = r.obj("cfg") { cfg = DebugCfg(c) }
            connected = true
            connectError = nil
            lastHello = Date()
            loadAvatars()
        } catch let e as APIError {
            connected = false
            if e.isDeviceGone { kicked("这台 Mac 在 Opero 上被断开了，重新登录一下"); return }
            connectError = e.isMissing ? "这套 Opero 还不支持调试机（要 server 0.70.0 以上）" : e.message
        } catch {
            connected = false
            connectError = error.localizedDescription
        }
    }

    private func pollLoop() async {
        var backoff: UInt64 = 2
        while !Task.isCancelled {
            guard let api, let ex = executor else { return }
            do {
                let r = try await api.poll()
                backoff = 2
                for id in r.cancel { ex.cancel(id) }
                for t in r.tasks { ex.submit(t) }
            } catch {
                if Task.isCancelled { return }
                if let e = error as? APIError, e.isDeviceGone { kicked("这台 Mac 在 Opero 上被断开了，重新登录一下"); return }
                try? await Task.sleep(nanoseconds: backoff * 1_000_000_000)
                backoff = min(backoff * 2, 30)
            }
        }
    }

    func execContext() -> ExecContext {
        ExecContext(allowControl: allowControl, allowBuild: allowBuild, ownerBusy: ownerBusy, devices: devices, tools: tools, chromeMax: cfg.chromeMax)
    }

    static func load() -> JSONObject {
        var avg = [Double](repeating: 0, count: 3)
        getloadavg(&avg, 3)
        let cpu = min(1, avg[0] / Double(max(ProcessInfo.processInfo.activeProcessorCount, 1)))
        var o: JSONObject = ["cpu": (cpu * 100).rounded() / 100]
        if let free = freeMemoryMB() { o["memFreeMb"] = free }
        let home = URL(fileURLWithPath: NSHomeDirectory())
        if let v = try? home.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]), let b = v.volumeAvailableCapacityForImportantUsage {
            o["diskFreeGb"] = Int(b / 1_000_000_000)
        }
        return o
    }

    static func freeMemoryMB() -> Int? {
        var stats = vm_statistics64()
        var count = mach_msg_type_number_t(MemoryLayout<vm_statistics64_data_t>.size / MemoryLayout<integer_t>.size)
        let kr = withUnsafeMutablePointer(to: &stats) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { host_statistics64(mach_host_self(), HOST_VM_INFO64, $0, &count) }
        }
        guard kr == KERN_SUCCESS else { return nil }
        let pages = UInt64(stats.free_count) + UInt64(stats.inactive_count) + UInt64(stats.purgeable_count)
        return Int(pages * UInt64(vm_kernel_page_size) / 1_048_576)
    }

    // MARK: 设备

    func scanDevices() async {
        var out: [DeviceInfo] = []
        if let adbPath = tools.adb {
            let adb = ADB(adb: adbPath, emulator: tools.emulator)
            if Date().timeIntervalSince(avdScanned) > 30 { avdList = await adb.avds(); avdScanned = Date() }
            var runningAvds = Set<String>()
            for l in await adb.listed() {
                var det = detailCache[l.serial]
                if det == nil && l.state == "online" {
                    let d = await adb.details(l.serial)
                    if d.os != nil { detailCache[l.serial] = d }
                    det = d
                }
                if l.emulator {
                    var found = avdNames[l.serial]
                    if found == nil { found = await adb.avdName(l.serial); avdNames[l.serial] = found }
                    guard let name = found else { continue }
                    runningAvds.insert(name)
                    out.append(DeviceInfo(id: "avd:\(name)", kind: .emulator, name: name, os: det?.os, w: det?.w, h: det?.h, state: l.state, serial: l.serial))
                } else {
                    out.append(DeviceInfo(id: "adb:\(l.serial)", kind: .android, name: det?.model ?? l.model ?? l.serial, via: l.wifi ? "wifi" : "usb",
                                          os: det?.os, w: det?.w, h: det?.h, state: l.state, serial: l.serial))
                }
            }
            for avd in avdList where !runningAvds.contains(avd) {
                out.append(DeviceInfo(id: "avd:\(avd)", kind: .emulator, name: avd, state: "off"))
            }
            // 拔掉的设备清缓存（换一台同序列号的也能重新读）
            let live = Set(out.compactMap(\.serial))
            detailCache = detailCache.filter { live.contains($0.key) }
            avdNames = avdNames.filter { live.contains($0.key) }
        }
        // iPhone 和 iOS 模拟器：devicectl / simctl 比较慢，10 秒查一次
        if tools.env.xcode != nil {
            if Date().timeIntervalSince(iosScanned) > 10 {
                iosScanned = Date()
                async let sims = IOS.simulators()
                async let phones = IOS.devices()
                iosList = await phones + sims
            }
            out += iosList
        }
        // 串口（ESP32 这类开发板）
        out += Serial.list().map(Serial.device)
        if tools.env.chrome != nil {
            out.append(DeviceInfo(id: "browser:chrome", kind: .chrome, name: "Chrome", state: "online", slots: cfg.chromeMax))
        }
        if out != devices {
            devices = out
            poke()
        }
    }

    func device(_ id: String) -> DeviceInfo? { devices.first { $0.id == id } }
    func entry(_ id: String) -> QueueEntry? { queue.first { $0.device == id } }
    var phones: [DeviceInfo] { devices.filter(\.isPhone) }
    var browsers: [DeviceInfo] { devices.filter { $0.kind == .chrome || $0.kind == .safari } }
    var hardware: [DeviceInfo] { devices.filter { $0.kind == .serial } }

    /// 正在被员工用的设备数、排队的人数（左栏「总览」旁边）
    var inUseCount: Int { queue.filter { !$0.users.isEmpty }.count }
    var waitingCount: Int { queue.reduce(0) { $0 + $1.waiting.count } }
    /// 有员工在控制（菜单栏图标跳动）
    var controlling: Bool { !active.isEmpty || queue.contains { !$0.users.isEmpty } }
    var holders: [(device: String, user: QueueEntry.User)] { queue.flatMap { e in e.users.map { (device: e.device, user: $0) } } }

    // MARK: 主人的操作

    func queueAction(_ act: String, device: String, emp: String) {
        guard let api else { return }
        Task {
            do { try await api.queueAction(act, device: device, emp: emp) } catch { connectError = error.localizedDescription }
            poke()
        }
    }

    /// 让一个员工在一台设备上停下：Opero 那边放掉它，这边它在这台上正在做的任务取消（编译不动）
    func stop(device: String, emp: String) {
        executor?.cancel(where: { $0.emp.id == emp && $0.device == device && !$0.needsBuildSwitch })
        queueAction("stop", device: device, emp: emp)
    }

    /// 菜单栏「全部停止」：所有在用设备的员工都停下（编译不动，编译看「允许员工编译」）
    func stopEveryone() {
        executor?.cancel(where: { !$0.needsBuildSwitch && !$0.isOwnerView })
        for h in holders { queueAction("stop", device: h.device, emp: h.user.emp.id) }
    }

    func runLocal(_ op: String, device: String, args: JSONObject = [:]) async -> TaskOutcome? {
        await executor?.runLocal(op: op, device: device, args: args)
    }

    /// 打开 Opero 网页（免登录）：route 比如 chat/<会话>
    func openWeb(route: String? = nil) {
        guard let api else { return }
        Task {
            if let u = try? await api.webURL(route: route) { NSWorkspace.shared.open(u) } else if let s = server { NSWorkspace.shared.open(s) }
        }
    }

    func saveCfg(_ c: DebugCfg) {
        guard let api else { return }
        Task {
            do { cfg = try await api.setDebugConfig(c) } catch { connectError = "改排队的数字没成功：\(error.localizedDescription)" }
        }
    }

    // MARK: 执行器的消息

    func handle(_ ev: ExecEvent) {
        switch ev {
        case .started(let t, let what):
            active[t.id] = (t, what, Date())
            if let d = t.device, !t.isOwnerView {   // 主人看画面不进员工时间线
                var s = sessions[d].flatMap { $0.emp.id == t.emp.id ? $0 : nil } ?? Session(emp: t.emp, started: Date())
                s.steps.append(Step(at: Date(), emp: t.emp, what: what, ok: true, running: true))
                if s.steps.count > 200 { s.steps.removeFirst(s.steps.count - 200) }
                sessions[d] = s
            }
        case .finished(let t, let r, let ms, let what):
            active[t.id] = nil
            let devName = t.device.flatMap { device($0)?.name } ?? t.device ?? "—"
            let rec = OpRecord(id: t.id, at: Date(), emp: t.isOwnerView ? "你（远程看画面）" : t.emp.name, empId: t.emp.id, device: devName, deviceId: t.device ?? "",
                               op: t.op, what: what, ok: r.ok, error: r.error, ms: ms)
            opStore.put(rec)
            opLog.insert(rec, at: 0)
            if opLog.count > 3000 { opLog.removeLast(opLog.count - 3000) }
            recent.insert(rec, at: 0)
            if recent.count > 8 { recent.removeLast(recent.count - 8) }
            if let d = t.device, var s = sessions[d] {
                let crash = r.data["crash"] as? String
                let thumb = r.images.first.flatMap { NSImage(data: $0.jpeg) }
                if let i = s.steps.lastIndex(where: { $0.running && $0.what == what }) {
                    s.steps[i].running = false
                    s.steps[i].ok = r.ok && crash == nil
                    s.steps[i].error = r.error
                    s.steps[i].crash = crash
                    if let thumb { s.steps[i].thumb = thumb }
                } else if t.emp.id == Executor.owner.id {
                    s.steps.append(Step(at: Date(), emp: t.emp, what: what, ok: r.ok && crash == nil, error: r.error, crash: crash, thumb: thumb))
                }
                sessions[d] = s
            }
        case .tap(let d, let emp, let x, let y):
            taps[d] = TapMark(emp: emp.name, x: x, y: y, at: Date())
        case .shot(let d, _, let shot, _):
            if let img = NSImage(data: shot.jpeg) { frames[d] = img }
        case .package(let d, let name):
            packages[d] = name
        case .build(let b):
            if let i = builds.firstIndex(where: { $0.id == b.id }) { builds[i] = b } else { builds.insert(b, at: 0); buildLog = [] }
        case .buildLines(let ls):
            buildLog.append(contentsOf: ls)
            if buildLog.count > 4000 { buildLog.removeFirst(buildLog.count - 4000) }
        case .devicesChanged:
            avdScanned = .distantPast
            iosScanned = .distantPast
            Task { await scanDevices() }
        }
    }

    var currentBuild: BuildRecord? { builds.first { $0.ended == nil } }

    // MARK: 头像

    private func loadAvatars() {
        guard let api else { return }
        let ids = Set(queue.flatMap { $0.users.map(\.emp.id) + $0.waiting.map(\.emp.id) } + active.values.map(\.task.emp.id))
        for id in ids where !id.isEmpty && avatars[id] == nil && id != Executor.owner.id {
            avatars[id] = AvatarInfo(text: "", color: nil, image: nil)   // 占位，别重复拉
            Task { if let a = await api.avatar(id) { avatars[id] = a } }
        }
    }

    // MARK: 实时画面（本机看，不传 Opero）

    /// 看着实时画面时每 0.7 秒截一张（安卓 adb screencap；iOS 模拟器 simctl，真机要 idb）
    func liveLoop(_ id: String) async {
        let adb = tools.adb.map { ADB(adb: $0, emulator: tools.emulator) }
        let io = IOS(idb: tools.env.idb)
        while !Task.isCancelled {
            if let d = device(id), d.online, let s = d.serial {
                // 截屏、解码、缩图都不在主线程做
                let jpeg = await Task.detached(priority: .utility) { () -> Data? in
                    let png: Data?
                    if d.isIOS { png = try? await io.screenshotPNG(d) } else { png = try? await adb?.screencapPNG(s) }
                    guard let png else { return nil }
                    return try? Images.shot(fromImageData: png, maxSide: 960, quality: 0.75).jpeg
                }.value
                if !Task.isCancelled, let jpeg, let img = NSImage(data: jpeg) { frames[id] = img }
            }
            try? await Task.sleep(nanoseconds: 700_000_000)
        }
    }

    /// 实时画面左下角的帧率 / 内存 / CPU（不记操作记录）
    func perfNow(_ id: String) async -> JSONObject? {
        guard let adbPath = tools.adb, let d = device(id), d.online, !d.isIOS, let s = d.serial, let pkg = packages[id] ?? executor?.testedPackage(on: id) else { return nil }
        return try? await ADB(adb: adbPath, emulator: tools.emulator).perf(s, package: pkg)
    }

    // MARK: 开机自启

    var launchAtLogin: Bool {
        get { SMAppService.mainApp.status == .enabled }
        set {
            do { if newValue { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } }
            catch { connectError = "开机自启没设成：\(error.localizedDescription)（要用打包好的 .app 才行）" }
        }
    }
}
