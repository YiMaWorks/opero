import AppKit
import DebugKit
import SwiftUI

/// 实时画面：中间手机画面（本机投屏，不传 Opero）+ 快捷按钮 + 性能；右栏是员工这一轮的时间线
struct LiveView: View {
    @Environment(DebugModel.self) var m
    var deviceId: String?
    @State private var live = true
    @State private var perf: JSONObject = [:]
    @State private var logText: String?
    @State private var toast: String?

    var body: some View {
        if let id = deviceId, let d = m.device(id) {
            HStack(spacing: 0) {
                VStack(spacing: 0) {
                    header(d)
                    Divider()
                    ZStack(alignment: .bottomLeading) {
                        LinearGradient(colors: [Color.brand.opacity(0.10), Color.brand.opacity(0.03)], startPoint: .top, endPoint: .bottom)
                        HStack(alignment: .center, spacing: 18) {
                            Spacer()
                            PhoneScreen(d: d)
                            quickButtons(d)
                            Spacer()
                        }
                        .padding(.vertical, 24)
                        perfCards(d).padding(16)
                        if let toast {
                            Text(toast).font(.callout).padding(.horizontal, 12).padding(.vertical, 6)
                                .background(.regularMaterial, in: Capsule())
                                .frame(maxWidth: .infinity, alignment: .center).padding(.bottom, 16)
                        }
                    }
                }
                Divider()
                TimelinePanel(d: d, onLogs: { showLogs(d) })
                    .frame(width: 340)
            }
            .navigationTitle(d.name)
            .task(id: "\(id)-\(live)-\(d.online)") {
                guard live, d.online, d.isPhone else { return }
                m.liveDevice = id
                await m.liveLoop(id)
            }
            .task(id: "perf-\(id)-\(m.packages[id] ?? "")") {
                while !Task.isCancelled {
                    if let p = await m.perfNow(id) { perf = p }
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                }
            }
            .sheet(isPresented: Binding(get: { logText != nil }, set: { if !$0 { logText = nil } })) {
                LogSheet(title: "\(d.name) 的日志", text: logText ?? "") { logText = nil }
            }
        } else {
            ContentUnavailableView("没有设备", systemImage: "iphone.slash", description: Text("插上手机（手机上点「允许 USB 调试」），或者在 Android Studio 里建一个模拟器"))
        }
    }

