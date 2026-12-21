// 侧边栏数据：三家额度（颜色分级、最近 1 小时消耗速度、停用的标 off）、在干活的职位、还没处理的待处理（带时间和链接）。
// 后台 GET /api/sidebar 调 buildSidebar() 一次返回全部数据，侧边栏页面每 15 秒拉一次。
import fs from 'node:fs';
import path from 'node:path';
import * as C from './core.mjs';
import { jobTitle, projectEventStates, projectSessionList } from './feed.mjs';
import { quotaFile, quotaSamples } from './finance-data.mjs';
import * as history from './history.mjs';
import { engineUsage } from './usage.mjs';

export const QUOTA_ENGINES = ['claude', 'codex', 'gemini'];
export const SIDEBAR_QUOTA_FILE = path.join(C.STATE, 'sidebar-quota.jsonl');
const HOUR_MS = 3600000;
const MIN_SPAN_MS = 60000;
const KEEP_MS = 2 * HOUR_MS;

// 额度颜色分级：低于 70% 绿，70–89% 黄，90% 及以上红，读不到灰
export function quotaLevel(used) {
  if (used == null || used === '' || !Number.isFinite(Number(used))) return 'gray';
  const n = Number(used);
  if (n >= 90) return 'red';
  if (n >= 70) return 'yellow';
  return 'green';
}

// 兼容秒级（Claude 探针）和毫秒级（Codex / Gemini）的重置时间戳
const normReset = (v) => (Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : null);

// 消耗速度（每小时用掉百分之几）：用最近 1 小时的额度记录算；记录不够（少于 2 个同周期有效点或时间跨度不足）返回 null
export function burnRate(samples, { now = Date.now(), windowMs = HOUR_MS, minSpanMs = MIN_SPAN_MS } = {}) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const byTime = new Map();
  for (const s of samples) {
    if (!s || !Number.isFinite(s.t) || s.t < now - windowMs || s.t > now) continue;
    if (s.used == null || s.used === '' || !Number.isFinite(Number(s.used))) continue;
    byTime.set(s.t, { t: s.t, used: Number(s.used), resetsAt: normReset(s.resetsAt) });
  }
  const sorted = [...byTime.values()].sort((a, b) => a.t - b.t);
  if (sorted.length < 2) return null;

  // 只取最新一个额度周期里的连续点：跨过窗口重置（重置时间跳变或用量明显归零下降）时，只看重置之后的记录
  let start = sorted.length - 1;
  for (let i = sorted.length - 1; i > 0; i--) {
    const cur = sorted[i];
    const prev = sorted[i - 1];
    const resetChanged = prev.resetsAt && cur.resetsAt && Math.abs(cur.resetsAt - prev.resetsAt) > 5 * 60000;
    const dropped = prev.used > cur.used + 0.5;
    if (resetChanged || dropped) break;
    start = i - 1;
  }
  const seg = sorted.slice(start);
  if (seg.length < 2) return null;
  const first = seg[0];
  const last = seg[seg.length - 1];
  const spanMs = last.t - first.t;
  if (spanMs < minSpanMs) return null;
  const delta = last.used - first.used;
  if (delta < 0) return null;
  return Math.round((delta / (spanMs / HOUR_MS)) * 10) / 10;
}

// 从 quota.jsonl 或 sidebar-quota.jsonl 的原始行里抽出某一家工具的采样点 [{ t, used, resetsAt }]
export function extractQuotaPoints(rows, engine) {
  const out = [];
  for (const s of rows || []) {
    if (!s || typeof s !== 'object') continue;
    if (s.engine === engine && s.used != null && Number.isFinite(s.t)) {
      out.push({ t: s.t, used: Number(s.used), resetsAt: normReset(s.resetsAt) });
      continue;
    }
    if (engine === 'claude' && s.claude && s.claude.five != null && Number.isFinite(s.t)) {
      out.push({ t: s.t, used: Number(s.claude.five), resetsAt: normReset(s.claude.fiveResetsAt) });
    } else if (engine === 'codex' && s.codex && s.codex.short != null) {
      const t = Number.isFinite(s.codex.at) ? s.codex.at : s.t;
      if (Number.isFinite(t)) out.push({ t, used: Number(s.codex.short), resetsAt: normReset(s.codex.shortResetsAt) });
    } else if (engine === 'gemini' && s.gemini) {
      const used = s.gemini.short ?? s.gemini.five ?? s.gemini.used;
      const t = Number.isFinite(s.gemini.at) ? s.gemini.at : s.t;
      if (used != null && Number.isFinite(t)) {
        out.push({ t, used: Number(used), resetsAt: normReset(s.gemini.shortResetsAt ?? s.gemini.resetsAt) });
      }
    }
  }
  return out;
}

