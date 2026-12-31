import Foundation

/// 和一个页面的 DevTools 连接（CDP over WebSocket）
public actor CDP {
    let task: URLSessionWebSocketTask
    var nextId = 1
    var pending: [Int: CheckedContinuation<JSONObject, Error>] = [:]
    var closed = false
    let onEvent: @Sendable (String, JSONObject) -> Void

    init(url: URL, onEvent: @escaping @Sendable (String, JSONObject) -> Void) {
        let t = URLSession.shared.webSocketTask(with: url)
        t.maximumMessageSize = 64 << 20   // 截图很大
        task = t
        self.onEvent = onEvent
    }

    func start() {
        task.resume()
        Task { await self.loop() }
    }

    func loop() async {
        while !closed {
            do {
                let m = try await task.receive()
                let d: Data
                switch m {
                case .string(let s): d = Data(s.utf8)
                case .data(let x): d = x
                @unknown default: continue
                }
                guard let o = JSON.object(d) else { continue }
                if let id = o.int("id"), let c = pending.removeValue(forKey: id) {
                    if let e = o.obj("error") { c.resume(throwing: DebugError("浏览器回了错：\(e.str("message") ?? "")", "CDP")) }
                    else { c.resume(returning: o.obj("result") ?? [:]) }
                } else if let method = o.str("method") {
                    onEvent(method, o.obj("params") ?? [:])
                }
            } catch {
                closeAll("和浏览器的连接断了")
                break
            }
        }
    }

    func closeAll(_ why: String) {
        closed = true
        for (_, c) in pending { c.resume(throwing: DebugError(why, "BROWSER_GONE")) }
        pending.removeAll()
    }

    @discardableResult
    public func send(_ method: String, _ params: JSONObject = [:], timeout: TimeInterval = 30) async throws -> JSONObject {
        if closed { throw DebugError("浏览器窗口已经关了", "BROWSER_GONE") }
        let id = nextId
        nextId += 1
        let msg = JSON.string(["id": id, "method": method, "params": params])
        let t = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(timeout * 1_000_000_000))
            await self?.expire(id, method)
        }
        defer { t.cancel() }
        return try await withCheckedThrowingContinuation { (c: CheckedContinuation<JSONObject, Error>) in
            pending[id] = c
            task.send(.string(msg)) { [weak self] err in
                guard let err else { return }
                Task { await self?.fail(id, err) }
            }
        }
    }

    func expire(_ id: Int, _ method: String) {
        pending.removeValue(forKey: id)?.resume(throwing: DebugError("浏览器 \(method) 超时没回", "TIMEOUT"))
    }

    func fail(_ id: Int, _ err: Error) {
        pending.removeValue(forKey: id)?.resume(throwing: DebugError("发给浏览器失败：\(err.localizedDescription)", "CDP"))
    }

    public func close() {
        closed = true
        task.cancel(with: .goingAway, reason: nil)
        closeAll("浏览器窗口已经关了")
    }
}

/// 一个员工专用的 Chrome 窗口：独立的用户目录（看不到主人自己的浏览器、书签、登录）
public final class ChromeWindow: @unchecked Sendable {
    public let emp: EmpRef
    let process: Process
    let cdp: CDP
    public let opened = Date()
    private let lock = NSLock()
    private var _console: [(Date, String)] = []
    private var _network: [(Date, String)] = []
    private var _url = ""
    private var requests: [String: String] = [:]
    var viewport: (Int, Int) = (1280, 800)

    public var url: String { lock.lock(); defer { lock.unlock() }; return _url }
    public var alive: Bool { process.isRunning }

    init(emp: EmpRef, process: Process, cdp: CDP) {
        self.emp = emp; self.process = process; self.cdp = cdp
    }

    /// browser.eval 期间为 true：Fetch.requestPaused 来的请求全部拒掉
    var blockRequests: Bool { lock.lock(); defer { lock.unlock() }; return _block }
    private var _block = false
    private var _gen = 0

