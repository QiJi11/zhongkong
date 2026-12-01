// 中控网页的后端：只监听本机，管项目、Claude 会话（tmux）、小 AI 工单和待处理
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as C from '../lib/core.mjs';
import { latestMainAction, projectFeed } from '../lib/feed.mjs';
import { acceptWebSocket } from './ws.mjs';

const APP = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(APP, 'public');
const MODULES = path.join(APP, 'node_modules');
const BRIDGE = path.join(APP, 'ptybridge.py');
const TMUX_CONF = path.join(APP, 'tmux.conf');
const ZK = path.join(C.ZK_HOME, 'lib', 'zk.mjs');
const AVATARS = path.join(C.ZK_HOME, 'avatars');
// 头像：avatars/library.json 是头像库（去掉背景的透明图）；职位没选头像时按背后的工具配默认的
function avatarLibrary() {
  const lib = C.readJSON(path.join(AVATARS, 'library.json'), {}) || {};
  const out = [];
  for (const [file, v] of Object.entries(lib)) {
    if (file.startsWith('_') || !v || !fs.existsSync(path.join(AVATARS, file))) continue;
    out.push({ file, name: v.name || file, engine: v.engine || null, url: `/avatars/${encodeURIComponent(file)}`, crop: { face: v.face || ['cover', 50, 20], card: v.card || ['cover', 50, 0] } });
  }
  return out;
}
function roleAvatar(r, lib) {
  if (r.image) {
    const hit = lib.find((x) => x.file === r.image);
    if (hit) return { url: hit.url, crop: hit.crop, custom: true };
    if (fs.existsSync(path.join(AVATARS, path.basename(r.image)))) {
      const f = r.focus ?? 20;
      return { url: `/avatars/${encodeURIComponent(path.basename(r.image))}`, crop: { face: ['cover', 50, f], card: ['cover', 50, f] }, custom: true };
    }
  }
  const d = lib.find((x) => x.engine === r.engine) || lib[0];
  return d ? { url: d.url, crop: d.crop, custom: false } : { url: null, crop: null, custom: false };
}

C.ensureDirs();
let cfg = C.loadConfig();
const PORT = Number(process.env.ZK_PORT || cfg.port || 7788);
// 版本号：启动脚本和 Mac 软件靠它认出还在跑的旧后台，换成新的
export const ZK_VERSION = '8';
const HOST = '127.0.0.1';
const TOKEN = crypto.randomBytes(16).toString('hex');
const TMUX = process.env.ZK_TMUX || cfg.tmux || 'tmux';
const PYTHON = process.env.ZK_PYTHON || cfg.python || 'python3';
const TMUX_SOCKET = process.env.ZK_TMUX_SOCKET || 'zhongkong';
const SETTINGS_FILE = path.join(C.STATE, 'claude-settings.json');

if (!/UTF-?8/i.test(process.env.LANG || '')) process.env.LANG = 'en_US.UTF-8';

// ---------- tmux ----------
const tmuxArgs = (...a) => ['-L', TMUX_SOCKET, '-f', TMUX_CONF, ...a];
function tmux(args, input) {
  return spawnSync(TMUX, tmuxArgs(...args), { encoding: 'utf8', input });
}
function liveSessions() {
  const r = tmux(['list-sessions', '-F', '#{session_name}']);
  return new Set(r.status === 0 ? r.stdout.split('\n').filter(Boolean) : []);
}
const sessionAlive = (name) => tmux(['has-session', '-t', `=${name}`]).status === 0;

// 中控开的对话额外带上：批准请求变成网页里的卡片（网页没开就照常在终端里问）。
// 其余设置（派活命令、状态钩子、中文）在每个项目的 .claude/settings.local.json 里，见 core.mjs 的 writeProjectSettings。
function writeClaudeSettings() {
  const zk = path.join(C.BIN, 'zk');
  C.writeJSON(SETTINGS_FILE, {
    hooks: {
      PermissionRequest: [{ hooks: [{ type: 'command', command: `${C.shQuote(zk)} hook permission-request`, timeout: 600 }] }],
    },
  });
}

