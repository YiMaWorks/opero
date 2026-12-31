import AppKit
import DebugKit
import SwiftUI

/// 第一次打开：登录 Opero → 自动找工具 → 插手机 → 完成
struct OnboardingView: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        VStack(spacing: 0) {
            Spacer(minLength: 20)
            HStack(spacing: 12) {
                Text("O").font(.system(size: 22, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 44, height: 44).background(Color.brand, in: RoundedRectangle(cornerRadius: 12))
                VStack(alignment: .leading, spacing: 2) {
                    Text("Opero 调试机").font(.title2.bold())
                    Text("让员工用这台 Mac 上的手机、模拟器、浏览器调试，编服务器编不了的包").foregroundStyle(.secondary)
                }
            }
            .padding(.bottom, 28)
            Group {
                if !m.loggedIn { LoginForm() }
                else if !m.toolsScanned { ProgressView("在找这台 Mac 上的工具…").padding(40) }
                else { SetupSteps() }
            }
            .frame(width: 520)
            .padding(24)
            .background(Color.cardBG, in: RoundedRectangle(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Color.primary.opacity(0.08)))
            Spacer(minLength: 20)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.subtleBG)
    }
}

/// 登录：地址 + 账号密码（开了两步验证再输码），或者网页上点出来的配对码
struct LoginForm: View {
    @Environment(DebugModel.self) var m
    @State private var address = UserDefaults.standard.string(forKey: "server") ?? ""
    @State private var email = UserDefaults.standard.string(forKey: "email") ?? ""
    @State private var password = ""
    @State private var pairCode = ""
    @State private var usePair = false
    @State private var mfaTicket: String?
    @State private var mfaCode = ""
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("连上你的 Opero").font(.headline)
            if let e = m.connectError, error == nil { Text(e).foregroundStyle(.orange).font(.callout) }
            LabeledContent("Opero 地址") {
                TextField("opero.example.com", text: $address).textFieldStyle(.roundedBorder).disabled(mfaTicket != nil)
            }
            if let _ = mfaTicket {
                LabeledContent("两步验证码") {
                    TextField("验证器里的 6 位码，或者恢复码", text: $mfaCode).textFieldStyle(.roundedBorder).onSubmit(submit)
                }
            } else if usePair {
                LabeledContent("配对码") {
                    TextField("网页「我 → 账号安全 → 接手机」点出来的 6 位码", text: $pairCode).textFieldStyle(.roundedBorder).onSubmit(submit)
                }
            } else {
                LabeledContent("账号") { TextField("邮箱", text: $email).textFieldStyle(.roundedBorder).textContentType(.username) }
                LabeledContent("密码") { SecureField("", text: $password).textFieldStyle(.roundedBorder).onSubmit(submit) }
            }
            if let error { Text(error).foregroundStyle(.red).font(.callout) }
            HStack {
                if mfaTicket == nil {
                    Button(usePair ? "用账号密码登录" : "用配对码") { usePair.toggle(); error = nil }.buttonStyle(.link)
                } else {
                    Button("返回") { mfaTicket = nil; mfaCode = ""; error = nil }.buttonStyle(.link)
                }
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("登录", action: submit).keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).tint(.brand).disabled(busy || !ready)
            }
        }
    }

    var ready: Bool {
        if OperoAPI.normalize(address) == nil { return false }
        if mfaTicket != nil { return !mfaCode.trimmingCharacters(in: .whitespaces).isEmpty }
        return usePair ? pairCode.count >= 6 : !email.isEmpty && !password.isEmpty
    }

    func submit() {
        guard ready, !busy, let base = OperoAPI.normalize(address) else { return }
        busy = true; error = nil
        Task {
            defer { busy = false }
            do {
                let r: LoginResult
                if let t = mfaTicket { r = try await OperoAPI.loginMfa(base: base, ticket: t, code: mfaCode.trimmingCharacters(in: .whitespaces)) }
                else if usePair { r = try await OperoAPI.pair(base: base, code: pairCode.trimmingCharacters(in: .whitespaces)) }
                else { r = try await OperoAPI.login(base: base, email: email.trimmingCharacters(in: .whitespaces), password: password) }
                switch r {
                case .mfa(let t): mfaTicket = t
                case .done(let tok, let id):
                    UserDefaults.standard.set(email, forKey: "email")
                    password = ""
                    m.connectError = nil
                    m.didLogin(base: base, token: tok, deviceId: id)
                }
            } catch let e as APIError {
                if e.code == "LOGIN" && mfaTicket != nil { mfaTicket = nil }
                error = e.message
            } catch {
                self.error = error.localizedDescription
            }
        }
    }
}

