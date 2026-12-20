#!/bin/bash
# 中控自检：用很短的问题分别叫一次 Claude Code、Codex（写/审两个模型）、Antigravity，确认都能用。
# 每家都会用掉一点点额度。结果写到 state/selfcheck-report.txt。
cd "$(dirname "$0")" || exit 1
ZK="$(pwd)"
[ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
export PATH="$HOME/.local/bin:$PATH"
mkdir -p state
R="$ZK/state/selfcheck-report.txt"
OUT="$ZK/state/.selfcheck.out"
: > "$R"

IFS=$'\t' read -r CLAUDE CM CODEX CW CR AGY GM < <(node --input-type=module -e '
const C = await import(process.argv[1]);
const c = C.loadConfig();
console.log([c.claude.command, c.claude.model, c.codex.command, c.codex.write.model, c.codex.review.model, c.gemini.command, c.gemini.model].join("\t"));
' "$ZK/lib/core.mjs")

say() { printf '%s\n' "$*" | tee -a "$R"; }
run() {
  local t="$1" name="$2"
  shift 2
  say "== $name"
  say "\$ $*" | cut -c1-300
  perl -e 'alarm shift; exec @ARGV' "$t" "$@" > "$OUT" 2>&1 < /dev/null
  local code=$?
  head -c 8000 "$OUT" | tee -a "$R"
  [ "$code" = "142" ] && say "（超过 ${t} 秒，停掉了）"
  say "（退出码 $code）"
  say ""
}

say "中控自检 $(date '+%Y-%m-%d %H:%M:%S')"
say ""
TMPD="$(mktemp -d)"
cd "$TMPD" || exit 1

run 150 "Claude Code（$CM）" "$CLAUDE" -p "只回复两个字：收到" --model "$CM"
run 30 "codex exec 的参数" "$CODEX" exec --help
run 30 "codex exec resume 的参数" "$CODEX" exec resume --help
run 240 "Codex 写代码模型（$CW）" "$CODEX" exec --skip-git-repo-check --sandbox read-only --json -m "$CW" "只回复两个字：收到"
run 240 "Codex 审查模型（$CR）" "$CODEX" exec --skip-git-repo-check --sandbox read-only -m "$CR" "只回复两个字：收到"
run 30 "agy 的参数" "$AGY" --help
run 60 "agy 可用模型" "$AGY" models
run 240 "Antigravity（$GM）" "$AGY" -p "只回复两个字：收到" --output-format stream-json --model "$GM"

cd "$ZK" && rm -rf "$TMPD" "$OUT"
printf '\n自检完成，结果在：%s\n回到 Claude 对话里说一声「自检好了」，我来看结果、调整设置。\n按回车关闭这个窗口。' "$R"
read -r _
