// 中控网页的后端：只监听本机。项目状态看 Claude Code 钩子报上来的事件，管小 AI 工单、任务图和待处理
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, insidePath, openPath, parsePickFolderResult, platformName, powershellArgs, powershellCommand, realPath, samePath, spawnSync, userHome } from '../lib/platform.mjs';
import { fileURLToPath } from 'node:url';
import * as C from '../lib/core.mjs';
import { jobTitle, projectEventStates, projectFeed, projectSessionList, projectSessionStates } from '../lib/feed.mjs';
import { startMeeting, getMeeting, listMeetings, followUp, shutdownMeetings } from '../lib/meeting.mjs';
import * as history from '../lib/history.mjs';
import { runFreezeReminders } from '../lib/freeze.mjs';
import { startTaskPlan, taskPlanResult } from '../lib/task-plan.mjs';
import { financeDir, getReport, listReports, quotaSampler, reportScheduler, retryReportText } from '../lib/finance.mjs';
import { askNoticeVars, covers, cooldowns, readContext, releaseCover, startCover, watchQuota } from '../lib/relay.mjs';
import { span } from '../lib/voices.mjs';
import { ensureFreshModels, modelCatalog, modelLabels } from '../lib/models.mjs';
import { claudeUsage, codexUsage, engineUsage, lowQuota, refreshClaudeUsage, refreshGeminiUsage } from '../lib/usage.mjs';
import { allPauseStates, resumePause, watchPause } from '../lib/pause.mjs';
import { dispatchQueuedJobs } from '../lib/zk.mjs';
import { projectStage } from '../lib/project-stage.mjs';
import { avatarEntryMeta } from '../lib/avatar-meta.mjs';
import { buildSidebar } from '../lib/sidebar.mjs';
import { listDecisions, revertDecision } from '../lib/decisions.mjs';
import { answerInbox, checkAutoConfirm, chooseInbox } from '../lib/secretary.mjs';
import { applyPlan, assignRole, deletePlan, engineOff, engineOn, enginesOff, listPlans, savePlan } from '../lib/team-switch.mjs';
import { ensureHealthSince, resolveFixedHealthInbox, runHealthCheck, setupHealth, syncHealthInbox, syncProjectSettingsInbox } from '../lib/health.mjs';
import { checkSetup, dismissSetup, getSetup, openClaude, setupCheckDue, updateTips } from '../lib/setup.mjs';
import { mainState, openMain, switchMain } from '../lib/main-switch.mjs';

const APP = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(APP, 'public');
const ZK = path.join(C.ZK_HOME, 'lib', 'zk.mjs');
const AVATARS = path.join(C.ZK_HOME, 'avatars');
const avatarUrl = (file) => `/avatars/${encodeURIComponent(file)}`;
function pageLibrary(lib) {
  return lib.map((v) => ({
    file: v.file, name: v.name || v.file, engine: v.engine || null,
    url: avatarUrl(v.file), faceUrl: avatarUrl(v.faceFile), crop: v.crop,
    ...avatarEntryMeta(AVATARS, v.file, v, v.head, avatarUrl(v.file)),
  }));
}

function roleAvatar(role, lib, engine) {
  const av = C.roleImage(role, lib, { engine });
  return {
    avatarUrl: av ? avatarUrl(av.file) : null,
    faceUrl: av ? avatarUrl(av.faceFile) : null,
    crop: av?.crop || null,
    customAvatar: !!av?.custom,
  };
}

// 换人预览、恢复默认、临时换家和顶班都从同一套默认头像里取，不把显示字段写进职位表。
function roleAvatars(roles, lib) {
  const ids = new Set([...roles.map((r) => r.id), 'temp']);
  return Object.fromEntries([...ids].map((id) => [id, Object.fromEntries(
    Object.keys(C.ENGINES).map((engine) => [engine, roleAvatar({ id, engine }, lib)]),
  )]));
}

let cfg = C.loadConfig();
const PORT = Number(process.env.ZK_PORT || cfg.port || 7788);
// 版本号：启动脚本和 Mac 软件靠它认出还在跑的旧后台，换成新的
export const ZK_VERSION = '61';
export const STARTED_AT = Date.now();
const HOST = '127.0.0.1';
const TOKEN = crypto.randomBytes(16).toString('hex');

if (!/UTF-?8/i.test(process.env.LANG || '')) process.env.LANG = 'en_US.UTF-8';
// 后台如果从某个 Claude 对话的终端里启动，不能继承那个对话的 ZK_SESSION / CLAUDE_CODE_SESSION_ID，否则后台建的待处理会挂到该对话名下
delete process.env.ZK_SESSION;
delete process.env.CLAUDE_CODE_SESSION_ID;

const WEB_REVERT_LOCK = { waitMs: 3000, busy: '有对话正在合并，稍后再撤回' };

// ---------- 状态 ----------
// 每个项目的对话状态：钩子给每个对话写的最新状态（state/sessions，最近 7 天改过的），按项目合并。
// 一个状态文件都还没有（刚升级、还没有对话触发过新钩子）时，退回按事件文件里每个项目的最后一件事算。
// 事件到状态的对应（STATE_OF_EVENT、isSessionEvent，含 resume：批准以后接着干活）在 lib/feed.mjs。
// 等批准不改项目状态（之前在干活就还是干活中），还没批准的对话单独列在每个项目的 approvals 里
function projectStates(records, events) {
  return records ? projectSessionStates(records) : projectEventStates(events ?? C.recentEvents());
}

// 这个项目开着的每个主控对话（页面上两个及以上时按对话分开显示）：字段见开发说明的 projects[].sessions。
// 每个对话只读记录文件尾（正在干的那一步、上下文），标题走 sessionTitle 的增量缓存
function projectSessions(p, records, contexts, nowMs) {
  if (!records?.some((r) => r?.project === p.name)) return [];
  return projectSessionList(records, {
    project: p.name,
    tasks: C.loadTasks(p.name).tasks,
    nowMs,
    staleHours: cfg.sessions?.staleHours ?? 4,
    detail: (r, state) => (r.engine && r.engine !== 'claude'
      ? { title: null, action: null, context: null }
      : {
        title: history.sessionTitle(r.transcript),
        action: state === 'working' ? history.transcriptAction(r.transcript) : null,
        context: r.transcript ? projectContext(p.name, r, contexts) : null,
      }),
  });
}

// 自查结果缓存 60 秒，避免每 2 秒一次的 /api/state 轮询反复扫日志和日报；
// 职位表版本或停用工具变化时立刻重算，自查本身出错时返回空列表不拖垮接口。
const HEALTH_CACHE_MS = 60000;
let healthCache = null;
function invalidateHealthCache() {
  healthCache = null;
}
function cachedHealthCheck({ nowMs, rolesSnap, off, jobs, usage, cfg, setupEngines }) {
  const key = `${rolesSnap.version}|${Object.keys(off).sort().join(',')}|${JSON.stringify(setupEngines)}`;
  if (healthCache && healthCache.key === key && nowMs - healthCache.at < HEALTH_CACHE_MS) {
    return healthCache.value;
  }
  let value = [];
  try {
    value = runHealthCheck({ now: nowMs, roles: rolesSnap.roles, enginesOff: off, jobs, usage, cfg, setupEngines });
  } catch (e) {
    console.error('中控自查失败', e?.message || e);
  }
  healthCache = { at: nowMs, key, value };
  return value;
}

