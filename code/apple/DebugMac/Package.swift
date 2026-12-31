// swift-tools-version:5.10
// Opero 调试机（Mac 桌面端）。没有 Xcode 工程：Xcode 直接打开这个文件就能跑；
// 出 .app 用 scripts/make-app.sh（见 code/apple/DebugMac/README.md）。
import PackageDescription

let package = Package(
    name: "OperoDebug",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "OperoDebug", targets: ["OperoDebug"]),
    ],
    targets: [
        // 不带界面的部分：协议、接口、adb、浏览器、编译、执行任务
        .target(name: "DebugKit", path: "Sources/DebugKit"),
        // SwiftUI 界面：主窗口、菜单栏
        .executableTarget(name: "OperoDebug", dependencies: ["DebugKit"], path: "Sources/OperoDebug"),
        .testTarget(name: "DebugKitTests", dependencies: ["DebugKit"], path: "Tests/DebugKitTests"),
    ]
)
