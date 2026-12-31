import AppKit
import DebugKit
import SwiftUI

/// 主窗口：左栏导航 + 设备 + 两个开关；右边是选中的页面
struct MainView: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        NavigationSplitView {
            Sidebar()
                .navigationSplitViewColumnWidth(min: 230, ideal: 250, max: 300)
        } detail: {
            switch m.selection ?? .overview {
            case .overview: OverviewView()
            case .live: LiveView(deviceId: m.liveDevice ?? m.phones.first(where: \.online)?.id ?? m.phones.first?.id)
            case .device(let id): LiveView(deviceId: id)
            case .builds: BuildsView()
            case .oplog: OpLogView()
            case .settings: SettingsView()
            }
        }
    }
}

struct Sidebar: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        @Bindable var m = m
        VStack(spacing: 0) {
            // 连接状态
            HStack(spacing: 10) {
                Text("O").font(.system(size: 17, weight: .bold)).foregroundStyle(.white)
                    .frame(width: 34, height: 34).background(Color.brand, in: RoundedRectangle(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 1) {
                    Text("Opero 调试机").font(.headline)
                    HStack(spacing: 4) {
                        Circle().fill(m.connected ? Color.green : Color.gray).frame(width: 7, height: 7)
                        Text(m.connected ? "已连上" : "没连上，重连中").font(.caption).foregroundStyle(m.connected ? .green : .secondary)
                    }
                    Text(m.server?.host ?? "").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
            }
            .padding(.horizontal, 14).padding(.top, 8).padding(.bottom, 10)
            .help(m.connectError ?? "")

            List(selection: $m.selection) {
                Section {
                    Label { HStack { Text("总览"); Spacer(); if m.inUseCount + m.waitingCount > 0 { Text("\(m.inUseCount) 在用 · \(m.waitingCount) 排队").font(.caption).foregroundStyle(.secondary) } } } icon: { Image(systemName: "square.grid.2x2") }
                        .tag(Nav.overview)
                    Label("实时画面", systemImage: "iphone").tag(Nav.live)
                    Label { HStack { Text("编译"); Spacer(); if m.currentBuild != nil { ProgressView().controlSize(.mini) } } } icon: { Image(systemName: "hammer") }
                        .tag(Nav.builds)
                    Label("操作记录", systemImage: "list.bullet.rectangle").tag(Nav.oplog)
                    Label("设置", systemImage: "gearshape").tag(Nav.settings)
                }
                if !m.phones.isEmpty {
                    Section("设备") {
                        ForEach(m.phones) { d in DeviceRow(d: d).tag(Nav.device(d.id)) }
                    }
                }
                if !m.hardware.isEmpty {
                    Section("硬件") {
                        ForEach(m.hardware) { d in DeviceRow(d: d) }
                    }
                }
                if !m.browsers.isEmpty {
                    Section("浏览器") {
                        ForEach(m.browsers) { d in DeviceRow(d: d) }
                    }
                }
                if m.devices.isEmpty && m.toolsScanned {
                    Section("设备") {
                        Text(m.tools.adb == nil ? "没找到 Android SDK（设置里可以选位置）" : "插上手机，手机上点「允许 USB 调试」就出现在这里")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .listStyle(.sidebar)

            SwitchCard()
                .padding(10)
        }
    }
}

/// 左栏一台设备：名字 + 谁在用 / 空闲 / 没开
struct DeviceRow: View {
    @Environment(DebugModel.self) var m
    var d: DeviceInfo

    var body: some View {
        let e = m.entry(d.id)
        HStack(spacing: 8) {
            Image(systemName: d.symbol).frame(width: 18)
            VStack(alignment: .leading, spacing: 1) {
                Text(d.name).lineLimit(1)
                Text(status(e)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            Spacer()
            Circle().fill(dot(e)).frame(width: 7, height: 7)
        }
    }

    func status(_ e: QueueEntry?) -> String {
        if d.kind == .chrome {
            let n = e?.users.count ?? 0
            return n == 0 ? "空闲 · 最多 \(m.cfg.chromeMax) 个窗口" : "\(e!.users.map(\.emp.name).joined(separator: "、")) 在用 · 还能开 \(max(0, m.cfg.chromeMax - n)) 个"
        }
        if let u = e?.users.first {
            let w = e?.waiting.count ?? 0
            return "\(u.emp.name) 在用" + (w > 0 ? " · \(w) 人排队" : "")
        }
        if d.isOff { return "没开 · 要用时自动开" }
        if d.state == "unauthorized" { return "手机上点「允许」" }
        if !d.online { return "连不上" }
        return "空闲"
    }

    func dot(_ e: QueueEntry?) -> Color {
        if e?.users.isEmpty == false { return .brand }
        if d.online { return .green }
        if d.state == "unauthorized" { return .orange }
        return .gray.opacity(0.5)
    }
}

/// 左栏底部固定的两个开关（只在这台 Mac 上能开；退出调试机就都关）
struct SwitchCard: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        @Bindable var m = m
        VStack(alignment: .leading, spacing: 10) {
            Toggle(isOn: $m.allowControl) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("允许员工控制").font(.callout.weight(.semibold))
                    Text(m.allowControl ? "开着，一直到你关或者退出" : "关着：员工用不了手机和浏览器").font(.caption).foregroundStyle(.secondary)
                }
            }
            .toggleStyle(.switch).tint(.green)
            Toggle(isOn: $m.allowBuild) {
                VStack(alignment: .leading, spacing: 1) {
                    Text("允许员工编译").font(.callout.weight(.semibold))
                    Text(m.allowBuild ? "开着：员工能让这台编包" : "关着：员工不能在这台编译").font(.caption).foregroundStyle(.secondary)
                }
            }
            .toggleStyle(.switch).tint(.green)
            .help("编译会跑项目里的编译脚本，等于让员工在这台 Mac 上跑代码；只在需要编的时候打开")
        }
        .padding(12)
        .background(Color.cardBG, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Color.primary.opacity(0.08)))
    }
}

