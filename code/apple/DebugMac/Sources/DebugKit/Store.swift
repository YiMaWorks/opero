import Foundation

/// 本地操作记录：谁、什么时候、对哪台设备做了什么、结果（主窗口「操作记录」看）
public struct OpRecord: Codable, Identifiable, Hashable, Sendable {
    public var id: String
    public var at: Date
    public var emp: String          // 员工名字；主人自己点的是「你」
    public var empId: String
    public var device: String       // 设备名字
    public var deviceId: String
    public var op: String
    public var what: String         // 人话：点了 (612, 1180)
    public var ok: Bool
    public var error: String?
    public var ms: Int
    public init(id: String, at: Date, emp: String, empId: String, device: String, deviceId: String, op: String, what: String, ok: Bool, error: String?, ms: Int) {
        self.id = id; self.at = at; self.emp = emp; self.empId = empId; self.device = device; self.deviceId = deviceId
        self.op = op; self.what = what; self.ok = ok; self.error = error; self.ms = ms
    }
}

/// 编译记录（主窗口「编译」看）
public struct BuildRecord: Codable, Identifiable, Hashable, Sendable {
    public struct File: Codable, Hashable, Sendable {
        public var name: String
        public var path: String
        public var size: Int
        public var fileId: String?
    }
    public var id: String           // 任务 id
    public var project: String
    public var repo: String
    public var commit: String
    public var branch: String?
    public var kind: String
    public var emp: String
    public var started: Date
    public var ended: Date?
    public var ok: Bool?
    public var error: String?
    public var step: String
    public var files: [File] = []
    public var logPath: String
}

/// 追加写的 JSON Lines 小仓库（操作记录、编译记录）
public final class JSONLStore<T: Codable & Identifiable>: @unchecked Sendable {
    let url: URL
    let keep: Int
    private let lock = NSLock()
    private var items: [T] = []

    public init(_ name: String, keep: Int) {
        url = AppInfo.supportDir.appendingPathComponent(name)
        self.keep = keep
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .millisecondsSince1970
        if let d = try? Data(contentsOf: url) {
            items = d.split(separator: 0x0A).compactMap { try? dec.decode(T.self, from: Data($0)) }
        }
        // 同一个 id 记了好几次（编译先记开始、再记结束）只留最后一次
        var seen = Set<String>()
        items = Array(items.reversed().filter { seen.insert("\($0.id)").inserted }.reversed())
        if items.count > keep { items = Array(items.suffix(keep)); rewrite() }
    }

    public var all: [T] { lock.lock(); defer { lock.unlock() }; return items }

    /// 新加或者更新（同一个 id）
    public func put(_ x: T) {
        lock.lock()
        if let i = items.firstIndex(where: { "\($0.id)" == "\(x.id)" }) { items[i] = x } else { items.append(x) }
        let over = items.count > keep * 2
        if over { items = Array(items.suffix(keep)) }
        lock.unlock()
        if over { rewrite(); return }
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .millisecondsSince1970
        guard var d = try? enc.encode(x) else { return }
        d.append(0x0A)
        if let h = try? FileHandle(forWritingTo: url) {
            defer { try? h.close() }
            _ = try? h.seekToEnd()
            try? h.write(contentsOf: d)
        } else {
            try? d.write(to: url)
        }
    }

    func rewrite() {
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .millisecondsSince1970
        var out = Data()
        for x in all { if let d = try? enc.encode(x) { out.append(d); out.append(0x0A) } }
        try? out.write(to: url, options: .atomic)
    }
}

/// 本机已有的文件：Opero 的 fileId → 本地路径（编出来的包再装到这台的手机上不用再下一遍）
public final class LocalFiles: @unchecked Sendable {
    public static let shared = LocalFiles()
    let url = AppInfo.supportDir.appendingPathComponent("files.json")
    private let lock = NSLock()
    private var map: [String: String] = [:]

    init() {
        if let d = try? Data(contentsOf: url), let m = try? JSONDecoder().decode([String: String].self, from: d) { map = m }
    }

    public func path(_ fileId: String) -> String? {
        lock.lock(); defer { lock.unlock() }
        guard let p = map[fileId], FileManager.default.fileExists(atPath: p) else { return nil }
        return p
    }

    public func remember(_ fileId: String, _ path: String) {
        lock.lock()
        map[fileId] = path
        if map.count > 300 { map = map.filter { FileManager.default.fileExists(atPath: $0.value) } }
        let d = try? JSONEncoder().encode(map)
        lock.unlock()
        try? d?.write(to: url, options: .atomic)
    }

    /// fileId → 本地文件：这台编出来的、下过的直接用，不然从 Opero 下
    public func fetch(api: OperoAPI, fileId: String) async throws -> String {
        guard OperoAPI.validId(fileId) else { throw DebugError("fileId 不对：\(fileId)", "BAD_ARGS") }
        if let p = path(fileId) { return p }
        let u = try await api.download(fileId: fileId, into: AppInfo.dir("files"))
        remember(fileId, u.path)
        prune()
        return u.path
    }

    /// 自己编出来、交给 Opero 的包：复制一份到 files/<fileId>-<名字> 再记下。
    /// 编译目录下次编会覆盖同名的包，员工 `install built=true` 拿这个 fileId 来装时，装的必须是当时交上去的那一份。
    public func keepBuilt(_ fileId: String, _ src: URL) {
        guard OperoAPI.validId(fileId) else { return }
        let fm = FileManager.default
        let dst = AppInfo.dir("files").appendingPathComponent("\(fileId)-\(OperoAPI.safeName(src.lastPathComponent))")
        do {
            try? fm.removeItem(at: dst)
            try fm.copyItem(at: src, to: dst)
            remember(fileId, dst.path)
        } catch {
            remember(fileId, src.path)   // 复制不了（磁盘满）就先指向编译目录里的
        }
        prune()
    }

    /// files/ 里的包（下载的、编出来的副本）：最多留 20 个，超过 7 天的删掉（最新的 3 个不管多旧都留着）
    public func prune() {
        let fm = FileManager.default
        let dir = AppInfo.dir("files")
        let keys: [URLResourceKey] = [.contentModificationDateKey]
        func date(_ u: URL) -> Date { (try? u.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast }
        let all = ((try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: keys)) ?? [])
            .filter { !$0.lastPathComponent.hasSuffix(".part") }
            .sorted { date($0) > date($1) }
        let weekAgo = Date().addingTimeInterval(-7 * 86400)
        for (i, u) in all.enumerated() where i >= 20 || (i >= 3 && date(u) < weekAgo) {
            try? fm.removeItem(at: u)
        }
    }
}
