# Opero 调试机（Mac 桌面端）

主人的 Mac 装上它、接进 Opero，员工（在 Linux 服务器上干活）就能通过 MCP 工具远程用这台 Mac 上的安卓手机、模拟器、Chrome，以及让这台编 Unity / Cocos / gradle 的包。需求、规则和协议见 `docs/调试机.md`，后台见 `code/server/src/debug.ts`。

SwiftUI，macOS 14+。没有 Xcode 工程，就是一个 Swift Package：

```
DebugMac/
  Package.swift
  Sources/DebugKit/      不带界面：协议和接口（API）、adb（ADB）、Chrome DevTools（Chrome）、编译（Builder）、执行任务（Executor）、找工具（Discover）
  Sources/OperoDebug/    界面：主窗口（总览 / 实时画面 / 编译 / 操作记录 / 设置）、菜单栏、第一次打开
  Tests/DebugKitTests/   解析的单元测试（adb 输出、logcat 过滤、帧率、glob…）
  scripts/make-app.sh    编出 .app
```

## 跑起来

要：**Xcode 16+**（Xcode 16 要 macOS 14.5+；App 本身能在 macOS 14 上跑）。Xcode 15 不行：它的 SDK 里 SwiftUI 的 View 不是 @MainActor，调界面状态会报错。只装 Command Line Tools 也能编（要 16 版），但 `swift test` 可能没有 XCTest。

**正式用要用打出来的 .app**。直接 Xcode 运行 / `swift run` 没有 Info.plist：http 的 Opero 地址会被系统拦（ATS）、开机自启用不了、偏好设置存的位置也和 .app 不一样（要重新登录一次）。Xcode 运行只用来改代码时调试。

- **用 Xcode 调试**：打开 `code/apple/DebugMac/Package.swift`，选 `OperoDebug` 点运行。
- **出 .app**（放进「应用程序」、开机自启要这个）：
  ```bash
  cd code/apple/DebugMac
  ./scripts/make-app.sh                       # 出 out/Opero 调试机.app（临时签名，自己这台用）
  cp -R "out/Opero 调试机.app" /Applications/
  ```
  发给别人用要 Developer ID 签名 + 公证：`SIGN_ID="Developer ID Application: 你的团队" ./scripts/make-app.sh`，再 `ditto -c -k --keepParent "out/Opero 调试机.app" out/OperoDebug.zip && xcrun notarytool submit out/OperoDebug.zip --keychain-profile <你的配置> --wait && xcrun stapler staple "out/Opero 调试机.app"`。
- **测试**：`swift test`。
- 版本号只改 `Sources/DebugKit/AppInfo.swift` 的 `fallbackVersion`，改了记进 `docs/变更记录.md`（写「debug-mac x.y.z」）。

**钥匙串**：第一次登录会弹「Opero 调试机想使用钥匙串」，点「始终允许」。临时签名的 .app 每次重新编译后签名会变，可能还会再问一次；点了拒绝，登录令牌存不上，下次打开要重新登录（这台 Mac 的设备编号存在偏好设置里，不会因此在 Opero 上多出一台）。

第一次打开：填 Opero 地址 + 账号密码（开了两步验证再输码；或者网页「我 → 账号安全 → 接手机」点出的配对码）→ 自动找 Android SDK / Unity / Cocos / Java / Chrome（找不到的能选位置）→ 插手机的引导 → 完成。

## 这台 Mac 上要有

