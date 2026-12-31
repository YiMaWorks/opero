import AppKit
import DebugKit
import SwiftUI

// MARK: - 编译

/// 编译：当前这次的实时日志；下面最近编过的，包能一键装到手机
struct BuildsView: View {
    @Environment(DebugModel.self) var m
    @State private var shownLog: (title: String, text: String)?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let b = m.currentBuild {
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(b.project) · \(b.branch ?? b.commit)").font(.headline)
                        Text("\(b.step) · \(b.emp) 让编的 · \(b.kind)").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    TimelineView(.periodic(from: .now, by: 1)) { _ in Text(Fmt.since(b.started)).font(.callout.monospacedDigit()).foregroundStyle(.secondary) }
                }
                .padding(16)
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(m.buildLog.enumerated()), id: \.offset) { i, l in
                                Text(l).font(.caption.monospaced()).textSelection(.enabled).id(i)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                    }
                    .background(Color.black.opacity(0.85)).foregroundStyle(.white.opacity(0.9))
                    .frame(minHeight: 260, maxHeight: 420)
                    .onChange(of: m.buildLog.count) { proxy.scrollTo(m.buildLog.count - 1, anchor: .bottom) }
                }
                Divider()
            } else if !m.allowBuild {
                Label("「允许员工编译」关着：员工现在不能在这台编译", systemImage: "hand.raised").foregroundStyle(.secondary).padding(16)
                Divider()
            }
            List {
                Section("最近编过的") {
                    if m.builds.filter({ $0.ended != nil }).isEmpty {
                        Text("还没编过。员工把编译组件的「在哪编」选成调试机，编 Unity / Cocos / 安卓就会在这台做。").foregroundStyle(.secondary)
                    }
                    ForEach(m.builds.filter { $0.ended != nil }) { b in BuildRow(b: b) { shownLog = (b.project, (try? String(contentsOfFile: b.logPath, encoding: .utf8)) ?? "日志没了") } }
                }
            }
        }
        .navigationTitle("编译")
        .navigationSubtitle("同时只编一个；编的时候设备照样能调试")
        .sheet(isPresented: Binding(get: { shownLog != nil }, set: { if !$0 { shownLog = nil } })) {
            LogSheet(title: "\(shownLog?.title ?? "") 的编译日志", text: shownLog?.text ?? "") { shownLog = nil }
        }
    }
}

struct BuildRow: View {
    @Environment(DebugModel.self) var m
    var b: BuildRecord
    var showLog: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: b.ok == true ? "checkmark.circle.fill" : "xmark.circle.fill").foregroundStyle(b.ok == true ? .green : .red)
            VStack(alignment: .leading, spacing: 3) {
                Text("\(b.project) · \(b.branch ?? b.commit)").font(.callout.weight(.medium))
                Text("\(Fmt.time(b.started)) · \(b.emp) · \(b.kind)" + (b.ended.map { " · 用时 \(Builder.dur($0.timeIntervalSince(b.started)))" } ?? ""))
                    .font(.caption).foregroundStyle(.secondary)
                if let e = b.error { Text(e).font(.caption).foregroundStyle(.red).lineLimit(4).textSelection(.enabled) }
                ForEach(b.files, id: \.path) { f in
                    HStack(spacing: 8) {
                        Image(systemName: "shippingbox").foregroundStyle(.secondary)
                        Text("\(f.name)（\(Builder.mb(f.size))）").font(.caption)
                        if f.name.lowercased().hasSuffix(".apk"), FileManager.default.fileExists(atPath: f.path) {
                            Menu("装到…") {
                                ForEach(m.phones.filter(\.online)) { d in
                                    Button(d.name) { Task { _ = await m.runLocal("install", device: d.id, args: ["localPath": f.path, "replace": true]) } }
                                }
                                if m.phones.filter(\.online).isEmpty { Text("没有连着的手机") }
                            }
                            .controlSize(.small).fixedSize()
                        }
                        Button("在访达里显示") { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: f.path)]) }
                            .buttonStyle(.link).font(.caption)
                    }
                }
            }
            Spacer()
            Button("看日志", action: showLog).controlSize(.small)
        }
        .padding(.vertical, 4)
    }
}

// MARK: - 操作记录

/// 谁、什么时候、对哪台设备做了什么（能按员工 / 设备筛）
struct OpLogView: View {
    @Environment(DebugModel.self) var m
    @State private var emp = ""
    @State private var dev = ""

