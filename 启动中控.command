#!/bin/bash
# 启动中控网页。这个窗口开着，中控就开着；关掉它不会影响正在跑的 Claude 和派出去的活。
cd "$(dirname "$0")/app" || exit 1
[ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
export PATH="$HOME/.local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  echo "没找到 Node.js，先运行 _zhongkong 里的「安装.command」。"
  read -r _
  exit 1
fi
PORT="$(node --input-type=module -e 'const C = await import(process.argv[1]); console.log(C.loadConfig().port || 7788)' "$(pwd)/../lib/core.mjs" 2>/dev/null)"
PORT="${PORT:-7788}"
URL="http://127.0.0.1:$PORT"
VERSION="$(sed -n "s/^export const ZK_VERSION = '\([^']*\)'.*/\1/p" server.mjs)"

HEALTH="$(curl -fs "$URL/healthz" 2>/dev/null)"
if [ -n "$HEALTH" ]; then
  if printf '%s' "$HEALTH" | grep -q "\"version\":\"$VERSION\""; then
    echo "中控已经在跑了，直接打开网页。"
    open "$URL"
    exit 0
  fi
  # 还在跑的是更新前的旧后台：停掉它（Claude 会话和派出去的活不受影响），换成新的
  echo "发现更新前的旧版中控还在跑，先把它停掉，换成新版……"
  PIDS="$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null)"
  [ -n "$PIDS" ] && kill $PIDS 2>/dev/null
  for _ in $(seq 1 20); do
    curl -fs "$URL/healthz" >/dev/null 2>&1 || break
    sleep 0.3
  done
  if curl -fs "$URL/healthz" >/dev/null 2>&1; then
    echo "旧版停不掉。找到写着「中控已启动」的那个终端窗口，关掉它，再双击一次这个文件。"
    read -r _
    exit 1
  fi
fi

echo "正在启动中控（新版 $VERSION）……浏览器马上会打开。"
(sleep 1.5 && open "$URL") &
exec node server.mjs