    // 顶部：设备、包、分辨率；实时 / 截图；谁在调试 + 停止
    func header(_ d: DeviceInfo) -> some View {
        let user = m.entry(d.id)?.users.first
        return HStack(spacing: 10) {
            Menu {
                ForEach(m.phones) { x in Button(x.name) { m.selection = .device(x.id) } }
            } label: { Text(d.name).font(.headline) }
            .menuStyle(.borderlessButton).fixedSize()
            Text([m.packages[d.id], d.w.flatMap { w in d.h.map { "\(w)×\($0)" } }].compactMap { $0 }.joined(separator: " · "))
                .font(.caption).foregroundStyle(.secondary)
            Picker("", selection: $live) {
                Text("实时").tag(true)
                Text("截图").tag(false)
            }
            .pickerStyle(.segmented).frame(width: 120)
            .help("实时：这台 Mac 上一直刷新（不传 Opero）；截图：只看员工截的图")
            Button { record(d) } label: { Label("录屏 10 秒", systemImage: "record.circle") }.controlSize(.small).disabled(!d.online)
            if let path = m.tools.env.scrcpy, let s = d.serial, d.online {
                Button("scrcpy") { _ = try? Shell.spawn(path, ["-s", s]) }.controlSize(.small).help("用 scrcpy 开一个更流畅的投屏窗口")
            }
            Spacer()
            if let u = user {
                HStack(spacing: 8) {
                    Circle().fill(.white).frame(width: 8, height: 8)
                    Text("\(u.emp.name) 正在调试").font(.callout.weight(.medium)).foregroundStyle(.white)
                    Button("停止") { m.stop(device: d.id, emp: u.emp.id) }
                        .buttonStyle(.plain).font(.callout.weight(.semibold)).foregroundStyle(.red)
                        .padding(.horizontal, 10).padding(.vertical, 3).background(.white, in: Capsule())
                }
                .padding(.leading, 12).padding(.trailing, 4).padding(.vertical, 4)
                .background(Color.brand, in: Capsule())
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
    }

    // 右侧竖排快捷按钮（主人自己也能点）
    func quickButtons(_ d: DeviceInfo) -> some View {
        VStack(spacing: 10) {
            QuickButton(icon: "camera", help: "截屏（存进「下载」）") {
                guard let r = await m.runLocal("screenshot", device: d.id), let shot = r.images.first else { return nil }
                let u = Executor.downloads("opero-\(d.name)-\(Executor.stamp()).jpg")
                try? shot.jpeg.write(to: u)
                return "存到了「下载」：\(u.lastPathComponent)"
            }
            if !d.isIOS {
                QuickButton(icon: "chevron.left", help: "返回") { await say(m.runLocal("key", device: d.id, args: ["key": "back"])) }
            }
            QuickButton(icon: "circle", help: "主页") { await say(m.runLocal("key", device: d.id, args: ["key": "home"])) }
            QuickButton(icon: "arrow.clockwise", help: "重启应用") {
                guard let p = m.packages[d.id] else { return "还不知道在测哪个应用（员工启动过才知道）" }
                _ = await m.runLocal("stop", device: d.id, args: ["package": p])
                return await say(m.runLocal("launch", device: d.id, args: ["package": p]))
            }
            QuickButton(icon: "doc.text", help: "看日志") { showLogs(d); return nil }
        }
        .disabled(!d.online)
        .environment(\.toast, { t in show(t) })
    }

    func say(_ r: TaskOutcome?) -> String? {
        guard let r else { return nil }
        return r.ok ? nil : (r.error ?? "没做成")
    }

    func show(_ t: String?) {
        guard let t else { return }
        toast = t
        Task { try? await Task.sleep(nanoseconds: 3_000_000_000); if toast == t { toast = nil } }
    }

    func showLogs(_ d: DeviceInfo) {
        Task {
            var args: JSONObject = ["since": 300]
            if let p = m.packages[d.id] { args["package"] = p }
            let r = await m.runLocal("logs", device: d.id, args: args)
            var text = r?.ok == true ? (r?.text ?? "") : (r?.error ?? "抓不到日志")
            if let c = r?.data["crash"] as? String { text = "崩溃：\n\(c)\n\n——————\n\n" + text }
            logText = text
        }
    }

    func record(_ d: DeviceInfo) {
        show("在录 10 秒…")
        Task {
            let r = await m.runLocal("record", device: d.id, args: ["sec": 10])
            show(r?.ok == true ? r?.text : (r?.error ?? "录屏没成功"))
            if let p = r?.data["path"] as? String { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: p)]) }
        }
    }

    // 左下：帧率 / 内存 / CPU / 崩溃
    func perfCards(_ d: DeviceInfo) -> some View {
        let crashes = m.sessions[d.id]?.steps.filter { $0.crash != nil }.count ?? 0
        return HStack(spacing: 8) {
            PerfCard(title: "帧率", value: perf.int("fps").map { "\($0) fps" }, level: perf.int("fps").map { $0 >= 50 ? 0 : $0 >= 30 ? 1 : 2 })
            PerfCard(title: "内存", value: perf.int("memMb").map { "\($0) MB" }, level: perf.int("memMb").map { $0 < 800 ? 0 : $0 < 1500 ? 1 : 2 })
            PerfCard(title: "CPU", value: perf.num("cpu").map { "\(Int($0))%" }, level: perf.num("cpu").map { $0 < 50 ? 0 : $0 < 100 ? 1 : 2 })
            PerfCard(title: "崩溃", value: "\(crashes)", level: crashes == 0 ? 0 : 2)
        }
    }
}

/// 手机外框里的画面：员工每点一下出现点击圈；没人在用时主人可以直接点画面
struct PhoneScreen: View {
    @Environment(DebugModel.self) var m
    var d: DeviceInfo

