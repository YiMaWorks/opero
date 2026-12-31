import Foundation

/// 跑外部命令（adb、git、Unity…）。不经 shell 拼字符串，参数原样传；取消时把整棵进程树杀掉。
public enum Shell {
    public struct Result: Sendable {
        public var code: Int32
        public var out: Data
        public var err: Data
        public var stdout: String { String(decoding: out, as: UTF8.self) }
        public var stderr: String { String(decoding: err, as: UTF8.self) }
        public var ok: Bool { code == 0 }
        /// 出错时给人看的一句（stderr 最后几行）
        public var brief: String {
            let s = (stderr.isEmpty ? stdout : stderr).trimmingCharacters(in: .whitespacesAndNewlines)
            return s.split(separator: "\n").suffix(4).joined(separator: "\n")
        }
    }

    /// 带上常见工具目录的 PATH（从 Finder 打开的 App 拿不到终端的 PATH）
    public static var env: [String: String] {
        var e = ProcessInfo.processInfo.environment
        let extra = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        let cur = (e["PATH"] ?? "").split(separator: ":").map(String.init)
        e["PATH"] = (cur + extra.filter { !cur.contains($0) }).joined(separator: ":")
        if e["LANG"] == nil { e["LANG"] = "en_US.UTF-8" }
        return e
    }

    /// 跑完拿结果。timeout 秒；超时 / 任务取消都杀掉整棵进程树
    @discardableResult
    public static func run(_ exe: String, _ args: [String], cwd: String? = nil, env extra: [String: String] = [:], input: Data? = nil, timeout: TimeInterval = 120) async throws -> Result {
        try await stream(exe, args, cwd: cwd, env: extra, input: input, timeout: timeout, onLine: nil)
    }

    /// 边跑边把输出一行行交出来（编译日志用）；结束后同样返回全部输出（太长的只留后面的）
    public static func stream(_ exe: String, _ args: [String], cwd: String? = nil, env extra: [String: String] = [:], input: Data? = nil, timeout: TimeInterval, onLine: (@Sendable (String) -> Void)?) async throws -> Result {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        if let cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
        p.environment = env.merging(extra) { _, b in b }
        let outPipe = Pipe(), errPipe = Pipe()
        p.standardOutput = outPipe
        p.standardError = errPipe
        let inPipe = input != nil ? Pipe() : nil
        if let inPipe { p.standardInput = inPipe } else { p.standardInput = FileHandle.nullDevice }

        try Task.checkCancellation()
        let box = OutputBox(onLine: onLine)
        let r = try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Result, Error>) in
                // 三件事都到了才算完：stdout 读到头、stderr 读到头、进程退出。
                // 进程退出 2 秒后管道还没关（有孙进程拿着管道，比如后台常驻的服务）也不等了。
                box.onDone = { timedOut in
                    // 用完就松开：不然 Process 抓着 handler、handler 抓着管道，文件句柄一直不还（adb 4 秒一次，几分钟就耗光）
                    p.terminationHandler = nil
                    outPipe.fileHandleForReading.readabilityHandler = nil
                    errPipe.fileHandleForReading.readabilityHandler = nil
                    try? outPipe.fileHandleForReading.close()
                    try? errPipe.fileHandleForReading.close()
                    if timedOut {
                        cont.resume(throwing: DebugError("超时了（\(Int(timeout)) 秒）", "TIMEOUT"))
                    } else {
                        cont.resume(returning: Result(code: p.terminationStatus, out: box.out, err: box.err))
                    }
                }
                outPipe.fileHandleForReading.readabilityHandler = { h in
                    let d = h.availableData
                    if d.isEmpty { h.readabilityHandler = nil; box.mark(.out) } else { box.add(d, err: false) }
                }
                errPipe.fileHandleForReading.readabilityHandler = { h in
                    let d = h.availableData
                    if d.isEmpty { h.readabilityHandler = nil; box.mark(.err) } else { box.add(d, err: true) }
                }
                p.terminationHandler = { _ in
                    box.mark(.exit)
                    DispatchQueue.global().asyncAfter(deadline: .now() + 2) {
                        outPipe.fileHandleForReading.readabilityHandler = nil
                        errPipe.fileHandleForReading.readabilityHandler = nil
                        box.mark(.out); box.mark(.err)
                    }
                }
                do {
                    try p.run()
                } catch {
                    outPipe.fileHandleForReading.readabilityHandler = nil
                    errPipe.fileHandleForReading.readabilityHandler = nil
                    p.terminationHandler = nil
                    box.onDone = nil
                    cont.resume(throwing: DebugError("运行不了 \(URL(fileURLWithPath: exe).lastPathComponent)：\(error.localizedDescription)", "EXEC"))
                    return
                }
                // 拿到 pid 之前已经被取消了：现在补杀
                if box.setPid(p.processIdentifier) { killTree(p.processIdentifier) }
                if let input, let inPipe {
                    DispatchQueue.global().async {
                        try? inPipe.fileHandleForWriting.write(contentsOf: input)
                        try? inPipe.fileHandleForWriting.close()
                    }
                }
                if timeout > 0 {
                    let pid = p.processIdentifier
                    DispatchQueue.global().asyncAfter(deadline: .now() + timeout) {
                        if p.isRunning { box.timedOut = true; killTree(pid) }
                    }
                }
            }
        } onCancel: {
            if let pid = box.cancelled() { killTree(pid) }
        }
        // 取消杀掉的进程也会正常退出，这里统一当「停了」
        if Task.isCancelled { throw CancellationError() }
        return r
    }

    /// 起一个后台进程，不等它（模拟器、Chrome、scrcpy）。输出写到 logPath
    public static func spawn(_ exe: String, _ args: [String], cwd: String? = nil, logPath: String? = nil, env extra: [String: String] = [:]) throws -> Process {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        if let cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
        p.environment = env.merging(extra) { _, b in b }
        if let logPath {
            FileManager.default.createFile(atPath: logPath, contents: nil)
            let h = FileHandle(forWritingAtPath: logPath)
            p.standardOutput = h
            p.standardError = h
        } else {
            p.standardOutput = FileHandle.nullDevice
            p.standardError = FileHandle.nullDevice
        }
        p.standardInput = FileHandle.nullDevice
        try p.run()
        return p
    }

    /// 杀掉一个进程和它下面所有的子孙进程（编译取消：Unity / 安卓工程会起一堆子进程）。
    /// 在后台做：一次 ps 拿到整张父子表，算出整棵树一起杀（不在主线程上一个个 pgrep）
    public static func killTree(_ pid: Int32) {
        DispatchQueue.global(qos: .userInitiated).async {
            let all = [pid] + descendants(of: pid)
            for p in all.reversed() { kill(p, SIGTERM) }
            // 3 秒还没退的强杀
            DispatchQueue.global().asyncAfter(deadline: .now() + 3) {
                for p in all where kill(p, 0) == 0 { kill(p, SIGKILL) }
            }
        }
    }

    static func descendants(of root: Int32) -> [Int32] {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/ps")
        p.arguments = ["-A", "-o", "pid=,ppid="]
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return [] }
        let d = pipe.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        try? pipe.fileHandleForReading.close()
        var kids: [Int32: [Int32]] = [:]
        for line in String(decoding: d, as: UTF8.self).split(whereSeparator: \.isNewline) {
            let n = line.split(separator: " ").compactMap { Int32($0) }
            if n.count == 2 { kids[n[1], default: []].append(n[0]) }
        }
        var out: [Int32] = []
        var stack = kids[root] ?? []
        while let x = stack.popLast() {
            if out.contains(x) || x == root { continue }
            out.append(x)
            stack += kids[x] ?? []
        }
        return out
    }

    /// 在 PATH 和给的几个地方里找一个命令
    public static func which(_ name: String, also: [String] = []) -> String? {
        let fm = FileManager.default
        for p in also where fm.isExecutableFile(atPath: p) { return p }
        for dir in (env["PATH"] ?? "").split(separator: ":") {
            let p = "\(dir)/\(name)"
            if fm.isExecutableFile(atPath: p) { return p }
        }
        return nil
    }
}

