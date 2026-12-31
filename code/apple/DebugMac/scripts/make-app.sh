#!/bin/bash
# 编出「Opero 调试机.app」：swift build + 包成 .app + 签名。在 Mac 上跑（要 Xcode 或 Command Line Tools，macOS 14+）。
#   ./scripts/make-app.sh                 自己用：临时签名（ad-hoc）
#   SIGN_ID="Developer ID Application: …" ./scripts/make-app.sh   发给别人用：Developer ID 签名（再自己公证，见 README）
#   UNIVERSAL=1 ./scripts/make-app.sh     同时出 Apple 芯片 + Intel（要装 Xcode）
set -euo pipefail
cd "$(dirname "$0")/.."

VERSION=$(sed -n 's/.*fallbackVersion = "\([^"]*\)".*/\1/p' Sources/DebugKit/AppInfo.swift)
BUNDLE_ID=${BUNDLE_ID:-com.opero.debug}
APP="out/Opero 调试机.app"

ARCH_ARGS=()
if [ "${UNIVERSAL:-}" = "1" ]; then ARCH_ARGS=(--arch arm64 --arch x86_64); fi
swift build -c release ${ARCH_ARGS[@]+"${ARCH_ARGS[@]}"}
BIN=$(swift build -c release ${ARCH_ARGS[@]+"${ARCH_ARGS[@]}"} --show-bin-path)/OperoDebug

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN" "$APP/Contents/MacOS/OperoDebug"
# 图标：Resources/AppIcon-1024.png → AppIcon.icns
ICONSET=$(mktemp -d)/AppIcon.iconset
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s Resources/AppIcon-1024.png --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) Resources/AppIcon-1024.png --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/AppIcon.icns"
rm -rf "$(dirname "$ICONSET")"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Opero 调试机</string>
  <key>CFBundleDisplayName</key><string>Opero 调试机</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>OperoDebug</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${BUILD_NUMBER:-$(date +%Y%m%d%H%M)}</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <!-- 员工扫蓝牙设备（ble.scan）时第一次会问 -->
  <key>NSBluetoothAlwaysUsageDescription</key><string>员工调试蓝牙设备时扫描附近的蓝牙设备</string>
  <!-- macOS 15 连局域网（局域网里的 Opero、Wi-Fi 调试的手机）会问本地网络权限 -->
  <key>NSLocalNetworkUsageDescription</key><string>连局域网里的 Opero 和用 Wi-Fi 调试的手机</string>
  <!-- 自己部署的 Opero 可能是局域网里的 http 地址；Chrome 调试端口是 http://127.0.0.1 -->
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>
</dict>
</plist>
PLIST

if [ -n "${SIGN_ID:-}" ]; then
  codesign --force --options runtime --timestamp -s "$SIGN_ID" "$APP"
else
  codesign --force -s - "$APP"
fi
echo "编好了：$APP（版本 $VERSION）"
echo "打开：open \"$APP\"；放进「应用程序」：cp -R \"$APP\" /Applications/"