    var body: some View {
        let img = m.frames[d.id]
        let w = CGFloat(d.w ?? Int(img?.size.width ?? 1080)), h = CGFloat(d.h ?? Int(img?.size.height ?? 2400))
        let ratio = max(w, 1) / max(h, 1)
        let canTap = m.entry(d.id)?.users.isEmpty != false && d.online
        ZStack {
            RoundedRectangle(cornerRadius: 34).fill(Color.black)
            GeometryReader { geo in
                ZStack(alignment: .topLeading) {
                    if let img {
                        Image(nsImage: img).resizable().frame(width: geo.size.width, height: geo.size.height)
                    } else {
                        Color(white: 0.12)
                        Text(d.online ? "等画面…" : d.isOff ? "模拟器没开" : "连不上").foregroundStyle(.white.opacity(0.6))
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                    TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
                        if let t = m.taps[d.id], ctx.date.timeIntervalSince(t.at) < 2.5 {
                            let p = CGPoint(x: CGFloat(t.x) / w * geo.size.width, y: CGFloat(t.y) / h * geo.size.height)
                            ZStack {
                                Circle().strokeBorder(.white, lineWidth: 3).frame(width: 40, height: 40)
                                    .background(Circle().fill(.white.opacity(0.25)))
                                Text("\(t.emp) 点了 (\(t.x), \(t.y))").font(.caption2.weight(.medium)).foregroundStyle(.white)
                                    .padding(.horizontal, 8).padding(.vertical, 3).background(.black.opacity(0.7), in: Capsule())
                                    .fixedSize().offset(y: -36)
                            }
                            .position(p)
                        }
                    }
                }
                .contentShape(Rectangle())
                .onTapGesture { loc in
                    guard canTap else { return }
                    let x = Int(loc.x / geo.size.width * w), y = Int(loc.y / geo.size.height * h)
                    Task { _ = await m.runLocal("tap", device: d.id, args: ["x": x, "y": y]) }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 26))
            .padding(10)
        }
        .aspectRatio(ratio, contentMode: .fit)
        .frame(maxWidth: 460)
        .shadow(color: .black.opacity(0.25), radius: 18, y: 8)
        .help(canTap ? "点画面就是点手机" : "员工在用，画面只看不点")
    }
}

struct PerfCard: View {
    var title: String
    var value: String?
    var level: Int?   // 0 正常 1 偏高 2 出事

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption2).foregroundStyle(.secondary)
            Text(value ?? "—").font(.headline.monospacedDigit())
                .foregroundStyle(level == 2 ? Color.red : level == 1 ? Color.orange : level == 0 ? Color.green : Color.secondary)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .frame(minWidth: 70, alignment: .leading)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
    }
}

private struct ToastKey: EnvironmentKey { static let defaultValue: (String?) -> Void = { _ in } }
extension EnvironmentValues {
    var toast: (String?) -> Void {
        get { self[ToastKey.self] }
        set { self[ToastKey.self] = newValue }
    }
}

/// 一个快捷按钮：点了跑一件事，回一句话就在画面下面提示
struct QuickButton: View {
    var icon: String
    var help: String
    var action: () async -> String?
    @Environment(\.toast) var toast
    @State private var busy = false

    var body: some View {
        Button {
            busy = true
            Task { let t = await action(); busy = false; toast(t) }
        } label: {
            ZStack {
                if busy { ProgressView().controlSize(.small) } else { Image(systemName: icon).font(.system(size: 16)) }
            }
            .frame(width: 44, height: 44)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .help(help)
        .disabled(busy)
    }
}

/// 右栏：这个员工这一轮的时间线；看日志 / 导出报告 / 打开聊天
struct TimelinePanel: View {
    @Environment(DebugModel.self) var m
    var d: DeviceInfo
    var onLogs: () -> Void