    func beginBlock() -> Int { lock.lock(); defer { lock.unlock() }; _gen += 1; _block = true; return _gen }
    /// 还是这一次的话结束拦截，回 true（要关 Fetch）
    func endBlock(_ gen: Int) -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard gen == _gen else { return false }
        _block = false
        return true
    }

    func record(_ method: String, _ p: JSONObject) {
        if method == "Fetch.requestPaused", let id = p.str("requestId") {
            // 拦着的时候拒掉；不拦了（Fetch 还没关上的那一下）放行
            let cdp = self.cdp
            let block = blockRequests
            let method = block ? "Fetch.failRequest" : "Fetch.continueRequest"
            let params: JSONObject = block ? ["requestId": id, "errorReason": "BlockedByClient"] : ["requestId": id]
            Task { _ = try? await cdp.send(method, params) }
            return
        }
        lock.lock(); defer { lock.unlock() }
        let now = Date()
        switch method {
        case "Runtime.consoleAPICalled":
            let type = p.str("type") ?? "log"
            guard type == "error" || type == "warning" || type == "assert" else { break }
            let text = p.arr("args").map { $0.str("value") ?? $0.str("description") ?? $0.str("type") ?? "" }.joined(separator: " ")
            _console.append((now, "[\(type)] \(text)"))
        case "Runtime.exceptionThrown":
            let d = p.obj("exceptionDetails") ?? [:]
            let desc = d.obj("exception")?.str("description") ?? d.str("text") ?? "异常"
            _console.append((now, "[exception] \(desc)"))
        case "Log.entryAdded":
            let e = p.obj("entry") ?? [:]
            if e.str("level") == "error" { _console.append((now, "[\(e.str("source") ?? "log")] \(e.str("text") ?? "") \(e.str("url") ?? "")")) }
        case "Network.requestWillBeSent":
            if let id = p.str("requestId"), let u = p.obj("request")?.str("url") { requests[id] = u }
            if p.str("type") == "Document", let u = p.obj("request")?.str("url") { _url = u }
        case "Network.responseReceived":
            let r = p.obj("response") ?? [:]
            if let st = r.int("status"), st >= 400 { _network.append((now, "\(st) \(r.str("url") ?? "")")) }
        case "Network.loadingFailed":
            if p.bool("canceled") == true { break }
            let u = p.str("requestId").flatMap { requests[$0] } ?? ""
            _network.append((now, "失败 \(p.str("errorText") ?? "") \(u)"))
        case "Page.frameNavigated":
            if let f = p.obj("frame"), f.str("parentId") == nil, let u = f.str("url") { _url = u }
        default: break
        }
        if _console.count > 500 { _console.removeFirst(_console.count - 500) }
        if _network.count > 500 { _network.removeFirst(_network.count - 500) }
        if requests.count > 3000 { requests.removeAll() }
    }

    func console(since: Date) -> [String] { lock.lock(); defer { lock.unlock() }; return _console.filter { $0.0 >= since }.map(\.1) }
    func network(since: Date) -> [String] { lock.lock(); defer { lock.unlock() }; return _network.filter { $0.0 >= since }.map(\.1) }
    func summary(since: Date) -> (Int, Int) { (console(since: since).count, network(since: since).count) }
}

/// CDP 事件回来时找到窗口（窗口建好之前事件就可能来）
final class WindowBox: @unchecked Sendable { weak var w: ChromeWindow? }

