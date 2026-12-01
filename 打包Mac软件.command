#!/bin/bash
# 把中控做成 Mac 软件（中控.app）。第一次要下载 Electron，大概 100 多 MB，几分钟。
# 做好以后可以放进「应用程序」，从程序坞或启动台打开。可以重复运行，会用新的覆盖旧的。
cd "$(dirname "$0")" || exit 1
ZK="$(pwd)"
[ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
export PATH="$HOME/.local/bin:$PATH"

pause() {
  printf '\n按回车关闭这个窗口。'
  read -r _
  exit "${1:-0}"
}
if ! command -v npm >/dev/null 2>&1; then
  echo "没找到 npm（Node.js 自带的）。先运行「安装.command」。"
  pause 1
fi

cd "$ZK/mac" || pause 1
printf '{ "home": "%s" }\n' "$ZK" > zk-home.json

echo "1/2 下载 Electron 和液态玻璃组件…"
if ! npm install --no-audit --no-fund; then
  echo "❌ 下载失败，看上面的报错（多半是网络问题，可以再运行一次）。"
  pause 1
fi
if [ -d node_modules/electron-liquid-glass ]; then
  echo "   ✅ 液态玻璃组件装好了（macOS 26 上用系统原生的玻璃）"
else
  echo "   ⚠️  液态玻璃组件没装上，软件会改用系统的毛玻璃效果，其他功能不受影响"
fi

echo "2/2 打包中控.app…"
rm -rf dist
if ! npx --no-install electron-builder --mac --dir; then
  echo "❌ 打包失败，看上面的报错。"
  pause 1
fi
APP="$(find dist -maxdepth 2 -name '中控.app' -type d | head -1)"
if [ -z "$APP" ]; then
  echo "❌ 没找到打包出来的中控.app"
  pause 1
fi
APP="$ZK/mac/$APP"
echo
echo "✅ 做好了：$APP"
echo

printf '要把它放进「应用程序」文件夹吗？（已经有旧的会换成新的）[Y/n] '
read -r a
case "$a" in
  n | N | no | NO)
    open -R "$APP"
    echo "没放。已经在访达里帮你选中了，想用的时候拖进「应用程序」就行。"
    ;;
  *)
    if [ -d "/Applications/中控.app" ]; then
      osascript -e 'tell application "中控" to quit' >/dev/null 2>&1
      sleep 1
      rm -rf "/Applications/中控.app"
    fi
    if ditto "$APP" "/Applications/中控.app"; then
      echo "✅ 已放进「应用程序」。现在打开它。"
      open "/Applications/中控.app"
    else
      echo "❌ 没能放进「应用程序」，可能要权限。在访达里手动拖过去就行。"
      open -R "$APP"
    fi
    ;;
esac
pause 0
