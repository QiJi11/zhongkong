<a id="readme-top"></a>

<div align="center">

<img src="docs/banner.webp" alt="中控：你只跟一个人说话，整支 AI 团队替你把活干完。" width="100%">

# 中控

**别再给 AI 当传话筒，让三家组成一支团队。**

Claude Code、Codex、Antigravity 各有各的位子。你只跟项目经理说话，在中控里看谁在做、做到哪、什么在等你。

简体中文 | [English](README.en.md)

<a href="接手以来的新功能.md"><img src="https://img.shields.io/badge/version-61-6f7dff?style=flat-square&labelColor=2b3054" alt="version 61"></a> <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%28beta%29-5b6478?style=flat-square&labelColor=2b3054" alt="platform macOS | Windows (beta)"> <a href="开发说明.md"><img src="https://img.shields.io/badge/tests-400%2B-2ea44f?style=flat-square&labelColor=2b3054" alt="400+ tests"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6f7dff?style=flat-square&labelColor=2b3054" alt="license MIT"></a> <img src="https://img.shields.io/badge/web%20app-0%20npm%20dependencies-2ea44f?style=flat-square&labelColor=2b3054&logo=nodedotjs&logoColor=white" alt="web app: 0 npm dependencies"><br><img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat-square&logo=claude&logoColor=white" alt="Claude Code"> <img src="https://img.shields.io/badge/Codex-3b3f5c?style=flat-square" alt="Codex"> <img src="https://img.shields.io/badge/Antigravity-8E75B2?style=flat-square" alt="Antigravity">