function startSession(p, mode) {
  if (sessionAlive(p.session)) return;
  cfg = C.loadConfig();
  writeClaudeSettings();
  const c = cfg.claude;
  // 主控职位上设的模型优先，没设就用 config.json 里的
  const main = C.loadRoles().find((r) => r.main && r.engine === 'claude');
  const parts = [c.command, '--model', main?.model || c.model, '--settings', SETTINGS_FILE];
  if (mode === 'continue') parts.push('--continue');
  parts.push(...(c.extraArgs || []));
  // tmux 会用启动它的进程的 PATH 覆盖 -e PATH，所以在会话里自己设
  const inner =
    `PATH=${C.shQuote(C.BIN)}:"$PATH"; export PATH; ` +
    parts.map(C.shQuote).join(' ') +
    '; code=$?; echo; echo "【中控】Claude 已退出（退出码 ${code}）。回到中控点「开始新对话」就能重开。"; read _';
  const r = tmux([
    'new-session',
    '-d',
    '-s',
    p.session,
    '-x',
    '200',
    '-y',
    '50',
    '-c',
    p.dir,
    '-e',
    `ZK_PROJECT=${p.name}`,
    '-e',
    // 没有 UTF-8 的 LANG 时中文会乱码（比如从程序坞打开软件时就没有）
    `LANG=${/utf-?8/i.test(process.env.LANG || '') ? process.env.LANG : 'en_US.UTF-8'}`,
    '/bin/sh',
    '-c',
    inner,
  ]);
  if (r.status !== 0) throw new Error('启动失败：' + (r.stderr || r.stdout || `${TMUX} 装了吗？`).trim());
  // 新会话从「空闲」开始，清掉上一个会话留下的等待状态
  C.appendEvent({ event: 'start', project: p.name });
  C.resolveInbox(`claude-wait:${p.name}`);
}

function sendToSession(p, text) {
  if (!sessionAlive(p.session)) throw new Error('Claude 还没启动');
  const l = tmux(['load-buffer', '-b', 'zkin', '-'], text);
  if (l.status !== 0) throw new Error(l.stderr);
  tmux(['paste-buffer', '-p', '-d', '-b', 'zkin', '-t', p.session]);
  setTimeout(() => tmux(['send-keys', '-t', p.session, 'Enter']), 150);
}

// ---------- 终端里的选择菜单 ----------
// Claude Code 有时停在选择菜单上等人选（第一次进文件夹问要不要信任、权限确认、设置报错……），
// 对话记录里看不到。读出终端画面，认出菜单，交给网页显示成卡片。
const MARK = /^\s*[❯›]\s+(\S.*?)\s*$/; // 当前选中的那一项前面的箭头
const BORDER = /^[\s╭╮╰╯─━┌┐└┘═│┃]+$/;
function paneLines(p) {
  if (!sessionAlive(p.session)) return null;
  const r = tmux(['capture-pane', '-p', '-J', '-t', p.session]);
  if (r.status !== 0) return null;
  const lines = r.stdout.split('\n').map((l) => l.replace(/^\s*[│┃]\s?/, '').replace(/\s*[│┃]\s*$/, '').replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}
// Claude 已经退出、会话停在「已退出，按回车关闭」那一行
export function exitedText(lines) {
  if (!lines) return null;
  const rest = lines.filter((l) => l.trim() && !BORDER.test(l));
  if (!rest.length || !rest[rest.length - 1].includes('Claude 已退出')) return null;
  return rest.slice(-6).join('\n');
}
// 选择菜单有两种样子：
//   ❯ 1. Yes                 （带编号）
//     2. No
//   ❯ No, exit               （不带编号，靠底下的 Enter to confirm 提示认出来）
//     Yes, I trust this folder
export function findMenu(lines) {
  if (!lines || exitedText(lines)) return null;
  const tail = lines.slice(-40);
  let mi = -1;
  for (let i = tail.length - 1; i >= Math.max(0, tail.length - 25); i--)
    if (MARK.test(tail[i])) {
      mi = i;
      break;
    }
  if (mi < 0) return null;
  const col = tail[mi].indexOf(tail[mi].match(MARK)[1]); // 选项文字从第几列开始
  const indent = (l) => l.length - l.trimStart().length;
  const isOpt = (l) => l.trim() && !MARK.test(l) && Math.abs(indent(l) - col) <= 1;
  let start = mi;
  let end = mi;
  while (start > 0 && isOpt(tail[start - 1])) start--;
  while (end < tail.length - 1 && isOpt(tail[end + 1])) end++;
  const block = tail.slice(start, end + 1);
  if (block.length < 2) return null;
  const after = tail
    .slice(end + 1)
    .map((l) => l.trim())
    .filter((l) => l && !BORDER.test(l));
  // 菜单得在画面最下面（下面最多还有几行提示）
  if (after.length > 4) return null;
  const numbered = block.every((l, i) => new RegExp(`^\\s*(?:[❯›]\\s+)?${i + 1}[.)]\\s`).test(l));
  if (!numbered && !/enter to (confirm|select)|esc to (cancel|exit)|↑|↓/i.test(after.join(' '))) return null;
  const options = block.map((l, i) => {
    const sel = MARK.test(l);
    const label = (sel ? l.match(MARK)[1] : l.trim()).replace(/^\d{1,2}[.)]\s+/, '');
    return { n: i + 1, label, selected: sel };
  });
  const q = [];
  for (let i = start - 1; i >= 0 && q.length < 14; i--) {
    const t = tail[i];
    if (BORDER.test(t) && t.trim()) break;
    if (!t.trim()) {
      if (q.length && q[0] !== '') q.unshift('');
      continue;
    }
    q.unshift(t.trim());
  }
  while (q[0] === '') q.shift();
  const footer = tail
    .slice(end + 1)
    .map((l) => l.trim())
    .filter((l) => l && !BORDER.test(l));
  return { question: q.join('\n'), options, footer: footer.join(' ') };
}
// 会话开了，但 Claude 还没真正进入对话（SessionStart 钩子没来）
function notStartedFor(p) {
  const last = C.recentEvents().findLast((e) => e.project === p.name && isSessionEvent(e));
  if (!last || last.event !== 'start' || last.session) return 0;
  return Date.now() - last.t;
}

