<a id="readme-top"></a>

<div align="center">

<img src="docs/banner.en.webp" alt="ZhongKong: one person to talk to, a whole AI team at work." width="100%">

# ZhongKong

**Stop carrying messages between AIs. Put them on one team.**

Claude Code, Codex and Antigravity each get a seat. You talk to one project manager, and one screen shows who is doing what and what needs you.

[简体中文](README.md) | English

<a href="接手以来的新功能.md"><img src="https://img.shields.io/badge/version-61-6f7dff?style=flat-square&labelColor=2b3054" alt="version 61"></a> <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%28beta%29-5b6478?style=flat-square&labelColor=2b3054" alt="platform macOS | Windows (beta)"> <a href="开发说明.md"><img src="https://img.shields.io/badge/tests-400%2B-2ea44f?style=flat-square&labelColor=2b3054" alt="400+ tests"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6f7dff?style=flat-square&labelColor=2b3054" alt="license MIT"></a> <img src="https://img.shields.io/badge/web%20app-0%20npm%20dependencies-2ea44f?style=flat-square&labelColor=2b3054&logo=nodedotjs&logoColor=white" alt="web app: 0 npm dependencies"><br><img src="https://img.shields.io/badge/Claude%20Code-D97757?style=flat-square&logo=claude&logoColor=white" alt="Claude Code"> <img src="https://img.shields.io/badge/Codex-3b3f5c?style=flat-square" alt="Codex"> <img src="https://img.shields.io/badge/Antigravity-8E75B2?style=flat-square" alt="Antigravity">

