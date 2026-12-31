import Foundation

/// Opero 回的错：HTTP 状态码 + { message, code }
public struct APIError: Error, LocalizedError {
    public var status: Int
    public var message: String
    public var code: String
    public var errorDescription: String? { message }
    /// 设备令牌不对 / 这台被断开了：回到登录
    public var isDeviceGone: Bool { status == 401 && (code == "DEVICE" || code == "AUTH") }
    /// 后台还没有这个接口（Opero 版本旧）
    public var isMissing: Bool { status == 404 && (code == "" || code == "NOT_FOUND") }
}

struct UploadFatal: Error { var e: APIError }

/// 登录的结果
public enum LoginResult: Sendable {
    case done(deviceToken: String, deviceId: String?)
    case mfa(ticket: String)
}

/// 调 Opero 的接口。调试机的接口都带设备令牌（Authorization: Bearer）。
public final class OperoAPI: @unchecked Sendable {
    public let base: URL
    public let deviceToken: String
    let session: URLSession

    public init(base: URL, deviceToken: String) {
        self.base = base
        self.deviceToken = deviceToken
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 24 * 3600
        cfg.waitsForConnectivity = false
        cfg.httpCookieStorage = nil
        session = URLSession(configuration: cfg)
    }

    // MARK: 地址

    /// 主人填的地址规范一下：没写 http 就当 https，去掉结尾的 /
    public static func normalize(_ s: String) -> URL? {
        var t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        if !t.lowercased().hasPrefix("http://") && !t.lowercased().hasPrefix("https://") { t = "https://" + t }
        while t.hasSuffix("/") { t.removeLast() }
        guard let u = URL(string: t), u.host != nil else { return nil }
        return u
    }