// ---------- 状态 ----------
const STATE_OF_EVENT = { prompt: 'working', stop: 'idle', start: 'idle', end: 'idle', idle: 'idle', permission: 'needs' };

function isSessionEvent(e) {
  return e.event === 'notification' || Object.hasOwn(STATE_OF_EVENT, e.event);
}

function snapshotState() {
  cfg = C.loadConfig();
  const live = liveSessions();
  const events = C.recentEvents().filter(isSessionEvent);
  const transcripts = lastTranscripts(events);
  const lastByProject = new Map();
  for (const e of events) if (e.project) lastByProject.set(e.project, e);
  const jobs = C.listJobs(200);
  const contexts = claudeContexts();
  const lib = avatarLibrary();
  const projects = C.listProjects().map((p) => {
    let state = 'off';
    let since = null;
    let message = '';
    if (live.has(p.session)) {
      const e = lastByProject.get(p.name);
      state = 'idle';
      if (e) {
        since = e.t;
        if (e.event === 'notification') state = e.waitKind === 'permission' ? 'needs' : 'idle';
        else state = STATE_OF_EVENT[e.event] || 'idle';
        if (state === 'needs') message = e.message || '';
      }
      // 看一眼终端：Claude 退出了，或者停在选择菜单上
      const lines = paneLines(p);
      if (exitedText(lines)) state = 'exited';
      else if (findMenu(lines)) {
        state = 'needs';
        message = 'Claude 在终端里等你选';
      }
    } else {
      // 在桌面软件里开的对话：没有中控的终端，只能看钩子报上来的最后一件事；对话结束了就算没在运行
      const e = lastByProject.get(p.name);
      if (e && e.event !== 'end') {
        since = e.t;
        state = e.event === 'notification' ? (e.waitKind === 'permission' ? 'needs' : 'idle') : STATE_OF_EVENT[e.event] || 'idle';
        if (state === 'needs') message = e.message || '';
      }
    }
    return {
      ...p,
      state,
      since,
      message,
      mainAction: state === 'working' ? mainActionFor(p, transcripts) : null,
      runningJobs: jobs.filter((j) => j.project === p.name && j.status === 'running').length,
      context: contexts[p.name] || null,
    };
  });
  return {
    now: Date.now(),
    projects,
    jobs: jobs.map((j) => ({ ...j, task: j.task?.length > 4000 ? j.task.slice(0, 4000) + '…' : j.task })),
    inbox: C.listInbox(),
    permissions: C.listPermissions(),
    archived: C.listArchived(),
    roles: C.loadRoles().map((r) => {
      const av = roleAvatar(r, lib);
      return {
        ...r,
        readOnly: C.roleReadOnly(r),
        engineLabel: C.ENGINES[r.engine].label,
        modeLabel: C.MODE_LABEL[r.mode],
        avatarUrl: av.url,
        crop: av.crop,
        customAvatar: av.custom,
      };
    }),
    avatarLibrary: lib,
    ...skillsState(),
    engines: C.ENGINES,
    usage: { claude: claudeUsage(), codex: codexUsage(), gemini: null },
    models: {
      claude: cfg.claude.model,
      codexWrite: cfg.codex.write.model,
      codexReview: cfg.codex.review.model,
      gemini: cfg.gemini.model,
    },
    setupOk: fs.existsSync(path.join(MODULES, '@xterm', 'xterm', 'lib', 'xterm.js')),
  };
}

// 技能库：页面只要名字、说明和编号，不给本机路径
function skillsState() {
  const { skills, missing } = C.skillLibrary();
  return { skills: skills.map(({ id, name, description }) => ({ id, name, description })), skillsMissing: missing };
}

function findProject(name) {
  return C.listProjects().find((p) => p.name === name) || null;
}

