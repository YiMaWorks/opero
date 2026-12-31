import CoreBluetooth
import Foundation

/// 串口（ESP32 这类开发板插 USB 出来的 /dev/cu.*）
public enum Serial {
    /// 列串口：/dev/cu.*，去掉蓝牙、调试控制台这类系统自带的
    public static func list() -> [(port: String, desc: String)] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: "/dev")) ?? []
        let skip = ["Bluetooth", "debug-console", "wlan-debug", "BLTH", "AirPods", "Beats"]
        return names.filter { n in n.hasPrefix("cu.") && !skip.contains { n.localizedCaseInsensitiveContains($0) } }
            .sorted()
            .map { ("/dev/\($0)", desc($0)) }
    }

    /// 按驱动名猜是什么板子（给人看的名字）
    static func desc(_ name: String) -> String {
        let n = name.lowercased()
        if n.contains("slab_usbtouart") || n.contains("cp210") { return "CP210x 串口（常见 ESP32 开发板）" }
        if n.contains("wchusbserial") || n.contains("ch34") || n.contains("ch910") { return "CH340 串口（常见 ESP32 开发板）" }
        if n.contains("usbmodem") { return "USB 串口（ESP32-S3 / C3 自带 USB）" }
        if n.contains("usbserial") { return "USB 串口" }
        return "串口"
    }

    public static func device(_ p: (port: String, desc: String)) -> DeviceInfo {
        DeviceInfo(id: "serial:\(p.port)", kind: .serial, name: p.desc, via: "usb", state: "online", serial: p.port)
    }

    /// 端口必须是现在列得出来的（不许拿任意路径来开）
    public static func checkPort(_ port: String?) throws -> String {
        guard let port, list().contains(where: { $0.port == port }) else {
            throw DebugError("没有这个串口：\(port ?? "没给")（serial.list 看有哪些）", "NO_DEVICE")
        }
        return port
    }

    // ioctl 的几个常量（C 头文件里是宏，Swift 拿不到）
    static let TIOCMBIS: UInt = 0x8004_746C
    static let TIOCMBIC: UInt = 0x8004_746B
    static let TIOCM_DTR: Int32 = 0x002
    static let TIOCM_RTS: Int32 = 0x004

    /// 读串口 sec 秒；reset = 先拉 RTS 让 ESP32 复位（从开机日志看起）
    public static func read(port: String, baud: Int, sec: Int, reset: Bool, grep: String?) async throws -> (text: String, crash: String?) {
        let fd = open(port, O_RDWR | O_NOCTTY | O_NONBLOCK)
        if fd < 0 { throw DebugError("打不开 \(port)（被别的程序占着？比如 Arduino 的串口监视器）", "BUSY") }
        defer { close(fd) }
        var t = termios()
        tcgetattr(fd, &t)
        cfmakeraw(&t)
        cfsetspeed(&t, speed_t(baud))
        t.c_cflag |= tcflag_t(CLOCAL | CREAD)
        tcsetattr(fd, TCSANOW, &t)
        tcflush(fd, TCIOFLUSH)
        if reset {
            var dtr = TIOCM_DTR, rts = TIOCM_RTS
            _ = ioctl(fd, TIOCMBIC, &dtr)   // DTR 低（不进下载模式）
            _ = ioctl(fd, TIOCMBIS, &rts)   // RTS 高 = EN 拉低，复位
            try await Task.sleep(nanoseconds: 120_000_000)
            _ = ioctl(fd, TIOCMBIC, &rts)   // 放开，开机
        }
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        let end = Date().addingTimeInterval(Double(min(max(sec, 1), 60)))
        while Date() < end {
            try Task.checkCancellation()
            let n = buf.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
            if n > 0 {
                data.append(contentsOf: buf[0..<n])
                if data.count > 4 << 20 { data = data.suffix(2 << 20) }
            } else {
                try await Task.sleep(nanoseconds: 20_000_000)
            }
        }
        return parse(String(decoding: data, as: UTF8.self), grep: grep)
    }

    /// 串口输出 → 最多 400 行；Guru Meditation / abort() / Backtrace / panic 那一段放 crash
    public static func parse(_ s: String, grep: String?) -> (text: String, crash: String?) {
        let all = s.replacingOccurrences(of: "\r", with: "").split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var crash: String?
        if let i = all.firstIndex(where: { l in ["Guru Meditation", "abort()", "Backtrace", "panic'ed", "Kernel panic", "CORRUPT HEAP", "stack overflow"].contains { l.contains($0) } }) {
            crash = all[max(0, i - 2)..<min(all.count, i + 40)].joined(separator: "\n")
        }
        var lines = all
        if let g = grep, !g.isEmpty { lines = lines.filter { $0.localizedCaseInsensitiveContains(g) } }
        return (lines.suffix(400).joined(separator: "\n"), crash)
    }
}

