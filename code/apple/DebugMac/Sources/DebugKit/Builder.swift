import Foundation

/// 编译（Unity / Cocos / gradle）。代码放 Mac 端自己的目录 builds/<项目>/，不碰主人手动开发用的那份。
/// 同时只编一个；取消时把整棵进程树杀掉。
public struct Builder {
    public let api: OperoAPI
    public let tools: Toolbox
    public let task: DebugTask
    /// 一行输出（日志边跑边报、主窗口实时日志）
    public let onLine: @Sendable (String) -> Void
    /// 到哪一步了（拉代码 / 编译 / 传包）
    public let onStep: @Sendable (String) -> Void

    public init(api: OperoAPI, tools: Toolbox, task: DebugTask, onLine: @escaping @Sendable (String) -> Void, onStep: @escaping @Sendable (String) -> Void) {
        self.api = api; self.tools = tools; self.task = task; self.onLine = onLine; self.onStep = onStep
    }

    var a: JSONObject { task.args }

    /// 项目目录名：Opero 给的项目 id；没给就用仓库名 + 地址的短哈希
    public static func projectKey(project: String?, repo: String) -> String {
        if let p = project, !p.isEmpty { return safe(p) }
        let name = repo.split(separator: "/").last.map { String($0).replacingOccurrences(of: ".git", with: "") } ?? "repo"
        var h: UInt64 = 1469598103934665603
        for b in repo.utf8 { h = (h ^ UInt64(b)) &* 1099511628211 }
        return safe(name) + "-" + String(h % 0xFFFFFF, radix: 16)
    }