function runZk(args) {
  const r = spawnSync(process.execPath, [ZK, ...args], { encoding: 'utf8', env: process.env });
  return { ok: r.status === 0, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

function jobDiff(job) {
  if (job.mode === 'review' && job.diffFile) return C.readText(job.diffFile, '（diff 文件不见了）');
  if (job.worktree && fs.existsSync(job.worktree)) {
    const tracked = C.git(job.worktree, ['diff', 'HEAD']).out;
    const untracked = C.git(job.worktree, ['ls-files', '--others', '--exclude-standard']).out.split('\n').filter(Boolean);
    let extra = '';
    for (const f of untracked.slice(0, 50)) extra += '\n' + C.git(job.worktree, ['diff', '--no-index', '--', '/dev/null', f]).out;
    return (tracked + extra).trim() || '（没有改动）';
  }
  if (job.outcome === 'adopted') return '（已经采纳合并了，去项目的 git 记录里看）';
  return '（没有可看的改动）';
}

// ---------- Claude 会话记录：读出来变成对话 ----------
const HOME = process.env.HOME || '';

// ---------- 额度 ----------
// Claude：状态栏命令写下的官方数据（5 小时、7 天）
function claudeUsage() {
  const u = C.readJSON(path.join(C.STATE, 'usage-claude.json'), null);
  if (!u?.rate_limits) return null;
  const win = (w) => (w && w.used_percentage != null ? { used: w.used_percentage, resetsAt: w.resets_at ? w.resets_at * 1000 : null } : null);
  return { updated: u.updated || u.t, short: win(u.rate_limits.five_hour), long: win(u.rate_limits.seven_day), shortLabel: '5 小时', longLabel: '7 天' };
}
function claudeContexts() {
  return C.readJSON(path.join(C.STATE, 'usage-claude.json'), {})?.contexts || {};
}

// Codex：它在本地会话记录里记的额度（token_count 事件里的 rate_limits）
let codexCache = { t: 0, v: null };
function codexRolloutFiles() {
  const base = path.join(HOME, '.codex', 'sessions');
  const files = [];
  const dirs = (d) => {
    try {
      return fs.readdirSync(d).filter((x) => /^\d+$/.test(x)).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const y of dirs(base).slice(0, 2))
    for (const m of dirs(path.join(base, y)).slice(0, 2))
      for (const d of dirs(path.join(base, y, m)).slice(0, 3)) {
        const dir = path.join(base, y, m, d);
        try {
          for (const f of fs.readdirSync(dir))
            if (/^rollout-.*\.jsonl(\.zst)?$/.test(f)) files.push({ f: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs });
        } catch {}
      }
  return files.sort((a, b) => b.m - a.m).slice(0, 6);
}
function readRollout(file) {
  const raw = fs.readFileSync(file);
  if (!file.endsWith('.zst')) return raw.toString('utf8');
  // 新版 Codex 会把记录压缩成 .zst；较新的 Node 自带解压
  if (zlib.zstdDecompressSync) return zlib.zstdDecompressSync(raw).toString('utf8');
  return '';
}
function codexUsage() {
  if (Date.now() - codexCache.t < 15000) return codexCache.v;
  let v = null;
  try {
    for (const { f, m } of codexRolloutFiles()) {
      const lines = readRollout(f).split('\n');
      for (let i = lines.length - 1; i >= 0 && !v; i--) {
        if (!lines[i].includes('rate_limits')) continue;
        try {
          const o = JSON.parse(lines[i]);
          const rl = o.payload?.rate_limits || o.rate_limits || o.msg?.rate_limits;
          if (rl?.primary || rl?.secondary) {
            const win = (w) => (w && w.used_percent != null ? { used: w.used_percent, resetsAt: w.resets_at ? w.resets_at * 1000 : null, minutes: w.window_minutes } : null);
            const label = (w, d) => (w?.window_minutes ? (w.window_minutes >= 1440 ? `${Math.round(w.window_minutes / 1440)} 天` : `${Math.round(w.window_minutes / 60)} 小时`) : d);
            v = {
              updated: o.timestamp ? new Date(o.timestamp).getTime() : m,
              short: win(rl.primary),
              long: win(rl.secondary),
              shortLabel: label(rl.primary, '5 小时'),
              longLabel: label(rl.secondary, '每周'),
            };
          }
        } catch {}
      }
      if (v) break;
    }
  } catch {}
  codexCache = { t: Date.now(), v };
  return v;
}

function lastTranscripts(events = C.recentEvents()) {
  const map = new Map();
  for (const e of events) if (e.project && e.transcript) map.set(e.project, e.transcript);
  return map;
}

function transcriptFor(p, known) {
  const fromHook = known.get(p.name);
  if (fromHook && fs.existsSync(fromHook)) return fromHook;
  // 还没收到钩子：按 Claude Code 的目录规则找这个项目最新的会话记录
  const dir = path.join(HOME, '.claude', 'projects', p.dir.replace(/[^a-zA-Z0-9]/g, '-'));
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    return files[0]?.f || null;
  } catch {
    return null;
  }
}

const mainActions = new Map();
function mainActionFor(p, known) {
  const file = transcriptFor(p, known);
  if (!file) return null;
  try {
    const { size, mtimeMs } = fs.statSync(file);
    const cached = mainActions.get(p.name);
    if (cached?.file === file && cached.size === size && cached.mtimeMs === mtimeMs) return cached.action;
    const action = latestMainAction(C.readTail(file, 64 * 1024, size));
    mainActions.set(p.name, { file, size, mtimeMs, action });
    return action;
  } catch {
    return null;
  }
}

const cap = (s, n) => (s.length > n ? s.slice(0, n) + `\n…（后面还有 ${s.length - n} 个字）` : s);

function blockText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[图片]' : ''))
      .filter(Boolean)
      .join('\n');
  return '';
}

function userTextEntries(raw, t) {
  let s = String(raw || '');
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!s) return [];
  if (s.startsWith('<local-command-caveat>') || s.startsWith('Caveat: The messages below')) return [];
  const cmd = s.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (cmd) {
    const args = (s.match(/<command-args>([\s\S]*?)<\/command-args>/) || [])[1] || '';
    return [{ k: 'note', text: `运行了 ${cmd[1].trim()}${args.trim() ? ' ' + args.trim() : ''}`, t }];
  }
  const out = s.match(/<local-command-std(?:out|err)>([\s\S]*?)<\/local-command-std(?:out|err)>/);
  if (out) return out[1].trim() ? [{ k: 'note', text: cap(out[1].trim(), 2000), t }] : [];
  if (/^\[Request interrupted by user/.test(s)) return [{ k: 'note', text: '你打断了这一轮', t }];
  return [{ k: 'user', text: s, t }];
}

export function parseTranscript(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || o.isSidechain) continue;
    const t = o.timestamp || null;
    if (o.type === 'user') {
      if (o.isMeta || o.isCompactSummary) continue;
      const c = o.message?.content;
      if (typeof c === 'string') entries.push(...userTextEntries(c, t));
      else if (Array.isArray(c)) {
        for (const b of c) {
          if (b?.type === 'text') entries.push(...userTextEntries(b.text, t));
          else if (b?.type === 'image') entries.push({ k: 'user', text: '[图片]', t });
          else if (b?.type === 'tool_result')
            entries.push({ k: 'result', toolId: b.tool_use_id, text: cap(blockText(b.content), 6000), error: !!b.is_error, t });
        }
      }
    } else if (o.type === 'assistant') {
      const c = o.message?.content;
      if (typeof c === 'string') {
        if (c.trim()) entries.push({ k: 'text', text: c, t });
        continue;
      }
      if (!Array.isArray(c)) continue;
      for (const b of c) {
        // 思考过程不显示（没法保证是中文）
        if (b?.type === 'text' && b.text?.trim()) entries.push({ k: 'text', text: b.text, t });
        else if (b?.type === 'tool_use') entries.push({ k: 'tool', id: b.id, name: b.name, input: b.input || {}, t });
      }
    } else if (o.type === 'system' && !o.isMeta) {
      if (o.subtype === 'compact_boundary') entries.push({ k: 'note', text: '对话太长，Claude 压缩了前面的内容', t });
      else if (typeof o.content === 'string' && o.content.trim() && o.level !== 'debug') entries.push({ k: 'note', text: cap(o.content.trim(), 800), t });
    }
  }
  return entries;
}

