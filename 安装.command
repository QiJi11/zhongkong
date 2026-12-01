#!/bin/bash
# 中控安装：检查并安装需要的工具。可以重复运行，已经装好的会跳过。
cd "$(dirname "$0")" || exit 1
ZK="$(pwd)"
mkdir -p state
REPORT="$ZK/state/setup-report.txt"
: > "$REPORT"

log() { printf '%s\n' "$*"; printf '%s\n' "$*" >> "$REPORT"; }
title() { printf '\n\033[1m%s\033[0m\n' "$*"; printf '\n## %s\n' "$*" >> "$REPORT"; }
ok() { log "  ✅ $*"; }
warn() { log "  ⚠️  $*"; }
bad() { log "  ❌ $*"; }
ask() {
  printf '  %s [Y/n] ' "$1"
  read -r a
  case "$a" in n | N | no | NO) return 1 ;; *) return 0 ;; esac
}
finish() {
  printf '\n报告已保存到：%s\n' "$REPORT"
  printf '按回车关闭这个窗口。'
  read -r _
  exit "${1:-0}"
}

log "中控安装报告 $(date '+%Y-%m-%d %H:%M:%S')"
log "系统：macOS $(sw_vers -productVersion 2>/dev/null) $(uname -m)"
export PATH="$HOME/.local/bin:$PATH"

