import XCTest
@testable import DebugKit

final class ParseTests: XCTestCase {
    func testDevices() {
        let out = """
        List of devices attached
        2A1B3C          device usb:1-1 product:panther model:Pixel_7 device:panther transport_id:1
        emulator-5554   device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:2
        192.168.1.5:5555 device product:x model:Redmi_K70 device:y transport_id:3
        R5CT10          unauthorized usb:1-2 transport_id:4

        """
        let l = ADB.parseDevices(out)
        XCTAssertEqual(l.count, 4)
        XCTAssertEqual(l[0], ADB.Listed(serial: "2A1B3C", state: "online", model: "Pixel 7", wifi: false, emulator: false))
        XCTAssertTrue(l[1].emulator)
        XCTAssertTrue(l[2].wifi)
        XCTAssertEqual(l[3].state, "unauthorized")
    }

    func testWmSize() {
        XCTAssertEqual(ADB.parseWmSize("Physical size: 1080x2400").map { [$0.0, $0.1] }, [1080, 2400])
        XCTAssertEqual(ADB.parseWmSize("Physical size: 1440x3120\nOverride size: 1080x2340").map { [$0.0, $0.1] }, [1080, 2340])
    }

    func testPhonePaths() {
        XCTAssertTrue(ADB.allowedPhonePath("/sdcard/Download/a.txt"))
        XCTAssertTrue(ADB.allowedPhonePath("/sdcard/Android/data/com.x/files/save.json"))
        XCTAssertTrue(ADB.allowedPhonePath("/storage/emulated/0/Download/x"))
        XCTAssertFalse(ADB.allowedPhonePath("/sdcard/Android/data/"))
        XCTAssertFalse(ADB.allowedPhonePath("/sdcard/DCIM/a.jpg"))
        XCTAssertFalse(ADB.allowedPhonePath("/sdcard/Download/../DCIM/a.jpg"))
        XCTAssertFalse(ADB.allowedPhonePath("/data/local/tmp/x"))
    }

    func testInputText() {
        XCTAssertEqual(ADB.inputTextArg("hello world"), "'hello%sworld'")
        XCTAssertEqual(ADB.inputTextArg("it's"), "'it'\\''s'")
    }

    func testUITree() {
        let xml = """
        <?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0"><node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" bounds="[0,0][1080,2400]"><node index="0" text="开始" resource-id="com.x:id/start" class="android.widget.Button" content-desc="" clickable="true" bounds="[100,200][300,260]" /></node></hierarchy>
        """
        let t = UITree.parse(Data(xml.utf8))
        XCTAssertEqual(t.count, 1)
        XCTAssertEqual(t[0]["text"] as? String, "开始")
        XCTAssertEqual(t[0]["box"] as? [Int], [100, 200, 300, 260])
    }

    func testLogFilter() {
        let log = """
        12-31 10:34:10.100  1000  1000 I ActivityManager: Start proc 4321:com.demo.game/u0a1 for activity
        12-31 10:34:11.000  4321  4321 D Unity   : Loading level 2
        12-31 10:34:11.500  5555  5555 I Other   : not mine
        12-31 10:34:18.000  4321  4321 E AndroidRuntime: FATAL EXCEPTION: main
        12-31 10:34:18.001  4321  4321 E AndroidRuntime: java.lang.NullPointerException
        12-31 10:34:18.002  4321  4321 E AndroidRuntime: 	at LevelLoader.loadAssets(LevelLoader.java:88)
        """
        let r = LogFilter.filter(log, package: "com.demo.game", pids: [], level: nil, grep: nil, max: 400)
        XCTAssertFalse(r.text.contains("not mine"))
        XCTAssertTrue(r.text.contains("Loading level 2"))
        XCTAssertTrue(r.crash?.contains("LevelLoader.java:88") == true)
        let e = LogFilter.filter(log, package: "com.demo.game", pids: [], level: "E", grep: nil, max: 400)
        XCTAssertFalse(e.text.contains("Loading level 2"))
    }

    func testPerf() {
        XCTAssertEqual(Perf.meminfoKB("  TOTAL PSS:   421888            TOTAL RSS:   500000"), 421888)
        XCTAssertEqual(Perf.meminfoKB("        TOTAL   123456    100"), 123456)
        var lat = "16666666\n"
        for i in 0..<70 { lat += "1 \(1_000_000_000 + Int64(i) * 16_666_666) 1\n" }
        XCTAssertEqual(Perf.fpsFromLatency(lat), 60)
        XCTAssertEqual(Perf.totalFrames("Graphics info\nTotal frames rendered: 58\nJanky frames: 2"), 58)
    }