    /// 拼地址。path 里从 Opero 来的 id 用 seg() 转义过；拼不出来抛错，不强解（别让一个怪 id 把 App 弄崩）
    static func url(_ base: URL, _ path: String, _ query: [String: String] = [:]) throws -> URL {
        var s = base.absoluteString
        while s.hasSuffix("/") { s.removeLast() }
        guard var c = URLComponents(string: s + path) else { throw APIError(status: 0, message: "地址不对：\(path)", code: "BAD_URL") }
        if !query.isEmpty { c.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) } }
        guard let u = c.url else { throw APIError(status: 0, message: "地址不对：\(path)", code: "BAD_URL") }
        return u
    }

    /// 路径里的一段（任务 id、员工 id…）：转义掉 / ? # 空格和非 ASCII
    static func seg(_ s: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#;")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    }

    /// fileId / 任务 id 这类会拿来拼本地文件名的：只许字母数字 _ -
    public static func validId(_ s: String) -> Bool {
        !s.isEmpty && s.count <= 128 && s.range(of: #"^[A-Za-z0-9_-]+$"#, options: .regularExpression) != nil
    }

    // MARK: 通用请求

    static func send(_ session: URLSession, _ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (d, r): (Data, URLResponse)
        do { (d, r) = try await session.data(for: req) } catch {
            if (error as? URLError)?.code == .cancelled || error is CancellationError { throw CancellationError() }
            throw APIError(status: 0, message: "连不上 Opero：\(error.localizedDescription)", code: "NETWORK")
        }
        guard let http = r as? HTTPURLResponse else { throw APIError(status: 0, message: "Opero 回的不对", code: "NETWORK") }
        if http.statusCode >= 400 {
            let o = JSON.object(d) ?? [:]
            let msg = o.str("message") ?? o.str("error") ?? HTTPURLResponse.localizedString(forStatusCode: http.statusCode)
            throw APIError(status: http.statusCode, message: msg, code: o.str("code") ?? "")
        }
        return (d, http)
    }

    static func jsonRequest(_ url: URL, method: String, body: Any?, token: String?, timeout: TimeInterval) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            req.httpBody = JSON.data(body)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        return req
    }

    @discardableResult
    public func call(_ method: String, _ path: String, query: [String: String] = [:], body: Any? = nil, timeout: TimeInterval = 30) async throws -> JSONObject {
        let req = try Self.jsonRequest(Self.url(base, path, query), method: method, body: body, token: deviceToken, timeout: timeout)
        let (d, _) = try await Self.send(session, req)
        return JSON.object(d) ?? [:]
    }

    // MARK: 登录（不带令牌）

    static func deviceBody(_ extra: JSONObject) -> JSONObject {
        var b: JSONObject = [
            "deviceId": Keychain.deviceId(),
            "name": Host.current().localizedName ?? "Mac",
            "platform": "macos",
            "appVersion": AppInfo.version,
        ]
        for (k, v) in extra { b[k] = v }
        return b
    }

    static func anon(_ base: URL, _ path: String, _ body: JSONObject) async throws -> JSONObject {
        let req = try jsonRequest(url(base, path), method: "POST", body: deviceBody(body), token: nil, timeout: 30)
        let (d, _) = try await send(URLSession.shared, req)
        return JSON.object(d) ?? [:]
    }

    static func loginResult(_ o: JSONObject) throws -> LoginResult {
        if o.bool("mfa") == true, let t = o.str("ticket") { return .mfa(ticket: t) }
        guard let tok = o.str("deviceToken") else { throw APIError(status: 0, message: "Opero 没给设备令牌", code: "LOGIN") }
        return .done(deviceToken: tok, deviceId: o.str("deviceId"))
    }

    /// 账号 + 密码登录；开了两步验证会回 .mfa
    public static func login(base: URL, email: String, password: String) async throws -> LoginResult {
        try loginResult(await anon(base, "/api/app/login", ["email": email, "password": password]))
    }

    public static func loginMfa(base: URL, ticket: String, code: String) async throws -> LoginResult {
        try loginResult(await anon(base, "/api/app/login/mfa", ["ticket": ticket, "code": code]))
    }

    /// 网页上点出来的 6 位配对码
    public static func pair(base: URL, code: String) async throws -> LoginResult {
        try loginResult(await anon(base, "/api/app/pair", ["code": code]))
    }

    // MARK: 设备

    /// 退出登录：注销这台设备
    public func logout() async {
        let id = Keychain.get("serverDeviceId") ?? Keychain.deviceId()
        _ = try? await call("DELETE", "/api/app/devices/\(Self.seg(id))", timeout: 10)
    }

    /// 打开 Opero 网页的某一页（免登录）：route 比如 chat/<会话 id>；不给就是首页
    public func webURL(route: String? = nil) async throws -> URL {
        var body: JSONObject = [:]
        if let route { body["route"] = route }
        let o = try await call("POST", "/api/app/ticket", body: body)
        guard let u = o.str("url") else { throw APIError(status: 0, message: "Opero 没给地址", code: "") }
        return try Self.url(base, u)
    }

    // MARK: 调试机协议（docs/调试机.md 第五节）

    public func hello(_ body: JSONObject) async throws -> JSONObject {
        try await call("POST", "/api/debug/hello", body: body, timeout: 15)
    }

    /// 长轮询取任务（Opero 最多等 25 秒）
    public func poll() async throws -> (tasks: [DebugTask], cancel: [String]) {
        let o = try await call("GET", "/api/debug/poll", timeout: 40)
        return (o.arr("tasks").compactMap(DebugTask.init), o.strs("cancel"))
    }

    public func result(_ id: String, _ r: TaskOutcome) async throws {
        try await call("POST", "/api/debug/tasks/\(Self.seg(id))/result", body: r.wire, timeout: 120)
    }

    /// 长日志边跑边报（纯文本追加）
    public func log(_ id: String, _ text: String) async throws {
        var req = try URLRequest(url: Self.url(base, "/api/debug/tasks/\(Self.seg(id))/log"))
        req.httpMethod = "POST"
        req.timeoutInterval = 30
        req.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
        req.setValue("text/plain; charset=utf-8", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data(text.utf8)
        _ = try await Self.send(session, req)
    }

    public func queueAction(_ action: String, device: String, emp: String) async throws {
        try await call("POST", "/api/debug/queue/\(Self.seg(action))", body: ["device": device, "emp": emp])
    }

    /// 编译时拉代码用的仓库账号（只在这次任务进行中有效，用完就丢）
    public func gitCred(_ taskId: String) async throws -> (user: String, pass: String) {
        let o = try await call("GET", "/api/debug/tasks/\(Self.seg(taskId))/git-cred")
        return (o.str("username") ?? "", o.str("password") ?? "")
    }

    /// 这个任务要用的密钥：TestFlight 是 { kind: "asc", p8, keyId, issuerId }，小程序是 { kind: "miniprogram", appid, uploadKey }。
    /// 只在任务进行中给；用完不落盘
    public func secret(_ taskId: String) async throws -> JSONObject {
        try await call("GET", "/api/debug/tasks/\(Self.seg(taskId))/secret")
    }

    /// 员工头像：{ name, avatar, color, img（data URL）}
    public func avatar(_ emp: String) async -> AvatarInfo? {
        guard let o = try? await call("GET", "/api/app/avatar/\(Self.seg(emp))", timeout: 15) else { return nil }
        var img: Data?
        if let s = o.str("img"), s.hasPrefix("data:"), let comma = s.firstIndex(of: ",") {
            img = Data(base64Encoded: String(s[s.index(after: comma)...]))
        }
        return AvatarInfo(text: o.str("avatar") ?? String((o.str("name") ?? "?").prefix(1)), color: o.str("color"), image: img)
    }

    /// 主人身份的会话令牌（改 Opero 上排队的数字这类主人的接口用）
    func ownerSession() async throws -> String {
        let o = try await call("POST", "/api/app/session")
        guard let t = o.str("token") else { throw APIError(status: 0, message: "Opero 没给会话令牌", code: "") }
        return t
    }

    /// 改排队的数字（Opero 上的设置，网页上也能改）
    public func setDebugConfig(_ c: DebugCfg) async throws -> DebugCfg {
        let tok = try await ownerSession()
        let req = try Self.jsonRequest(Self.url(base, "/api/debug/config"), method: "PUT", body: c.wire, token: tok, timeout: 20)
        let (d, _) = try await Self.send(session, req)
        return DebugCfg(JSON.object(d) ?? [:])
    }

    // MARK: 文件

    static let chunk = 8 << 20

    /// 交文件（编出来的包、录屏）：分块传，每块 ≤ 8 MB，一块失败重试 3 次；回 fileId。
    /// 下一块从 Opero 回的 `next` 接着传（Opero 那边已经有一部分时会让我们跳过去）；Opero 给了 fileId 就算传完
    public func upload(taskId: String, file: URL, name: String? = nil, progress: (@Sendable (Double) -> Void)? = nil) async throws -> String {
        let h = try FileHandle(forReadingFrom: file)
        defer { try? h.close() }
        let total = Int((try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0)
        let fname = name ?? file.lastPathComponent
        var offset = 0
        var stuck = 0
        while true {
            try Task.checkCancellation()
            try h.seek(toOffset: UInt64(offset))
            let piece = try h.read(upToCount: Self.chunk) ?? Data()
            var req = try URLRequest(url: Self.url(base, "/api/debug/tasks/\(Self.seg(taskId))/file", ["name": fname, "offset": String(offset), "total": String(total)]))
            req.httpMethod = "PUT"
            req.timeoutInterval = 300
            req.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
            req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            var reply: JSONObject?
            var lastErr: Error?
            for attempt in 0..<3 {
                do {
                    let (d, r) = try await session.upload(for: req, from: piece)
                    if let http = r as? HTTPURLResponse, http.statusCode >= 400 {
                        let o = JSON.object(d) ?? [:]
                        let e = APIError(status: http.statusCode, message: o.str("message") ?? "传文件出错（\(http.statusCode)）", code: o.str("code") ?? "UPLOAD")
                        // 4xx（不是超时、限流）重试也没用
                        if http.statusCode < 500 && http.statusCode != 408 && http.statusCode != 429 { throw UploadFatal(e: e) }
                        throw e
                    }
                    reply = JSON.object(d) ?? [:]
                    lastErr = nil
                    break
                } catch {
                    if error is CancellationError { throw error }
                    if let f = error as? UploadFatal { throw f.e }
                    lastErr = error
                    try await Task.sleep(nanoseconds: UInt64(attempt + 1) * 2_000_000_000)
                }
            }
            if let lastErr { throw lastErr }
            if let id = reply?.str("fileId") { progress?(1); return id }
            let next = reply?.int("next") ?? (offset + piece.count)
            // Opero 回的位置没往前走，再试两次就算失败（别死循环）
            if next <= offset { stuck += 1 } else { stuck = 0 }
            if stuck >= 3 || next > total || (piece.isEmpty && next >= total) {
                throw APIError(status: 0, message: "传完了 Opero 没给 fileId（停在 \(next)/\(total)）", code: "UPLOAD")
            }
            offset = max(0, next)
            progress?(total > 0 ? Double(offset) / Double(total) : 1)
        }
    }

    /// 取文件（员工在服务器上编好的包）：断了从已下的地方续传。回本地路径和文件名
    public func download(fileId: String, into dir: URL) async throws -> URL {
        guard Self.validId(fileId) else { throw APIError(status: 0, message: "fileId 不对：\(fileId)", code: "BAD_ARGS") }
        let fm = FileManager.default
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let part = dir.appendingPathComponent("\(fileId).part")
        var lastErr: Error?
        for attempt in 0..<4 {
            do {
                let have = (try? fm.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.intValue ?? 0
                var req = try URLRequest(url: Self.url(base, "/api/debug/files/\(fileId)"))
                req.timeoutInterval = 120
                req.setValue("Bearer \(deviceToken)", forHTTPHeaderField: "Authorization")
                if have > 0 { req.setValue("bytes=\(have)-", forHTTPHeaderField: "Range") }
                let (bytes, resp) = try await session.bytes(for: req)
                guard let http = resp as? HTTPURLResponse else { throw APIError(status: 0, message: "Opero 回的不对", code: "NETWORK") }
                if http.statusCode == 416 { /* 已经下全了 */ }
                else if http.statusCode >= 400 {
                    throw APIError(status: http.statusCode, message: http.statusCode == 404 ? "Opero 上没有这个文件（\(fileId)）" : "下载文件出错（\(http.statusCode)）", code: http.statusCode == 404 ? "NOT_FOUND" : "DOWNLOAD")
                } else {
                    if !fm.fileExists(atPath: part.path) || http.statusCode == 200 { fm.createFile(atPath: part.path, contents: nil) }
                    let out = try FileHandle(forWritingTo: part)
                    defer { try? out.close() }
                    try out.seekToEnd()
                    var buf = Data()
                    buf.reserveCapacity(1 << 20)
                    for try await b in bytes {
                        buf.append(b)
                        if buf.count >= 1 << 20 { try out.write(contentsOf: buf); buf.removeAll(keepingCapacity: true) }
                    }
                    if !buf.isEmpty { try out.write(contentsOf: buf) }
                }
                let name = Self.filename(http) ?? "\(fileId).bin"
                let final = dir.appendingPathComponent("\(fileId)-\(name)")
                try? fm.removeItem(at: final)
                try fm.moveItem(at: part, to: final)
                return final
            } catch {
                if error is CancellationError { throw error }
                if let e = error as? APIError, e.status == 404 { throw e }
                lastErr = error
                try await Task.sleep(nanoseconds: UInt64(attempt + 1) * 2_000_000_000)
            }
        }
        throw lastErr ?? APIError(status: 0, message: "下载失败", code: "DOWNLOAD")
    }

    static func filename(_ r: HTTPURLResponse) -> String? {
        guard let cd = r.value(forHTTPHeaderField: "Content-Disposition") else { return nil }
        // filename*=UTF-8''xxx 优先
        if let r1 = cd.range(of: "filename*=UTF-8''", options: .caseInsensitive) {
            let v = cd[r1.upperBound...].split(separator: ";").first.map(String.init) ?? ""
            if let d = v.removingPercentEncoding, !d.isEmpty { return safeName(d) }
        }
        if let r2 = cd.range(of: "filename=", options: .caseInsensitive) {
            let v = cd[r2.upperBound...].split(separator: ";").first.map(String.init) ?? ""
            let t = v.trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
            if !t.isEmpty { return safeName(t) }
        }
        return nil
    }

    /// 文件名只留最后一段，去掉路径
    public static func safeName(_ s: String) -> String {
        let last = s.split(separator: "/").last.map(String.init) ?? s
        let t = last.replacingOccurrences(of: "..", with: "_")
        return t.isEmpty ? "file" : t
    }
}