function readSidebarQuotaRows(file = SIDEBAR_QUOTA_FILE) {
  const rows = [];
  for (const line of C.readText(file).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch {}
  }
  return rows;
}

// 记录最近 2 小时的轻量快照，让三家（包括 Gemini）每小时内只要更新过就能算出消耗速度
export function recordQuotaSnapshots(usage, now = Date.now(), file = SIDEBAR_QUOTA_FILE) {
  if (!usage || typeof usage !== 'object') return;
  try {
    const existing = readSidebarQuotaRows(file);
    const lastByEngine = new Map();
    for (const r of existing) if (r?.engine && Number.isFinite(r.t)) lastByEngine.set(r.engine, r);
    const added = [];
    for (const engine of QUOTA_ENGINES) {
      const u = usage[engine];
      const w = u?.short;
      if (!w || w.used == null || !Number.isFinite(Number(w.used))) continue;
      if (w.resetsAt && w.resetsAt <= now) continue;
      const t = Number.isFinite(u.updated) && u.updated <= now ? u.updated : now;
      const used = Number(w.used);
      const prev = lastByEngine.get(engine);
      if (prev && prev.t === t && prev.used === used) continue;
      if (prev && Math.abs(t - prev.t) < MIN_SPAN_MS && Math.abs(used - prev.used) < 0.05) continue;
      added.push({ t, engine, used, resetsAt: normReset(w.resetsAt) });
    }
    if (!added.length) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (existing.length + added.length > 240) {
      const kept = [...existing, ...added].filter((r) => Number.isFinite(r?.t) && r.t >= now - KEEP_MS);
      fs.writeFileSync(file, kept.map((r) => JSON.stringify(r)).join('\n') + '\n');
    } else {
      fs.appendFileSync(file, added.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
  } catch {}
}

// 「等你处理」等待时间文案：N 分钟前到你这
export function waitTimeText(created, now = Date.now()) {
  const ms = typeof created === 'number' ? created : Date.parse(created || '');
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.max(0, Math.floor((now - ms) / 60000));
  if (minutes < 1) return '刚刚到你这';
  if (minutes < 60) return `${minutes} 分钟前到你这`;
  if (minutes < 1440) {
    const h = Math.floor(minutes / 60);
    const rem = minutes % 60;
    return rem ? `${h} 小时 ${rem} 分钟前到你这` : `${h} 小时前到你这`;
  }
  return `${Math.floor(minutes / 1440)} 天前到你这`;
}

function roleForSeat(job, roles) {
  if (job.role?.id) {
    const hit = roles.find((r) => r.id === job.role.id);
    if (hit) return hit;
  }
  const engine = job.coveringFor || job.kind;
  return roles.find((r) => r.engine === engine && r.mode === job.mode) || roles.find((r) => r.engine === engine) || null;
}

// 汇总正在干活的职位：运行中的外派任务 + 正在工作的主控对话（只列在干活的）
export function workingItems({
  jobs = [],
  roles = C.loadRoles(),
  projects = [],
  sessions = null,
  events = [],
  tasksOf = () => [],
  actionOf = () => null,
  titleOf = () => null,
  staleHours = 4,
  now = Date.now(),
} = {}) {
  const items = [];
  const tempColor = roles.find((r) => r.id === 'temp')?.color || '#c2410c';
  const mainRole = roles.find((r) => r.main) || roles[0] || { id: 'pm', name: '项目经理', color: '#7b8494' };
  const taskCache = new Map();
  const getTasks = (project) => {
    if (!project) return [];
    if (!taskCache.has(project)) taskCache.set(project, tasksOf(project) || []);
    return taskCache.get(project);
  };

  // 1. 运行中的外派任务
  for (const j of jobs) {
    if (!j || j.status !== 'running') continue;
    const seat = roleForSeat(j, roles);
    const seatName = seat?.name || j.role?.name || C.ENGINES[j.coveringFor || j.kind]?.label || j.coveringFor || j.kind;
    const covering = !!j.coveringFor;
    const who = covering ? `${C.standIn(j.kind, roles)}接替${seatName}` : seatName;
    const tasks = getTasks(j.project);
    const task = j.taskId ? tasks.find((t) => t.id === j.taskId) : null;
    const title = task?.title || jobTitle(j.task, 60) || C.firstLine(j.task, 60) || C.MODE_LABEL[j.mode] || '处理任务';
    const startedMs = j.started ? Date.parse(j.started) : NaN;
    items.push({
      kind: 'job',
      id: j.id,
      roleId: seat?.id || j.role?.id || j.kind,
      who,
      seatName,
      covering,
      engine: j.kind,
      project: j.project || null,
      taskId: j.taskId || null,
      title,
      started: j.started || null,
      since: Number.isFinite(startedMs) ? startedMs : 0,
      color: covering ? tempColor : seat?.color || '#7b8494',
      link: C.pageLink({ job: j.id }),
    });
  }

  // 2. 正在工作的主控对话
  const mainWhoSet = new Set(roles.filter((r) => r.mode === 'self').map((r) => r.id));
  const pickMainTask = (tasks, sessionId) => {
    const mine = tasks.filter((t) => t.status === 'doing' && mainWhoSet.has(t.who) && (!sessionId || t.session === sessionId));
    mine.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')));
    return mine[0] || null;
  };

  if (Array.isArray(sessions)) {
    for (const p of projects) {
      const tasks = getTasks(p.name);
      const list = projectSessionList(sessions, {
        project: p.name,
        tasks,
        nowMs: now,
        staleHours,
        detail: (r, state) => (r.engine && r.engine !== 'claude'
          ? { title: null, action: null }
          : {
            title: titleOf(r.transcript),
            action: state === 'working' ? actionOf(r.transcript) : null,
          }),
      }).filter((s) => s.state === 'working');
      const multi = list.length > 1;
      for (const s of list) {
        const task = pickMainTask(tasks, s.session) || (!multi ? pickMainTask(tasks, null) : null);
        const sessName = s.title ? C.firstLine(s.title, 18) : `对话 ${s.short}`;
        const parts = [];
        if (multi) parts.push(`「${sessName}」`);
        if (task) parts.push(`${task.id} ${task.title}`);
        if (s.action?.text) parts.push(s.action.text);
        items.push({
          kind: 'session',
          id: `${p.name}:${s.session}`,
          roleId: mainRole.id,
          who: mainRole.name,
          seatName: mainRole.name,
          covering: false,
          engine: mainRole.engine || 'claude',
          project: p.name,
          taskId: task?.id || null,
          title: parts.join(' · ') || '工作中',
          started: s.since ? new Date(s.since).toISOString() : null,
          since: s.since || 0,
          color: mainRole.color || '#7b8494',
          link: C.pageLink({ project: p.name, view: 'now' }),
        });
      }
    }
  } else {
    const states = projectEventStates(events);
    for (const p of projects) {
      const s = states.get(p.name);
      if (s?.state !== 'working') continue;
      const tasks = getTasks(p.name);
      const task = pickMainTask(tasks, null);
      const act = actionOf(s.transcript);
      const parts = [];
      if (task) parts.push(`${task.id} ${task.title}`);
      if (act?.text) parts.push(act.text);
      items.push({
        kind: 'session',
        id: `${p.name}:main`,
        roleId: mainRole.id,
        who: mainRole.name,
        seatName: mainRole.name,
        covering: false,
        engine: mainRole.engine || 'claude',
        project: p.name,
        taskId: task?.id || null,
        title: parts.join(' · ') || '工作中',
        started: s.since ? new Date(s.since).toISOString() : null,
        since: s.since || 0,
        color: mainRole.color || '#7b8494',
        link: C.pageLink({ project: p.name, view: 'now' }),
      });
    }
  }

  return items.sort((a, b) => (b.since || 0) - (a.since || 0));
}

// 汇总还没处理的待处理，带上等待时间和直达链接。
// 主控问的、不带按钮（choices）的能在侧边栏直接回复（C.canReplyInbox）：canReply 为 true，options 是快捷回复（zk ask --option）
export function waitingItems(inbox = [], now = Date.now()) {
  const open = (inbox || [])
    .filter((it) => it && (!it.status || it.status === 'open'))
    .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
  return open.map((it) => {
    const createdAt = C.inboxCreatedAt(it);
    const minutes = createdAt != null ? Math.max(0, Math.floor((now - createdAt) / 60000)) : null;
    const canReply = C.canReplyInbox(it);
    return {
      id: it.id,
      title: it.title || '待处理事项',
      detail: it.detail ? C.firstLine(it.detail, 100) : '',
      project: it.project || null,
      created: it.created || null,
      createdAt,
      minutes,
      waitText: createdAt != null ? waitTimeText(createdAt, now) : '',
      link: C.pageLink({ inbox: it.id }),
      canReply,
      options: canReply && Array.isArray(it.options) ? it.options.filter((o) => typeof o === 'string' && o.trim()) : [],
    };
  });
}

// 汇总侧边栏要用的全部数据：三家额度 + 消耗速度 + 在干活的职位 + 待处理
export function buildSidebar({
  now = Date.now(),
  cfg = C.loadConfig(),
  usage = engineUsage(),
  samples = null,
  jobs = null,
  inbox = null,
  roles = null,
  projects = null,
  sessions = undefined,
  events = null,
  tasksOf = (name) => C.loadTasks(name).tasks,
  actionOf = (file) => history.transcriptAction(file),
  titleOf = (file) => history.sessionTitle(file),
  record = false,
  off = null,
} = {}) {
  if (record) recordQuotaSnapshots(usage, now);

  const rawRows = Array.isArray(samples)
    ? samples
    : [...(fs.existsSync(quotaFile) ? quotaSamples() : []), ...readSidebarQuotaRows()];
  // 停用的工具：页面把它的点画成灰色
  const offMap = off ?? C.enginesOff();

  const quotas = QUOTA_ENGINES.map((engine) => {
    const raw = usage?.[engine] || null;
    const shortWin = raw?.short || null;
    const longWin = raw?.long || null;
    const shortReset = !!(shortWin?.resetsAt && shortWin.resetsAt <= now);
    const longReset = !!(longWin?.resetsAt && longWin.resetsAt <= now);
    const shortUsed = !shortReset && shortWin?.used != null && Number.isFinite(Number(shortWin.used)) ? Number(shortWin.used) : null;
    const longUsed = !longReset && longWin?.used != null && Number.isFinite(Number(longWin.used)) ? Number(longWin.used) : null;

    // 合并历史记录与当前实时额度点（若在 1 小时内）一起算消耗速度
    const pts = extractQuotaPoints(rawRows, engine);
    if (shortUsed != null) {
      const t = Number.isFinite(raw?.updated) && raw.updated <= now ? raw.updated : now;
      pts.push({ t, used: shortUsed, resetsAt: shortWin?.resetsAt ?? null });
    }
    const rate = burnRate(pts, { now });

    return {
      engine,
      label: C.ENGINES[engine]?.label || engine,
      used: shortUsed != null ? Math.round(shortUsed) : null,
      level: quotaLevel(shortUsed),
      burnRate: rate,
      shortLabel: raw?.shortLabel || '5 小时',
      resetsAt: shortWin?.resetsAt || null,
      longUsed: longUsed != null ? Math.round(longUsed) : null,
      longLabel: raw?.longLabel || '7 天',
      reset: shortReset,
      updated: raw?.updated || null,
      error: raw?.error || null,
      off: !!offMap[engine],
      offText: { missing: '没装', 'signed-out': '没登录' }[offMap[engine]?.auto] || '已停用',
    };
  });

  const roleList = roles ?? C.loadRoles();
  const jobList = jobs ?? C.listJobs(200);
  const projectList = projects ?? C.listProjects();
  const sessionList = sessions !== undefined ? sessions : C.readSessionStates();
  const eventList = events ?? (sessionList ? [] : C.recentEvents());
  const inboxList = inbox ?? C.listInbox();

  const working = workingItems({
    jobs: jobList,
    roles: roleList,
    projects: projectList,
    sessions: sessionList,
    events: eventList,
    tasksOf,
    actionOf,
    titleOf,
    staleHours: cfg.sessions?.staleHours ?? 4,
    now,
  });
  const waiting = waitingItems(inboxList, now);

  return {
    now,
    enabled: cfg.sidebar?.enabled !== false,
    quotas,
    working,
    waiting,
    waitingCount: waiting.length,
  };
}