// MARK: - 总览

struct OverviewView: View {
    @Environment(DebugModel.self) var m
    @State private var filter = 0   // 0 全部 1 手机 2 浏览器

    var body: some View {
        @Bindable var m = m
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if m.ownerBusy {
                    HStack {
                        Image(systemName: "pause.circle.fill").foregroundStyle(.orange)
                        Text("你在用：员工都先暂停，用完点「接着用」").font(.callout)
                        Spacer()
                        Button("接着用") { m.ownerBusy = false }.buttonStyle(.borderedProminent).tint(.brand)
                    }
                    .padding(12).background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                }
                if !m.allowControl {
                    HStack {
                        Image(systemName: "hand.raised.fill").foregroundStyle(.secondary)
                        Text("「允许员工控制」关着：员工现在用不了这台的手机和浏览器").font(.callout).foregroundStyle(.secondary)
                        Spacer()
                        Button("打开") { m.allowControl = true }
                    }
                    .padding(12).background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 320), spacing: 16, alignment: .top)], alignment: .leading, spacing: 16) {
                    if filter != 2 {
                        ForEach(m.phones) { d in PhoneCard(d: d) }
                    }
                    if filter != 1 {
                        ForEach(m.browsers) { d in ChromeCard(d: d) }
                    }
                    if filter == 0 {
                        ForEach(m.hardware) { d in SerialCard(d: d) }
                    }
                    if filter == 0 {
                        BuildCard()
                        if m.phones.isEmpty { AddDeviceCard() }
                    }
                }
            }
            .padding(20)
        }
        .navigationTitle("总览")
        .navigationSubtitle("每台设备同时只给一个员工，浏览器每个员工各开一个窗口")
        .toolbar {
            ToolbarItemGroup {
                Picker("", selection: $filter) {
                    Text("全部").tag(0); Text("手机").tag(1); Text("浏览器").tag(2)
                }
                .pickerStyle(.segmented)
                Button(m.ownerBusy ? "接着用" : "我要用（暂停员工）") { m.ownerBusy.toggle() }
                    .help("暂停所有员工；你用完点「接着用」")
            }
        }
    }
}

/// 手机 / 模拟器卡片
struct PhoneCard: View {
    @Environment(DebugModel.self) var m
    var d: DeviceInfo