function readTranscript(file, from) {
  const st = fs.statSync(file);
  let start = Math.max(0, Math.min(from, st.size));
  let truncated = false;
  if (start === 0 && st.size > 1536 * 1024) {
    start = st.size - 1536 * 1024;
    truncated = true;
  }
  const len = Math.min(st.size - start, 4 * 1024 * 1024);
  if (len <= 0) return { entries: [], next: start, truncated };
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  fs.readSync(fd, buf, 0, len, start);
  fs.closeSync(fd);
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { entries: [], next: start, truncated };
  const complete = buf.subarray(0, lastNl + 1).toString('utf8');
  const body = truncated ? complete.slice(complete.indexOf('\n') + 1) : complete;
  return { entries: parseTranscript(body), next: start + lastNl + 1, truncated };
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};
const VENDOR = {
  '/vendor/xterm.js': path.join(MODULES, '@xterm', 'xterm', 'lib', 'xterm.js'),
  '/vendor/xterm.css': path.join(MODULES, '@xterm', 'xterm', 'css', 'xterm.css'),
  '/vendor/addon-fit.js': path.join(MODULES, '@xterm', 'addon-fit', 'lib', 'addon-fit.js'),
};

const okHosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const okOrigins = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);
const hostOk = (req) => okHosts.has(String(req.headers.host || ''));
const originOk = (req) => !req.headers.origin || okOrigins.has(req.headers.origin);

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (d) => {
      s += d;
      if (s.length > 12 * 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(s ? JSON.parse(s) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function serveFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, '没找到', 'text/plain; charset=utf-8');
    send(res, 200, data, type || MIME[path.extname(file)] || 'application/octet-stream');
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['api', ...]
  const method = req.method;
  const body = method === 'POST' ? await readBody(req) : {};

  if (method === 'GET' && parts[1] === 'state') {
    // 网页在看：批准请求可以在网页里处理
    if (url.searchParams.get('visible') !== '0') C.touchHeartbeat();
    return send(res, 200, snapshotState());
  }

  if (parts[1] === 'roles' && method === 'POST' && !parts[2]) {
    return send(res, 200, { roles: C.saveRoles(body.roles) });
  }
  // 换头像：选头像库里的（body.library）、上传（body.dataUrl）、恢复默认（body.reset）
  if (parts[1] === 'roles' && parts[2] && parts[3] === 'avatar' && method === 'POST') {
    const roles = C.loadRoles();
    const r = roles.find((x) => x.id === parts[2]);
    if (!r) return send(res, 404, { error: '没有这个职位' });
    if (body.reset) {
      delete r.image;
      delete r.focus;
    } else if (body.library) {
      if (!avatarLibrary().some((x) => x.file === body.library)) return send(res, 400, { error: '头像库里没有这张' });
      r.image = body.library;
      delete r.focus;
    } else if (body.dataUrl) {
      const m = String(body.dataUrl).match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/);
      if (!m) return send(res, 400, { error: '只支持 png、jpg、webp、gif 图片' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 8 * 1024 * 1024) return send(res, 400, { error: '图片太大了（最多 8MB）' });
      fs.mkdirSync(AVATARS, { recursive: true });
      const file = `role-${r.id.replace(/[^a-zA-Z0-9_-]/g, '')}-${Date.now()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
      fs.writeFileSync(path.join(AVATARS, file), buf);
      r.image = file;
    }
    if (body.focus != null) r.focus = Math.max(0, Math.min(100, Number(body.focus) || 0));
    return send(res, 200, { roles: C.saveRoles(roles) });
  }

  // 技能库：在访达里打开（没有就先建好）、把一个技能移到废纸篓（职位上的勾选一起去掉）
  if (parts[1] === 'skills' && method === 'POST') {
    if (parts[2] === 'open' && !parts[3]) {
      fs.mkdirSync(C.SKILLS, { recursive: true });
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [C.SKILLS], { stdio: 'ignore', detached: true }).unref();
      return send(res, 200, { ok: true });
    }
    if (parts[2] === 'trash' && body.id) return send(res, 200, C.trashSkill(String(body.id)));
  }

  // 归档里的项目：恢复、彻底删除（移到废纸篓）
  if (parts[1] === 'archived' && parts[2] && method === 'POST') {
    if (parts[3] === 'restore') return send(res, 200, { name: C.restoreArchived(parts[2]) });
    if (parts[3] === 'delete') return send(res, 200, C.trashProject(parts[2], true));
  }

  if (parts[1] === 'permissions' && parts[2] && method === 'POST') {
    const item = C.decidePermission(parts[2], String(body.decision || ''));
    return send(res, 200, item);
  }

  if (parts[1] === 'projects') {
    if (method === 'POST' && parts.length === 2) {
      const p = C.createProject(body.name, body.type, body.desc || '');
      return send(res, 200, p);
    }
    const p = findProject(parts[2]);
    if (!p) return send(res, 404, { error: '没有这个项目' });
    const action = parts[3];
    if (method === 'GET' && action === 'feed') {
      const events = projectFeed(C.recentEvents(2 * 1024 * 1024), p.name, url.searchParams.get('limit'));
      return send(res, 200, { events });
    }
    if (method === 'POST' && action === 'start') {
      // Claude 已经退出、会话只剩「已退出」那一行时，先关掉再重开
      if (sessionAlive(p.session) && exitedText(paneLines(p))) tmux(['kill-session', '-t', `=${p.session}`]);
      startSession(p, body.mode);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'stop') {
      tmux(['kill-session', '-t', `=${p.session}`]);
      C.appendEvent({ event: 'end', project: p.name });
      C.resolveInbox(`claude-wait:${p.name}`);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'send') {
      const text = String(body.text || '');
      if (!text.trim()) return send(res, 400, { error: '消息不能为空' });
      // 发过去的字和回车会被菜单吃掉（回车可能直接选中默认项），这几种时候先不发
      const lines = paneLines(p);
      if (exitedText(lines)) return send(res, 409, { error: 'Claude 已经退出了，先点「开始新对话」' });
      if (findMenu(lines)) return send(res, 409, { error: 'Claude 在终端里等你选，先在对话里的卡片上选好再发' });
      const ns = notStartedFor(p);
      if (ns > 0 && ns < 20000) return send(res, 409, { error: 'Claude 还在启动，等几秒再发' });
      sendToSession(p, text);
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && (action === 'archive' || action === 'delete')) {
      if (sessionAlive(p.session)) tmux(['kill-session', '-t', `=${p.session}`]);
      C.appendEvent({ event: 'end', project: p.name });
      C.resolveInbox(`claude-wait:${p.name}`);
      if (action === 'archive') return send(res, 200, { where: C.archiveProject(p.name) });
      const r = C.trashProject(p.name);
      C.clearTasks(p.name);
      return send(res, 200, r);
    }
    if (method === 'GET' && action === 'info') {
      const branch = C.git(p.dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      return send(res, 200, { dir: p.dir, branch: branch.ok ? branch.out : null, home: HOME });
    }
    if (method === 'POST' && action === 'interrupt') {
      if (sessionAlive(p.session)) tmux(['send-keys', '-t', p.session, 'Escape']);
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && action === 'chat') {
      // 终端画面：有选择菜单就带上；会话开了却迟迟没进入对话，就带上最后几行让用户看到卡在哪
      const lines = paneLines(p);
      const exited = exitedText(lines);
      const menu = findMenu(lines);
      const screen = !menu && !exited && lines && notStartedFor(p) > 6000 ? lines.filter((l) => l.trim() && !BORDER.test(l)).slice(-12).join('\n') : null;
      const live = { menu, screen, exited };
      const file = transcriptFor(p, lastTranscripts());
      if (!file || !fs.existsSync(file)) return send(res, 200, { session: null, entries: [], next: 0, ...live });
      const asked = url.searchParams.get('session') || '';
      const reset = asked !== file;
      const from = reset ? 0 : Number(url.searchParams.get('from') || 0);
      return send(res, 200, { session: file, reset, ...readTranscript(file, from), ...live });
    }
    // 在终端的选择菜单里选一项：用上下键挪到那一项再回车（不靠数字键，各版本都一样）
    if (method === 'POST' && action === 'choose') {
      const menu = findMenu(paneLines(p));
      if (!menu) return send(res, 409, { error: '终端里已经没有要选的了' });
      const target = menu.options.findIndex((o) => o.n === Number(body.n));
      if (target < 0 || (body.label && menu.options[target].label !== body.label)) return send(res, 409, { error: '选项变了，刷新一下再选' });
      const cur = menu.options.findIndex((o) => o.selected);
      const key = target > cur ? 'Down' : 'Up';
      for (let i = 0; i < Math.abs(target - cur); i++) tmux(['send-keys', '-t', p.session, key]);
      setTimeout(() => tmux(['send-keys', '-t', p.session, 'Enter']), 150);
      return send(res, 200, { ok: true });
    }
    // 任务图
    if (method === 'GET' && action === 'tasks') {
      return send(res, 200, { type: p.type, tasks: C.loadTasks(p.name).tasks });
    }
    if (method === 'POST' && action === 'tasks' && !parts[4]) {
      const main = C.loadRoles().find((r) => r.main) || C.loadRoles()[0];
      return send(res, 200, C.addTask(p.name, { ...body, who: body.who || main.id, by: 'user' }));
    }
    if (method === 'POST' && action === 'tasks' && parts[4] && parts[5] === 'delete') {
      C.removeTask(p.name, parts[4], 'user');
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'tasks' && parts[4]) {
      const patch = {};
      for (const k of ['title', 'who', 'status', 'note', 'after']) if (body[k] !== undefined) patch[k] = body[k];
      return send(res, 200, C.updateTask(p.name, parts[4], patch, 'user'));
    }
    if (method === 'POST' && action === 'tasks-template') {
      C.applyTemplate(p.name, p.type, 'user');
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && action === 'open') {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [p.dir], { stdio: 'ignore', detached: true }).unref();
      return send(res, 200, { ok: true });
    }
  }

  if (parts[1] === 'jobs' && parts[2]) {
    const job = C.getJob(parts[2]);
    if (!job) return send(res, 404, { error: '没有这个工单' });
    const action = parts[3];
    if (method === 'GET' && !action)
      return send(res, 200, { job, result: C.readText(C.jobResult(job.id)), hasDiff: !!(job.worktree || job.diffFile) });
    if (method === 'GET' && action === 'log') {
      const from = Number(url.searchParams.get('from') || 0);
      return send(res, 200, C.readFrom(C.jobLog(job.id), from));
    }
    if (method === 'GET' && action === 'diff') return send(res, 200, { diff: jobDiff(job) });
    if (method === 'POST' && action === 'stop') return send(res, 200, runZk(['stop', job.id]));
    if (method === 'POST' && action === 'resume') {
      const text = String(body.text || '').trim();
      if (!text) return send(res, 400, { error: '追加内容不能为空' });
      return send(res, 200, runZk([job.kind, 'resume', job.id, text]));
    }
  }

  if (parts[1] === 'inbox' && parts[2] && parts[3] === 'resolve' && method === 'POST') {
    C.resolveInbox(parts[2]);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: '没有这个接口' });
}

const server = http.createServer(async (req, res) => {
  try {
    if (!hostOk(req)) return send(res, 403, '只允许本机访问', 'text/plain; charset=utf-8');
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, version: ZK_VERSION });
    if (url.pathname.startsWith('/api/')) {
      if (!originOk(req) || req.headers['x-zk-token'] !== TOKEN) return send(res, 403, { error: '页面过期了，刷新一下' });
      return await handleApi(req, res, url);
    }
    if (req.method !== 'GET') return send(res, 405, '不支持', 'text/plain; charset=utf-8');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = C.readText(path.join(PUBLIC, 'index.html')).replace('__ZK_TOKEN__', TOKEN);
      return send(res, 200, html, MIME['.html']);
    }
    if (VENDOR[url.pathname]) return serveFile(res, VENDOR[url.pathname]);
    if (url.pathname.startsWith('/avatars/')) {
      const name = path.basename(decodeURIComponent(url.pathname.slice('/avatars/'.length)));
      const type = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif' }[path.extname(name).toLowerCase()];
      if (!type) return send(res, 404, '没找到', 'text/plain; charset=utf-8');
      return serveFile(res, path.join(AVATARS, name), type);
    }
    const file = path.normalize(path.join(PUBLIC, url.pathname));
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, '不允许', 'text/plain; charset=utf-8');
    return serveFile(res, file);
  } catch (e) {
    return send(res, 500, { error: e.message || String(e) });
  }
});

// ---------- 终端（WebSocket） ----------
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname !== '/ws/term' || !hostOk(req) || !originOk(req) || url.searchParams.get('token') !== TOKEN) {
    socket.destroy();
    return;
  }
  const p = findProject(url.searchParams.get('project'));
  if (!p || !sessionAlive(p.session)) {
    socket.destroy();
    return;
  }
  const ws = acceptWebSocket(req, socket, head);
  if (!ws) return;
  const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number(v) || d));
  const cols = clamp(url.searchParams.get('cols'), 20, 500, 120);
  const rows = clamp(url.searchParams.get('rows'), 5, 200, 40);
  const child = spawn(PYTHON, [BRIDGE, String(cols), String(rows), TMUX, ...tmuxArgs('attach-session', '-t', p.session)], {
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env: { ...process.env, TERM: 'xterm-256color' },
  });
  child.stdout.on('data', (d) => ws.send(d, true));
  child.stderr.on('data', (d) => ws.send(d, true));
  child.on('error', (e) => {
    ws.send(Buffer.from(`\r\n连接终端失败：${e.message}（python3 装了吗？）\r\n`), true);
    ws.close();
  });
  child.on('exit', () => ws.close());
  child.stdin.on('error', () => {});
  child.stdio[3].on('error', () => {});
  ws.on('message', (msg) => {
    let m;
    try {
      m = JSON.parse(msg.toString());
    } catch {
      return;
    }
    if (m.t === 'i' && typeof m.d === 'string') child.stdin.write(m.d);
    else if (m.t === 'r') child.stdio[3].write(`${clamp(m.c, 20, 500, cols)} ${clamp(m.r, 5, 200, rows)}\n`);
  });
  ws.on('close', () => {
    try {
      child.kill('SIGTERM');
    } catch {}
  });
});

writeClaudeSettings();
C.writeAllProjectSettings();
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 被占用了：可能中控已经在跑，直接打开 http://127.0.0.1:${PORT}`);
  else console.error(e);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`中控已启动：http://127.0.0.1:${PORT}`);
  console.log('关掉这个窗口会停掉中控网页，但正在跑的 Claude 会话和小 AI 工单不受影响。');
});
