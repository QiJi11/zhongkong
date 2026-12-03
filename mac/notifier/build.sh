#!/bin/bash
# 构建「中控通知」小程序：编译、用 mac/icon.png 生成 AppIcon.icns、本地签名、登记到系统；
# 做图工具 make-icon 留在 .app 旁边，发通知时用它裁职位头像小图。
# 用法：build.sh <输出的 .app 路径> [图标 png 路径，默认 mac/icon.png]
# 平时不用手动跑：lib/notify.mjs 发现没构建或源码/图标变了，会自己在后台跑（node lib/notify.mjs build 也行）。
set -euo pipefail
[ $# -ge 1 ] && [ $# -le 3 ] || { echo "用法：build.sh <输出的 .app 路径> [图标 png 路径，默认 mac/icon.png]" >&2; exit 1; }
SRC="$(cd "$(dirname "$0")" && pwd)"
ZK_ROOT="$(cd "$SRC/../.." && pwd)"
APP="$1"
DEFAULT_ICON="$ZK_ROOT/mac/icon.png"
ICON_SRC="${2:-$DEFAULT_ICON}"
if [ ! -f "$ICON_SRC" ]; then
  ICON_SRC="$DEFAULT_ICON"
fi
[ -f "$ICON_SRC" ] || { echo "找不到应用图标：$ICON_SRC（应为 mac/icon.png）" >&2; exit 1; }
OUT="$(dirname "$APP")"
mkdir -p "$OUT"
WORK="$(mktemp -d "$OUT/.build-XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
NEW="$WORK/$(basename "$APP")"

echo "编译小程序"
mkdir -p "$NEW/Contents/MacOS" "$NEW/Contents/Resources"
cp "$SRC/Info.plist" "$NEW/Contents/Info.plist"
swiftc -swift-version 5 -O "$SRC/main.swift" -o "$NEW/Contents/MacOS/zhongkong-notify"

echo "做图标（来源：$ICON_SRC）"
swiftc -swift-version 5 -O "$SRC/icon.swift" -o "$WORK/make-icon"
"$WORK/make-icon" app "$ICON_SRC" "$WORK/icon.png"
mkdir "$WORK/AppIcon.iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$WORK/icon.png" --out "$WORK/AppIcon.iconset/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z "$double" "$double" "$WORK/icon.png" --out "$WORK/AppIcon.iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$WORK/AppIcon.iconset" -o "$NEW/Contents/Resources/AppIcon.icns"

echo "本地签名"
codesign --force --deep -s - "$NEW"

rm -rf "$APP"
mv "$NEW" "$APP"
cp "$WORK/icon.png" "$OUT/icon.png"
cp "$WORK/make-icon" "$OUT/make-icon"
# 头像小图按新的做图工具重做
rm -rf "$OUT/faces"
# 让系统认得它的名字和图标（通知左上角显示的就是这两样）
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP"
echo "构建好了：$APP"