[快速开始](#快速开始) · [使用说明](使用说明.md) · [五个想法](#五个想法) · [认识团队](#认识一下这支团队) · [工作原理](#工作原理) · [常见问题](#常见问题) · [更新记录](接手以来的新功能.md)

</div>

---

<img src="docs/demo.webp" alt="演示：说一句话，排成任务图；有人额度用完，小时工接着写；要你定的事点一下就回" width="100%">

<p align="center"><sub>界面是真的，项目和内容是演示用的虚构数据。界面里的「主控」就是项目经理。</sub></p>

## 它是什么

同时用几家 AI 干活的人，最后多半会变成它们的传话筒：在几个窗口之间来回复制，记着谁做到哪、谁的额度快没了、哪段改动还没人看过。

**有了中控，传话的活不再归你。** 你在 Claude 桌面软件里只跟项目经理说话，写软件、做调研、写稿子都行。它把活拆开，派给合适的职位，盯着做完，再替你验收。

| | 自己开几个窗口 | 有了中控 |
| --- | --- | --- |
| **派活** | 来回复制粘贴 | 说一句，项目经理拆好再派 |
| **看进度** | 一个个点开问 | 一页看清谁在做、做到哪 |
| **额度用完** | 干等，或者换一家从头讲 | 只要还有别家能接，小时工就在同一份副本里接着写；连项目经理也能点一下换到别家 |
| **改代码** | 几家改同一份文件，互相盖掉 | 各改各的副本，合格了才合并 |
| **要你定的事** | 埋在聊天记录里 | 排在同一页，给了选项的点一下就回 |
| **事后想查** | 翻对话 | 执行记录查谁做的，决定记录查为什么 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/project-dark.webp">
  <img src="docs/project.webp" alt="项目页：项目经理在做什么、派出去的活到哪一步了、有什么在等你" width="100%">
</picture>

## 一天是怎么过的

<img src="docs/how.webp" alt="你说一句，项目经理拆活派活，各职位分头干，验收后再告诉你" width="100%">

比如你想做一个笔记软件，叫「星图笔记」。

早上你说一句：「首版只做三件事，记笔记、连笔记、找笔记。」项目经理问清两个含糊的地方，排出一张有先后的任务图。调研员去看同类软件怎么做，点子王出三个首页方案。你挑了一个，前端大师和后端大师就各自在一份独立的代码副本里动手，碰不到你的原文件。

中午，后端大师的额度用完了。小时工接着它写到一半的代码往下做。

下午，屏幕边上的胶囊亮起一个橙色的数字：「首页的背景用 A 还是 B？」你点了 A，接着忙自己的。

晚上你回来，这批改动验过、审过、合好了。哪一步是谁做的、记下的决定为什么这么定，都查得到。哪次合并不满意，还能撤回。

## 五个想法

### 1. 你雇的是职位，不是模型

「后端大师」是一份工作，有职责说明，有交活的标准。今天坐这把椅子的是 Codex，明天可以换成 Antigravity 或 Claude Code。哪家状态不好，点一下停用，它名下的外派职位就换到别家；喜欢的一套分工可以存成方案，随时换回来。拿不准的活，还能让几家背靠背各做一份，再对着看。

三家各有自己的样子：橙发的 Claude Code、银发带角的 Codex、蓝紫色猫耳的 Antigravity。换一家坐，员工照跟着换，你一眼就知道现在是谁在干活。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/team-dark.webp">
  <img src="docs/team.webp" alt="团队页：每个职位一张工牌" width="100%">
</picture>

### 2. 有人倒下，活不停

额度见底不是意外，是每天都会发生的事。中控按四步兜底：

- **快用完**：5 小时的额度用到 85%，开始提醒写交接，按你的预设换人顶班，或者先问你。
- **快满了**：到 90%，不再给这一家派新活，把最后一点留给正在跑的。
- **真用完**：有别家能接，小时工就在同一份代码副本里接着改，不从头来。
- **断网了**：隔 1、3、10 分钟各重试一次，改好的文件都还在。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/time-dark.webp">
  <img src="docs/time.webp" alt="时间轴：后端大师被限流，小时工接着做" width="100%">
</picture>

### 3. 小事不打扰，大事留退路

| 决定 | 比如 | 怎么办 |
| --- | --- | --- |
| **小** | 技术细节、审查里的建议 | 项目经理自己定，记一笔 |
| **大** | 合并代码 | 先留好能退回的版本再做，事后能撤回 |
| **必须问你** | 删东西、花钱、对外发布、改方向 | 停下来，等你点头 |

所有项目里等你的事排在同一页。给了选项的点一下，想多说两句就直接打字，不用回去翻对话。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/overview-dark.webp">
  <img src="docs/overview.webp" alt="总览：所有项目里等你处理的事排在一起" width="100%">
</picture>

### 4. 活在图上走，不在聊天记录里沉底

每件事是任务图上的一张卡片，从左往右是正在做、可以开始、接着做、再往后，谁要等谁用线连着。切到「按人」看，把卡片拖到另一行就换了负责人；不想现在开工的，冻住。同一个项目可以开几个对话一起推进，已经有人认领的任务，别的对话不会重复做。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/flow-dark.webp">
  <img src="docs/flow.webp" alt="任务图：从左往右是正在做、接着做、再往后，做完的收在左边" width="100%">
</picture>

### 5. 动手的人，不给自己过关

写代码的职位各用一份隔离副本，合格了才并进你的项目。项目经理对着标准逐条验，有分量的改动再交给审查官。审查官只拦会出大事的，其余写成建议。默认最多返工两轮，再谈不拢，就把分歧摆到你面前。

## 放在屏幕边上就行

<img src="docs/sidebar.webp" alt="屏幕边上的胶囊：有几件事等你、谁在干活、三家额度够不够；展开就能直接回复" width="100%">

## 认识一下这支团队

- **管事和传话**：**项目经理**拆活、派活、验收，忙的时候有**秘书**帮着审活。几个项目同时开，可以只跟**总秘书**说话，由它在各个项目之间递话。
- **写软件**：**前端设计师**定样子，**前端大师**写页面，**后端大师**和**后端搭档**写后台，**大贤者**只在大事上出来定方向。
- **查资料、写东西**：**调研员**找出处，**核查员**逐条核对，**点子王**出方案也挑毛病，**主编**定方向审稿，**文案高手**把话写得谁都看得懂。
- **把关和兜底**：**审查官**守在合并前，**小时工**替倒下的人接着干，**财务官**出用量报告，指出哪里花得冤枉。

拿不准的大事，把几个职位拉进**会议室**当场讨论。散会出纪要，你勾选的事项直接进任务图。

<details>
<summary><b>看看他们长什么样</b></summary>
<br>

<table>
<tr>
<td align="center" width="300"><img src="docs/team/pm.webp" width="84" alt="项目经理"><br><b>项目经理</b><br><sub>你唯一需要说话的人。<br>拆活、派活、验收</sub></td>
<td align="center" width="300"><img src="docs/team/sage.webp" width="84" alt="大贤者"><br><b>大贤者</b><br><sub>定架构方向和长期取舍，<br>只在大事上请</sub></td>
<td align="center" width="300"><img src="docs/team/editor.webp" width="84" alt="主编"><br><b>主编</b><br><sub>定内容方向，审稿</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/designer.webp" width="84" alt="前端设计师"><br><b>前端设计师</b><br><sub>定界面的样子和手感</sub></td>
<td align="center" width="300"><img src="docs/team/frontend.webp" width="84" alt="前端大师"><br><b>前端大师</b><br><sub>把设计写成页面代码</sub></td>
<td align="center" width="300"><img src="docs/team/backend.webp" width="84" alt="后端大师"><br><b>后端大师</b><br><sub>写后台、处理数据、查错</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/partner.webp" width="84" alt="后端搭档"><br><b>后端搭档</b><br><sub>和后端大师分担写代码</sub></td>
<td align="center" width="300"><img src="docs/team/reviewer.webp" width="84" alt="审查官"><br><b>审查官</b><br><sub>合并前把关，<br>只拦会出大事的</sub></td>
<td align="center" width="300"><img src="docs/team/checker.webp" width="84" alt="核查员"><br><b>核查员</b><br><sub>逐条核对事实、数字和日期</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/research.webp" width="84" alt="调研员"><br><b>调研员</b><br><sub>查资料，结论带出处，<br>查不到就直说</sub></td>
<td align="center" width="300"><img src="docs/team/ideas.webp" width="84" alt="点子王"><br><b>点子王</b><br><sub>独立出方案，<br>也专挑方案的毛病</sub></td>
<td align="center" width="300"><img src="docs/team/copywriter.webp" width="84" alt="文案高手"><br><b>文案高手</b><br><sub>把话写得谁都看得懂</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/cfo.webp" width="84" alt="财务官"><br><b>财务官</b><br><sub>出用量报告，<br>指出哪里花得冤枉</sub></td>
<td align="center" width="300"><img src="docs/team/secretary.webp" width="84" alt="秘书、总秘书"><br><b>秘书、总秘书</b><br><sub>帮项目经理审活，<br>替你在几个项目之间传话</sub></td>
<td align="center" width="300"><img src="docs/team/temp.webp" width="84" alt="小时工"><br><b>小时工</b><br><sub>谁倒下了，就接谁的活；<br>忙不过来时也来帮忙</sub></td>
</tr>
</table>

</details>

名字、模型、职责、头像都能改，也能自己新建职位。

<div align="right"><a href="#readme-top">回到顶部 ↑</a></div>

## 快速开始

要准备：

- 一台 Mac，或者 Windows 10 1809（Build 17763）/ Windows 11 电脑（Windows 版目前为**测试版**，原生运行，不用 WSL）。
- [Claude 桌面软件](https://claude.com/download)和一个 Claude 订阅，项目经理由 Claude Code 担任。
- 推荐再配上 Codex（用 ChatGPT 账号登录）和 Antigravity（用 Google 账号登录）。首次使用时，没装或没登录的会自动停用。装好并登录后，点「重新检查」就会自动启用。

### Mac

需要装好 [Homebrew](https://brew.sh) 和 Git。

**第 1 步：下载并安装。** 脚本会检查 Node.js 和三家的命令行，缺什么问你一句再装。

```bash
mkdir -p ~/Documents/General && cd ~/Documents/General
git clone https://github.com/SenmuuuuW/zhongkong.git _zhongkong
cp -n _zhongkong/templates/主控规则.md CLAUDE.md
bash _zhongkong/安装.command
```

`General` 里已经有 `CLAUDE.md` 的话，第三行会跳过它，你要自己把 `主控规则.md` 的内容并进去。

**第 2 步：各登录一次。** 装了哪家，就在终端里运行哪家的：`claude`、`codex login`、`agy`。提示找不到命令，就看看 `~/.local/bin` 在不在 `PATH` 里。

**第 3 步：打开中控。** 双击 `_zhongkong/启动中控.command`，浏览器会打开 `http://127.0.0.1:7788`。

### Windows（测试版）

嫌麻烦就去 [Releases](https://github.com/SenmuuuuW/zhongkong/releases/latest) 下 Windows 压缩包，照里面的「先看我.txt」做，能跳过第 1 步。想随时用 `git pull` 更新，就照下面装。

**第 1 步：准备 Git 并下载仓库。** 先装好 Git：在 PowerShell 里运行 `winget install Git.Git`，或者去 [git-scm.com](https://git-scm.com) 下载，装完新开一个窗口。建议把中控放在 `%USERPROFILE%\General\_zhongkong`，别放 OneDrive 里，路径尽量短于 80 个字符。然后运行：

```powershell
mkdir $HOME\General -Force; cd $HOME\General
git clone https://github.com/SenmuuuuW/zhongkong.git _zhongkong
if (!(Test-Path CLAUDE.md)) { Copy-Item _zhongkong\templates\主控规则.md CLAUDE.md }
```

`General` 里已经有 `CLAUDE.md` 的话，第三行会跳过它，你要自己把 `主控规则.md` 的内容并进去。

**第 2 步：安装。** 双击 `_zhongkong\安装.cmd`。它会检查 Node.js 和三家的命令行，缺什么先问你再装，也会问你要不要把 `_zhongkong\bin` 加进用户 `PATH`（新开的窗口生效）。

**第 3 步：各登录一次。** 装了哪家，就在新开的终端里运行哪家的：`claude`、`codex login`、`agy`（或 `agy login`）。

**第 4 步：打开中控。** 双击 `_zhongkong\启动中控.cmd`，浏览器会打开 `http://127.0.0.1:7788`。

### 开始用

在中控左栏点「＋」新建项目，再到 Claude 桌面软件的 **Code** 页打开这个文件夹，开口就行。

> [!TIP]
> 想要独立桌面软件和屏幕边上那枚胶囊：Mac 上双击 `_zhongkong/打包Mac软件.command`（第一次会下载 Electron）。Windows 的在 [Releases](https://github.com/SenmuuuuW/zhongkong/releases/latest) 的 Windows 压缩包里，双击 `ZhongKong-Setup` 开头的那个就能装；想自己打包的话，在 `mac` 目录里运行 `npm install` 和 `npm run build:win`，会生成 `mac/dist/ZhongKong-Setup-0.2.0.exe`。以前的项目可以选「用已有的文件夹」，不用搬家；要在里面写代码，它得是个提交过的 Git 仓库。

## 工作原理

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontSize": "15px", "lineColor": "#8a93c8", "primaryColor": "#1b1e38", "primaryTextColor": "#f2f3fb", "primaryBorderColor": "#6f7dff", "clusterBkg": "transparent", "clusterBorder": "#8a93c8", "titleColor": "#8a93c8", "edgeLabelBackground": "#262a4a", "tertiaryTextColor": "#f2f3fb"}}}%%
flowchart TB
  you(["你"]) -- "说话、拍板" --> pm["项目经理<br/>Claude 桌面软件"]
  you -- "看全局、点一下回复" --> ui["网页 · 桌面软件 · 胶囊"]
  pm -- "派活" --> team
  subgraph team ["外派的职位"]
    direction LR
    a["Claude Code"] ~~~ b["Codex"] ~~~ c["Antigravity"]
  end
  ui <--> server["中控后台<br/>127.0.0.1:7788"]
  server <--> state[("state/<br/>本机文件")]
  team -- "写代码" --> copy["隔离副本<br/>Git 工作树"]
  team -- "进度、结果" --> state
  copy -- "验收合格才合并" --> repo["你的项目"]
  pm <-. "任务、交回、你的回复" .-> state
  classDef hot fill:#ee5a24,stroke:#ffb067,color:#ffffff
  classDef vio fill:#6a3fe0,stroke:#a9b6ff,color:#ffffff
  class you,repo hot
  class pm,server vio
```

- **没有远程服务器，也没有数据库。** 后台只监听本机地址，只用 Node.js 自带的模块。中控自己的任务图、工单和决定记录是 `_zhongkong/state/` 里的普通文件，你改过的职位表在 `roles.json`，都不会进代码仓库。
- **自动接上。** 为了让新对话认得中控，它会在 `~/.claude/settings.json` 里加几条钩子，你原来的设置不动。
- **数据去哪。** 中控自己不上传用量统计。派活单会发给接活的那家；开会时，会整理近期对话和任务图给参会的职位；写日报时，汇总好的用量数字会发给财务官和文案高手。这些都按 Claude Code、Codex、Antigravity 各家自己的条款处理。

## 常见问题

<details>
<summary><b>要另外花钱吗？</b></summary>
<br>

中控自己不收费。照「快速开始」用账号登录，用的就是你各家账号里已有的额度，不用另配 API；如果你的命令行工具本来就配了 API key，会照那份配置计费。几家一起干活，额度会用得更快，「用量报表」页看得到花在了哪。

</details>

<details>
<summary><b>只有 Claude Code，能用吗？</b></summary>
<br>

能。首次使用时，没装或没登录的 Codex 和 Antigravity 会自动停用，它们名下的职位会换成 Claude Code 来坐。只是额度用完时没有别家能接，接力这部分就用不上了。

</details>

<details>
<summary><b>会不会把我的代码改坏？</b></summary>
<br>

写代码的职位只在隔离副本里改，验收合格，才由中控合并。它会记下合并前的版本，不满意可以在「记录」页的「决定记录」里撤回。项目经理自己也会直接改一些很小的地方，比如一个词、一个配置值。

</details>

<details>
<summary><b>关掉中控，派出去的活会停吗？</b></summary>
<br>

已经开工的不会停。每件外派的活都是单独的进程，关掉网页或后台，它也接着做，结果存在本机。后台关着时，排队的活不会开工，会议会中断，提醒和定时报表也要等你再打开。

</details>

<details>
<summary><b>Windows 和 Linux 能用吗？</b></summary>
<br>

Windows 10/11 可以原生运行（不用 WSL），目前是**测试版**。已经在 GitHub 的 Windows 机器上跑通了自动测试、安装和启动脚本、打包好的软件、系统通知、回收站、选文件夹和对话钩子。**还没验证**在登录了三家账号的真 Windows 电脑上完整派一次活。

安装包在 [Releases](https://github.com/SenmuuuuW/zhongkong/releases/latest)：下载 Windows 压缩包，照里面的「先看我.txt」做。安装包没有签名，第一次打开 Windows 可能会弹安全提醒。

不支持 Linux，也不支持在 WSL 里跑。

</details>

<details>
<summary><b>哪里不对劲，去哪看？</b></summary>
<br>

先看「设置 → 系统检查」，模型、额度数据、日报和外派失败它都会查，并写清怎么修。其他情况看使用说明里的[出问题时](使用说明.md#出问题时)。

</details>

## 文档

| 文档 | 讲什么 |
| --- | --- |
| [使用说明](使用说明.md) | 每一页怎么用，额度、断网、换人怎么处理 |
| [接手以来的新功能](接手以来的新功能.md) | 从 26 版起，我加了什么、为什么加 |
| [开发说明](开发说明.md) | 模块、接口、数据格式和测试 |

## 来历和致谢

中控的第一版是 [HowToBeAWafer](https://github.com/HowToBeAWafer) 做的：三家分工、职位和员工照、任务图、会议室、待处理、日报，底子都在那一版里。

我从 26 版接手，到 56 版又做了 140 次提交。额度和断网的接力、三级决定和撤回、总秘书、多个对话分头认领任务、停用一家和团队方案、三家各自的员工照、胶囊侧边栏、总览，还有现在的页面组织，是接手以后做的。

派活的几条规矩（交回写清依据、外派不再转派、几家各做一份对照）借鉴了数字生命卡兹克的开源项目 [Agent Cast](https://github.com/KKKKhazix/khazix-skills/tree/main/agent-cast)。

Claude Code、Codex、ChatGPT、Antigravity 是各自公司的商标。中控是独立的个人项目，和 Anthropic、OpenAI、Google 没有关系；员工照是拟人形象，不是任何一家的官方形象。

## 许可证

[MIT](LICENSE)。可以用、改、转发、商用，保留版权声明就行。各家公司的名称和标志归各自公司所有，不在许可范围内。

<br>

<div align="center">

<img src="docs/logo.svg" width="56" alt="中控">

**开口找一个人，全局看一屏。**

<a href="#readme-top">回到顶部 ↑</a>

</div>