    var body: some View {
        let s = m.sessions[d.id]
        let user = m.entry(d.id)?.users.first
        VStack(alignment: .leading, spacing: 0) {
            if let emp = user?.emp ?? s?.emp {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 10) {
                        AvatarView(emp: emp, size: 34)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(emp.name).font(.headline)
                            TimelineView(.periodic(from: .now, by: 10)) { _ in
                                Text("\(s?.steps.count ?? 0) 步 · \(Fmt.since(user?.since ?? s?.started ?? Date()))").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }
                    if let task = user?.task, !task.isEmpty {
                        Text(task).font(.callout).padding(10).frame(maxWidth: .infinity, alignment: .leading)
                            .background(Color.primary.opacity(0.05), in: RoundedRectangle(cornerRadius: 10))
                    }
                }
                .padding(16)
                Divider()
            }
            if let steps = s?.steps, !steps.isEmpty {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            ForEach(Array(steps.enumerated()), id: \.element.id) { i, st in
                                StepRow(index: i + 1, step: st).id(st.id)
                            }
                        }
                        .padding(16)
                    }
                    .onChange(of: steps.count) { proxy.scrollTo(steps.last?.id, anchor: .bottom) }
                }
            } else {
                ContentUnavailableView("还没有员工在这台上调试", systemImage: "clock", description: Text("员工每做一步（装包、点击、截屏…）都会列在这里"))
            }
            Spacer(minLength: 0)
            Divider()
            HStack {
                Button("看日志", action: onLogs).disabled(!d.online)
                Button("导出报告") { export(s) }.disabled(s?.steps.isEmpty ?? true)
                Spacer()
                Button("打开聊天") { m.openWeb(route: (user?.emp.session ?? s?.emp.session).map { "chat/\($0)" }) }
                    .buttonStyle(.borderedProminent).tint(.brand)
            }
            .padding(12)
        }
        .background(Color.cardBG)
    }

    /// 导出报告：一个带截图的 HTML，放进「下载」再打开
    func export(_ s: Session?) {
        guard let s else { return }
        func esc(_ t: String) -> String { t.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;") }
        var html = "<!doctype html><meta charset=utf-8><title>调试报告</title><style>body{font:14px -apple-system;margin:24px;max-width:900px}li{margin:12px 0;list-style:none;display:flex;gap:12px}img{width:120px;border-radius:8px}pre{background:#fee;padding:8px;white-space:pre-wrap;font-size:12px}.bad{color:#d33}</style>"
        html += "<h2>\(esc(d.name)) · \(esc(s.emp.name))</h2><p>\(Fmt.time(s.started)) 开始，\(s.steps.count) 步</p><ol>"
        for (i, st) in s.steps.enumerated() {
            var img = ""
            if let t = st.thumb, let tiff = t.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let jpg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.7]) {
                img = "<img src=\"data:image/jpeg;base64,\(jpg.base64EncodedString())\">"
            }
            html += "<li>\(img)<div><b class=\"\(st.ok ? "" : "bad")\">\(i + 1). \(esc(st.what))</b><br><small>\(Fmt.time(st.at))</small>"
            if let e = st.error { html += "<div class=bad>\(esc(e))</div>" }
            if let c = st.crash { html += "<pre>\(esc(c))</pre>" }
            html += "</div></li>"
        }
        html += "</ol>"
        let u = Executor.downloads("opero-report-\(d.name)-\(Executor.stamp()).html")
        try? html.write(to: u, atomically: true, encoding: .utf8)
        NSWorkspace.shared.open(u)
    }
}

struct StepRow: View {
    var index: Int
    var step: Step
    @State private var big = false

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Text("\(index)").font(.caption2.weight(.semibold)).foregroundStyle(step.ok ? Color.secondary : Color.white)
                .frame(width: 20, height: 20)
                .background(Circle().fill(step.running ? Color.brand.opacity(0.25) : step.ok ? Color.primary.opacity(0.06) : Color.red))
            if let t = step.thumb {
                Image(nsImage: t).resizable().scaledToFill().frame(width: 56, height: 100).clipShape(RoundedRectangle(cornerRadius: 8))
                    .onTapGesture { big = true }
                    .popover(isPresented: $big) { Image(nsImage: t).resizable().scaledToFit().frame(maxWidth: 420, maxHeight: 760).padding(8) }
            }
            VStack(alignment: .leading, spacing: 3) {
                Text(step.what).font(.callout.weight(.medium)).foregroundStyle(step.ok ? Color.primary : Color.red)
                Text(step.running ? "正在做…" : "\(Fmt.time(step.at)) · \(step.emp.name)").font(.caption).foregroundStyle(.secondary)
                if let e = step.error { Text(e).font(.caption).foregroundStyle(.red).lineLimit(3) }
                if let c = step.crash {
                    Text(c.split(separator: "\n").prefix(3).joined(separator: "\n")).font(.caption2.monospaced()).foregroundStyle(.red)
                        .padding(6).background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 6)).lineLimit(3)
                }
            }
        }
        .padding(6)
        .background(step.running ? Color.brand.opacity(0.08) : Color.clear, in: RoundedRectangle(cornerRadius: 10))
    }
}

/// 日志弹窗（等宽、能选中复制）
struct LogSheet: View {
    var title: String
    var text: String
    var close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(title).font(.headline)
                Spacer()
                Button("复制") { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string) }
                Button("关闭", action: close).keyboardShortcut(.cancelAction)
            }
            .padding(12)
            Divider()
            ScrollView {
                Text(text.isEmpty ? "没有日志" : text).font(.caption.monospaced()).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(12)
            }
        }
        .frame(width: 820, height: 560)
    }
}