[Quick start](#quick-start) · [Five ideas](#five-ideas) · [Meet the team](#meet-the-team) · [How it works](#how-it-works) · [FAQ](#faq) · [Docs](#docs)

</div>

---

<img src="docs/demo.en.webp" alt="Demo: say one sentence, get a task map; when one AI runs out of quota a stand-in continues; decisions take one click" width="100%">

<p align="center"><sub>The interface is real; the projects and content are made up for the demo. The interface is in Chinese for now.</sub></p>

## What it is

Work with several AIs at once and you end up as their messenger: copying between windows, remembering who got how far, whose quota is nearly gone, and which change nobody has looked at.

**ZhongKong (中控, “control room”) takes that job off you.** You talk to a project manager in the Claude desktop app, whether it’s software, research or writing. It breaks the work down, hands each piece to the right role, sees it through, and checks the result before it reaches you.

| | A few AI windows | With ZhongKong |
| --- | --- | --- |
| **Handing out work** | Copy, paste, repeat | Say it once; the project manager splits and assigns it |
| **Checking progress** | Ask in every window | One page shows who is on what, and how far along |
| **Quota runs out** | Wait, or start over with another AI | If another AI is free, a stand-in continues in the same copy of the code |
| **Changing code** | AIs overwrite each other’s edits | Each works in its own copy, merged only once it passes |
| **Your decisions** | Buried in chat | On one page; when there are options, one click answers |
| **Looking back** | Scroll through chats | One log shows who did what, another shows decisions and why |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/project-dark.webp">
  <img src="docs/project.webp" alt="Project page: what the project manager is doing, how far each job has got, and what is waiting on you" width="100%">
</picture>

## A day with it

<img src="docs/how.en.webp" alt="You say one sentence; the project manager splits and assigns it; roles work in parallel; results are checked before they reach you" width="100%">

Say you want to build a note-taking app called Star Notes.

In the morning you say: “The first version does three things: write notes, link notes, find notes.” The project manager clears up two vague points and lays out a task map in order. The researcher looks at how similar apps do it, and the ideas lead pitches three home pages. You pick one. The front-end and back-end engineers start, each in a separate copy of the code, away from your original files.

At noon, the back-end engineer runs out of quota. A stand-in carries on from the half-finished code.

In the afternoon, an orange number lights up on the pill at the edge of your screen: “Background A or B for the home page?” You click A and go back to what you were doing.

By evening the changes are checked, reviewed and merged. You can look up who did each step and the reasons behind recorded decisions. If you don’t like a merge, you can undo it.

## Five ideas

### 1. You hire a role, not a model

“Back-end engineer” is a job with a description and a standard for what counts as done. Codex may sit in that chair today, Antigravity or Claude Code tomorrow. If one of them is having a bad day, switch it off in a click and the work it was assigned moves to the others. Save a line-up you like and bring it back any time. When you’re unsure, have several AIs do the same task separately and compare.

Each has its own look: orange-haired Claude Code, silver-haired Codex with horns, Antigravity with blue-violet cat ears. Change who sits in a chair and the portrait changes too, so you can tell at a glance who is working.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/team-dark.webp">
  <img src="docs/team.webp" alt="Team page: every role has its own badge" width="100%">
</picture>

### 2. Someone drops out, the work goes on

Running out of quota isn’t an accident. It happens every day. There are four layers of cover:

- **Running low**: at 85% of the 5-hour quota it starts asking for handover notes, then swaps someone in or asks you first, whichever you chose.
- **Nearly full**: at 90% that AI gets no new work, so what’s left goes to the jobs already running.
- **Used up**: if another AI is available, a stand-in continues in the same copy of the code instead of starting over.
- **Offline**: it retries after 1, 3 and 10 minutes, and finished edits are still there.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/time-dark.webp">
  <img src="docs/time.webp" alt="Timeline: the back-end engineer is rate-limited and a stand-in takes over" width="100%">
</picture>

### 3. Small things don’t bother you, big things can be undone

| Decision | For example | What happens |
| --- | --- | --- |
| **Small** | Technical details, review suggestions | The project manager decides and makes a note |
| **Big** | Merging code | It saves a version to go back to first, so you can undo it later |
| **Yours** | Deleting, spending, publishing, changing direction | It stops and waits for you |

Everything waiting on you, from every project, sits on one page. Click an option, or type a reply if you have more to say. No digging through chats.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/overview-dark.webp">
  <img src="docs/overview.webp" alt="Overview: everything waiting on you across all projects" width="100%">
</picture>

### 4. Work lives on a map, not at the bottom of a chat

Each task is a card. From left to right you see what’s in progress, what’s ready, what’s next and what comes later, with lines showing what waits for what. Switch to the by-person view (按人) and drag a card to another row to change its owner, or freeze it if it shouldn’t start yet. Several chats can push the same project forward, and a task claimed by one won’t be repeated by another.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/flow-dark.webp">
  <img src="docs/flow.webp" alt="Task map: in progress, next and later from left to right, with finished work tucked away on the left" width="100%">
</picture>

### 5. Nobody signs off their own work

Every coding role works in an isolated copy that is merged only after it passes. The project manager checks it against the agreed criteria, and bigger changes go to the reviewer, who blocks only what would really hurt and leaves the rest as suggestions. Work goes back at most twice by default. If they still disagree, the disagreement comes to you.

## Park it at the edge of your screen

<img src="docs/sidebar.en.webp" alt="A pill at the screen edge shows what needs you, who is working and how much quota is left; open it to reply" width="100%">

## Meet the team

- **Running things**: the **project manager** plans, assigns and signs off, with a **secretary** to help check work when it gets busy. With several projects open, you can talk only to the **chief secretary**, who carries messages between them.
- **Building software**: the **front-end designer** sets the look, the **front-end engineer** builds the pages, the **back-end engineer** and **back-end partner** build the back end, and the **sage** steps in only for the big architectural calls.
- **Research and writing**: the **researcher** finds sources, the **fact-checker** goes through them one by one, the **ideas lead** pitches plans and picks holes in them, the **editor** sets the angle, and the **copywriter** makes it plain to anyone.
- **Safety net**: the **reviewer** guards the merge, the **stand-in** takes over for whoever is down, and the **CFO** reports usage and points at the waste.

For a hard call, pull several roles into the **meeting room**. You get minutes afterwards, and the items you tick go straight onto the task map.

<details>
<summary><b>See what they look like</b></summary>
<br>

<table>
<tr>
<td align="center" width="300"><img src="docs/team/pm.webp" width="84" alt="Project manager"><br><b>Project manager</b><br><sub>The only one you talk to.<br>Plans, assigns, signs off</sub></td>
<td align="center" width="300"><img src="docs/team/sage.webp" width="84" alt="Sage"><br><b>Sage</b><br><sub>Architecture and long-term<br>trade-offs, big calls only</sub></td>
<td align="center" width="300"><img src="docs/team/editor.webp" width="84" alt="Editor"><br><b>Editor</b><br><sub>Sets the angle,<br>reviews the drafts</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/designer.webp" width="84" alt="Front-end designer"><br><b>Front-end designer</b><br><sub>How it looks and feels</sub></td>
<td align="center" width="300"><img src="docs/team/frontend.webp" width="84" alt="Front-end engineer"><br><b>Front-end engineer</b><br><sub>Turns designs into pages</sub></td>
<td align="center" width="300"><img src="docs/team/backend.webp" width="84" alt="Back-end engineer"><br><b>Back-end engineer</b><br><sub>Back end, data, debugging</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/partner.webp" width="84" alt="Back-end partner"><br><b>Back-end partner</b><br><sub>Shares the coding load</sub></td>
<td align="center" width="300"><img src="docs/team/reviewer.webp" width="84" alt="Reviewer"><br><b>Reviewer</b><br><sub>Guards the merge, blocks only<br>what would really hurt</sub></td>
<td align="center" width="300"><img src="docs/team/checker.webp" width="84" alt="Fact-checker"><br><b>Fact-checker</b><br><sub>Checks every fact,<br>number and date</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/research.webp" width="84" alt="Researcher"><br><b>Researcher</b><br><sub>Answers with sources,<br>or says there are none</sub></td>
<td align="center" width="300"><img src="docs/team/ideas.webp" width="84" alt="Ideas lead"><br><b>Ideas lead</b><br><sub>Pitches its own plans,<br>pokes holes in yours</sub></td>
<td align="center" width="300"><img src="docs/team/copywriter.webp" width="84" alt="Copywriter"><br><b>Copywriter</b><br><sub>Makes it plain<br>to anyone</sub></td>
</tr>
<tr>
<td align="center" width="300"><img src="docs/team/cfo.webp" width="84" alt="CFO"><br><b>CFO</b><br><sub>Reports usage and<br>points at the waste</sub></td>
<td align="center" width="300"><img src="docs/team/secretary.webp" width="84" alt="Secretary, chief secretary"><br><b>Secretary, chief secretary</b><br><sub>Helps check work, carries<br>messages between projects</sub></td>
<td align="center" width="300"><img src="docs/team/temp.webp" width="84" alt="Stand-in"><br><b>Stand-in</b><br><sub>Picks up for whoever<br>is down or too busy</sub></td>
</tr>
</table>

</details>

Names, models, job descriptions and portraits can all be changed, and you can add roles of your own.

<div align="right"><a href="#readme-top">Back to top ↑</a></div>

## Quick start

You’ll need:

- A Mac, or a Windows 10 1809 (Build 17763) / Windows 11 PC (Windows support is currently in **beta**, runs natively without WSL).
- The [Claude desktop app](https://claude.com/download) and a Claude subscription. Claude Code plays the project manager.
- Codex (sign in with ChatGPT) and Antigravity (sign in with Google) are recommended. On first use, ZhongKong automatically disables either tool if it’s missing or signed out. Once you install it and sign in, click Check again (重新检查) to enable it automatically.

### Mac

Install [Homebrew](https://brew.sh) and Git first.

**Step 1: download and install.** The script checks for Node.js and the three command-line tools, and asks before installing anything.

```bash
mkdir -p ~/Documents/General && cd ~/Documents/General
git clone https://github.com/SenmuuuuW/zhongkong.git _zhongkong
cp -n _zhongkong/templates/主控规则.md CLAUDE.md
bash _zhongkong/安装.command
```

If `General` already has a `CLAUDE.md`, the third line skips it and you’ll need to merge in the contents of `主控规则.md` yourself.

**Step 2: sign in once to each.** In a terminal, run the ones you installed: `claude`, `codex login`, `agy`. If a command isn’t found, check that `~/.local/bin` is in your `PATH`.

**Step 3: open ZhongKong.** Double-click `_zhongkong/启动中控.command`. Your browser opens `http://127.0.0.1:7788`.

### Windows (beta)

**Step 1: get Git and clone the repo.** Install Git first: run `winget install Git.Git` in PowerShell, or download it from [git-scm.com](https://git-scm.com), then open a new window. Keep the folder out of OneDrive and keep the path under 80 characters (for example `%USERPROFILE%\General\_zhongkong`). Then run:

```powershell
mkdir $HOME\General -Force; cd $HOME\General
git clone https://github.com/SenmuuuuW/zhongkong.git _zhongkong
if (!(Test-Path CLAUDE.md)) { Copy-Item _zhongkong\templates\主控规则.md CLAUDE.md }
```

If `General` already has a `CLAUDE.md`, the third line skips it and you’ll need to merge in the contents of `主控规则.md` yourself.

**Step 2: install.** Double-click `_zhongkong\安装.cmd`. It checks Node.js and the three command-line tools, asks before installing anything, and offers to add `_zhongkong\bin` to your user `PATH` (takes effect in new terminal windows).

**Step 3: sign in once to each.** In a new terminal window, run the ones you installed: `claude`, `codex login`, `agy` (or `agy login`).

**Step 4: open ZhongKong.** Double-click `_zhongkong\启动中控.cmd`. Your browser opens `http://127.0.0.1:7788`.

### Start talking

Click “＋” in the left column to create a project, open that folder in the **Code** tab of the Claude desktop app, and start talking.

> [!TIP]
> For the standalone desktop app and the pill at the screen edge: on Mac, double-click `_zhongkong/打包Mac软件.command` (the first run downloads Electron). On Windows, it is in the Windows zip on [Releases](https://github.com/SenmuuuuW/zhongkong/releases/latest): double-click the file that starts with `ZhongKong-Setup`. To build your own, run `npm install` and `npm run build:win` inside `mac/`; it outputs `mac/dist/ZhongKong-Setup-0.2.0.exe`. You can add an existing project without moving it. To write code in it, the folder has to be a Git repository with at least one commit.

## How it works

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontSize": "15px", "lineColor": "#8a93c8", "primaryColor": "#1b1e38", "primaryTextColor": "#f2f3fb", "primaryBorderColor": "#6f7dff", "clusterBkg": "transparent", "clusterBorder": "#8a93c8", "titleColor": "#8a93c8", "edgeLabelBackground": "#262a4a", "tertiaryTextColor": "#f2f3fb"}}}%%
flowchart TB
  you(["You"]) -- "talk, decide" --> pm["Project manager<br/>Claude desktop app"]
  you -- "see it all, reply in a click" --> ui["Web page · Desktop app · pill"]
  pm -- "assign" --> team
  subgraph team ["Roles at work"]
    direction LR
    a["Claude Code"] ~~~ b["Codex"] ~~~ c["Antigravity"]
  end
  ui <--> server["ZhongKong<br/>127.0.0.1:7788"]
  server <--> state[("state/<br/>local files")]
  team -- "write code" --> copy["Isolated copy<br/>Git worktree"]
  team -- "progress, results" --> state
  copy -- "merged once it passes" --> repo["Your project"]
  pm <-. "tasks, results, your replies" .-> state
  classDef hot fill:#ee5a24,stroke:#ffb067,color:#ffffff
  classDef vio fill:#6a3fe0,stroke:#a9b6ff,color:#ffffff
  class you,repo hot
  class pm,server vio
```

- **No remote server, no database.** The back end listens only on your own machine and uses only Node.js built-in modules. ZhongKong’s own task map, job records and decisions are plain files in `_zhongkong/state/`, and any roles you’ve edited are in `roles.json`. None of them go into the repository.
- **Connects by itself.** It adds a few hooks to `~/.claude/settings.json` so new chats know about ZhongKong. Your existing settings stay as they are.
- **Where data goes.** ZhongKong itself doesn’t upload usage analytics. A task brief goes to whichever AI takes the job. For a meeting, recent chats and the task map are summarised for the roles taking part. For the daily report, totalled usage figures go to the CFO and the copywriter. All of this is handled under the terms of Claude Code, Codex or Antigravity.

## FAQ

<details>
<summary><b>Does it cost extra?</b></summary>
<br>

ZhongKong itself is free. If you sign in as described in Quick start, it uses the quota you already have in each account, with no separate API keys. If your command-line tools are already set up with an API key, they bill the way that setup says. Several AIs working together will use quota faster; the usage page shows where it went.

</details>

<details>
<summary><b>Can I use it with only Claude Code?</b></summary>
<br>

Yes. If you start with just Claude Code, ZhongKong automatically disables Codex and Antigravity and assigns their roles to Claude Code. You lose the relay, though: when its quota runs out, there is nobody to take over.

</details>

<details>
<summary><b>Could it break my code?</b></summary>
<br>

Coding roles only edit isolated copies, and ZhongKong merges them once they pass. It records the version from before the merge, so you can undo it under decisions on the Records page (记录 → 决定记录). The project manager does make very small edits directly, such as one word or one config value.

</details>

<details>
<summary><b>If I close ZhongKong, does the work stop?</b></summary>
<br>

Jobs that have started keep going. Each one is its own process, so closing the page or the back end doesn’t stop it, and the result is saved on your machine. While the back end is off, queued jobs don’t start, meetings are cut short, and reminders and scheduled reports wait until you open it again.

</details>

<details>
<summary><b>Windows or Linux?</b></summary>
<br>

Windows 10/11 works natively (no WSL) and is currently in **beta**. On GitHub’s Windows runners, automated tests, the install and start scripts, the packaged app, system notifications, the Recycle Bin, the folder picker and conversation hooks have all passed. A full end-to-end dispatch on a real Windows PC signed in to all three accounts has **not been verified yet**.

The installer is on [Releases](https://github.com/SenmuuuuW/zhongkong/releases/latest): download the Windows zip and follow the note inside (in Chinese; the steps match Quick start). It is unsigned, so Windows may show a security warning the first time.

Linux and WSL are not supported.

</details>

<details>
<summary><b>Something’s off. Where do I look?</b></summary>
<br>

Start with Settings → System check (设置 → 系统检查). It covers models, quota data, the daily report and failed jobs, and says how to fix each. For anything else, see [troubleshooting in the user guide](使用说明.md#出问题时) (in Chinese).

</details>

<details>
<summary><b>Is there an English interface?</b></summary>
<br>

Not yet. The interface, role names and docs are in Chinese. Only this page has been translated.

</details>

## Docs

All in Chinese for now.

| Document | What’s in it |
| --- | --- |
| [User guide](使用说明.md) | Every page, plus what happens with quota, network drops and swaps |
| [What’s new since I took over](接手以来的新功能.md) | What I’ve added since version 26, and why |
| [Developer notes](开发说明.md) | Modules, endpoints, data formats and tests |

## Origins and thanks

The first version was made by [HowToBeAWafer](https://github.com/HowToBeAWafer). The three-way split, the roles and their portraits, the task map, the meeting room, the to-do inbox and the daily report all started there.

I took over at version 26 and made another 140 commits by version 56. The quota and network relay, three levels of decisions with undo, the chief secretary, several chats claiming tasks on one project, switching an AI off and saving line-ups, separate portraits for each AI, the pill, the overview and today’s page layout came after that.

Some of the rules for handing out work (reporting the evidence, no passing a job on, having several AIs do the same task to compare) are borrowed from [Agent Cast](https://github.com/KKKKhazix/khazix-skills/tree/main/agent-cast), an open-source project by 数字生命卡兹克 (KKKKhazix).

Claude Code, Codex, ChatGPT and Antigravity are trademarks of their respective owners. ZhongKong is an independent personal project with no connection to Anthropic, OpenAI or Google, and the portraits are personifications, not official characters.

## License

[MIT](LICENSE). Use it, change it, share it, sell it; just keep the copyright notice. Company names and logos belong to their owners and are not covered.

<br>

<div align="center">

<img src="docs/logo.svg" width="56" alt="ZhongKong">

**Talk to one. See them all.**

<a href="#readme-top">Back to top ↑</a>

</div>