    var body: some View {
        let e = m.entry(d.id)
        let user = e?.users.first
        CardBox(highlighted: user != nil) {
            HStack(spacing: 10) {
                DeviceIcon(d: d)
                VStack(alignment: .leading, spacing: 1) {
                    Text(d.name).font(.headline)
                    Text(Fmt.sub(d)).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if user != nil { Pill(text: "在用", color: .brand) }
                else if d.isOff { Pill(text: "关着", color: .secondary) }
                else if d.online { Pill(text: (e?.waiting.isEmpty ?? true) ? "空闲" : "空闲 · \(e!.waiting.count) 排队", color: .green) }
                else { Pill(text: d.state == "unauthorized" ? "没授权" : "连不上", color: .orange) }
            }
            // 画面
            ZStack(alignment: .bottomLeading) {
                RoundedRectangle(cornerRadius: 10).fill(Color.primary.opacity(0.04))
                if let img = m.frames[d.id], user != nil || d.online {
                    Image(nsImage: img).resizable().scaledToFill().frame(height: 150).clipped()
                        .clipShape(RoundedRectangle(cornerRadius: 10))
                } else {
                    Text(placeholder(user != nil)).font(.caption).foregroundStyle(.secondary).multilineTextAlignment(.center)
                        .frame(maxWidth: .infinity, maxHeight: .infinity).padding(10)
                }
                if let pkg = m.packages[d.id], user != nil {
                    Text(pkg).font(.caption2.weight(.medium)).padding(.horizontal, 6).padding(.vertical, 2)
                        .background(.black.opacity(0.55), in: Capsule()).foregroundStyle(.white).padding(8)
                }
            }
            .frame(height: 150)
            // 谁在用
            if let u = user {
                HStack(alignment: .top, spacing: 8) {
                    AvatarView(emp: u.emp, size: 26)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("\(u.emp.name) ").font(.callout.weight(.semibold)) + Text(u.task.isEmpty ? "在用" : "在\(u.task)").font(.callout)
                        TimelineView(.periodic(from: .now, by: 30)) { _ in
                            Text("已用 \(Fmt.since(u.since))" + (m.sessions[d.id]?.steps.last.map { " · 刚才：\($0.what)" } ?? ""))
                                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    }
                    Spacer()
                }
            }
            // 排队
            if let w = e?.waiting, !w.isEmpty {
                Divider()
                Text("排队 \(w.count)").font(.caption.weight(.medium)).foregroundStyle(.secondary)
                ForEach(Array(w.enumerated()), id: \.offset) { i, x in
                    WaitingRow(index: i + 1, user: x, device: d.id)
                }
            }
            // 按钮
            HStack {
                Button("看画面") { m.selection = .device(d.id) }.disabled(!d.online && !d.isOff)
                if let u = user {
                    Button("让它停下", role: .destructive) { m.stop(device: d.id, emp: u.emp.id) }
                        .foregroundStyle(.red)
                } else if d.isOff {
                    Button("现在开") { Task { _ = await m.runLocal("emulator.start", device: d.id, args: ["avd": d.name]) } }
                } else if d.isVirtual && d.online {
                    Button("关模拟器") { Task { _ = await m.runLocal("emulator.stop", device: d.id) } }
                }
                Spacer()
            }
            .controlSize(.regular)
        }
    }

    func placeholder(_ inUse: Bool) -> String {
        if d.isOff { return "员工要用时自动开（大约 30 秒）" }
        if d.state == "unauthorized" { return "手机上点「允许 USB 调试」" }
        if !d.online { return "连不上：检查数据线 / Wi‑Fi 调试" }
        return inUse ? "等第一张截图…" : "没人在用 · 排队的员工会先用空闲的同类设备"
    }
}

/// 排队的一行：第几、谁、在测什么；插到最前 / 移出队列
struct WaitingRow: View {
    @Environment(DebugModel.self) var m
    var index: Int
    var user: QueueEntry.User
    var device: String

    var body: some View {
        HStack(spacing: 8) {
            Text("\(index)").font(.caption2.monospacedDigit()).frame(width: 18, height: 18).background(Color.primary.opacity(0.06), in: Circle())
            AvatarView(emp: user.emp, size: 22)
            Text(user.emp.name).font(.callout)
            Text(user.task).font(.caption).foregroundStyle(.secondary).lineLimit(1)
            Spacer()
            Menu {
                if index > 1 { Button("插到最前") { m.queueAction("front", device: device, emp: user.emp.id) } }
                Button("移出队列", role: .destructive) { m.queueAction("remove", device: device, emp: user.emp.id) }
            } label: { Image(systemName: "ellipsis") }
            .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
        }
    }
}

/// Chrome 卡片：每个员工一个隔离窗口，最多 N 个
struct ChromeCard: View {
    @Environment(DebugModel.self) var m
    var d: DeviceInfo