/// 收集输出（多个线程会写）
final class OutputBox: @unchecked Sendable {
    private let lock = NSLock()
    private(set) var out = Data()
    private(set) var err = Data()
    private var lineBuf = Data()
    private let onLine: (@Sendable (String) -> Void)?
    private var _pid: Int32?
    private var _timedOut = false
    private var pending: Set<Part> = [.out, .err, .exit]
    var onDone: ((Bool) -> Void)?
    static let cap = 64 << 20   // 截屏的 PNG 能有好几 MB；编译日志太长只留后一半

    enum Part { case out, err, exit }

    /// 一部分结束了；三部分都结束就交结果（只交一次）
    func mark(_ part: Part) {
        lock.lock()
        let removed = pending.remove(part) != nil
        let done = removed && pending.isEmpty
        let cb = done ? onDone : nil
        if done { onDone = nil }
        let to = _timedOut
        lock.unlock()
        if done { flush(); cb?(to) }
    }

    init(onLine: (@Sendable (String) -> Void)?) { self.onLine = onLine }

    private var _cancelled = false
    var pid: Int32? { lock.lock(); defer { lock.unlock() }; return _pid }
    /// 记下 pid；回 true = 之前已经被取消了，要马上杀
    func setPid(_ p: Int32) -> Bool { lock.lock(); defer { lock.unlock() }; _pid = p; return _cancelled }
    /// 取消：回 pid（还没起来就是 nil，起来时 setPid 会补杀）
    func cancelled() -> Int32? { lock.lock(); defer { lock.unlock() }; _cancelled = true; return _pid }
    var timedOut: Bool {
        get { lock.lock(); defer { lock.unlock() }; return _timedOut }
        set { lock.lock(); _timedOut = newValue; lock.unlock() }
    }

    func add(_ d: Data, err isErr: Bool) {
        var lines: [String] = []
        lock.lock()
        if isErr { err.append(d); if err.count > Self.cap { err = err.suffix(Self.cap / 2) } }
        else { out.append(d); if out.count > Self.cap { out = out.suffix(Self.cap / 2) } }
        if onLine != nil {
            lineBuf.append(d)
            while let nl = lineBuf.firstIndex(of: 0x0A) {
                let line = lineBuf[lineBuf.startIndex..<nl]
                lines.append(String(decoding: line, as: UTF8.self).replacingOccurrences(of: "\r", with: ""))
                lineBuf = Data(lineBuf[lineBuf.index(after: nl)...])
            }
        }
        lock.unlock()
        for l in lines { onLine?(l) }
    }

    func flush() {
        lock.lock()
        let rest = lineBuf
        lineBuf = Data()
        lock.unlock()
        if !rest.isEmpty { onLine?(String(decoding: rest, as: UTF8.self)) }
    }
}