    var body: some View {
        let rows = m.opLog.filter { (emp.isEmpty || $0.empId == emp) && (dev.isEmpty || $0.deviceId == dev) }
        let emps = Dictionary(m.opLog.map { ($0.empId, $0.emp) }, uniquingKeysWith: { a, _ in a }).sorted { $0.value < $1.value }
        let devs = Dictionary(m.opLog.map { ($0.deviceId, $0.device) }, uniquingKeysWith: { a, _ in a }).filter { !$0.key.isEmpty }.sorted { $0.value < $1.value }
        Table(rows) {
            TableColumn("时间") { r in Text(Fmt.time(r.at)).monospacedDigit() }.width(min: 70, ideal: 90)
            TableColumn("谁") { r in Text(r.emp) }.width(min: 50, ideal: 70)
            TableColumn("设备") { r in Text(r.device) }.width(min: 70, ideal: 110)
            TableColumn("做了什么") { r in Text(r.what).lineLimit(1).help(r.what) }
            TableColumn("结果") { r in
                if r.ok { Text("✓").foregroundStyle(.green) } else { Text(r.error ?? "失败").foregroundStyle(.red).lineLimit(1).help(r.error ?? "") }
            }
            .width(min: 60, ideal: 160)
            TableColumn("用时") { r in Text(r.ms >= 1000 ? String(format: "%.1f 秒", Double(r.ms) / 1000) : "\(r.ms) 毫秒").foregroundStyle(.secondary) }.width(min: 50, ideal: 70)
        }
        .overlay { if rows.isEmpty { ContentUnavailableView("还没有记录", systemImage: "list.bullet.rectangle", description: Text("员工和你在这台做的每一件事都会记在这里")) } }
        .navigationTitle("操作记录")
        .toolbar {
            ToolbarItemGroup {
                Picker("员工", selection: $emp) {
                    Text("所有人").tag("")
                    ForEach(emps, id: \.key) { Text($0.value).tag($0.key) }
                }
                Picker("设备", selection: $dev) {
                    Text("所有设备").tag("")
                    ForEach(devs, id: \.key) { Text($0.value).tag($0.key) }
                }
            }
        }
    }
}

// MARK: - 设置

struct SettingsView: View {
    @Environment(DebugModel.self) var m
    @State private var cfg = DebugCfg()
    @State private var confirmLogout = false
    @State private var saveTask: Task<Void, Never>?

    var body: some View {
        Form {
            Section("Opero") {
                LabeledContent("地址", value: m.server?.absoluteString ?? "—")
                LabeledContent("状态") {
                    if m.connected { Text("已连上").foregroundStyle(.green) } else { Text(m.connectError ?? "没连上，重连中").foregroundStyle(.orange) }
                }
                if let t = m.lastHello { LabeledContent("上次心跳", value: Fmt.time(t)) }
                HStack {
                    Button("打开 Opero") { m.openWeb() }
                    Spacer()
                }
            }
            Section("这台 Mac 上的工具") { ToolList() }
            Section {
                Stepper("员工 \(cfg.idleMin) 分钟没操作算用完，让给下一个", value: $cfg.idleMin, in: 1...120)
                Stepper("轮到了 \(cfg.claimMin) 分钟不来接，给下一个", value: $cfg.claimMin, in: 1...60)
                Stepper("Chrome 同时最多 \(cfg.chromeMax) 个员工窗口", value: $cfg.chromeMax, in: 1...10)
            } header: {
                Text("排队")
            } footer: {
                Text("存在 Opero 上，网页「调试机」里改的也是这几个").font(.caption).foregroundStyle(.secondary)
            }
            Section {
                Text("「允许员工编译」打开时，编译会跑项目里的编译脚本（Unity 的编译方法、安卓工程的构建脚本、编译组件里配的命令），等于让员工在这台 Mac 上跑代码。代码放在单独的目录、不碰你自己开发用的那份，但能读到这个账号能读的文件。只在需要编的时候打开。")
                    .font(.callout).foregroundStyle(.secondary)
            } header: {
                Text("关于编译")
            }
            Section("其它") {
                Toggle("开机自动打开", isOn: Binding(get: { m.launchAtLogin }, set: { m.launchAtLogin = $0 }))
                LabeledContent("中文输入") {
                    Text("员工要在手机上打中文，手机上装 ADB Keyboard（英文数字不用）").foregroundStyle(.secondary)
                }
                HStack {
                    Button("打开本地数据目录") { NSWorkspace.shared.open(AppInfo.supportDir) }
                    Spacer()
                    Text("版本 \(AppInfo.version)").foregroundStyle(.secondary)
                }
            }
            Section {
                HStack {
                    Spacer()
                    Button("退出登录", role: .destructive) { confirmLogout = true }
                }
            } footer: {
                Text("退出后这台 Mac 从 Opero 上注销，员工就用不了了").font(.caption).foregroundStyle(.secondary)
            }
        }
        .formStyle(.grouped)
        .navigationTitle("设置")
        .onAppear { cfg = m.cfg }
        .onChange(of: m.cfg) { cfg = m.cfg }
        .onChange(of: cfg) {
            guard cfg != m.cfg else { return }
            // 停手 1 秒再存，别每点一下都发
            saveTask?.cancel()
            let c = cfg
            saveTask = Task {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                if !Task.isCancelled { m.saveCfg(c) }
            }
        }
        .confirmationDialog("退出登录？", isPresented: $confirmLogout) {
            Button("退出登录", role: .destructive) { Task { await m.logout() } }
        } message: {
            Text("这台 Mac 会从 Opero 上注销，两个开关都关掉。")
        }
    }
}

