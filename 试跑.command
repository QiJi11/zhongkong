#!/bin/bash
# 试跑：在一个临时小仓库里，用真实的 Codex 和 Antigravity 走一遍派活流程。
# 会用掉少量额度，大约 5～10 分钟。结果写到 state/trial-report.txt，也会出现在中控右栏的「全部」里。
cd "$(dirname "$0")" || exit 1
ZK="$(pwd)"
[ -x /opt/homebrew/bin/brew ] && eval "$(/opt/homebrew/bin/brew shellenv)"
export PATH="$ZK/bin:$HOME/.local/bin:$PATH"
R="$ZK/state/trial-report.txt"
mkdir -p state
: > "$R"
say() { printf '%s\n' "$*" | tee -a "$R"; }
step() { say ""; say "=== $1"; }
jobid() { sed -n 's/^工单号：//p'; }

T="$ZK/state/trial-$(date +%m%d-%H%M%S)"
mkdir -p "$T" && cd "$T" || exit 1
git init -q -b main
printf 'def double(x):\n    return x * 2\n' > calc.py
git add -A && git -c user.name=中控 -c user.email=zhongkong@localhost commit -qm 试跑起点
say "试跑目录：$T"

step "1. 派 Codex 写代码"
J1=$(codex-worker write . "在 calc.py 里加一个 add(a, b) 函数，返回两数之和；再新建 test_calc.py，用 unittest 测 double 和 add。测试命令：python3 -m unittest -v" | tee -a "$R" | jobid)
zk wait "$J1" --timeout 15 2>&1 | tee -a "$R"

step "2. 追加指令（接着同一个 Codex 会话）"
J2=$(codex-worker resume "$J1" "再加一个 sub(a, b) 返回 a - b，并补上测试，跑一遍测试。" | tee -a "$R" | jobid)
zk wait "$J2" --timeout 15 2>&1 | tee -a "$R"

step "3. 采纳改动"
zk adopt "$J2" "试跑：add 和 sub" 2>&1 | tee -a "$R"
say "$(git log --oneline | head -5)"

step "4. 派 Codex 审查（故意留一个除以零的问题）"
printf '\ndef div(a, b):\n    return a / b\n' >> calc.py
J3=$(codex-worker review . --round 1 | tee -a "$R" | jobid)
zk wait "$J3" --timeout 15 2>&1 | tee -a "$R"
git checkout -q calc.py

step "5. 请 Antigravity 咨询（只读）"
J4=$(agy-ask ask . "这个仓库里有哪些函数？每个一句话说明。" | tee -a "$R" | jobid)
zk wait "$J4" --timeout 15 2>&1 | tee -a "$R"

step "6. 追加（接着同一个 Antigravity 会话）"
J5=$(agy-ask resume "$J4" "其中哪个最需要处理异常输入？一句话回答。" | tee -a "$R" | jobid)
zk wait "$J5" --timeout 15 2>&1 | tee -a "$R"

say ""
say "试跑完成。回到 Claude 对话里说一声「试跑好了」。"
printf '按回车关闭这个窗口。'
read -r _