/// 烧 ESP32（esptool）
public enum ESP {
    public static func flash(esptool: [String]?, port: String, file: String, baud: Int, offset: String, chip: String, onLine: @escaping @Sendable (String) -> Void) async throws -> String {
        guard let esptool, let exe = esptool.first else {
            throw DebugError("这台 Mac 没有 esptool：终端里跑 pip3 install esptool，装好在设置里点「重新查找」", "NO_ESPTOOL")
        }
        guard offset.range(of: #"^0x[0-9a-fA-F]{1,8}$"#, options: .regularExpression) != nil else { throw DebugError("offset 要是 0x 开头的十六进制：\(offset)", "BAD_ARGS") }
        guard chip.range(of: #"^(auto|esp32[a-z0-9]*|esp8266)$"#, options: .regularExpression) != nil else { throw DebugError("chip 不对：\(chip)", "BAD_ARGS") }
        guard (9600...3_000_000).contains(baud) else { throw DebugError("baud 不对：\(baud)", "BAD_ARGS") }
        let args = Array(esptool.dropFirst()) + ["--chip", chip, "-p", port, "-b", String(baud), "write_flash", offset, file]
        let r = try await Shell.stream(exe, args, timeout: 600, onLine: onLine)
        let tail = (r.stdout + "\n" + r.stderr).split(whereSeparator: \.isNewline).suffix(12).joined(separator: "\n")
        if !r.ok {
            if tail.contains("Failed to connect") || tail.contains("Wrong boot mode") {
                throw DebugError("连不上板子：按住 BOOT 键再试，或者换根能传数据的线\n\(tail)", "FLASH")
            }
            throw DebugError("烧录失败：\n\(tail)", "FLASH")
        }
        return tail
    }
}

/// 蓝牙扫描（CoreBluetooth；第一次会弹蓝牙权限）
public final class BLEScanner: NSObject, CBCentralManagerDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "opero.ble")
    private var central: CBCentralManager?
    private var state: CBManagerState = .unknown
    private var found: [UUID: (name: String, rssi: Int)] = [:]

    public override init() { super.init() }

    public func scan(sec: Int) async throws -> [JSONObject] {
        queue.sync { central = CBCentralManager(delegate: self, queue: queue) }
        defer { queue.sync { central?.stopScan(); central = nil } }
        // 等蓝牙就绪（最多 8 秒：第一次要等主人点权限）
        for _ in 0..<80 {
            let st = queue.sync { state }
            switch st {
            case .poweredOn: break
            case .unauthorized: throw DebugError("没有蓝牙权限：系统设置 → 隐私与安全性 → 蓝牙，打开「Opero 调试机」", "NOT_ALLOWED")
            case .poweredOff: throw DebugError("这台 Mac 的蓝牙关着", "BLUETOOTH_OFF")
            case .unsupported: throw DebugError("这台 Mac 不支持蓝牙", "NOT_SUPPORTED")
            default:
                try await Task.sleep(nanoseconds: 100_000_000)
                continue
            }
            break
        }
        guard queue.sync(execute: { state }) == .poweredOn else { throw DebugError("蓝牙没准备好（权限弹窗还没点？）", "BLUETOOTH") }
        queue.sync { found = [:]; central?.scanForPeripherals(withServices: nil, options: [CBCentralManagerScanOptionAllowDuplicatesKey: false]) }
        try await Task.sleep(nanoseconds: UInt64(min(max(sec, 2), 30)) * 1_000_000_000)
        let list = queue.sync { found }
        return list.sorted { $0.value.rssi > $1.value.rssi }.map { ["name": $0.value.name, "id": $0.key.uuidString, "rssi": $0.value.rssi] }
    }

    public func centralManagerDidUpdateState(_ c: CBCentralManager) { state = c.state }

    public func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
        let name = p.name ?? (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? ""
        found[p.identifier] = (name, RSSI.intValue)
    }
}
