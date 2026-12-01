# 中控使用说明

中控是一个只在你 Mac 本机运行的软件（也能用浏览器打开），用来管三家 AI 组成的团队。
团队按**职位**分工，每个职位背后是一个模型和工具：

| 职位 | 背后 | 做什么 |
| --- | --- | --- |
| 项目经理（主控） | Opus 5.5 · Claude Code | 你只跟它说话、拍板；它拆活、派活、验收 |
| 主编、前端设计师 | Opus 5.5 · Claude Code | 由主控兼任，@ 到时换成这个身份做 |
| 后端大师 | GPT-6.2 Astra · Codex | 写接口定死的成块代码 |
| 审查官 | GPT-6.2 Sol · Codex | 只读审查，只拦会出大事的 |
| 调研员、核查员 | GPT-6.2 Sol / Astra · Codex | 只读：查资料、核对事实 |
| 点子王、文案高手 | Gemini 4 Neon · Antigravity | 只读：独立出方案、审文案和交互 |

职位可以在中控的「职位」页里改名、改模型、改职责、换头像，也能新建。

## 第一次用（按顺序做一遍）

1. 打开「终端」（启动台里搜“终端”），粘贴下面这行回车：
   `bash ~/Documents/General/_zhongkong/安装.command`
   它会检查并安装缺的东西（Homebrew、Node.js、tmux、Claude Code、Codex、Antigravity 命令行），每装一样都会先问你。
2. 登录三家，各做一次：
   - `claude`：按提示用 Claude 订阅账号登录，进去后输入 `/exit`。
   - `codex login`：选用 ChatGPT 账号登录。
   - `agy`：用 Google 账号登录，进去后退出。
3. 双击 `_zhongkong/自检.command`：分别叫一次三家，确认模型名都对。
4. （可选）双击 `_zhongkong/试跑.command`：在临时小仓库里真实走一遍派活流程（写代码、追加、采纳、审查、Gemini 咨询）。
5. 双击 `General/启动中控.command`：浏览器会打开 http://127.0.0.1:7788 。
6. （可选）双击 `_zhongkong/打包Mac软件.command`：做出「中控.app」放进「应用程序」，以后从程序坞打开，液态玻璃主题。软件打开时会自己启动后台，不用再开终端窗口。

## 日常怎么用

- **打开中控**：打开「中控」软件；没打包软件的话双击 `General/启动中控.command`。
- **新建项目**：左上角「新项目」。
  - 代码项目：方案 → 设计 → 派后端大师写 → 审查官把关 → 合并。
  - 内容项目（视频、文章）：主编出方案 → 你拍板 → 文案高手审稿 → 核查员核对。素材放 `素材/`，成品在 `产出/`。
- **对话**：选中项目 →「开始对话」→ 在下面的输入框打字，Enter 发送。输入 `@` 可以点名某个职位，比如「@点子王 换个思路」。
  - Claude 要你批准的操作会以卡片出现在对话里：允许 / 这类以后都允许 / 拒绝 / 去终端处理。
  - Claude 的思考过程不显示（没法保证是中文）；回复是中文。
- **任务图**：每个职位一行，任务按先后从左往右排。拖空白处移动，按住 Command 滚动缩放；把任务拖到别的行就换人；点开能改标题、状态、依赖、备注。新项目可以先「套用标准流程」。项目经理开工后也会自己更新。
- **终端**：对话界面处理不了的情况（比如 Claude 的选择菜单），切到「终端」直接操作真正的 Claude Code。
- **右边的团队面板**：三家的额度环（外圈 5 小时、内圈 7 天；绿 < 70%，黄 < 90%，红 ≥ 90%）；每个职位现在在干嘛（没活显示「闲置」）；派活和交活时有纸飞机飞过；点开派出去的活能看实时记录、结果、改动，可以追加要求或停掉。下面是项目目录、分支和上下文用量（满了可以点「压缩」）。
- **项目右键 / ⋯**：开始或结束会话、在访达中打开、归档（挪到 `General/_归档`，能恢复）、删除（移到废纸篓）。
- **待处理**：左边栏。Claude 等你批准、需要你拍板、Gemini 不小心改了文件，都会出现在这里，同时弹 Mac 通知。
- **关掉中控**不会停掉 Claude 和派出去的活，它们在后台继续跑，下次打开接着看。

