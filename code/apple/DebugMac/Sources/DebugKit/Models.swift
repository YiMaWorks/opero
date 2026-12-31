import Foundation

// 协议 v1 的数据（docs/调试机.md 第五节）。没写的字段先别用，要加先改那份文档。

/// 一台设备（安卓真机 / 模拟器 / 浏览器）
public struct DeviceInfo: Identifiable, Hashable, Sendable {
    public enum Kind: String, Sendable { case android, emulator = "android-emulator", ios, iosSimulator = "ios-simulator", serial, chrome, safari }
    public var id: String          // adb:<序列号> / avd:<名字> / browser:chrome
    public var kind: Kind
    public var name: String
    public var via: String?        // usb / wifi
    public var os: String?
    public var w: Int?
    public var h: Int?
    public var state: String       // online / off / unauthorized / offline
    public var slots: Int?         // 浏览器：同时能开几个员工窗口
    /// 本地用：adb 序列号（模拟器开着时是 emulator-5554）
    public var serial: String?

    public init(id: String, kind: Kind, name: String, via: String? = nil, os: String? = nil, w: Int? = nil, h: Int? = nil, state: String, slots: Int? = nil, serial: String? = nil) {
        self.id = id; self.kind = kind; self.name = name; self.via = via; self.os = os
        self.w = w; self.h = h; self.state = state; self.slots = slots; self.serial = serial
    }

    public var isPhone: Bool { kind == .android || kind == .emulator || kind == .ios || kind == .iosSimulator }
    public var isIOS: Bool { kind == .ios || kind == .iosSimulator }
    /// 模拟器（安卓 / iOS）：没开时员工要用会自动开
    public var isVirtual: Bool { kind == .emulator || kind == .iosSimulator }
    public var online: Bool { state == "online" }

    public var wire: JSONObject {
        var o: JSONObject = ["id": id, "kind": kind.rawValue, "name": name]
        if let via { o["via"] = via }
        if let os { o["os"] = os }
        if let w { o["w"] = w }
        if let h { o["h"] = h }
        if kind == .chrome || kind == .safari { o["slots"] = slots ?? 1 } else { o["state"] = state }
        return o
    }
}

/// 这台 Mac 上找到的工具
public struct EnvInfo: Sendable, Equatable {
    public var androidSdk: String?
    public var unity: [String] = []     // 版本号
    public var cocos: [String] = []
    public var xcode: String?
    public var gradle = false
    public var chrome: String?          // Chrome 可执行文件
    public var scrcpy: String?
    public var idb: String?             // iOS 点击 / 输入（fb-idb）
    public var wechatCli: String?       // 微信开发者工具命令行
    public var esptool: [String]?       // 烧 ESP32：可执行文件 + 前置参数（esptool.py / python3 -m esptool）
    public init() {}

    public var wire: JSONObject {
        var o: JSONObject = ["unity": unity, "cocos": cocos, "gradle": gradle]
        if let androidSdk { o["androidSdk"] = androidSdk }
        if let xcode { o["xcode"] = xcode }
        o["idb"] = idb != nil
        o["wechatDevtools"] = wechatCli != nil
        o["esptool"] = esptool != nil
        return o
    }
}

/// 排队的数字（存在 Opero 上，hello 回的 cfg；主人在设置里改走 PUT /api/debug/config）
public struct DebugCfg: Sendable, Equatable {
    public var idleMin = 5       // 员工几分钟没操作算用完
    public var claimMin = 2      // 轮到了几分钟不来接就给下一个
    public var chromeMax = 3     // Chrome 同时最多几个员工窗口
    public init() {}
    public init(_ o: JSONObject) {
        idleMin = o.int("idleMin") ?? 5; claimMin = o.int("claimMin") ?? 2; chromeMax = o.int("chromeMax") ?? 3
    }
    var wire: JSONObject { ["idleMin": idleMin, "claimMin": claimMin, "chromeMax": chromeMax] }
}

/// 员工头像（GET /api/app/avatar/:emp）
public struct AvatarInfo: Sendable {
    public var text: String
    public var color: String?
    public var image: Data?      // avatarImg 是 data URL，解出来的图
    public init(text: String, color: String?, image: Data?) { self.text = text; self.color = color; self.image = image }
}