/// 登录后：工具找到了哪些、手机怎么接
struct SetupSteps: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("这台 Mac 上找到的").font(.headline)
            ToolList()
            Divider()
            Text("接手机").font(.headline)
            VStack(alignment: .leading, spacing: 6) {
                Text("1. 手机上打开「开发者选项」（设置 → 关于手机 → 连点「版本号」7 下）")
                Text("2. 打开「USB 调试」；小米 / OPPO / vivo 再打开「USB 安装」「USB 调试（安全设置）」")
                Text("3. 用数据线插到这台 Mac，手机上弹出「允许 USB 调试吗」点「允许」（勾上「一律允许」）")
            }
            .font(.callout).foregroundStyle(.secondary)
            if m.phones.filter({ $0.kind == .android }).isEmpty {
                Label("还没看到手机（插好会自动出现；不接手机也能先用模拟器和浏览器）", systemImage: "cable.connector").foregroundStyle(.secondary).font(.callout)
            } else {
                ForEach(m.phones.filter { $0.kind == .android }) { d in
                    HStack { DeviceIcon(d: d); Text(d.name); Text(Fmt.sub(d)).foregroundStyle(.secondary).font(.caption) }
                }
            }
            Text("截屏、点击都走 adb，不用给这个 App「屏幕录制」「辅助功能」权限。").font(.caption).foregroundStyle(.secondary)
            HStack {
                Spacer()
                Button("完成") {
                    UserDefaults.standard.set(true, forKey: "onboarded")
                    m.onboarded = true
                }
                .keyboardShortcut(.defaultAction).buttonStyle(.borderedProminent).tint(.brand)
            }
        }
    }
}

/// 工具清单（第一次打开、设置里都用）：找到的打勾，找不到的能选位置
struct ToolList: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        let t = m.tools
        VStack(alignment: .leading, spacing: 8) {
            ToolRow(name: "Android SDK", value: t.env.androidSdk, hint: "装 Android Studio 就有；调安卓手机、模拟器要它") { p in m.overrides.androidSdk = p }
            ToolRow(name: "Unity", value: t.unity.isEmpty ? nil : t.unity.map(\.version).joined(separator: "、"), hint: "编 Unity 游戏要；选放各版本 Unity 的目录（Hub/Editor）") { p in m.overrides.unityHubEditors = p }
            ToolRow(name: "Cocos Creator", value: t.cocos.isEmpty ? nil : t.cocos.map(\.version).joined(separator: "、"), hint: "编 Cocos 游戏要；选 CocosCreator.app 或放各版本的目录") { p in m.overrides.cocosDir = p }
            ToolRow(name: "Java", value: t.javaHome, hint: "gradle 编安卓要；Android Studio 自带") { p in m.overrides.javaHome = p }
            ToolRow(name: "Chrome", value: t.env.chrome.map { _ in "已装" }, hint: "员工用浏览器调试要；装好后点「重新查找」", pick: nil)
            ToolRow(name: "Xcode", value: t.env.xcode, hint: "第二期（iOS）才用", pick: nil)
            ToolRow(name: "scrcpy", value: t.env.scrcpy.map { _ in "已装" }, hint: "可选：实时画面更流畅（brew install scrcpy）", pick: nil)
            ToolRow(name: "idb", value: t.env.idb.map { _ in "已装" }, hint: "iPhone / iOS 模拟器的点击、输入、真机截屏要它（fb-idb + idb-companion，见 README）", pick: nil)
            ToolRow(name: "微信开发者工具", value: t.env.wechatCli.map { _ in "已装" }, hint: "小程序预览、测试要它；装好后在它的「设置 → 安全设置」打开服务端口", pick: nil)
            ToolRow(name: "esptool", value: t.env.esptool.map { _ in "已装" }, hint: "烧 ESP32 固件要它（pip3 install esptool）", pick: nil)
            HStack {
                Spacer()
                Button("重新查找") { Task { await m.rescanTools() } }.controlSize(.small)
            }
        }
    }
}

struct ToolRow: View {
    var name: String
    var value: String?
    var hint: String
    var pick: ((String) -> Void)?
    @Environment(DebugModel.self) var m

    init(name: String, value: String?, hint: String, pick: ((String) -> Void)?) {
        self.name = name; self.value = value; self.hint = hint; self.pick = pick
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: value != nil ? "checkmark.circle.fill" : "circle.dashed")
                .foregroundStyle(value != nil ? .green : .secondary)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.callout.weight(.medium))
                Text(value ?? hint).font(.caption).foregroundStyle(.secondary).lineLimit(2).truncationMode(.middle).textSelection(.enabled)
            }
            Spacer()
            if let pick {
                Button(value == nil ? "选位置…" : "换…") {
                    let p = NSOpenPanel()
                    p.canChooseDirectories = true
                    p.canChooseFiles = name == "Cocos Creator"
                    p.allowsMultipleSelection = false
                    if p.runModal() == .OK, let u = p.url {
                        pick(u.path)
                        Task { await m.rescanTools() }
                    }
                }
                .controlSize(.small)
            }
        }
    }
}