| 用来 | 要装 | 自动去哪找 |
|---|---|---|
| 安卓真机、模拟器 | Android Studio（带 SDK 和模拟器） | `ANDROID_HOME`、`~/Library/Android/sdk` |
| Unity 游戏 | Unity Hub 装的 Unity（带 Android Build Support） | `/Applications/Unity/Hub/Editor/<版本>/`、Hub 改过的安装位置 |
| Cocos 游戏 | Cocos Dashboard 装的 Cocos Creator | `/Applications/Cocos/Creator/<版本>/`、`/Applications/CocosCreator*.app` |
| gradle 编安卓 | Java（Android Studio 自带的就行） | `JAVA_HOME`、Android Studio 的 `jbr` |
| 员工用浏览器 | Google Chrome | `/Applications/Google Chrome.app` |
| 实时画面更流畅（可选） | `brew install scrcpy` | `PATH` |
| 手机上打中文（可选） | 手机上装 [ADB Keyboard](https://github.com/senzhk/ADBKeyBoard) | — |
| iPhone、iOS 模拟器、Xcode 编译、TestFlight | Xcode 16+（「设置 → 账户」登录开发者账号；装好 iOS 模拟器） | `/Applications/Xcode.app` |
| iPhone / 模拟器的点击输入、真机截屏 | `brew install facebook/fb/idb-companion` + `pip3 install fb-idb` | `PATH`、`~/Library/Python/3.x/bin/idb` |
| 微信小程序预览 / 测试 | 微信开发者工具（登录，「设置 → 安全设置」打开服务端口） | `/Applications/wechatwebdevtools.app` |
| 微信小程序上传、测试 | Node.js（`npx miniprogram-ci`、`npm test`） | 登录 shell 的 `PATH`（nvm / Homebrew 都行） |
| 烧 ESP32 | `pip3 install esptool` | `esptool.py` / `esptool` / `python3 -m esptool` |
| 扫蓝牙 | — （第一次会弹蓝牙权限，点允许） | — |

**中文输入用 ADB Keyboard**：英文数字直接 `input text`；要输入中文等时，手机上装了 ADB Keyboard 就临时切到它、用广播输入、再切回原来的输入法；没装就告诉员工「手机上要先装 ADB Keyboard」。（剪贴板方案在安卓 10 以后 shell 写不了剪贴板，不用。）

截屏、点击都走 adb，**不需要** macOS 的「屏幕录制」「辅助功能」权限。iPhone / 模拟器走 simctl、devicectl、idb，也不需要。

## 第二、三期（docs/调试机.md 5.9）

- **iOS 模拟器**（`sim:<UDID>`）：开着的全报，关着的只报最新 iOS 版本的前 6 个 iPhone；员工要用时自动开（`simctl boot` + 打开 Simulator）。装 `.app.zip`（编给模拟器的），装不了 ipa。截屏、录屏、日志（`log show` 按应用过滤，崩溃从 `~/Library/Logs/DiagnosticReports` 找）用 simctl；点击、滑动、输入、按键用 idb（像素按屏幕倍数换成点）。
- **iPhone 真机**（`ios:<UDID>`）：devicectl 装 ipa、启动、卸载；截屏、点击、输入、停止、录屏要 idb；日志、ui、perf 第一版回 `NOT_SUPPORTED`。iPhone 没有返回键，`key` 只认 home / enter / lock。
- **Xcode 编译**（`kind: xcode`）：没给 `xcproject` 就在根目录和下一层找 `.xcworkspace`，再找 `.xcodeproj`。真机：`archive` + `-exportArchive`（`exportMethod` 写进 ExportOptions.plist，自动签名，`-allowProvisioningUpdates`），交 ipa；`simulator: true`：`-sdk iphonesimulator`、不签名，把 `.app` 压成 `.app.zip` 交回。DerivedData 留在 `~/Library/Application Support/Opero/buildout/<项目>/` 下次增量编。
- **TestFlight**：问 Opero 要 App Store Connect 的 API 密钥，p8 写进只有自己能读的临时目录（`API_PRIVATE_KEYS_DIR`），`xcrun altool --upload-app`，用完删。
- **微信小程序**：代码照编译那样拉。预览用开发者工具命令行出二维码（PNG）；上传用 `npx miniprogram-ci` + 上传密钥（临时文件，用完删；参数用位置参数传给 shell，不拼命令）；测试在小程序目录跑 `cmd`（默认 `npm test`，没装依赖先 `npm install`），环境变量 `WECHAT_DEVTOOLS_CLI` 是开发者工具命令行的路径。
- **串口 / ESP32**：`/dev/cu.*`（去掉蓝牙、调试控制台）报成 `serial` 设备，名字按驱动猜（CP210x、CH340、ESP32-S3 自带 USB）；只许操作列得出来的端口。`esp.flash` 用 esptool；`serial.read` 自己用 termios 读（`reset` 先拉 RTS 复位），`Guru Meditation` / `abort()` / `Backtrace` 那一段放 `data.crash`。
- **蓝牙**：CoreBluetooth 扫 2–30 秒。要用打出来的 .app（Info.plist 里有蓝牙权限说明；直接 `swift run` 没有，系统会直接把进程关掉）。
- **主人看画面**：`screenshot` 带 `owner: true`、没有员工：不看开关、不进员工时间线，操作记录里记成「你（远程看画面）」。
- 开关：小程序、TestFlight 归「允许员工编译」；烧固件、读串口、蓝牙归「允许员工控制」。

## 怎么工作

- 登录拿到的设备令牌存钥匙串（`com.opero.debug`），退出登录时注销这台设备并删掉。
- 心跳 `POST /api/debug/hello`：每 15 秒，开关 / 设备变了马上发；回的 `queue` 画总览，`cfg`（排队的数字）在设置里显示，改了用主人会话（`POST /api/app/session` 换的令牌）`PUT /api/debug/config`。
- 取任务 `GET /api/debug/poll`（长轮询）；`cancel` 里的任务马上停（整棵进程树杀掉）。
- 同一台设备的任务一个接一个做，不同设备同时做；编译同时只一个。
- **两个开关默认关、只在这台 Mac 上能开、退出 App 就都关**（退出前发一次 allow 全 false 的心跳）。开关关着收到任务回 `NOT_ALLOWED`；「我要用」时回 `OWNER_BUSY`。
- 只执行协议里列的 op，不提供任意命令；编译只跑 Opero 给的命令（编译组件里配的），在 `~/Library/Application Support/Opero/builds/<项目>/` 里跑；仓库账号每次编译问 Opero 要（`git-cred`），只放在这次 git 进程的环境变量里。
- push / pull 只许 `/sdcard/Download/` 和 `/sdcard/Android/data/<包名>/`。
- Chrome 每个员工一个独立用户目录（`~/Library/Application Support/Opero/chrome/<员工>/`），看不到主人自己的 Chrome。
- **「允许员工编译」= 让员工在这台 Mac 上跑代码**：编译会跑项目里的编译脚本。代码放在单独目录、仓库账号只给仓库那台主机（askpass 核对主机，子模块指到别的主机拿不到），git 只许 https / ssh，`commit` 不许 `-` 开头；但编译脚本本身能读到这个 macOS 账号能读的文件。只在需要编的时候打开。
- `browser.eval` 尽量只读：执行时和之后 1 秒，这个窗口的网络请求（跳转、fetch / XHR、表单）全拦掉、`window.open` 不起作用，前后页面的源不能变。挡不住：脚本设的定时器 1 秒后再发请求、改页面 DOM / localStorage。`browser.open` 只许 http / https（不许 `file://`）。
- 本地记录：`~/Library/Application Support/Opero/`：`oplog.jsonl`（操作记录）、`builds.jsonl` + `buildlogs/`（编译）、`files/`（从 Opero 下的包，和自己编出来交上去的包的副本：`files.json` 记 fileId → 本地路径，员工 `install built=true` 装刚编的包时直接用本地这份；最多 20 个，超过 7 天的删掉）、`logs/`（模拟器日志）。

## 还没做 / 已知

- 实时画面只在本机看（adb 截屏约 0.7 秒一张；装了 scrcpy 可以点按钮开 scrcpy 窗口），不传 Opero。
- 界面文字只有简体中文，还没做多语言（等第一次在 Mac 上编通、界面文字定下来再做）。做法定了：不用 SwiftPM 资源包（`.app` 里放资源包会签不了名），在 `Resources/<语言>.lproj/Localizable.strings` 放译文，`make-app.sh` 拷进 `.app`；跟网页一样的句子用 `code/web/src/i18n` 的译文。
- 图标：`Resources/AppIcon-1024.png`（品牌图标 + 右下角手机徽章），`make-app.sh` 用 sips / iconutil 生成 `AppIcon.icns`。
- Safari 还没做（第二期剩下的）。