/// 员工（任务、排队里带的）
public struct EmpRef: Hashable, Sendable {
    public var id: String
    public var name: String
    public var avatar: String?     // 头像上的字
    public var session: String?    // 和它的会话 id（「打开聊天」用）
    public init(id: String, name: String, avatar: String? = nil, session: String? = nil) {
        self.id = id; self.name = name; self.avatar = avatar; self.session = session
    }
    init(_ o: JSONObject) {
        id = o.str("id") ?? o.str("emp") ?? ""
        name = o.str("name") ?? id
        avatar = o.str("avatar")
        session = o.str("session")
    }
    public var initial: String { avatar?.isEmpty == false ? avatar! : String(name.prefix(1)) }
}

/// hello 回的排队情况：一台设备谁在用、谁在排
public struct QueueEntry: Identifiable, Sendable {
    public struct User: Sendable {
        public var emp: EmpRef
        public var task: String
        public var since: Date
        public var lastAct: Date?
        public var window: String?   // Chrome：这个员工的窗口
    }
    public var device: String
    public var users: [User]         // 在用的（Chrome 可能好几个）
    public var waiting: [User]
    public var id: String { device }

    public static func parse(_ arr: [JSONObject]) -> [QueueEntry] {
        arr.compactMap { (o: JSONObject) -> QueueEntry? in
            guard let dev = o.str("device") else { return nil }
            func user(_ u: JSONObject) -> User {
                User(emp: EmpRef(id: u.str("emp") ?? "", name: u.str("name") ?? "", avatar: u.str("avatar"), session: u.str("session")),
                     task: u.str("task") ?? "",
                     since: u.num("since").map(dateOf(ms:)) ?? Date(),
                     lastAct: u.num("lastAct").map(dateOf(ms:)),
                     window: u.str("window"))
            }
            var users: [User] = []
            if let u = o.obj("user") { users.append(user(u)) }
            users += o.arr("users").map(user)
            return QueueEntry(device: dev, users: users, waiting: o.arr("waiting").map(user))
        }
    }
}

/// Opero 派来的一个任务
public struct DebugTask: Identifiable, @unchecked Sendable {
    public var id: String
    public var op: String
    public var device: String?
    public var emp: EmpRef
    public var args: JSONObject

    init?(_ o: JSONObject) {
        guard let id = o.str("id"), let op = o.str("op") else { return nil }
        self.id = id; self.op = op; device = o.str("device")
        emp = EmpRef(o.obj("emp") ?? [:]); args = o.obj("args") ?? [:]
    }
    /// 主人在网页 / 手机上「看画面」：screenshot 带 owner: true、没有 emp。不受开关限制、不进员工时间线
    public var isOwnerView: Bool { op == "screenshot" && args.bool("owner") == true && emp.id.isEmpty }

    /// 走「允许员工编译」开关的（要拉代码、跑工具）；别的走「允许员工控制」
    public var needsBuildSwitch: Bool { op == "build" || op == "testflight.upload" || op.hasPrefix("miniprogram.") }

    public init(id: String, op: String, device: String?, emp: EmpRef, args: JSONObject) {
        self.id = id; self.op = op; self.device = device; self.emp = emp; self.args = args
    }
}

/// 截图（JPEG，长边 1280；w / h 是原始分辨率，员工的坐标都按原始分辨率）
public struct Shot: @unchecked Sendable {
    public var jpeg: Data
    public var w: Int
    public var h: Int
    public var name = "s1.jpg"
    public init(jpeg: Data, w: Int, h: Int, name: String = "s1.jpg") { self.jpeg = jpeg; self.w = w; self.h = h; self.name = name }
    var wire: JSONObject { ["name": name, "b64": jpeg.base64EncodedString(), "w": w, "h": h] }
}

/// 任务的结果
public struct TaskOutcome: @unchecked Sendable {
    public var ok = true
    public var text: String?
    public var data: JSONObject = [:]
    public var images: [Shot] = []
    public var error: String?
    public var code: String?
    public init() {}
    public static func fail(_ msg: String, _ code: String) -> TaskOutcome {
        var r = TaskOutcome(); r.ok = false; r.error = msg; r.code = code; return r
    }
    var wire: JSONObject {
        if !ok { return ["ok": false, "error": error ?? "出错了", "code": code ?? "FAILED"] }
        var o: JSONObject = ["ok": true]
        if let text { o["text"] = text }
        if !data.isEmpty { o["data"] = data }
        if !images.isEmpty { o["images"] = images.map(\.wire) }
        return o
    }
}

/// 任务里出的错：带一句人话和代码
public struct DebugError: Error, LocalizedError {
    public var message: String
    public var code: String
    public init(_ message: String, _ code: String = "FAILED") { self.message = message; self.code = code }
    public var errorDescription: String? { message }
}