    func testGlob() {
        let re = Builder.globRegex("**/*.apk")
        XCTAssertNotNil("app/build/outputs/apk/debug/app-debug.apk".range(of: re, options: .regularExpression))
        XCTAssertNotNil("game.apk".range(of: re, options: .regularExpression))
        XCTAssertNil("game.apk.idsig".range(of: re, options: .regularExpression))
        let re2 = Builder.globRegex("build/*.apk")
        XCTAssertNil("build/sub/x.apk".range(of: re2, options: .regularExpression))
    }

    func testProjectKey() {
        XCTAssertEqual(Builder.projectKey(project: "w1", repo: "x"), "w1")
        XCTAssertTrue(Builder.projectKey(project: nil, repo: "https://example.com/acme/game.git").hasPrefix("game-"))
    }

    func testQueueParse() {
        let q = QueueEntry.parse([["device": "adb:1", "users": [["emp": "e1", "name": "安澜", "task": "测闪退", "since": 1767148000000]], "waiting": [["emp": "e2", "name": "承泽"]]]])
        XCTAssertEqual(q.first?.users.first?.emp.name, "安澜")
        XCTAssertEqual(q.first?.waiting.count, 1)
    }

    func testGitSafety() {
        XCTAssertEqual(Builder.repoHost("https://Example.com/acme/game.git"), "example.com")
        XCTAssertEqual(Builder.repoHost("ssh://git@example.com:2222/acme/game.git"), "example.com")
        XCTAssertEqual(Builder.repoHost("git@example.com:acme/game.git"), "example.com")
        XCTAssertNil(Builder.repoHost("file:///etc"))
        XCTAssertNil(Builder.repoHost("ext::sh -c touch% /tmp/x"))
        XCTAssertNil(Builder.repoHost("--upload-pack=touch /tmp/x"))
        XCTAssertTrue(Builder.validRef("a1b2c3d"))
        XCTAssertTrue(Builder.validRef("feature/login-2"))
        XCTAssertFalse(Builder.validRef("--upload-pack=x"))
        XCTAssertFalse(Builder.validRef("main..evil"))
        XCTAssertFalse(Builder.validRef("a b"))
    }

    func testIdsAndPackages() {
        XCTAssertTrue(OperoAPI.validId("f_abc-123"))
        XCTAssertFalse(OperoAPI.validId("../x"))
        XCTAssertFalse(OperoAPI.validId(""))
        XCTAssertTrue(Executor.validPackage("com.demo.game"))
        XCTAssertFalse(Executor.validPackage("-k com.x"))
        XCTAssertFalse(Executor.validPackage("com.x;rm"))
        XCTAssertEqual(OperoAPI.seg("a b/c"), "a%20b%2Fc")
    }

    func testUniqueName() {
        var used = Set<String>()
        XCTAssertEqual(Builder.uniqueName("app-debug.apk", &used), "app-debug.apk")
        XCTAssertEqual(Builder.uniqueName("app-debug.apk", &used), "app-debug-2.apk")
    }

    func testJSONSanitize() {
        let d = JSON.data(["fps": Double.nan, "ok": 1] as JSONObject)
        XCTAssertEqual(JSON.object(d)?["fps"] is NSNull, true)
    }

    func testSerialParse() {
        let out = "rst:0x1 (POWERON_RESET)\r\nboot ok\r\nGuru Meditation Error: Core  1 panic'ed (LoadProhibited)\r\nBacktrace: 0x400d1234:0x3ffb1f20\r\n"
        let r = Serial.parse(out, grep: nil)
        XCTAssertTrue(r.text.contains("boot ok"))
        XCTAssertTrue(r.crash?.contains("Backtrace") == true)
        XCTAssertNil(Serial.parse("hello\nworld", grep: nil).crash)
        XCTAssertEqual(Serial.parse("a1\nb2\na3", grep: "a").text, "a1\na3")
    }

    func testDevicectl() {
        let o: JSONObject = ["result": ["devices": [
            ["hardwareProperties": ["platform": "iOS", "udid": "00008110-AAA"], "deviceProperties": ["name": "我的 iPhone", "osVersionNumber": "17.5"],
             "connectionProperties": ["transportType": "wired", "tunnelState": "connected", "pairingState": "paired"]],
            ["hardwareProperties": ["platform": "watchOS", "udid": "W1"], "deviceProperties": ["name": "Watch"], "connectionProperties": [:]],
        ]]]
        let d = IOS.parseDevicectl(o)
        XCTAssertEqual(d.count, 1)
        XCTAssertEqual(d.first?.id, "ios:00008110-AAA")
        XCTAssertEqual(d.first?.state, "online")
        XCTAssertEqual(d.first?.os, "17.5")
    }

    func testBundleAndArgs() {
        XCTAssertTrue(Executor.validBundle("com.demo.game-dev"))
        XCTAssertFalse(Executor.validBundle("-x"))
        XCTAssertTrue(Builder.safeArg("My App (Dev)"))
        XCTAssertFalse(Builder.safeArg("-derivedDataPath"))
        XCTAssertFalse(Builder.safeArg("a;rm"))
    }
}