    static func safe(_ s: String) -> String {
        let t = String(s.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == "." ? $0 : "_" }.prefix(60))
        return t.replacingOccurrences(of: "..", with: "_")
    }

    /// 拉代码：编译、小程序共用。代码放 builds/<项目>/，不碰主人自己开发用的那份。回代码目录
    public func checkout(record: inout BuildRecord) async throws -> URL {
        guard let repo = a.str("repo"), !repo.isEmpty else { throw DebugError("要给 repo（仓库地址）", "BAD_ARGS") }
        guard let repoHost = Self.repoHost(repo) else { throw DebugError("仓库地址只认 https:// 和 ssh（git@ / ssh://）：\(repo)", "BAD_ARGS") }
        let commit = a.str("commit") ?? a.str("branch") ?? "HEAD"
        // 提交号 / 分支名直接进 git 命令：不许 - 开头（会被当选项，比如 --upload-pack=…）、不许怪字符
        guard Self.validRef(commit) else { throw DebugError("commit 不对：\(commit)", "BAD_ARGS") }
        guard let git = tools.git else { throw DebugError("这台 Mac 没有 git（装 Xcode 命令行工具：xcode-select --install）", "NO_GIT") }
        let dir = AppInfo.dir("builds").appendingPathComponent(Self.projectKey(project: a.str("project"), repo: repo), isDirectory: true)

        // 仓库账号每次问 Opero 要，只给这次 git 用（环境变量 + askpass），不存
        onStep("拉代码")
        var ge = ["GIT_TERMINAL_PROMPT": "0", "GIT_PROTOCOL_FROM_USER": "0"]
        if let cred = try? await api.gitCred(task.id), !cred.pass.isEmpty {
            ge["GIT_ASKPASS"] = try Self.askpass().path
            ge["OPERO_GIT_USER"] = cred.user
            ge["OPERO_GIT_PASS"] = cred.pass
            ge["OPERO_GIT_HOST"] = repoHost   // askpass 只对这个主机给账号（子模块指到别的主机拿不到）
        }
        let gitEnv = ge
        let onLine = self.onLine
        let g = { (args: [String], cwd: String?) async throws -> Shell.Result in
            onLine("$ git \(args.joined(separator: " "))")
            // 不用主人自己的凭据（钥匙串）；只许 https / ssh 协议（子模块也一样）
            let safe = ["-c", "credential.helper=", "-c", "core.askPass=", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always"]
            return try await Shell.stream(git, safe + args, cwd: cwd, env: gitEnv, timeout: 3600, onLine: onLine)
        }
        let fm = FileManager.default
        if !fm.fileExists(atPath: dir.appendingPathComponent(".git").path) {
            try? fm.removeItem(at: dir)
            try fm.createDirectory(at: dir.deletingLastPathComponent(), withIntermediateDirectories: true)
            let r = try await g(["clone", "--no-checkout", "--progress", "--", repo, dir.path], nil)
            if !r.ok { throw DebugError("拉代码失败：\(r.brief)", "GIT") }
        } else {
            _ = try await g(["remote", "set-url", "origin", "--", repo], dir.path)
        }
        var r = try await g(["fetch", "--prune", "--tags", "origin"], dir.path)
        if !r.ok { throw DebugError("拉代码失败：\(r.brief)", "GIT") }
        // commit 可能是分支名、提交号；分支名先按 origin/<分支> 找
        var target = commit
        if (try? await Shell.run(git, ["rev-parse", "--verify", "--quiet", "origin/\(commit)^{commit}"], cwd: dir.path, timeout: 30))?.ok == true {
            target = "origin/\(commit)"
            record.branch = commit
        } else if (try? await Shell.run(git, ["rev-parse", "--verify", "--quiet", "\(commit)^{commit}"], cwd: dir.path, timeout: 30))?.ok != true {
            r = try await g(["fetch", "origin", commit], dir.path)
            if !r.ok { throw DebugError("仓库里找不到 \(commit)", "GIT") }
            target = "FETCH_HEAD"
        }
        r = try await g(["checkout", "--force", "--detach", target, "--"], dir.path)
        if !r.ok { throw DebugError("切换到 \(commit) 失败：\(r.brief)", "GIT") }
        if fm.fileExists(atPath: dir.appendingPathComponent(".gitmodules").path) {
            r = try await g(["submodule", "update", "--init", "--recursive"], dir.path)
            if !r.ok { throw DebugError("拉子模块失败：\(r.brief)", "GIT") }
        }
        if let sha = try? await Shell.run(git, ["rev-parse", "--short", "HEAD"], cwd: dir.path, timeout: 30), sha.ok {
            record.commit = sha.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return dir
    }

    public func run(record: inout BuildRecord) async throws -> TaskOutcome {
        let kind = (a.str("kind") ?? "gradle").lowercased()
        let started = Date()
        let dir = try await checkout(record: &record)

        onStep("编译")
        let cmd = a.str("cmd")?.trimmingCharacters(in: .whitespaces) ?? ""
        // 找产物只认这之后写出来的（checkout 碰过的、仓库里本来就有的包不算）
        let buildStart = Date()
        let found: [URL]
        if kind == "xcode" && cmd.isEmpty {
            found = try await xcode(dir: dir)
        } else {
            var env: [String: String] = [:]
            if let sdk = tools.env.androidSdk { env["ANDROID_HOME"] = sdk; env["ANDROID_SDK_ROOT"] = sdk }
            if let j = tools.javaHome { env["JAVA_HOME"] = j }
            let (exe, args, okCodes) = try command(kind: kind, dir: dir.path)
            onLine("$ \(([exe] + args).joined(separator: " "))")
            let timeout = TimeInterval((a.int("timeoutMin") ?? 90) * 60)
            let br = try await Shell.stream(exe, args, cwd: dir.path, env: env, timeout: timeout, onLine: onLine)
            if !okCodes.contains(br.code) {
                let tail = (br.stdout + "\n" + br.stderr).split(whereSeparator: \.isNewline).suffix(15).joined(separator: "\n")
                throw DebugError("编译失败（退出码 \(br.code)）：\n\(tail)", "BUILD_FAILED")
            }
            let pattern = a.str("out") ?? (kind == "xcode" ? "**/*.ipa" : "**/*.apk")
            found = Self.find(in: dir, pattern: pattern, after: buildStart.addingTimeInterval(-2))
            if found.isEmpty { throw DebugError("编完了但按 \(pattern) 没找到出的包", "NO_OUTPUT") }
        }
        let out = try await deliver(found, record: &record)
        var r = out
        r.text = "编好了：" + record.files.map { "\($0.name)（\(Self.mb($0.size))）" }.joined(separator: "、") + "，用时 \(Self.dur(Date().timeIntervalSince(started)))"
        return r
    }

    /// 编出来的包交给 Opero（最多 5 个），本机留副本
    func deliver(_ found: [URL], record: inout BuildRecord) async throws -> TaskOutcome {
        onStep("传包")
        let fm = FileManager.default
        var files: [JSONObject] = []
        var used = Set<String>()
        for f in found.prefix(5) {
            let size = (try? fm.attributesOfItem(atPath: f.path)[.size] as? NSNumber)?.intValue ?? 0
            // 同一次编译里同名的（outputs 和 intermediates 里都有 app-debug.apk）加序号，不然 Opero 当成同一个文件
            let name = Self.uniqueName(f.lastPathComponent, &used)
            onLine("上传 \(name)（\(Self.mb(size))）")
            let id = try await api.upload(taskId: task.id, file: f, name: name)
            // 留一份副本（下次编会覆盖编译目录里的）：员工 install built=true 和主人「装到…」都用这份
            LocalFiles.shared.keepBuilt(id, f)
            record.files.append(.init(name: name, path: LocalFiles.shared.path(id) ?? f.path, size: size, fileId: id))
            files.append(["fileId": id, "name": name, "size": size])
        }
        var out = TaskOutcome()
        out.data = ["files": files, "commit": record.commit]
        return out
    }

    // MARK: Xcode

    /// xcodebuild：给真机 archive + 导出 ipa（自动签名，用这台 Mac 钥匙串里的证书）；simulator 编给模拟器、不签名、把 .app 压成 .app.zip
    func xcode(dir: URL) async throws -> [URL] {
        guard tools.env.xcode != nil else { throw DebugError("这台 Mac 没装 Xcode", "NO_XCODE") }
        guard let scheme = a.str("scheme"), !scheme.isEmpty, Self.safeArg(scheme) else { throw DebugError("Xcode 编译要给 scheme", "BAD_ARGS") }
        let simulator = a.bool("simulator") == true
        let config = a.str("configuration") ?? (simulator ? "Debug" : "Release")
        guard Self.safeArg(config) else { throw DebugError("configuration 不对：\(config)", "BAD_ARGS") }
        let proj = try Self.xcodeProject(in: dir, given: a.str("xcproject"))
        let key = Self.projectKey(project: a.str("project"), repo: a.str("repo") ?? "")
        let base = AppInfo.dir("buildout").appendingPathComponent(key, isDirectory: true)
        let derived = base.appendingPathComponent("DerivedData").path      // 留着，下次增量编
        let out = base.appendingPathComponent("out-\(task.id)", isDirectory: true)
        let fm = FileManager.default
        // 只留最近这次的产物目录
        for old in (try? fm.contentsOfDirectory(at: base, includingPropertiesForKeys: nil)) ?? [] where old.lastPathComponent.hasPrefix("out-") {
            try? fm.removeItem(at: old)
        }
        try fm.createDirectory(at: out, withIntermediateDirectories: true)
        let timeout = TimeInterval((a.int("timeoutMin") ?? 90) * 60)
        let xb = "/usr/bin/xcodebuild"
        func run(_ args: [String]) async throws {
            onLine("$ xcodebuild \(args.joined(separator: " "))")
            let r = try await Shell.stream(xb, args, cwd: dir.path, timeout: timeout, onLine: onLine)
            if !r.ok {
                let all = r.stdout + "\n" + r.stderr
                let errs = all.split(whereSeparator: \.isNewline).filter { $0.contains("error:") }.suffix(8)
                let tail = (errs.isEmpty ? all.split(whereSeparator: \.isNewline).suffix(15) : errs).joined(separator: "\n")
                if all.contains("No signing certificate") || all.contains("requires a provisioning profile") || all.contains("No Accounts") {
                    throw DebugError("签名不行：Xcode「设置 → 账户」里登录开发者账号，项目里开自动签名\n\(tail)", "SIGNING")
                }
                throw DebugError("编译失败（退出码 \(r.code)）：\n\(tail)", "BUILD_FAILED")
            }
        }
        if simulator {
            try await run([proj.flag, proj.path, "-scheme", scheme, "-configuration", config, "-sdk", "iphonesimulator",
                           "-destination", "generic/platform=iOS Simulator", "-derivedDataPath", derived, "CODE_SIGNING_ALLOWED=NO", "build"])
            let products = URL(fileURLWithPath: derived).appendingPathComponent("Build/Products/\(config)-iphonesimulator")
            let apps = ((try? fm.contentsOfDirectory(at: products, includingPropertiesForKeys: nil)) ?? []).filter { $0.pathExtension == "app" }
            guard let app = apps.first else { throw DebugError("编完了但没找到 .app", "NO_OUTPUT") }
            let zip = out.appendingPathComponent("\(app.lastPathComponent).zip")
            let z = try await Shell.run("/usr/bin/ditto", ["-c", "-k", "--keepParent", app.path, zip.path], timeout: 600)
            if !z.ok { throw DebugError("压缩 .app 失败：\(z.brief)", "NO_OUTPUT") }
            return [zip]
        }
        let archive = out.appendingPathComponent("App.xcarchive").path
        try await run([proj.flag, proj.path, "-scheme", scheme, "-configuration", config, "-destination", "generic/platform=iOS",
                       "-archivePath", archive, "-derivedDataPath", derived, "-allowProvisioningUpdates", "archive"])
        onStep("导出 ipa")
        let method = a.str("exportMethod") ?? "development"
        guard ["development", "ad-hoc", "app-store", "app-store-connect", "enterprise", "release-testing", "debugging"].contains(method) else {
            throw DebugError("exportMethod 只能是 development / ad-hoc / app-store / enterprise", "BAD_ARGS")
        }
        let plist = out.appendingPathComponent("ExportOptions.plist")
        let opts: [String: Any] = ["method": method, "signingStyle": "automatic", "stripSwiftSymbols": true]
        try PropertyListSerialization.data(fromPropertyList: opts, format: .xml, options: 0).write(to: plist)
        let export = out.appendingPathComponent("export").path
        try await run(["-exportArchive", "-archivePath", archive, "-exportPath", export, "-exportOptionsPlist", plist.path, "-allowProvisioningUpdates"])
        let pattern = a.str("out") ?? "**/*.ipa"
        let found = Self.find(in: URL(fileURLWithPath: export), pattern: pattern, after: .distantPast)
        if found.isEmpty { throw DebugError("导出完了但按 \(pattern) 没找到 ipa", "NO_OUTPUT") }
        return found
    }

    /// 工程：给了 xcproject 就用它；没给在根目录（和下一层）找 .xcworkspace，没有再找 .xcodeproj
    static func xcodeProject(in dir: URL, given: String?) throws -> (flag: String, path: String) {
        let fm = FileManager.default
        if let given, !given.isEmpty {
            let p = dir.appendingPathComponent(safePath(given)).path
            guard fm.fileExists(atPath: p) else { throw DebugError("项目里没有 \(given)", "BAD_ARGS") }
            return (given.hasSuffix(".xcworkspace") ? "-workspace" : "-project", p)
        }
        var cands: [URL] = [dir]
        cands += ((try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.isDirectoryKey], options: [.skipsHiddenFiles])) ?? [])
            .filter { (try? $0.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true && !["xcodeproj", "xcworkspace"].contains($0.pathExtension) }
        for ext in ["xcworkspace", "xcodeproj"] {
            for c in cands {
                let items = ((try? fm.contentsOfDirectory(at: c, includingPropertiesForKeys: nil)) ?? []).filter { $0.pathExtension == ext }.sorted { $0.path < $1.path }
                if let f = items.first { return (ext == "xcworkspace" ? "-workspace" : "-project", f.path) }
            }
        }
        throw DebugError("项目里没找到 .xcworkspace / .xcodeproj（编译组件里配 xcproject）", "BAD_ARGS")
    }

    /// 传给 xcodebuild 的名字：不许 - 开头，只许常见字符
    static func safeArg(_ s: String) -> Bool {
        !s.hasPrefix("-") && s.count <= 120 && s.range(of: #"^[\p{L}\p{N} ._+()-]+$"#, options: .regularExpression) != nil
    }

    /// 按 kind 拼编译命令；Opero 给了 cmd 就跑 cmd（编译组件里配的）
    func command(kind: String, dir: String) throws -> (String, [String], Set<Int32>) {
        if let cmd = a.str("cmd"), !cmd.trimmingCharacters(in: .whitespaces).isEmpty {
            return ("/bin/zsh", ["-l", "-c", cmd], [0])
        }
        switch kind {
        case "unity":
            guard let ed = tools.unityFor(project: dir) else { throw DebugError("这台 Mac 上没找到 Unity（设置里可以选 Unity 的位置）", "NO_UNITY") }
            guard let method = a.str("method"), !method.isEmpty else {
                throw DebugError("Unity 编译要项目里有一个编译方法（比如 BuildScript.BuildAndroid），在编译组件里配 method", "BAD_ARGS")
            }
            let target = a.str("target") ?? "Android"
            return (ed.exe, ["-batchmode", "-quit", "-nographics", "-projectPath", dir, "-buildTarget", target, "-executeMethod", method, "-logFile", "-"], [0])
        case "cocos":
            guard let ed = tools.cocosFor(project: dir) else { throw DebugError("这台 Mac 上没找到 Cocos Creator（设置里可以选位置）", "NO_COCOS") }
            let opts = a.str("buildOpts") ?? "platform=android;debug=true"
            // Cocos Creator 命令行编译成功的退出码是 36
            return (ed.exe, ["--project", dir, "--build", opts], [0, 36])
        case "gradle":
            let wrapper = URL(fileURLWithPath: dir).appendingPathComponent("gradlew").path
            let sub = a.str("dir").map { URL(fileURLWithPath: dir).appendingPathComponent(Self.safePath($0)).appendingPathComponent("gradlew").path }
            let picked = [sub, wrapper].compactMap { $0 }.first { FileManager.default.fileExists(atPath: $0) }
            guard let gw = picked else { throw DebugError("项目里没有 gradlew", "NO_GRADLEW") }
            chmod(gw, 0o755)
            let tasks = (a.str("task") ?? "assembleDebug").split(separator: " ").map(String.init)
            return (gw, ["-p", URL(fileURLWithPath: gw).deletingLastPathComponent().path, "--console=plain"] + tasks, [0])
        default:
            throw DebugError("不认识的编译方式 \(kind)（unity / cocos / gradle / xcode）", "BAD_ARGS")
        }
    }

    static func safePath(_ s: String) -> String {
        s.split(separator: "/").filter { $0 != ".." && $0 != "." }.joined(separator: "/")
    }

    /// git 的 askpass 小脚本：从环境变量拿这次的账号
    static func askpass() throws -> URL {
        let u = AppInfo.supportDir.appendingPathComponent("git-askpass.sh")
        // 提示是「Username for 'https://host': 」/「Password for 'https://user@host': 」：主机对不上就不给（子模块指到别的主机）
        let s = """
        #!/bin/sh
        host=$(printf '%s' "$1" | sed -n "s/.*'[a-zA-Z+]*:\\/\\/\\([^/']*@\\)\\{0,1\\}\\([^/':]*\\).*/\\2/p" | tr 'A-Z' 'a-z')
        if [ -z "$OPERO_GIT_HOST" ] || [ "$host" != "$OPERO_GIT_HOST" ]; then exit 1; fi
        case "$1" in
          Username*|username*) printf '%s\\n' "$OPERO_GIT_USER" ;;
          *) printf '%s\\n' "$OPERO_GIT_PASS" ;;
        esac

        """
        if (try? String(contentsOf: u, encoding: .utf8)) != s { try s.write(to: u, atomically: true, encoding: .utf8) }
        chmod(u.path, 0o700)
        return u
    }

    /// 仓库地址的主机：https://host/… 或 ssh://[user@]host/… 或 git@host:…；别的协议（file、ext::…）不认
    public static func repoHost(_ repo: String) -> String? {
        if repo.hasPrefix("-") { return nil }
        if let u = URL(string: repo), let scheme = u.scheme?.lowercased(), scheme == "https" || scheme == "ssh", let h = u.host, !h.isEmpty { return h.lowercased() }
        // scp 写法：git@host:path
        if let r = repo.range(of: #"^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):[^/]"#, options: .regularExpression) {
            let m = String(repo[r])
            if let at = m.firstIndex(of: "@"), let colon = m.lastIndex(of: ":") { return String(m[m.index(after: at)..<colon]).lowercased() }
        }
        return nil
    }

    /// 提交号 / 分支名：字母数字 . _ / -，不许 - 开头、不许 ..
    public static func validRef(_ s: String) -> Bool {
        !s.hasPrefix("-") && !s.contains("..") && s.count <= 200 && s.range(of: #"^[A-Za-z0-9._/-]+$"#, options: .regularExpression) != nil
    }

    /// 同一次编译里的文件名去重：app-debug.apk、app-debug-2.apk…
    static func uniqueName(_ name: String, _ used: inout Set<String>) -> String {
        var n = name
        var i = 2
        let ext = (name as NSString).pathExtension, stem = (name as NSString).deletingPathExtension
        while used.contains(n) { n = ext.isEmpty ? "\(stem)-\(i)" : "\(stem)-\(i).\(ext)"; i += 1 }
        used.insert(n)
        return n
    }

    /// 按 glob 找文件（支持 **），跳过 .git、Unity 的 Library 这类大目录；只要这次编译之后改过的
    public static func find(in root: URL, pattern: String, after: Date) -> [URL] {
        let re = globRegex(pattern)
        let skip: Set<String> = [".git", "Library", "node_modules", "Temp", "temp", "Logs", ".gradle", "Packages"]
        guard let e = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.contentModificationDateKey, .isDirectoryKey], options: [.skipsHiddenFiles]) else { return [] }
        let rootPath = root.standardizedFileURL.path
        var r: [(URL, Date)] = []
        for case let u as URL in e {
            let vals = try? u.resourceValues(forKeys: [.contentModificationDateKey, .isDirectoryKey])
            if vals?.isDirectory == true {
                if skip.contains(u.lastPathComponent) { e.skipDescendants() }
                continue
            }
            var rel = u.standardizedFileURL.path
            if rel.hasPrefix(rootPath + "/") { rel = String(rel.dropFirst(rootPath.count + 1)) }
            guard rel.range(of: re, options: .regularExpression) != nil else { continue }
            let m = vals?.contentModificationDate ?? .distantPast
            if m >= after { r.append((u, m)) }
        }
        return r.sorted { $0.1 > $1.1 }.map(\.0)
    }

    /// glob → 正则：** 任意层目录，* 不跨目录，? 一个字符
    public static func globRegex(_ g: String) -> String {
        var s = "^"
        var chars = Array(g)
        if chars.first == "/" { chars.removeFirst() }
        var i = 0
        while i < chars.count {
            let c = chars[i]
            if c == "*" && i + 1 < chars.count && chars[i + 1] == "*" {
                if i + 2 < chars.count && chars[i + 2] == "/" { s += "(?:.*/)?"; i += 3 } else { s += ".*"; i += 2 }
                continue
            }
            switch c {
            case "*": s += "[^/]*"
            case "?": s += "[^/]"
            case ".", "(", ")", "+", "|", "^", "$", "{", "}", "[", "]", "\\": s += "\\" + String(c)
            default: s += String(c)
            }
            i += 1
        }
        return s + "$"
    }

    public static func mb(_ n: Int) -> String {
        n >= 1 << 20 ? String(format: "%.1f MB", Double(n) / 1048576) : "\(max(n / 1024, 1)) KB"
    }

    public static func dur(_ t: TimeInterval) -> String {
        let s = Int(t)
        return s >= 60 ? "\(s / 60) 分 \(s % 60) 秒" : "\(s) 秒"
    }
}