    var body: some View {
        let e = m.entry(d.id)
        let users = e?.users ?? []
        CardBox(highlighted: !users.isEmpty) {
            HStack(spacing: 10) {
                DeviceIcon(d: d)
                VStack(alignment: .leading, spacing: 1) {
                    Text("\(d.name)（隔离）").font(.headline)
                    Text("每个员工一个独立窗口 · \(users.count)/\(m.cfg.chromeMax)").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Pill(text: users.isEmpty ? "空闲" : "\(users.count) 个在用", color: users.isEmpty ? .green : .brand)
            }
            if let img = m.frames[d.id], !users.isEmpty {
                Image(nsImage: img).resizable().scaledToFit().frame(maxHeight: 150).clipShape(RoundedRectangle(cornerRadius: 10))
            }
            if users.isEmpty {
                Text("员工用浏览器时，这里会列出它的窗口。看不到你自己的 Chrome、书签和登录。").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(users, id: \.emp.id) { u in
                HStack(spacing: 8) {
                    AvatarView(emp: u.emp, size: 24)
                    VStack(alignment: .leading, spacing: 1) {
                        Text("\(u.emp.name) ").font(.callout.weight(.semibold)) + Text(u.task.isEmpty ? "在用" : "在\(u.task)").font(.callout)
                        Text("已用 \(Fmt.since(u.since))").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("关掉这个窗口", role: .destructive) {
                        m.stop(device: d.id, emp: u.emp.id)
                        if let ex = m.executor { Task { await ex.chrome.close(emp: u.emp.id) } }
                    }
                    .controlSize(.small).foregroundStyle(.red)
                }
            }
            if let w = e?.waiting, !w.isEmpty {
                Divider()
                ForEach(Array(w.enumerated()), id: \.offset) { i, x in WaitingRow(index: i + 1, user: x, device: d.id) }
            }
        }
    }
}

/// 串口卡片（ESP32 这类开发板）：员工烧固件、读串口；主人能直接读 10 秒看看
struct SerialCard: View {
    @Environment(DebugModel.self) var m
    var d: DeviceInfo
    @State private var log: String?
    @State private var busy = false

    var body: some View {
        CardBox {
            HStack(spacing: 10) {
                DeviceIcon(d: d)
                VStack(alignment: .leading, spacing: 1) {
                    Text(d.name).font(.headline)
                    Text(d.serial ?? "").font(.caption.monospaced()).foregroundStyle(.secondary)
                }
                Spacer()
                if m.active.values.contains(where: { $0.task.device == d.id || $0.task.args.str("port") == d.serial }) {
                    Pill(text: "在用", color: .brand)
                } else {
                    Pill(text: "空闲", color: .green)
                }
            }
            Text("员工能烧固件（esptool）、读串口日志（崩溃会标出来）。" + (m.tools.env.esptool == nil ? "烧固件要先装 esptool（见设置里的工具）。" : ""))
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                Button(busy ? "在读…" : "读 10 秒（先复位）") {
                    busy = true
                    Task {
                        let r = await m.runLocal("serial.read", device: d.id, args: ["port": d.serial ?? "", "sec": 10, "reset": true])
                        busy = false
                        var t = r?.ok == true ? (r?.text ?? "") : (r?.error ?? "读不了")
                        if let c = r?.data["crash"] as? String { t = "崩溃：\n\(c)\n\n——————\n\n" + t }
                        log = t
                    }
                }
                .disabled(busy)
                Spacer()
            }
        }
        .sheet(isPresented: Binding(get: { log != nil }, set: { if !$0 { log = nil } })) {
            LogSheet(title: "\(d.name) 的串口输出", text: log ?? "") { log = nil }
        }
    }
}

/// 编译卡片：正在编哪个项目、哪个分支、第几步
struct BuildCard: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        CardBox(highlighted: m.currentBuild != nil) {
            HStack(spacing: 10) {
                Image(systemName: "hammer").frame(width: 30, height: 30).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 1) {
                    Text("编译").font(.headline)
                    Text(m.allowBuild ? "同时只编一个" : "「允许员工编译」关着").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if m.currentBuild != nil { Pill(text: "在编", color: .brand) } else { Pill(text: "空闲", color: m.allowBuild ? .green : .secondary) }
            }
            if let b = m.currentBuild {
                Text("\(b.project) · \(b.branch ?? b.commit)").font(.callout.weight(.medium))
                HStack { ProgressView().controlSize(.small); Text("\(b.step) · \(b.emp) 让编的").font(.caption).foregroundStyle(.secondary) }
                Text(m.buildLog.last ?? "").font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(2)
            } else if let b = m.builds.first {
                Text("上次：\(b.project) · \(b.ok == true ? "成功" : "失败") · \(Fmt.time(b.started))").font(.caption).foregroundStyle(.secondary)
            } else {
                Text("员工把编译组件的「在哪编」选成调试机后，服务器编不了的（Unity、Cocos）就在这台编。").font(.caption).foregroundStyle(.secondary)
            }
            HStack { Button("看编译") { m.selection = .builds }; Spacer() }
        }
    }
}

/// 还没有手机时：怎么接
struct AddDeviceCard: View {
    var body: some View {
        CardBox {
            HStack(spacing: 10) {
                Image(systemName: "plus").frame(width: 30, height: 30).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 1) {
                    Text("接一台新设备").font(.headline)
                    Text("USB 插上 / 同一 Wi‑Fi 配对").font(.caption).foregroundStyle(.secondary)
                }
            }
            Text("插上手机，手机上点「允许 USB 调试」就出现在这里。Wi‑Fi：手机「无线调试」里配对后，终端跑一次 adb pair / adb connect。")
                .font(.caption).foregroundStyle(.secondary)
        }
    }
}
