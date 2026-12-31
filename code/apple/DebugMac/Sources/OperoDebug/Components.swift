import AppKit
import DebugKit
import SwiftUI

/// 跟网页一样的紫色主色；其它颜色用系统的（浅色、深色自动跟）
extension Color {
    static let brand = Color(red: 0.42, green: 0.36, blue: 0.95)
    static let cardBG = Color(nsColor: .controlBackgroundColor)
    static let subtleBG = Color(nsColor: .underPageBackgroundColor)

    init?(hex: String?) {
        guard var h = hex?.trimmingCharacters(in: .whitespaces), h.hasPrefix("#") else { return nil }
        h.removeFirst()
        if h.count == 3 { h = h.map { "\($0)\($0)" }.joined() }
        guard h.count == 6, let v = UInt32(h, radix: 16) else { return nil }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

/// 员工头像：有图用图，没有用字
struct AvatarView: View {
    @Environment(DebugModel.self) var m
    var emp: EmpRef
    var size: CGFloat = 28

    var body: some View {
        let a = m.avatars[emp.id]
        ZStack {
            if let d = a?.image, let img = NSImage(data: d) {
                Image(nsImage: img).resizable().scaledToFill()
            } else {
                Circle().fill((Color(hex: a?.color) ?? .brand).opacity(0.16))
                Text(a?.text.isEmpty == false ? a!.text : emp.initial)
                    .font(.system(size: size * 0.45, weight: .semibold))
                    .foregroundStyle(Color(hex: a?.color) ?? .brand)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

/// 小标签：在用 / 空闲 / 关着
struct Pill: View {
    var text: String
    var color: Color
    var body: some View {
        Text(text)
            .font(.caption.weight(.medium))
            .padding(.horizontal, 8).padding(.vertical, 2)
            .background(color.opacity(0.14), in: Capsule())
            .foregroundStyle(color)
    }
}

/// 卡片底子
struct CardBox<Content: View>: View {
    var highlighted = false
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 12) { content }
            .padding(14)
            .background(Color.cardBG, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(highlighted ? Color.brand.opacity(0.45) : Color.primary.opacity(0.08)))
    }
}

/// 设备图标
struct DeviceIcon: View {
    var d: DeviceInfo
    var body: some View {
        Image(systemName: d.symbol)
            .font(.system(size: 15))
            .frame(width: 30, height: 30)
            .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 8))
    }
}

enum Fmt {
    /// 3 分钟 / 1 小时 20 分
    static func since(_ d: Date, now: Date = Date()) -> String {
        let s = max(0, Int(now.timeIntervalSince(d)))
        if s < 60 { return "\(s) 秒" }
        if s < 3600 { return "\(s / 60) 分钟" }
        return "\(s / 3600) 小时 \(s % 3600 / 60) 分"
    }

    static func time(_ d: Date) -> String {
        let f = DateFormatter()
        f.dateFormat = Calendar.current.isDateInToday(d) ? "HH:mm:ss" : "M-d HH:mm"
        return f.string(from: d)
    }

    /// 设备的副标题：USB · 安卓 14 / 模拟器 · 没开
    static func sub(_ d: DeviceInfo) -> String {
        switch d.kind {
        case .chrome: return "每个员工一个独立窗口"
        case .safari: return "同时只能一个员工"
        case .emulator: return ["模拟器", d.os.map { "安卓 \($0)" }, d.online ? nil : "没开"].compactMap { $0 }.joined(separator: " · ")
        case .iosSimulator: return ["iOS 模拟器", d.os.map { "iOS \($0)" }, d.online ? nil : "没开"].compactMap { $0 }.joined(separator: " · ")
        case .serial: return d.serial ?? "串口"
        case .ios:
            let via = d.via == "wifi" ? "Wi‑Fi" : "USB"
            switch d.state {
            case "unauthorized": return "\(via) · iPhone 上还没点「信任」"
            case "online": return [via, d.os.map { "iOS \($0)" }].compactMap { $0 }.joined(separator: " · ")
            default: return "\(via) · 连不上：插线、解锁"
            }
        case .android:
            let via = d.via == "wifi" ? "Wi‑Fi 调试" : "USB"
            switch d.state {
            case "unauthorized": return "\(via) · 手机上还没点「允许」"
            case "online": return [via, d.os.map { "安卓 \($0)" }].compactMap { $0 }.joined(separator: " · ")
            default: return "\(via) · 连不上（\(d.state)）"
            }
        }
    }
}

extension DeviceInfo {
    var isOff: Bool { isVirtual && !online }

    /// 设备图标（SF Symbols）
    var symbol: String {
        switch kind {
        case .android, .ios: return "iphone"
        case .emulator, .iosSimulator: return "desktopcomputer"
        case .serial: return "cpu"
        case .chrome: return "globe"
        case .safari: return "safari"
        }
    }
}