function snapshotState() {
  const usage = engineUsage();
  cfg = C.loadConfig();
  const records = C.readSessionStates();
  const events = C.recentEvents();
  const states = projectStates(records, events);
  const jobs = C.listJobs(200);
  const inbox = C.listInbox();
  const contexts = claudeContexts();
  const lib = C.avatarLibrary();
  const rolesSnap = C.rolesSnapshot();
  const nowMs = Date.now();
  const mainEng = C.mainEngine(rolesSnap.roles);
  const projects = C.listProjects().map((p) => {
    const s = states.get(p.name);
    const state = s?.state || 'off';
    const isClaudeSession = !s?.engine || s.engine === 'claude';
    return {
      ...p,
      state,
      stage: projectStage({ project: p.name, inbox, sessions: records, events, jobs, now: nowMs }),
      since: s?.since ?? null,
      approvals: s?.approvals || [],
      mainAction: state === 'working' && isClaudeSession && mainEng === 'claude' ? mainActionFor(p, s.transcript) : null,
      runningJobs: jobs.filter((j) => j.project === p.name && j.status === 'running').length,
      context: s?.transcript && isClaudeSession ? projectContext(p.name, s, contexts) : null,
      sessions: projectSessions(p, records, contexts, nowMs),
    };
  });
  const off = enginesOff();
  const setup = getSetup(projects);
  const cool = cooldowns(nowMs);
  const pauses = allPauseStates({ usage, cfg, now: nowMs });
  const main = mainState({ now: nowMs, usage, cfg, roles: rolesSnap.roles, off, setup: setup.engines, cool, pauses });
  const health = cachedHealthCheck({ nowMs, rolesSnap, off, jobs, usage, cfg, setupEngines: setup.engines });
  return {
    now: Date.now(),
    projects,
    // 技能证据和调用统计只在历史接口取，避免随状态轮询重复传输。
    jobs: jobs.map(({ assignedSkills, actualModel, usage, toolCount, errorCount, firstError, skills, context, ...j }) =>
      ({ ...j, title: jobTitle(j.task), task: j.task?.length > 4000 ? j.task.slice(0, 4000) + '…' : j.task })),
    // canReply：主控问的、没有按钮的，页面上画回复框（等批准、上下文快满、自查这些提醒不画）
    inbox: inbox.map((i) => ({ ...i, canReply: C.canReplyInbox(i) })),
    archived: C.listArchived(),
    rolesVersion: rolesSnap.version,
    roles: pageRoles(rolesSnap.roles, lib),
    avatarLibrary: pageLibrary(lib),
    roleAvatars: roleAvatars(rolesSnap.roles, lib),
    ...skillsState(),
    engines: C.ENGINES,
    cooldowns: cool,
    usage,
    // 额度快用完的（过了 failover.warnAt）、达到阈值暂停派活的、正在顶班的职位：成员栏、额度面板、职位页标出来
    lowQuota: Object.fromEntries(Object.keys(C.ENGINES).map((e) => [e, lowQuota(e, { usage, cfg })]).filter(([, l]) => l)),
    pauses,
    // 停用的工具（停用的 pauses[engine].window 是 'off'）和团队方案（新的在前）
    enginesOff: off,
    setup,
    main,
    health,
    teamPlans: listPlans(),
    covers: covers(),
    warnAt: cfg.failover?.warnAt ?? 85,
    modelLabels: modelLabels(),
    models: {
      claude: cfg.claude.model,
      codexWrite: cfg.codex.write.model,
      codexReview: cfg.codex.review.model,
      gemini: cfg.gemini.model,
    },
  };
}

const OVERVIEW_DONE_MS = 24 * 3600000;

function parseTimeMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

// 全局总览页数据：只汇总各项目任务图里 doing、blocked 和 24 小时内 done 的任务（项目阶段、外派任务和待处理均由 /api/state 提供）
function snapshotOverview() {
  const nowMs = Date.now();
  const doneCutoff = nowMs - OVERVIEW_DONE_MS;
  const blocked = [];
  const doing = [];
  const done = [];

  for (const p of C.listProjects()) {
    const list = C.loadTasks(p.name).tasks || [];
    for (const t of list) {
      if (!t || !Object.hasOwn(C.TASK_STATUS, t.status)) continue;
      if (t.status !== 'doing' && t.status !== 'blocked' && t.status !== 'done') continue;
      const updated = t.updated ?? t.statusSince ?? t.created ?? null;
      const updatedMs = parseTimeMs(updated);
      if (t.status === 'done' && (updatedMs == null || updatedMs < doneCutoff)) continue;
      const item = {
        project: p.name,
        id: t.id,
        title: t.title,
        who: t.who,
        status: t.status,
        ...(updated != null ? { updated } : {}),
        ...(t.statusSince ? { statusSince: t.statusSince } : {}),
        ...(t.note ? { note: t.note } : {}),
      };
      if (t.status === 'blocked') blocked.push(item);
      else if (t.status === 'doing') doing.push(item);
      else done.push(item);
    }
  }

  const byUpdatedDesc = (a, b) => (parseTimeMs(b.updated) ?? 0) - (parseTimeMs(a.updated) ?? 0);
  blocked.sort(byUpdatedDesc);
  doing.sort(byUpdatedDesc);
  done.sort(byUpdatedDesc);

  return {
    now: nowMs,
    tasks: { blocked, doing, done },
  };
}

// 页面用的职位表：职位本身的字段加上页面显示用的（只读、工具名、干活方式名、头像）。
// GET /api/state 和换人、停用、套用方案的接口返回同一个形状
function pageRoles(roles, lib = C.avatarLibrary()) {
  return roles.map((r) => ({
    ...r,
    readOnly: C.roleReadOnly(r),
    engineLabel: C.ENGINES[r.engine].label,
    modeLabel: C.MODE_LABEL[r.mode],
    ...roleAvatar(r, lib),
  }));
}

// 换人、停用、方案接口出错：版本对不上 409（照 /api/roles），缺干活方式 400 带 code 和能选的方式，其余按错误上的 status，
// 没写 status 的：系统错误（写不了文件这类，带 code）500，别的 400
function switchError(res, e) {
  if (e instanceof C.RolesChangedError) throw e;
  if (e.code === 'need-mode') return send(res, 400, { error: e.message, code: 'need-mode', modes: e.modes || [] });
  return send(res, e.status || (e.code ? 500 : 400), { error: e.message });
}

// 技能库：页面只要名字、说明和编号，不给本机路径
function skillsState() {
  const { skills, missing } = C.skillLibrary();
  return { skills: skills.map(({ id, name, description }) => ({ id, name, description })), skillsMissing: missing };
}

function findProject(name) {
  return C.listProjects().find((p) => p.name === name) || null;
}