# ---------- 1. Homebrew ----------
title "1. Homebrew（Mac 上装软件的工具）"
[ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
if command -v brew >/dev/null 2>&1; then
  ok "$(brew --version | head -1)"
else
  bad "没有 Homebrew"
  log "     先在「终端」里粘贴运行下面这行（会让你输入开机密码），装完再运行本脚本："
  log '     /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
  finish 1
fi

# ---------- 2. 基础工具 ----------
title "2. 基础工具：Node.js、tmux、Python 3、git"
NEED=""
if command -v node >/dev/null 2>&1; then ok "Node.js $(node --version)"; else NEED="$NEED node"; fi
if command -v tmux >/dev/null 2>&1; then ok "$(tmux -V)"; else NEED="$NEED tmux"; fi
if [ -n "$NEED" ]; then
  warn "缺少：$NEED"
  if ask "用 Homebrew 装上：$NEED？"; then
    brew install $NEED || { bad "安装失败，看上面的报错"; finish 1; }
    for p in $NEED; do command -v "$p" >/dev/null 2>&1 && ok "$p 装好了"; done
  else
    bad "没装 $NEED，中控跑不起来"
    finish 1
  fi
fi
if xcode-select -p >/dev/null 2>&1 && python3 -c 'import pty' >/dev/null 2>&1; then
  ok "$(python3 --version)（$(command -v python3)）"
else
  bad "没有可用的 Python 3。运行 xcode-select --install 装上苹果的命令行工具后再运行本脚本。"
  finish 1
fi
if command -v git >/dev/null 2>&1; then ok "$(git --version)"; else bad "没有 git"; finish 1; fi
if [ -z "$(git config --global user.email)" ]; then
  warn "git 还没设置提交用的名字和邮箱。Claude 提交代码时会用「中控」这个名字代替。"
  log "     想用自己的名字，在终端运行：git config --global user.name \"你的名字\" 和 git config --global user.email \"你的邮箱\""
fi

# ---------- 3. 中控网页组件 ----------
title "3. 中控网页组件（终端显示用的 xterm）"
if (cd app && npm install --no-audit --no-fund --loglevel=error >/dev/null 2>"$ZK/state/npm-error.txt"); then
  if [ -f app/node_modules/@xterm/xterm/lib/xterm.js ]; then ok "装好了"; else bad "npm 跑完了但没找到 xterm 文件"; fi
else
  bad "npm install 失败："
  log "$(tail -5 "$ZK/state/npm-error.txt")"
fi
chmod +x bin/* ./*.command ../启动中控.command 2>/dev/null
xattr -dr com.apple.quarantine "$ZK" "../启动中控.command" 2>/dev/null
ok "脚本已设为可双击运行"

# ---------- 4. Claude Code ----------
title "4. Claude Code（主控）"
CLAUDE_BIN="$(command -v claude 2>/dev/null)"
if [ -z "$CLAUDE_BIN" ]; then
  warn "没装 Claude Code"
  if ask "用官方命令安装 Claude Code？"; then
    curl -fsSL https://claude.ai/install.sh | bash
    CLAUDE_BIN="$(command -v claude 2>/dev/null)"
    [ -z "$CLAUDE_BIN" ] && [ -x "$HOME/.local/bin/claude" ] && CLAUDE_BIN="$HOME/.local/bin/claude"
  fi
fi
if [ -n "$CLAUDE_BIN" ]; then
  ok "Claude Code $("$CLAUDE_BIN" --version 2>/dev/null | head -1)（$CLAUDE_BIN）"
else
  bad "Claude Code 没装上"
fi
if [ -f "$HOME/.claude/settings.json" ]; then
  KEYS="$(grep -o '"ANTHROPIC_[A-Z_]*"' "$HOME/.claude/settings.json" | sort -u | tr '\n' ' ')"
  [ -n "$KEYS" ] && log "  Claude Code 设置里有这些接口相关的键：$KEYS"
  if grep -q '"ANTHROPIC_BASE_URL"' "$HOME/.claude/settings.json"; then
    warn "设置里有 ANTHROPIC_BASE_URL：Claude Code 现在可能走的是第三方接口（比如 CC Switch 配的），不是你的 Claude 订阅。"
  fi
fi
[ -n "$ANTHROPIC_BASE_URL" ] && warn "终端环境里设置了 ANTHROPIC_BASE_URL，Claude Code 可能不走你的订阅。"
[ -n "$ANTHROPIC_API_KEY" ] && warn "终端环境里设置了 ANTHROPIC_API_KEY，Claude Code 可能按 API 计费，而不是用你的订阅。"

# ---------- 5. Codex ----------
title "5. Codex 命令行（写代码 / 审查）"
CODEX_BIN="$(command -v codex 2>/dev/null)"
if [ -z "$CODEX_BIN" ]; then
  warn "没装 Codex 命令行"
  if ask "用 npm 安装 Codex 命令行（@openai/codex）？"; then
    npm install -g @openai/codex --no-audit --no-fund --loglevel=error
    CODEX_BIN="$(command -v codex 2>/dev/null)"
  fi
fi
IGNORE_USER_CONFIG=false
if [ -n "$CODEX_BIN" ]; then
  ok "$("$CODEX_BIN" --version 2>/dev/null | head -1)（$CODEX_BIN）"
  log "  登录状态：$("$CODEX_BIN" login status 2>&1 | head -1)"
  if "$CODEX_BIN" exec --help 2>&1 | grep -q -- '--ignore-user-config'; then
    IGNORE_USER_CONFIG=true
    ok "支持 --ignore-user-config：派活时不加载你自己的 Codex 配置"
  fi
  if [ -f "$HOME/.codex/config.toml" ]; then
    LINES="$(grep -E '^[[:space:]]*(model|model_provider|model_reasoning_effort|sandbox_mode|approval_policy)[[:space:]]*=' "$HOME/.codex/config.toml")"
    [ -n "$LINES" ] && log "  你的 Codex 配置里：$(echo "$LINES" | tr '\n' ' ')"
    echo "$LINES" | grep -q 'danger-full-access' && warn "你的 Codex 默认是完全访问。中控派活时会强制用沙箱，不受影响。"
    echo "$LINES" | grep -q 'model_provider' && warn "你的 Codex 配了 model_provider，可能走的不是 ChatGPT 订阅。"
  fi
else
  bad "Codex 没装上"
fi

# ---------- 6. Antigravity ----------
title "6. Antigravity 命令行 agy（Gemini 顾问）"
AGY_BIN="$(command -v agy 2>/dev/null)"
[ -z "$AGY_BIN" ] && [ -x "$HOME/.local/bin/agy" ] && AGY_BIN="$HOME/.local/bin/agy"
if [ -z "$AGY_BIN" ]; then
  warn "没装 Antigravity 命令行"
  if ask "用 Google 官方命令安装 Antigravity 命令行？"; then
    curl -fsSL https://antigravity.google/cli/install.sh | bash
    AGY_BIN="$(command -v agy 2>/dev/null)"
    [ -z "$AGY_BIN" ] && [ -x "$HOME/.local/bin/agy" ] && AGY_BIN="$HOME/.local/bin/agy"
  fi
fi
if [ -n "$AGY_BIN" ]; then
  V="$("$AGY_BIN" --version 2>&1 | head -1)"
  ok "agy $V（$AGY_BIN）"
else
  bad "Antigravity 命令行没装上"
fi

# ---------- 7. 记下找到的程序位置 ----------
title "7. 记录程序位置"
ZK_CLAUDE="$CLAUDE_BIN" ZK_CODEX="$CODEX_BIN" ZK_AGY="$AGY_BIN" ZK_IGN="$IGNORE_USER_CONFIG" \
  ZK_TMUX="$(command -v tmux)" ZK_PY="$(command -v python3)" node -e '
const fs = require("fs");
const e = process.env, d = {};
if (e.ZK_CLAUDE) d.claude = { command: e.ZK_CLAUDE };
if (e.ZK_CODEX) d.codex = { command: e.ZK_CODEX, ignoreUserConfig: e.ZK_IGN === "true" };
if (e.ZK_AGY) d.gemini = { command: e.ZK_AGY };
if (e.ZK_TMUX) d.tmux = e.ZK_TMUX;
if (e.ZK_PY) d.python = e.ZK_PY;
fs.writeFileSync("state/detected.json", JSON.stringify(d, null, 2));
' && ok "已写入 state/detected.json"

# ---------- 下一步 ----------
title "下一步：登录三家（各做一次）"
log "  1) Claude：在终端运行 claude ，按提示用你的 Claude 订阅账号登录，进去后输入 /exit 退出。"
log "  2) Codex：在终端运行 codex login ，选用 ChatGPT 账号登录。"
log "  3) Gemini：在终端运行 agy ，用 Google 账号登录，进去后退出。"
log "  都登录好以后，双击「自检.command」检查三家能不能叫通，再双击 General 里的「启动中控.command」。"
finish 0