小技巧：
- 终端里复制文字：按住 Option 再拖选。
- 不开网页也能看某个项目的 Claude：在终端运行 `tmux -L zhongkong ls` 看会话名，再 `tmux -L zhongkong attach -t 会话名`（按 Ctrl-b 再按 d 离开，不会停掉它）。
- Mac 通知第一次可能被系统拦住：系统设置 → 通知 里允许「脚本编辑器」。

## 改模型和设置

编辑 `_zhongkong/config.json`：
- `claude.model`：主控模型（默认 `claude-opus-5-5`）
- `codex.write`：写代码的模型和思考档位（默认 `gpt-6.2-astra`，档位 `xhigh`）
- `codex.review`：审查的模型和思考档位（默认 `gpt-6.2-sol`，档位 `xhigh`；敏感改动 Claude 会临时调到 `ultra`）
- `gemini.model`：顾问模型，用于文案评审和咨询（默认 `gemini-4-neon-high`）
- `gemini.planModel`：出独立方案时用的模型（默认 `gemini-4-neon-xhigh`，想得更深）
  可用的名字在终端运行 `agy models` 查看，名字后缀就是思考档位（low / medium / high / xhigh）。
- `notify.claudeDone`：Claude 每做完一轮都弹通知（默认关）
- `port`：网页端口（默认 7788）

改完重新开一个 Claude 会话、派新的活就生效，不用重启中控（端口除外）。

## 头像

职位头像在 `_zhongkong/avatars/`：`library.json` 列出头像库里的图（都已去掉背景），原图在 `原图/`。
在「职位」页点开一张职位卡，可以从头像库选，也可以拖一张自己的图进去。

## 规则在哪

- `General/CLAUDE.md`：主控规则，对 General 里所有项目生效。分工、什么时候找你、派活和审查的流程都在这里。
- 每个项目自己的 `CLAUDE.md`：只写这个项目的特殊情况。
- `_zhongkong/rules/CODEX.md`、`GEMINI.md`：给另外两家的规则，派活时自动带上。

三份共有的意思改了要一起改。直接跟 Claude 说「把规则改成……」也行。

## 命令（Claude 用的，你一般不用记）

| 命令 | 作用 |
| --- | --- |
| `zk role list` | 看职位表 |
| `zk role <职位名> <目录> "任务" [--task t3]` | 派给某个职位（你在对话里 @ 它时 Claude 用这个） |
| `zk task list` / `zk task add` / `zk task set` / `zk task done` | 看、改任务图 |
| `agy-ask plan <目录> "原话和背景"` | 请 Gemini 独立出方案 |
| `agy-ask copy <目录> "这一页给谁用、要做成什么、现在的文案"` | 请 Gemini 审文案和交互 |
| `agy-ask ask <目录> "问题"` | 请 Gemini 给第二意见 |
| `codex-worker write <目录> -` | 派 Codex 写代码（派活单从标准输入读） |
| `codex-worker review <目录> --round 1` | 派 Codex 审查当前改动 |
| `codex-worker resume <工单号> "追加"` / `agy-ask resume ...` | 接着同一个会话追加 |
| `zk wait <工单号>` | 等结果 |
| `zk adopt <工单号> "提交说明"` / `zk discard <工单号>` | 采纳 / 放弃 Codex 的改动 |
| `zk status` / `zk stop <工单号>` | 看工单 / 停掉 |
| `zk ask "要你定的事"` | 放进「待处理」 |

## 文件都在哪

- `_zhongkong/state/jobs/`：每个工单的记录、运行日志、回复。
- `_zhongkong/state/inbox/`：待处理。
- `_zhongkong/state/tasks/`：每个项目的任务图。
- `_zhongkong/roles.json`：职位表（第一次在「职位」页保存后出现；没有就用默认的 9 个）。
- `_zhongkong/mac/`：Mac 软件的源文件，打包出来的在 `mac/dist/`。
- `项目/.zk-worktrees/`：Codex 干活用的临时工作树，采纳或放弃后自动清理。

## 出问题时

- **终端连不上 / 一启动就退出**：多半是 Claude 没登录，或者模型名不对。在终端进项目文件夹运行 `claude` 看报错。
- **小 AI 工单失败**：点开工单看「运行记录」，最下面有原因。常见的是没登录、模型名不对。
- **端口被占用**：中控可能已经开着，直接打开 http://127.0.0.1:7788 。
- **想全部停掉**：关掉中控窗口，再运行 `tmux -L zhongkong kill-server`（会结束所有项目里的 Claude 会话）。
