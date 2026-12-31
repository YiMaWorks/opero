import AppKit
import DebugKit
import SwiftUI

@main
struct OperoDebugApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @State private var model = DebugModel.shared

    var body: some Scene {
        Window("Opero 调试机", id: "main") {
            RootView()
                .environment(model)
                .frame(minWidth: 1000, minHeight: 640)
        }
        .defaultSize(width: 1320, height: 840)
        .windowToolbarStyle(.unifiedCompact)

        MenuBarExtra {
            MenuBarView().environment(model)
        } label: {
            MenuBarIcon().environment(model)
        }
        .menuBarExtraStyle(.window)
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        // 直接 swift run / Xcode 跑可执行文件时也要有 Dock 图标、能到前台
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }

    /// 关主窗口不退出（菜单栏里还在；员工照样能用）
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// 退出 = 两个开关都关：先告诉 Opero，最多等 3 秒
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        Task { @MainActor in
            await withTaskGroup(of: Void.self) { g in
                g.addTask { await DebugModel.shared.goodbye() }
                g.addTask { try? await Task.sleep(nanoseconds: 3_000_000_000) }
                await g.next()
                g.cancelAll()
            }
            NSApp.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }
}

/// 菜单栏图标：灰 = 没连上；平时 = 已连上；变色跳动 = 有员工在控制
struct MenuBarIcon: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        if m.controlling && m.connected {
            Image(systemName: "iphone.radiowaves.left.and.right")
                .symbolEffect(.pulse, options: .repeating)
        } else if m.connected {
            Image(systemName: "iphone")
        } else {
            Image(systemName: "iphone.slash")
        }
    }
}

struct RootView: View {
    @Environment(DebugModel.self) var m

    var body: some View {
        if !m.loggedIn || !m.onboarded {
            OnboardingView()
        } else {
            MainView()
        }
    }
}