// MARK: - 菜单栏

/// 菜单栏弹出来的：连接、谁在控制 + 停止、两个开关、设备、刚才做了什么
struct MenuBarView: View {
    @Environment(DebugModel.self) var m
    @Environment(\.openWindow) var openWindow

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Circle().fill(m.connected ? Color.green : Color.gray).frame(width: 8, height: 8)
                Text(m.loggedIn ? (m.connected ? "调试机 · 已连上" : "调试机 · 没连上") : "调试机 · 没登录").font(.headline)
                Spacer()
                Text(m.server?.host ?? "").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(Array(m.holders.enumerated()), id: \.offset) { _, h in
                HStack(spacing: 10) {
                    AvatarView(emp: h.user.emp, size: 30)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(h.user.emp.name) 正在调试").font(.callout.weight(.semibold)).foregroundStyle(.white)
                        Text("\(m.device(h.device)?.name ?? h.device)" + (m.sessions[h.device]?.steps.last.map { " · 刚才：\($0.what)" } ?? ""))
                            .font(.caption).foregroundStyle(.white.opacity(0.85)).lineLimit(1)
                    }
                    Spacer()
                    Button("停止") { m.stop(device: h.device, emp: h.user.emp.id) }
                        .buttonStyle(.plain).font(.callout.weight(.semibold)).foregroundStyle(.red)
                        .padding(.horizontal, 10).padding(.vertical, 4).background(.white, in: RoundedRectangle(cornerRadius: 7))
                }
                .padding(10).background(Color.brand, in: RoundedRectangle(cornerRadius: 10))
            }
            if m.holders.count > 1 {
                Button("全部停止", role: .destructive) { m.stopEveryone() }.foregroundStyle(.red)
            }
            Divider()
            Toggle("允许员工控制", isOn: $m.allowControl).toggleStyle(.switch).tint(.green)
            Toggle("允许员工编译", isOn: $m.allowBuild).toggleStyle(.switch).tint(.green)
            Toggle("我要用（暂停员工）", isOn: $m.ownerBusy).toggleStyle(.switch)
            if !m.devices.isEmpty {
                Divider()
                Text("设备").font(.caption).foregroundStyle(.secondary)
                ForEach(m.devices) { d in
                    HStack {
                        Image(systemName: d.symbol).frame(width: 16)
                        Text(d.name)
                        Spacer()
                        if m.entry(d.id)?.users.isEmpty == false { Pill(text: "在用", color: .brand) }
                        else if d.isOff { Button("启动") { Task { _ = await m.runLocal("emulator.start", device: d.id, args: ["avd": d.name]) } }.controlSize(.small) }
                        else { Text(d.online ? "空闲" : "连不上").font(.caption).foregroundStyle(.secondary) }
                    }
                    .font(.callout)
                }
            }
            if !m.recent.isEmpty {
                Divider()
                Text("刚才做了什么").font(.caption).foregroundStyle(.secondary)
                ForEach(m.recent.prefix(5)) { r in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(Fmt.time(r.at).prefix(5)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                        Text("\(r.emp) \(r.what)").font(.caption).lineLimit(1)
                        if !r.ok { Image(systemName: "xmark").foregroundStyle(.red).font(.caption2) }
                    }
                }
            }
            Divider()
            HStack {
                Button("打开主窗口") { openWindow(id: "main"); NSApp.activate(ignoringOtherApps: true) }
                Spacer()
                Button("操作记录") { m.selection = .oplog; openWindow(id: "main"); NSApp.activate(ignoringOtherApps: true) }
                Spacer()
                Button("退出") { NSApp.terminate(nil) }
            }
            .buttonStyle(.link)
        }
        .padding(14)
        .frame(width: 340)
    }
}