function runZk(args, options = {}) {
  const r = spawnSync(process.execPath, [ZK, ...args], { encoding: 'utf8', env: process.env, ...options });
  return { ok: r.status === 0, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

function runStop(id) {
  return new Promise((resolve) => {
    execFile(process.execPath, [ZK, 'stop', id], { encoding: 'utf8' }, (err, stdout, stderr) => {
      const out = ((stdout || '') + (stderr || '')).trim();
      resolve({ ok: !err, out: out || err?.message || '' });
    });
  });
}

export function dispatchReport(role, id, prompt) {
  return runZk(['role', role, financeDir, '-'], { cwd: financeDir, input: prompt, env: { ...process.env, ZK_FINANCE_JOB: id } });
}

function jobDiff(job) {
  if (job.mode === 'review' && job.diffFile) return C.readText(job.diffFile, '（找不到改动记录文件）');
  if (job.worktree && fs.existsSync(job.worktree)) {
    const tracked = C.git(job.worktree, ['diff', 'HEAD']).out;
    const untracked = C.git(job.worktree, ['ls-files', '--others', '--exclude-standard']).out.split(/\r?\n/).filter(Boolean);
    let extra = '';
    for (const f of untracked.slice(0, 50)) extra += '\n' + C.git(job.worktree, ['diff', '--no-index', '--', '/dev/null', f]).out;
    return (tracked + extra).trim() || '（没有改动）';
  }
  if (job.outcome === 'adopted') return '（该改动已采纳并合并，可在项目版本记录中查看）';
  return '（没有可看的改动）';
}

const HOME = userHome();

// ---------- 额度 ----------
function claudeContexts() {
  return C.readJSON(path.join(C.STATE, 'usage-claude.json'), {})?.contexts || {};
}
// 右边栏的上下文：从这个项目当前那个主控对话的记录里算（桌面软件不跑状态栏，状态栏记的数可能是别的对话、很久以前的）。
// 状态栏记的窗口大小只在会话号对得上时用，否则按配置或模型推，和历史页、上下文提醒同一个算法
function projectContext(project, s, contexts) {
  if (s?.engine && s.engine !== 'claude') return null;
  const c = history.latestClaudeContext(s.transcript, history.statusWindow(contexts, project, s.session), cfg.claude.contextWindow);
  if (!c?.window) return null;
  return { used: Math.round((1000 * c.used) / c.window) / 10, tokens: c.used, size: c.window };
}


// ---------- 主控现在在做什么：读 Claude Code 的会话记录 ----------
// fromHook：决定项目状态的那个对话的记录文件
function transcriptFor(p, fromHook) {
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

// 按记录文件缓存（history.transcriptAction）：同一项目几个对话各算各的，不会互相顶掉
function mainActionFor(p, transcript) {
  return history.transcriptAction(transcriptFor(p, transcript));
}

// ---------- HTTP ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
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
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('error', reject);
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 12 * 1024 * 1024) chunks.push(chunk);
      else reject(Object.assign(new Error('请求内容太大'), { status: 413 }));
    });
    req.on('end', () => {
      try { resolve(size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { resolve({}); }
    });
  });
}

function serveFile(res, file, type) {
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, '没找到', 'text/plain; charset=utf-8');
    send(res, 200, data, type || MIME[path.extname(file)] || 'application/octet-stream');
  });
}