/// 所有员工的 Chrome 窗口
public actor ChromePool {
    public private(set) var windows: [String: ChromeWindow] = [:]   // 员工 id → 窗口

    public init() {}

    public func count() -> Int { windows.values.filter(\.alive).count }
    public func list() -> [ChromeWindow] { windows.values.filter(\.alive).sorted { $0.opened < $1.opened } }

    /// 拿这个员工的窗口；没有就开一个（同时最多 max 个）
    public func window(for emp: EmpRef, chrome: String, max: Int, size: (Int, Int)) async throws -> ChromeWindow {
        if let w = windows[emp.id], w.alive { return w }
        windows[emp.id] = nil
        if count() >= max { throw DebugError("Chrome 已经开了 \(max) 个员工窗口，等别人用完", "BUSY") }
        let dir = AppInfo.dir("chrome").appendingPathComponent(Self.safe(emp.id), isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let portFile = dir.appendingPathComponent("DevToolsActivePort")
        try? FileManager.default.removeItem(at: portFile)
        let idx = windows.count
        let p = try Shell.spawn(chrome, [
            "--user-data-dir=\(dir.path)", "--remote-debugging-port=0",
            "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-features=Translate",
            "--new-window", "--window-size=\(size.0),\(size.1 + 90)", "--window-position=\(60 + idx * 40),\(60 + idx * 40)",
            "about:blank",
        ], logPath: dir.appendingPathComponent("chrome.log").path)
        // 等 Chrome 把调试端口写出来
        var found: Int?
        for _ in 0..<60 {
            try await Task.sleep(nanoseconds: 250_000_000)
            if let s = try? String(contentsOf: portFile, encoding: .utf8), let n = Int(s.split(whereSeparator: \.isNewline).first ?? "") { found = n; break }
            if !p.isRunning { break }
        }
        guard let port = found else { Shell.killTree(p.processIdentifier); throw DebugError("Chrome 没开起来", "BROWSER") }
        let wsURL = try await Self.pageSocket(port: port)
        let holder = WindowBox()
        let cdp = CDP(url: wsURL) { m, params in holder.w?.record(m, params) }
        let w = ChromeWindow(emp: emp, process: p, cdp: cdp)
        holder.w = w
        w.viewport = size
        await cdp.start()
        for m in ["Runtime.enable", "Network.enable", "Page.enable", "Log.enable"] { try await cdp.send(m) }
        windows[emp.id] = w
        return w
    }

    static func pageSocket(port: Int) async throws -> URL {
        let u = URL(string: "http://127.0.0.1:\(port)/json/list")!
        for _ in 0..<20 {
            if let res = try? await URLSession.shared.data(from: u), let arr = JSON.parse(res.0) as? [JSONObject],
               let page = arr.first(where: { $0.str("type") == "page" }), let ws = page.str("webSocketDebuggerUrl"), let url = URL(string: ws) {
                return url
            }
            try await Task.sleep(nanoseconds: 250_000_000)
        }
        throw DebugError("连不上 Chrome 的调试端口", "BROWSER")
    }

    public func close(emp: String) async {
        guard let w = windows.removeValue(forKey: emp) else { return }
        await w.cdp.close()
        Shell.killTree(w.process.processIdentifier)
    }

    public func closeAll() async {
        for k in Array(windows.keys) { await close(emp: k) }
    }

    static func safe(_ s: String) -> String {
        String(s.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" }).prefix(60).description
    }
}

/// 浏览器的各个操作（browser.*）
public enum Browser {
    static func js(_ s: String) -> String { JSON.string([s]).dropFirst().dropLast().description }

    public static func open(_ w: ChromeWindow, url: String, width: Int?, height: Int?, mobile: Bool) async throws {
        // 只许 http / https：file:// 打开后再 eval 就能读 Mac 上任意文件
        guard url == "about:blank" || (URL(string: url)?.scheme?.lowercased()).map({ $0 == "http" || $0 == "https" }) == true else {
            throw DebugError("只能打开 http / https 的地址：\(url)", "NOT_ALLOWED")
        }
        if width != nil || height != nil || mobile {
            let wpx = width ?? (mobile ? 390 : 1280), hpx = height ?? (mobile ? 844 : 800)
            try await w.cdp.send("Emulation.setDeviceMetricsOverride", ["width": wpx, "height": hpx, "deviceScaleFactor": mobile ? 3 : 1, "mobile": mobile])
            try await w.cdp.send("Emulation.setTouchEmulationEnabled", ["enabled": mobile])
            w.viewport = (wpx, hpx)
        }
        let r = try await w.cdp.send("Page.navigate", ["url": url], timeout: 60)
        if let e = r.str("errorText"), !e.isEmpty { throw DebugError("打不开 \(url)：\(e)", "NAVIGATE") }
        try await waitLoaded(w)
    }

    static func waitLoaded(_ w: ChromeWindow) async throws {
        for _ in 0..<40 {
            try await Task.sleep(nanoseconds: 500_000_000)
            if let v = try? await eval(w, "document.readyState"), v as? String == "complete" { return }
        }
    }

    public static func eval(_ w: ChromeWindow, _ expr: String) async throws -> Any? {
        let r = try await w.cdp.send("Runtime.evaluate", ["expression": expr, "returnByValue": true, "awaitPromise": true], timeout: 30)
        if let ex = r.obj("exceptionDetails") {
            throw DebugError("脚本出错：\(ex.obj("exception")?.str("description") ?? ex.str("text") ?? "")", "EVAL")
        }
        return r.obj("result")?["value"]
    }

    /// 读取值，尽量只读：执行期间和之后 1 秒，这个窗口的所有网络请求（跳转、fetch / XHR、表单提交）都被拦掉；
    /// window.open 换成空函数；执行前后页面的源不能变。挡不住的：脚本里设的定时器 1 秒以后再发请求、改页面上的 DOM / localStorage
    public static func evalReadOnly(_ w: ChromeWindow, _ expr: String) async throws -> Any? {
        let before = try await eval(w, "location.origin") as? String
        let gen = w.beginBlock()
        try await w.cdp.send("Fetch.enable", ["patterns": [["urlPattern": "*"]]])
        defer {
            Task {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                // 1 秒内又来了一次 eval 就让那一次去关
                if w.endBlock(gen) { _ = try? await w.cdp.send("Fetch.disable") }
            }
        }
        _ = try? await eval(w, "if (!window.__operoOpen) { window.__operoOpen = window.open; window.open = () => null; setTimeout(() => { window.open = window.__operoOpen; delete window.__operoOpen }, 1000) }")
        let v = try await eval(w, expr)
        try await Task.sleep(nanoseconds: 300_000_000)
        let after = try? await eval(w, "location.origin") as? String
        if let before, let after, before != after {
            if w.endBlock(gen) { _ = try? await w.cdp.send("Fetch.disable") }   // 退回去的跳转不能被自己拦掉
            _ = try? await w.cdp.send("Page.navigate", ["url": before])
            throw DebugError("browser.eval 只能读取值，不能跳到别的网站（\(after)），已经退回去", "NOT_ALLOWED")
        }
        return v
    }

    /// 选择器 → 元素中心坐标（先滚到能看见）
    static func center(_ w: ChromeWindow, selector: String) async throws -> (Double, Double) {
        let expr = "(() => { const e = document.querySelector(\(js(selector))); if (!e) return null; e.scrollIntoView({block: 'center', inline: 'center'}); const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()"
        guard let a = try await eval(w, expr) as? [NSNumber], a.count == 2 else { throw DebugError("页面上找不到 \(selector)", "NOT_FOUND") }
        return (a[0].doubleValue, a[1].doubleValue)
    }

    public static func click(_ w: ChromeWindow, selector: String?, x: Double?, y: Double?) async throws -> (Double, Double) {
        let pt: (Double, Double)
        if let selector, !selector.isEmpty { pt = try await center(w, selector: selector) }
        else if let x, let y { pt = (x, y) }
        else { throw DebugError("要给 selector 或者 x、y", "BAD_ARGS") }
        for t in ["mousePressed", "mouseReleased"] {
            try await w.cdp.send("Input.dispatchMouseEvent", ["type": t, "x": pt.0, "y": pt.1, "button": "left", "clickCount": 1])
        }
        return pt
    }

    public static func type(_ w: ChromeWindow, selector: String?, text: String) async throws {
        if let selector, !selector.isEmpty {
            let ok = try await eval(w, "(() => { const e = document.querySelector(\(js(selector))); if (!e) return false; e.focus(); return true })()") as? Bool
            if ok != true { throw DebugError("页面上找不到 \(selector)", "NOT_FOUND") }
        }
        try await w.cdp.send("Input.insertText", ["text": text])
    }

    public static func scroll(_ w: ChromeWindow, selector: String?, x: Double?, y: Double?, dy: Double) async throws {
        if let selector, !selector.isEmpty { _ = try await center(w, selector: selector); return }
        let px = x ?? Double(w.viewport.0) / 2, py = y ?? Double(w.viewport.1) / 2
        try await w.cdp.send("Input.dispatchMouseEvent", ["type": "mouseWheel", "x": px, "y": py, "deltaX": 0, "deltaY": dy])
    }

    /// 截图（JPEG 70，长边 1280）；w / h 用页面的 CSS 像素，员工点 x、y 就按这个
    public static func screenshot(_ w: ChromeWindow) async throws -> Shot {
        let r = try await w.cdp.send("Page.captureScreenshot", ["format": "jpeg", "quality": 70], timeout: 30)
        guard let b = r.str("data"), let d = Data(base64Encoded: b) else { throw DebugError("浏览器截图失败", "SCREENSHOT") }
        var shot = try Images.shot(fromImageData: d)
        if let size = try? await eval(w, "[window.innerWidth, window.innerHeight]") as? [NSNumber], size.count == 2 {
            shot.w = size[0].intValue; shot.h = size[1].intValue
        }
        return shot
    }

    public static func console(_ w: ChromeWindow, since: Date) -> [String] { w.console(since: since) }
    public static func network(_ w: ChromeWindow, since: Date) -> [String] { w.network(since: since) }
}
