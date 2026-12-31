import Foundation

/// TestFlight 上传、微信小程序（预览 / 上传 / 自动化测试）。都走「允许员工编译」开关。
/// 密钥（App Store Connect 的 p8、小程序上传密钥）每次问 Opero 要，写进临时目录、用完马上删。
extension Builder {

    // MARK: TestFlight

    public func testflight() async throws -> TaskOutcome {
        guard let fileId = a.str("fileId") else { throw DebugError("要给 fileId（ipa）", "BAD_ARGS") }
        guard tools.env.xcode != nil else { throw DebugError("这台 Mac 没装 Xcode（上传 TestFlight 要 Xcode 带的 altool）", "NO_XCODE") }
        onStep("取安装包")
        let ipa = try await LocalFiles.shared.fetch(api: api, fileId: fileId)
        guard ipa.lowercased().hasSuffix(".ipa") else { throw DebugError("TestFlight 要 .ipa", "BAD_FILE") }
        let sec = try await api.secret(task.id)
        guard sec.str("kind") == "asc", let p8 = sec.str("p8"), let keyId = sec.str("keyId"), let issuer = sec.str("issuerId") else {
            throw DebugError("Opero 没给 App Store Connect 的 API 密钥", "NO_SECRET")
        }
        guard keyId.range(of: #"^[A-Za-z0-9]{1,32}$"#, options: .regularExpression) != nil,
              issuer.range(of: #"^[A-Za-z0-9-]{1,64}$"#, options: .regularExpression) != nil else {
            throw DebugError("App Store Connect 的 keyId / issuerId 不对", "BAD_SECRET")
        }
        // altool 在 API_PRIVATE_KEYS_DIR 里找 AuthKey_<keyId>.p8；临时目录只有自己能读，用完删
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("opero-asc-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: tmp) }
        let key = tmp.appendingPathComponent("AuthKey_\(keyId).p8")
        try Data(p8.utf8).write(to: key, options: .withoutOverwriting)
        chmod(key.path, 0o600)

        onStep("上传 TestFlight")
        onLine("$ xcrun altool --upload-app -f \(URL(fileURLWithPath: ipa).lastPathComponent) -t ios --apiKey \(keyId) --apiIssuer …")
        let r = try await Shell.stream("/usr/bin/xcrun", ["altool", "--upload-app", "-f", ipa, "-t", "ios", "--apiKey", keyId, "--apiIssuer", issuer],
                                       cwd: tmp.path, env: ["API_PRIVATE_KEYS_DIR": tmp.path], timeout: 40 * 60, onLine: onLine)
        let all = r.stdout + "\n" + r.stderr
        let tail = all.split(whereSeparator: \.isNewline).suffix(10).joined(separator: "\n")
        if !r.ok || all.contains("*** Error") || all.contains("ERROR ITMS") {
            if all.contains("bundle version") && all.contains("already") {
                throw DebugError("这个版本号（Build）已经传过了，改大再编\n\(tail)", "DUPLICATE_BUILD")
            }
            throw DebugError("上传 TestFlight 失败：\n\(tail)", "UPLOAD_FAILED")
        }
        var out = TaskOutcome()
        out.text = "传到 App Store Connect 了：苹果处理完（一般 10～30 分钟）会出现在 TestFlight。\n\(tail)"
        return out
    }

    // MARK: 微信小程序

    public func miniprogram(record: inout BuildRecord) async throws -> TaskOutcome {
        let op = task.op
        let code = try await checkout(record: &record)
        let dir = a.str("dir").map { code.appendingPathComponent(Self.safePath($0)) } ?? code
        guard FileManager.default.fileExists(atPath: dir.appendingPathComponent("project.config.json").path) else {
            throw DebugError("\(a.str("dir") ?? "代码根目录")里没有 project.config.json（编译组件里配小程序目录 dir）", "BAD_ARGS")
        }
        switch op {
        case "miniprogram.preview": return try await mpPreview(dir)
        case "miniprogram.upload": return try await mpUpload(dir)
        case "miniprogram.test": return try await mpTest(dir)
        default: throw DebugError("不认识 \(op)", "UNKNOWN_OP")
        }
    }

    func devtoolsCli() throws -> String {
        guard let cli = tools.env.wechatCli else {
            throw DebugError("这台 Mac 没装微信开发者工具（装在「应用程序」里，打开一次并登录）", "NO_WECHAT_DEVTOOLS")
        }
        return cli
    }

    /// 开发者工具命令行的错：服务端口没开是最常见的
    func devtoolsError(_ r: Shell.Result, _ what: String) -> DebugError {
        let all = r.stdout + "\n" + r.stderr
        let tail = all.split(whereSeparator: \.isNewline).suffix(8).joined(separator: "\n")
        if all.localizedCaseInsensitiveContains("service port") || all.contains("服务端口") || all.contains("IDE may already") {
            return DebugError("微信开发者工具没开服务端口：开发者工具「设置 → 安全设置」里打开「服务端口」\n\(tail)", "NO_WECHAT_DEVTOOLS")
        }
        if all.contains("登录") || all.localizedCaseInsensitiveContains("login") {
            return DebugError("微信开发者工具没登录：打开它扫码登录\n\(tail)", "NO_WECHAT_DEVTOOLS")
        }
        return DebugError("\(what)失败：\n\(tail)", "MINIPROGRAM")
    }

    /// 预览：开发者工具出二维码（base64），交回 PNG
    func mpPreview(_ dir: URL) async throws -> TaskOutcome {
        let cli = try devtoolsCli()
        onStep("生成预览")
        let qr = AppInfo.dir("tmp").appendingPathComponent("mp-qr-\(task.id).txt")
        defer { try? FileManager.default.removeItem(at: qr) }
        let r = try await Shell.stream(cli, ["preview", "--project", dir.path, "--qr-format", "base64", "--qr-output", qr.path], timeout: 25 * 60, onLine: onLine)
        guard r.ok, var b64 = try? String(contentsOf: qr, encoding: .utf8) else { throw devtoolsError(r, "生成预览") }
        b64 = b64.trimmingCharacters(in: .whitespacesAndNewlines)
        if let comma = b64.firstIndex(of: ","), b64.hasPrefix("data:") { b64 = String(b64[b64.index(after: comma)...]) }
        guard let png = Data(base64Encoded: b64), let size = Images.size(png) else { throw DebugError("开发者工具没给出二维码", "MINIPROGRAM") }
        var out = TaskOutcome()
        out.images = [Shot(jpeg: png, w: size.0, h: size.1, name: "qr.png")]
        out.text = "预览二维码：用微信扫（25 分钟内有效）"
        return out
    }

    /// 上传：miniprogram-ci + 上传密钥（密钥临时写文件，用完删）
    func mpUpload(_ dir: URL) async throws -> TaskOutcome {
        let sec = try await api.secret(task.id)
        guard sec.str("kind") == "miniprogram", let appid = sec.str("appid"), let key = sec.str("uploadKey") else {
            throw DebugError("Opero 没给小程序的上传密钥", "NO_SECRET")
        }
        guard appid.range(of: #"^[A-Za-z0-9_]{1,40}$"#, options: .regularExpression) != nil else { throw DebugError("appid 不对", "BAD_SECRET") }
        let version = a.str("version") ?? "1.0.0"
        guard version.range(of: #"^[A-Za-z0-9._-]{1,40}$"#, options: .regularExpression) != nil, !version.hasPrefix("-") else { throw DebugError("version 不对：\(version)", "BAD_ARGS") }
        let desc = String((a.str("desc") ?? "Opero 上传").prefix(200))
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("opero-mp-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: tmp) }
        let keyFile = tmp.appendingPathComponent("private.key")
        try Data(key.utf8).write(to: keyFile)
        chmod(keyFile.path, 0o600)
        onStep("上传小程序")
        // 参数用位置参数传给 zsh（不拼进命令字符串）；zsh -l 拿到主人装 node 的 PATH（nvm / Homebrew）
        let script = #"command -v npx >/dev/null || { echo "这台 Mac 没有 Node.js（npx）"; exit 127; }; npx --yes miniprogram-ci upload --pp "$1" --pkp "$2" --appid "$3" --uv "$4" --ud "$5" -r 1"#
        let r = try await Shell.stream("/bin/zsh", ["-l", "-c", script, "zsh", dir.path, keyFile.path, appid, version, desc], cwd: dir.path, timeout: 25 * 60, onLine: onLine)
        let tail = (r.stdout + "\n" + r.stderr).split(whereSeparator: \.isNewline).suffix(10).joined(separator: "\n")
        if r.code == 127 { throw DebugError("这台 Mac 没有 Node.js：装好 Node 再试（小程序上传用 miniprogram-ci）", "NO_NODE") }
        if !r.ok {
            if tail.contains("invalid ip") || tail.contains("IP") { throw DebugError("上传被微信拦了：小程序后台「开发管理 → 小程序代码上传」里加这台 Mac 的出口 IP，或者关掉 IP 白名单\n\(tail)", "MINIPROGRAM") }
            throw DebugError("上传小程序失败：\n\(tail)", "MINIPROGRAM")
        }
        var out = TaskOutcome()
        out.text = "传好了 \(version)：去小程序后台「版本管理」设成体验版或提交审核。\n\(tail)"
        return out
    }

    /// 测试：在小程序目录跑 cmd（默认 npm test，用 miniprogram-automator 的话开发者工具要开着服务端口）
    func mpTest(_ dir: URL) async throws -> TaskOutcome {
        let cmd = a.str("cmd").flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } ?? "npm test"
        let fm = FileManager.default
        var env: [String: String] = [:]
        if let cli = tools.env.wechatCli { env["WECHAT_DEVTOOLS_CLI"] = cli }   // automator.launch({ cliPath }) 可以用这个
        if fm.fileExists(atPath: dir.appendingPathComponent("package.json").path) && !fm.fileExists(atPath: dir.appendingPathComponent("node_modules").path) {
            onStep("装依赖")
            let r = try await Shell.stream("/bin/zsh", ["-l", "-c", "npm install"], cwd: dir.path, env: env, timeout: 15 * 60, onLine: onLine)
            if !r.ok { throw DebugError("npm install 失败：\(r.brief)", "MINIPROGRAM") }
        }
        onStep("跑测试")
        onLine("$ \(cmd)")
        let r = try await Shell.stream("/bin/zsh", ["-l", "-c", cmd], cwd: dir.path, env: env, timeout: TimeInterval((a.int("timeoutMin") ?? 25) * 60), onLine: onLine)
        let tail = (r.stdout + "\n" + r.stderr).split(whereSeparator: \.isNewline).suffix(60).joined(separator: "\n")
        if !r.ok { throw DebugError("测试没过（退出码 \(r.code)）：\n\(tail)", "TEST_FAILED") }
        var out = TaskOutcome()
        out.text = "测试通过。\n\(tail)"
        return out
    }
}