// 系统的「选择文件夹」窗口（Mac 用 osascript，Windows 用 lib/win/pick-folder.ps1）。窗口出现在最前面；点取消返回 cancelled，出错返回 error
function pickFolder(promptText = '选一个已有的项目文件夹') {
  const plat = platformName();
  if (plat === 'win') {
    const script = path.join(C.ZK_HOME, 'lib', 'win', 'pick-folder.ps1');
    const prompt = String(promptText || '选一个已有的项目文件夹');
    const args = powershellArgs(script, ['-Prompt', prompt], { sta: true });
    return new Promise((resolve) => {
      execFile(powershellCommand(), args, { timeout: 10 * 60000, encoding: 'utf8' }, (err, out, errOut) => {
        resolve(parsePickFolderResult(err, out, errOut));
      });
    });
  }
  if (plat !== 'mac') return Promise.resolve({ error: '当前系统不支持弹出选择窗口，请直接填写文件夹名或路径' });
  const safe = String(promptText || '选一个已有的项目文件夹').replace(/["\\]/g, '');
  const script = ['activate', `POSIX path of (choose folder with prompt "${safe}")`];
  return new Promise((resolve) => {
    execFile('osascript', script.flatMap((l) => ['-e', l]), { timeout: 10 * 60000, encoding: 'utf8' }, (err, out, errOut) => {
      if (!err) return resolve({ path: out.trim().replace(/(.)\/$/, '$1') });
      if (/-128|cancel|取消/i.test(`${errOut} ${err.message}`)) return resolve({ cancelled: true });
      resolve({ error: '选择窗口没能打开：' + String(errOut || err.message).trim().slice(0, 200) });
    });
  });
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['api', ...]
  const method = req.method;
  const body = method === 'POST' ? await readBody(req) : {};

  if (parts[1] === 'main' && method === 'POST' && parts.length === 2) {
    try {
      const r = switchMain(body?.engine, { project: typeof body?.project === 'string' && body.project.trim() ? body.project.trim() : null });
      try { resolveFixedHealthInbox(); } catch {}
      invalidateHealthCache();
      return send(res, 200, r);
    } catch (e) {
      return send(res, e.status || (e.code ? 500 : 400), { error: e.status ? e.message : e.code ? '切换失败，请稍后重试' : e.message });
    }
  }
  if (parts[1] === 'setup') {
    if (method === 'GET' && parts.length === 2) return send(res, 200, getSetup());
    if (method === 'POST' && parts.length === 3) {
      if (parts[2] === 'check') return send(res, 200, await checkSetup());
      if (parts[2] === 'dismiss') return send(res, 200, dismissSetup(body?.dismissed));
      if (parts[2] === 'tips') return send(res, 200, updateTips(body));
    }
  }

  // 职位页的模型下拉框：每家能用哪些模型（?refresh=1 重新问一遍各家）
  if (method === 'GET' && parts[1] === 'models' && parts.length === 2) {
    return send(res, 200, await modelCatalog({ refresh: url.searchParams.get('refresh') === '1' }));
  }
  // 新建项目或设置忽略文件夹时选文件夹：弹出系统的选择窗口，返回选中的路径、默认的项目名和能不能用
  if (method === 'POST' && parts[1] === 'pick-folder' && parts.length === 2) {
    const promptText = body?.purpose === 'ignore' ? '选一个要忽略的文件夹' : '选一个已有的项目文件夹';
    const r = await pickFolder(promptText);
    if (r.path) Object.assign(r, { name: C.defaultProjectName(r.path), problem: C.linkProblem(r.path) });
    return send(res, 200, r);
  }
  // 页面设置：读取当前生效值与默认值；提交改动过的项，校验后原子写入 state/settings.json（不动 config.json）并立即生效
  if (parts[1] === 'config' && parts.length === 2) {
    if (method === 'GET') return send(res, 200, C.editableConfig());
    if (method === 'POST') {
      try {
        const saved = C.updateConfig(body);
        cfg = C.loadConfig();
        return send(res, 200, saved);
      } catch (e) {
        return send(res, e.status || (e.code ? 500 : 400), {
          error: e.message,
          ...(e.field ? { field: e.field } : {}),
          ...(e.errors ? { errors: e.errors } : {}),
        });
      }
    }
  }

  if (method === 'GET' && parts[1] === 'reports') {
    if (parts.length === 2) {
      const kind = url.searchParams.get('kind');
      if (!['daily', '7d', 'weekly'].includes(kind)) return send(res, 400, { error: '请选择日报、最近 7 天或周报' });
      return send(res, 200, { items: listReports(kind) });
    }
    const report = parts.length === 4 && getReport(parts[2], parts[3]);
    return report ? send(res, 200, report) : send(res, 404, { error: '这一期没有报表' });
  }
  if (method === 'POST' && parts[1] === 'reports' && parts.length === 5 && parts[4] === 'retry') {
    try {
      const report = retryReportText(parts[2], parts[3]);
      try { resolveFixedHealthInbox(); } catch {}
      invalidateHealthCache();
      return send(res, 200, report);
    } catch (e) {
      if (e instanceof C.LockBusyError) return send(res, 409, { error: e.message });
      return send(res, e.status || 500, { error: e.status ? e.message : '没能开始补写，请稍后重试' });
    }
  }

  if (parts[1] === 'meetings') {
    if (parts.length === 2) {
      if (method === 'POST') return send(res, 200, startMeeting(body));
      if (method === 'GET') {
        const project = url.searchParams.get('project');
        // 还挂着散会中、写纪要中的，经 getMeeting 认一下：上次后台没走完的会改成失败提示
        const meetings = listMeetings({ project: project || undefined, status: url.searchParams.get('status') })
          .map((m) => (m.ending || m.summarizing ? getMeeting(m.id).meta : m));
        return send(res, 200, { meetings });
      }
    }
    const room = getMeeting(parts[2]);
    const action = parts[3];
    if (method === 'GET' && parts.length === 3) return send(res, 200, { meta: room.meta, messages: room.messages,
      summary: room.meta.ended ? C.readText(path.join(room.dir, 'summary.md')) : null, usage: room.usage() });
    if (method === 'GET' && action === 'files' && parts.length === 5) {
      const file = room.image(parts[4]);
      const type = path.extname(file).slice(1);
      return serveFile(res, file, 'image/' + (type === 'jpg' ? 'jpeg' : type));
    }
    if (method === 'GET' && action === 'stream' && parts.length === 4) {
      const after = Number(url.searchParams.get('after') || req.headers['last-event-id'] || 0);
      if (!Number.isSafeInteger(after) || after < 0) return send(res, 400, { error: '无效的消息序号' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff' });
      const unsubscribe = room.subscribe(after, (name, data) => {
        const id = name === 'message' ? 'id: ' + (data.updatedSeq || data.seq) + '\n' : '';
        res.write(id + 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n');
      });
      const timer = setInterval(() => res.write(': keepalive\n\n'), 20000);
      res.once('close', () => { clearInterval(timer); unsubscribe(); });
      return;
    }
    if (method === 'POST' && parts.length === 4) {
      const quota = () => {
        const short = codexUsage()?.short;
        return claudeUsage()?.short?.used >= 80 || ((!short?.minutes || short.minutes === 300) && short?.used >= 80);
      };
      switch (action) {
        case 'upload': return send(res, 200, room.upload(body.dataUrl));
        case 'say': case 'again': case 'pm': return send(res, 200, room.startRound(action, body, quota));
        case 'retry': return send(res, 200, room.retry(body.seat, quota));
        case 'skip': return send(res, 200, room.skip(body.seat));
        case 'interrupt': room.requireOpen(); await room.interrupt(); return send(res, 200, room.meta);
        case 'end': return send(res, 200, await room.end());
        case 'summary': return send(res, 200, await room.regenerateSummary());
        case 'tasks': return send(res, 200, room.accept(body.accept));
      }
    }
    return send(res, 404, { error: '没有这个会议接口' });
  }

  if (method === 'GET' && parts[1] === 'history') {
    const query = url.searchParams;
    if (parts.length === 3) {
      switch (parts[2]) {
        case 'calls': return send(res, 200, history.callsPage(query));
        case 'events': return send(res, 200, history.eventPage(query));
        case 'skills': return send(res, 200, history.skillsPage(query));
        case 'contexts': return send(res, 200, history.historyContexts());
        case 'health': {
          const report = history.healthChecks({ Claude: claudeUsage()?.updated, Codex: codexUsage()?.updated });
          const setup = setupHealth();
          // 异常项已由 /api/state 的 health 列出，清单只补充正常项和提示。
          if (setup.ok) report.checks.unshift(setup);
          return send(res, 200, report);
        }
      }
    }
    if (parts[2] === 'detail' && ((parts[3] === 'job' && parts.length === 5) ||
      (parts[3] === 'turn' && parts.length === 6 && /^\d+$/.test(parts[5])))) {
      const detail = history.historyDetail(parts[3], parts[4], parts[5]);
      return send(res, detail ? 200 : 404, detail || { error: '没有这条调用' });
    }
    return send(res, 404, { error: '没有这个接口' });
  }

  if (method === 'GET' && parts[1] === 'state') {
    return send(res, 200, snapshotState());
  }

  if (method === 'GET' && parts[1] === 'overview' && parts.length === 2) {
    return send(res, 200, snapshotOverview());
  }

  if (method === 'GET' && parts[1] === 'sidebar' && parts.length === 2) {
    const data = buildSidebar({ record: true });
    const roles = C.loadRoles();
    const roleById = new Map(roles.map((r) => [r.id, r]));
    const lib = C.avatarLibrary();
    const faceOf = (role, engine) => {
      if (!role) return null;
      const av = roleAvatar(role, lib, engine);
      return av.faceUrl ? { url: av.faceUrl, crop: av.crop?.face || ['cover', 50, 20] } : null;
    };
    const working = (data.working || []).map((w) => ({
      ...w,
      face: faceOf(w.covering ? roleById.get('temp') || { id: 'temp' } : roleById.get(w.roleId), w.engine),
    }));
    const main = roles.find((r) => r.main) || roles[0] || null;
    const mainAv = main ? roleAvatar(main, lib) : null;
    const mainFace = main
      ? {
          url: mainAv?.faceUrl || null,
          crop: mainAv?.faceUrl ? mainAv.crop?.face || ['cover', 50, 20] : null,
          name: main.name || '项目经理',
          color: main.color || '#7b8494',
        }
      : null;
    return send(res, 200, { ...data, working, mainFace });
  }

  if (parts[1] === 'decisions') {
    if (method === 'GET' && parts.length === 2) {
      const items = listDecisions({
        q: url.searchParams.get('q') || '',
        project: url.searchParams.get('project') || '',
        level: url.searchParams.get('level') || '',
        status: url.searchParams.get('status') || '',
      });
      return send(res, 200, { items, total: items.length });
    }
    if (method === 'POST' && parts.length === 4 && parts[3] === 'revert') {
      try {
        const r = revertDecision(parts[2], WEB_REVERT_LOCK);
        return send(res, 200, { ok: true, decision: r.decision, message: r.message });
      } catch (e) {
        return send(res, e.status || (e.code ? 500 : 400), {
          error: e.message,
          ...(e.conflicts ? { conflicts: e.conflicts } : {}),
        });
      }
    }
    return send(res, 404, { error: '没有这个决定记录接口' });
  }

  if (parts[1] === 'roles' && parts[2] === 'arrange' && method === 'POST' && parts.length === 3) {
    return send(res, 200, C.arrangeRoles(body));
  }
  // 职位一键换人（lib/team-switch.mjs）：单个职位换「谁来做」、整家工具停用 / 启用、团队方案。
  // 改了职位表的都返回和 /api/state 同样形状的 roles 和新的版本
  const strOf = (v) => (typeof v === 'string' ? v : undefined);
  if (parts[1] === 'roles' && parts[2] === 'assign' && method === 'POST' && parts.length === 3) {
    try {
      const r = assignRole(String(body?.id || ''), { engine: body?.engine, model: strOf(body?.model), effort: strOf(body?.effort), mode: strOf(body?.mode) },
        typeof body?.version === 'string' ? { version: body.version } : {});
      try { resolveFixedHealthInbox(); } catch {}
      invalidateHealthCache();
      return send(res, 200, { ok: true, roles: pageRoles(r.roles), version: r.version });
    } catch (e) {
      return switchError(res, e);
    }
  }
  if (parts[1] === 'engines' && (parts[2] === 'off' || parts[2] === 'on') && method === 'POST' && parts.length === 3) {
    try {
      const engine = String(body?.engine || '');
      const dryRun = body?.dryRun === true;
      const after = (r) => ({ roles: pageRoles(r.roles), version: r.version, enginesOff: enginesOff(), teamPlans: listPlans() });
      if (parts[2] === 'off') {
        const r = engineOff(engine, { dryRun });
        if (!dryRun) {
          try { resolveFixedHealthInbox(); } catch {}
          invalidateHealthCache();
        }
        const base = { ok: true, engine: r.engine, changed: r.changed.map(({ id, name, from, to }) => ({ id, name, from, to })) };
        return send(res, 200, dryRun ? base : { ...base, ...after(r) });
      }
      const r = engineOn(engine, { restore: body?.restore !== false, dryRun });
      if (!dryRun) {
        try { resolveFixedHealthInbox(); } catch {}
        invalidateHealthCache();
      }
      const base = { ok: true, engine: r.engine, restored: r.restored, skipped: r.skipped };
      // backup：这次换回之前实际存下的方案（{ id, name }），什么都没换回就是 null
      return send(res, 200, dryRun ? base : { ...base, backup: r.backup, ...after(r) });
    } catch (e) {
      return switchError(res, e);
    }
  }
  if (parts[1] === 'team-plans' && method === 'POST' && (parts.length === 2 || (parts.length === 3 && ['apply', 'delete'].includes(parts[2])))) {
    try {
      if (parts.length === 2) {
        savePlan(body?.name);
        return send(res, 200, { ok: true, teamPlans: listPlans() });
      }
      if (parts[2] === 'delete') {
        deletePlan(String(body?.id || ''));
        return send(res, 200, { ok: true, teamPlans: listPlans() });
      }
      const dryRun = body?.dryRun === true;
      const r = applyPlan(String(body?.id || ''), { dryRun });
      if (!dryRun) {
        try { resolveFixedHealthInbox(); } catch {}
        invalidateHealthCache();
      }
      const base = { ok: true, changed: r.changed, skipped: r.skipped };
      // backup：这次套用之前实际存下的备份（{ id, name }），什么都没换就是 null、也不存
      return send(res, 200, dryRun ? base : { ...base, backup: r.backup, roles: pageRoles(r.roles), version: r.version, teamPlans: listPlans() });
    } catch (e) {
      return switchError(res, e);
    }
  }
  if (parts[1] === 'roles' && method === 'POST' && !parts[2]) {
    // 页面存职位表必须带上拿到表时的版本（没带的是升级前打开的旧页面，同样按「改过了」拒绝）
    // 返回的版本按这次实际写进去的内容算，和返回的表是同一份
    const saved = C.saveRoles(body.roles, { version: typeof body.version === 'string' ? body.version : null, withVersion: true });
    try { resolveFixedHealthInbox(); } catch {}
    invalidateHealthCache();
    return send(res, 200, saved);
  }
  if (parts[1] === 'roles' && parts.length === 4 && parts[3] === 'doc' && (method === 'GET' || method === 'POST')) {
    try {
      const id = parts[2];
      if (method === 'GET') return send(res, 200, C.roleDocForEdit(id));
      return send(res, 200, body?.reset === true ? C.resetRoleDoc(id) : C.saveRoleDoc(id, body?.text));
    } catch (e) {
      return send(res, e.code ? 500 : 400, { error: e.message });
    }
  }
  // 换头像：选头像库里的（body.library）、上传（body.dataUrl）、恢复默认（body.reset）
  if (parts[1] === 'roles' && parts[2] && parts[3] === 'avatar' && method === 'POST') {
    // 版本已经对不上的先拒绝，免得上传的图片白存一份（写的时候在锁里还会再核对一次）
    if (typeof body.version === 'string' && body.version !== C.rolesVersion()) throw new C.RolesChangedError();
    const roles = C.loadRoles();
    const r = roles.find((x) => x.id === parts[2]);
    if (!r) return send(res, 404, { error: '没有这个职位' });
    if (body.reset) {
      delete r.image;
      delete r.imagePicked;
      delete r.focus;
    } else if (body.library) {
      if (!C.avatarLibrary().some((x) => x.file === body.library)) return send(res, 400, { error: '头像库里没有这张' });
      r.image = body.library;
      r.imagePicked = true;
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
      r.imagePicked = true;
    }
    if (body.focus != null) r.focus = Math.max(0, Math.min(100, Number(body.focus) || 0));
    // 只把头像相关字段写回最新的职位表，别的字段以锁里读到的为准。
    // 页面的职位弹窗会带上它那份快照的版本：对不上（别处改过）就拒绝；没带版本的照旧按最新的表改
    const saved = C.updateRoles((list) => list.map((x) => {
      if (x.id !== r.id) return x;
      return { ...x, image: r.image, imagePicked: r.imagePicked, focus: r.focus };
    }), { ...(typeof body.version === 'string' ? { version: body.version } : {}), withVersion: true });
    return send(res, 200, saved);
  }

  // 技能库：在访达里打开（没有就先建好）、把一个技能移到废纸篓（职位上的勾选一起去掉）
  if (parts[1] === 'skills' && method === 'POST') {
    if (parts[2] === 'open' && !parts[3]) {
      fs.mkdirSync(C.SKILLS, { recursive: true });
      openPath(C.SKILLS);
      return send(res, 200, { ok: true });
    }
    if (parts[2] === 'trash' && body.id) return send(res, 200, C.trashSkill(String(body.id)));
  }

  // 归档里的项目：恢复、彻底删除（移到废纸篓）。只认归档列表里名字完全一样的文件夹
  if (parts[1] === 'archived' && parts.length === 4 && method === 'POST' && ['restore', 'delete'].includes(parts[3])) {
    if (!C.listArchived().some((a) => a.folder === parts[2])) return send(res, 404, { error: '归档里没有这个项目' });
    if (parts[3] === 'restore') return send(res, 200, { name: C.restoreArchived(parts[2]) });
    return send(res, 200, C.trashProject(parts[2], true));
  }

  if (parts[1] === 'projects') {
    if (method === 'POST' && parts.length === 2) {
      // 名字、文件夹不对是要用户改的（400）；别的出错（比如写不了文件）照常 500
      let p;
      try {
        p = body.folder
          ? C.linkProject(String(body.folder), { name: body.name || '', idea: body.idea || '' })
          : C.createProject(body.name, null, body.idea || '');
      } catch (e) {
        return send(res, e.code ? 500 : 400, { error: e.message });
      }
      return send(res, 200, p);
    }
    const p = findProject(parts[2]);
    if (!p) return send(res, 404, { error: '没有这个项目' });
    const action = parts[3];
    if (method === 'POST' && action === 'open-claude' && parts.length === 4) {
      const result = await openClaude(p, { prompt: body?.prompt });
      return send(res, result.ok ? 200 : 400, result);
    }
    if (method === 'POST' && action === 'open-main' && parts.length === 4) {
      const result = await openMain(p, { prompt: body?.prompt });
      return send(res, result.ok ? 200 : 400, result);
    }
    if (method === 'GET' && action === 'feed') {
      const events = projectFeed(C.recentEvents(2 * 1024 * 1024), p.name, url.searchParams.get('limit'));
      // 顺带这个项目的团队共享上下文（「当前进展」里列最近几件）
      return send(res, 200, { events: history.eventsWithWorkers(events), context: readContext(p.name, 12) });
    }
    if (method === 'POST' && (action === 'archive' || action === 'delete')) {
      // 移动成功以后才清「等你批准」（这个项目里每个对话的）：移动失败时项目和对话都还在
      const r = action === 'archive' ? { where: C.archiveProject(p.name) } : C.trashProject(p.name);
      if (action === 'delete') C.clearTasks(p.name);
      C.resolveInbox((i) => String(i.key || '').startsWith(`claude-wait:${p.name}:`));
      return send(res, 200, r);
    }
    if (method === 'GET' && action === 'info') {
      const branch = C.git(p.dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      return send(res, 200, { dir: p.dir, branch: branch.ok ? branch.out : null, home: HOME });
    }
    // 任务图
    if (action === 'tasks') {
      const [, , , , target, sub] = parts;
      try {
        if (method === 'GET' && !target) {
          const tasks = C.loadTasks(p.name).tasks;
          const { frozen, waiting } = C.freezeState(tasks);
          return send(res, 200, { type: p.type, tasks: tasks.map((t) => frozen.has(t.id) ? { ...t, frozen: true }
            : waiting.has(t.id) ? { ...t, waitFor: waiting.get(t.id) } : t) });
        }
        if (method === 'GET' && target === 'plan' && parts.length === 6) return send(res, 200, taskPlanResult(p.name, sub));
        if (method === 'POST' && !target) {
          const main = C.loadRoles().find((r) => r.main) || C.loadRoles()[0];
          return send(res, 200, C.addTask(p.name, { ...body, who: body.who || main.id, by: 'user' }));
        }
        if (method === 'POST' && parts.length === 5) {
          if (target === 'plan') return send(res, 200, startTaskPlan(p, body.text));
          if (target === 'batch') return send(res, 200, C.addTaskBatch(p.name, body));
          if (target === 'freeze') return send(res, 200, { ids: C.setTasksFrozen(p.name, body.ids, body.frozen) });
          const patch = {};
          for (const k of ['title', 'who', 'status', 'desc', 'note', 'after']) if (body[k] !== undefined) patch[k] = body[k];
          return send(res, 200, C.updateTask(p.name, target, patch, 'user'));
        }
        if (method === 'POST' && parts.length === 6 && sub === 'delete') {
          C.removeTask(p.name, target, 'user');
          return send(res, 200, { ok: true });
        }
      } catch (e) {
        return send(res, e.status || (e.code ? 500 : 400), { error: e.message });
      }
    }
    if (method === 'POST' && action === 'open') {
      openPath(p.dir);
      return send(res, 200, { ok: true });
    }
  }

  if (parts[1] === 'jobs' && parts[2]) {
    const job = C.getJob(parts[2]);
    if (!job) return send(res, 404, { error: '没有这项外派任务' });
    const action = parts[3];
    if (method === 'GET' && !action)
      return send(res, 200, { job, maxFollowRound: C.maxFollowRound(job), result: C.readText(C.jobResult(job.id)), hasDiff: !!(job.worktree || job.diffFile) });
    if (method === 'GET' && action === 'log') {
      const from = Number(url.searchParams.get('from') || 0);
      return send(res, 200, C.readFrom(C.jobLog(job.id), from));
    }
    if (method === 'GET' && action === 'diff') return send(res, 200, { diff: jobDiff(job) });
    if (method === 'POST' && action === 'stop') return send(res, 200, await runStop(job.id));
    if (method === 'POST' && action === 'resume') {
      const text = String(body.text || '').trim();
      if (!text) return send(res, 400, { error: '追加内容不能为空' });
      // 同一个会话或工作树上已经有一单在跑（这一单自己、或者自动重来的那一单）：409，带上那一单的号
      const busy = () => {
        const cur = C.markLostJob(job.id);
        return cur?.status === 'running' || cur?.status === 'queued' ? cur : C.busyJob(cur || job);
      };
      let b = busy();
      if (b) return send(res, 409, { error: `${b.id} ${b.status === 'queued' ? '还在排队中' : '还在跑'}，等它结束`, job: b.id });
      const flags = body.keepRound === true ? ['--keep-round'] : body.force === true ? ['--force'] : [];
      const r = runZk([job.kind, 'resume', job.id, '-', ...flags], { input: text });
      if (!r.ok && (b = busy())) return send(res, 409, { error: `${b.id} ${b.status === 'queued' ? '还在排队中' : '还在跑'}，等它结束`, job: b.id });
      // 被拒绝（比如开会期间被会议暂停的）：把原因当报错回给页面
      if (!r.ok) return send(res, 400, { error: r.out.split(/\r?\n/).filter(Boolean).pop() || '没能接着做' });
      return send(res, 200, r);
    }
  }

  // 待处理里点了选项（比如额度快用完时「交给小时工」、7 天额度暂停时「继续」、大决定「撤回」「知道了」）：照选的做，再把这一条标成已处理
  if (parts[1] === 'inbox' && parts[2] && parts[3] === 'choose' && method === 'POST') {
    try {
      // expect：页面上点的那个按钮。这一条在后台刚重画过、同一个序号换成了别的按钮，就回 409 不执行
      const r = chooseInbox(parts[2], body?.index, { revertOpts: WEB_REVERT_LOCK, expect: body?.expect });
      return send(res, 200, {
        ok: true,
        covers: covers(),
        pauses: allPauseStates({ usage: engineUsage(), cfg: C.loadConfig() }),
        // 顶班：给哪几个职位安排了、哪些没换、「以后也这样」存没存上，页面直接拿来提示
        ...(r.cover?.text ? { message: r.cover.text } : {}),
        ...(r.decision ? { decision: r.decision, message: r.message } : {}),
      });
    } catch (e) {
      return send(res, e.status || 400, { error: e.message, ...(e.conflicts ? { conflicts: e.conflicts } : {}) });
    }
  }
  // 解除某家工具的 7 天额度暂停，并立即派出排队中的外派任务
  if (parts[1] === 'pause' && parts[2] === 'resume' && !parts[3] && method === 'POST') {
    try {
      const engine = String(body?.engine || '').trim().toLowerCase();
      const r = resumePause(engine, { usage: engineUsage(), cfg: C.loadConfig() });
      const dispatched = dispatchQueuedJobs();
      return send(res, 200, {
        ok: true,
        resumed: r.resumed,
        reason: r.reason || null,
        dispatched: dispatched.map((j) => j.id),
        pauses: allPauseStates({ usage: engineUsage(), cfg: C.loadConfig() }),
      });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  // 顶班：{ role, engine } 让这一家临时坐这个职位；{ role, off: true } 提前还回去
  if (parts[1] === 'cover' && method === 'POST' && !parts[2]) {
    try {
      const role = C.findRole(String(body?.role || ''));
      if (!role) throw new Error('没有这个职位');
      if (body.off === true) releaseCover(role.id);
      else startCover(role, String(body.engine || ''), { usage: engineUsage() });
      return send(res, 200, { covers: covers() });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  if (parts[1] === 'inbox' && parts[2] && parts[3] === 'resolve' && method === 'POST') {
    C.resolveInbox(parts[2]);
    return send(res, 200, { ok: true });
  }
  // 不带动作按钮的待处理在页面上直接回复（点快捷回复也走这里）：记下回复、关掉，递给发问的主控对话。
  // deliveryText 按那个对话现在的状态写清什么时候能收到；带动作按钮的回 400，要点按钮
  if (parts[1] === 'inbox' && parts[2] && parts[3] === 'answer' && method === 'POST') {
    try {
      const r = answerInbox(parts[2], typeof body?.answer === 'string' ? body.answer : '', { by: 'user' });
      return send(res, 200, { ok: true, delivered: r.delivered, delivery: r.delivery, deliveryText: r.deliveryText });
    } catch (e) {
      return send(res, e.status || 400, { error: e.message });
    }
  }

  return send(res, 404, { error: '没有这个接口' });
}

function checkSetupInBackground() {
  checkSetup().catch(() => console.error('没能完成安装和登录检查'));
}

export const server = http.createServer(async (req, res) => {
  try {
    if (!hostOk(req)) return send(res, 403, '只允许本机访问', 'text/plain; charset=utf-8');
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/healthz') return send(res, 200, { ok: true, version: ZK_VERSION, startedAt: STARTED_AT });
    if (url.pathname.startsWith('/api/')) {
      if (!originOk(req) || req.headers['x-zk-token'] !== TOKEN) return send(res, 403, { error: '页面过期了，刷新一下' });
      return await handleApi(req, res, url);
    }
    if (req.method !== 'GET') return send(res, 405, '不支持', 'text/plain; charset=utf-8');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (setupCheckDue()) setImmediate(checkSetupInBackground);
      const html = C.readText(path.join(PUBLIC, 'index.html')).replaceAll('__ZK_TOKEN__', TOKEN).replaceAll('__ZK_PLATFORM__', platformName());
      return send(res, 200, html, MIME['.html']);
    }
    if (url.pathname === '/sidebar' || url.pathname === '/sidebar.html') {
      const html = C.readText(path.join(PUBLIC, 'sidebar.html')).replaceAll('__ZK_TOKEN__', TOKEN).replaceAll('__ZK_PLATFORM__', platformName());
      return send(res, 200, html, MIME['.html']);
    }
    if (url.pathname.startsWith('/avatars/')) {
      const name = path.basename(decodeURIComponent(url.pathname.slice('/avatars/'.length)));
      const type = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif' }[path.extname(name).toLowerCase()];
      if (!type) return send(res, 404, '没找到', 'text/plain; charset=utf-8');
      return serveFile(res, path.join(AVATARS, name), type);
    }
    const file = path.normalize(path.join(PUBLIC, url.pathname));
    if (!insidePath(file, PUBLIC)) return send(res, 403, '不允许', 'text/plain; charset=utf-8');
    return serveFile(res, file);
  } catch (e) {
    return send(res, e.status || 500, { error: e.message || String(e) });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 被占用了：可能中控已经在跑，直接打开 http://127.0.0.1:${PORT}`);
  else console.error(e);
  process.exit(1);
});
if (process.argv[1] && fs.existsSync(process.argv[1]) && samePath(realPath(process.argv[1]), realPath(fileURLToPath(import.meta.url)))) {
  C.ensureDirs();
  const invalidSettings = C.writeAllProjectSettings();
  // 全局钩子：新文件夹第一个对话就能接上中控。设置项 globalHooks.enabled 是 false 时去掉；顺手清掉 7 天没动静的 autolinked 记录。
  // 只在真的占到正式端口（server.listen 成功）的中控上做：端口被另一份中控占着时，这个进程马上就会退出，不能先把全局钩子改指到自己；
  // 隔离副本里起的后台也不做，免得全局钩子指到副本
  async function syncGlobal() {
    try {
      const G = await import('../lib/global-hooks.mjs');
      if (G.isWorktreeHome(C.ZK_HOME)) return;
      const res = G.syncGlobalHooks({ enabled: C.loadConfig().globalHooks?.enabled !== false });
      if (res.warning) console.error('全局钩子：' + res.warning);
      G.pruneAutolinked();
    } catch (e) {
      console.error('全局钩子没装上', e.message);
    }
  }
  const runReports = reportScheduler(dispatchReport);
  const sampleQuota = quotaSampler(codexUsage);
  function financeTick() {
    try {
      C.listJobs(); // 先认出后台离线期间中断的外派任务，再结算白花的用量。
      runReports();
    } catch (e) { console.error('出报失败', e.message); }
    sampleQuota().catch((e) => console.error('额度采样失败', e.message));
  }
  // 定时的活（出报表、读额度、进度监控、冻结提醒、会议落实提醒）只在用户正在用的那个中控（配置里的端口）上跑：
  // 开发时另起的测试后台（ZK_PORT 换了端口）和它共用数据，一起跑会重复派单、重复花额度、重复提醒
  const primary = PORT === Number(cfg.port || 7788);
  // 额度快用完：按职位的预设换人顶班，没预设的同一家合成一条进待处理让用户选；到点的顶班还回去。每件事发一条通知（合成的那一问一家只发一条）
  function quotaTick() {
    for (const ev of watchQuota({ usage: engineUsage() })) {
      // 通知里不写工具名，只说职位（文字在 lib/voices.mjs）
      if (ev.kind === 'ask') C.macNotify(...C.noticeArgs('cover-ask', askNoticeVars(ev), { link: C.pageLink({ inbox: ev.item.id }) }));
      else if (ev.kind === 'start') C.macNotify(...C.noticeArgs('cover-start', { 职位: ev.role.name, 时长: span(ev.rec.until - Date.now()) }));
      else if (ev.kind === 'end') C.macNotify(...C.noticeArgs('cover-end', { 职位: ev.role.name }));
    }
  }
  // 额度暂停巡检：7 天额度到阈值进待处理发通知，5 小时重置或用户点继续后自动派出排队中的外派任务
  function pauseTick() {
    try {
      const usage = engineUsage();
      const curCfg = C.loadConfig();
      watchPause({ usage, cfg: curCfg });
      dispatchQueuedJobs({ usage, cfg: curCfg });
    } catch (e) { console.error('额度暂停检查失败', e.message); }
  }
  // 动手事项自动确认：每分钟检查带 check（restart / rebuild）的待处理，满足就关掉、记动态、给原对话递话
  function autoConfirmTick() {
    checkAutoConfirm({ port: PORT }).catch((e) => console.error('自动确认检查失败', e.message));
  }
  // 免打扰时段结束后补发汇总通知（期间有被压下的通知才发一条，点开进总览）
  function quietTick() {
    try {
      C.flushQuietSummary();
    } catch (e) { console.error('免打扰汇总通知失败', e.message); }
  }
  // Claude 额度：活跃或暂停期间在后台读，refreshClaudeUsage 自己管 5 分钟缓存（5 分钟内直接返回缓存，过期再读）
  function claudeTick(startup = false) {
    try {
      const curCfg = C.loadConfig();
      const nowMs = Date.now();
      let active = startup;
      if (!active) {
        const jobs = C.listJobs(200);
        active = jobs.some((j) => j.kind === 'claude' && (j.status === 'running' || j.status === 'queued' || (j.ended && nowMs - Date.parse(j.ended) < 10 * 60000)));
      }
      if (!active) {
        const recs = C.readSessionStates(10 * 60000);
        active = !!recs?.some((r) => r.event !== 'end' && (!r.engine || r.engine === 'claude'));
      }
      if (!active) active = allPauseStates({ usage: engineUsage(), cfg: curCfg, now: nowMs }).claude.paused;
      if (!active) return;
      refreshClaudeUsage({ cfg: curCfg }).then(() => pauseTick()).catch((e) => console.error(`读 ${C.ENGINE_NAME.claude} 额度失败`, e.message));
    } catch (e) { console.error(`读 ${C.ENGINE_NAME.claude} 额度失败`, e.message); }
  }
  // Gemini 的额度：agy usage 要跑几秒，放在后台读，写进 state/usage-gemini.json。
  // 启动时读一次；之后满 10 分钟读一次；有 Gemini 外派任务结束后的下一次定时里再读一次。同一时间只跑一个（refreshGeminiUsage 自己管）
  let geminiAt = 0;
  let geminiRunningJobs = new Set();
  function geminiTick(force = false) {
    let ended = false;
    try {
      const running = new Set(C.listJobs(200).filter((j) => j.kind === 'gemini' && j.status === 'running').map((j) => j.id));
      ended = [...geminiRunningJobs].some((id) => !running.has(id));
      geminiRunningJobs = running;
    } catch {}
    if (!force && !ended && Date.now() - geminiAt < 10 * 60000) return;
    geminiAt = Date.now();
    refreshGeminiUsage({ cfg: C.loadConfig() }).then(() => pauseTick()).catch((e) => console.error(`读 ${C.ENGINE_NAME.gemini} 额度失败`, e.message));
  }
  // 中控自查：启动和电脑唤醒后延后 10 分钟再跑第一次，不和读额度、补日报挤在同一轮；之后每小时跑一次（外派失败进待处理在外派结束时立即做）
  const HEALTH_DELAY_MS = 10 * 60000;
  const HEALTH_INTERVAL_MS = 3600000;
  let healthDueAt = 0;
  let healthRunning = false;
  let healthTickWall = 0;
  let healthTickMono = 0;
  function scheduleHealthLater(nowMs = Date.now(), nowMono = C.monotonicMs()) {
    healthTickWall = nowMs;
    healthTickMono = nowMono;
    healthDueAt = Math.max(healthDueAt, nowMs + HEALTH_DELAY_MS);
  }
  async function healthTick(force = false) {
    const nowMs = Date.now();
    const nowMono = C.monotonicMs();
    const wallGap = healthTickWall > 0 ? nowMs - healthTickWall : 0;
    const monoGap = healthTickWall > 0 ? nowMono - healthTickMono : 0;
    healthTickWall = nowMs;
    healthTickMono = nowMono;
    if (!force && (wallGap > 3 * 60000 || wallGap - monoGap > 2 * 60000)) {
      healthDueAt = Math.max(healthDueAt, nowMs + HEALTH_DELAY_MS);
      return;
    }
    if (healthRunning || (!force && nowMs < healthDueAt)) return;
    healthDueAt = nowMs + HEALTH_INTERVAL_MS;
    healthRunning = true;
    try {
      await ensureFreshModels();
      syncHealthInbox(runHealthCheck({ now: nowMs }), { now: nowMs });
      invalidateHealthCache();
    } catch (e) {
      console.error('中控自查失败', e.message);
    } finally {
      healthRunning = false;
    }
  }
  if (primary) setInterval(() => {
    financeTick();
    claudeTick();
    geminiTick();
    healthTick();
    quietTick();
    try {
      history.runMainWatchdog();
      runFreezeReminders();
      followUp();
      quotaTick();
      pauseTick();
      autoConfirmTick();
    } catch (e) { console.error('看门狗检查失败', e.message); }
  }, 60000).unref();
  const shutdown = async () => {
    server.close();
    server.closeAllConnections();
    await shutdownMeetings();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, shutdown);
  server.listen(PORT, HOST, () => {
    if (primary) {
      try { syncProjectSettingsInbox(invalidSettings); } catch (e) { console.error('项目设置提醒失败', e.message); }
      syncGlobal();
      financeTick();
      claudeTick(true);
      setImmediate(() => {
        checkSetupInBackground();
        geminiTick(true); // 和登录检查共用这次 agy usage
      });
      pauseTick();
      autoConfirmTick();
      quietTick();
      scheduleHealthLater();
      ensureFreshModels().then(invalidateHealthCache).catch((e) => console.error('刷新模型列表失败', e.message));
      try { ensureHealthSince(healthTickWall); } catch {}
    } else console.log('这是测试用的后台：不跑出报表、读额度、各种提醒这些定时的活。');
    console.log(`中控已启动：http://127.0.0.1:${PORT}`);
    console.log('关掉这个窗口会停掉中控网页，但正在进行的 Claude 对话和外派任务不受影响。');
  });
}
