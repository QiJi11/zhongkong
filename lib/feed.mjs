import path from 'node:path';

export function firstLine(value, limit) {
  if (typeof value !== 'string') return '';
  const line = value.trim().split(/[\r\n]/, 1)[0];
  return limit === undefined ? line : [...line].slice(0, limit).join('');
}

// 外派任务给人看的名字（页面、历史、通知都用它）：派活单开头常是「# 目标」这类小标题，
// 跳过只有小标题的行、去掉 Markdown 记号，取第一句真正的内容
const HEADING_ONLY = /^(目标|任务|背景|需求|说明|接口|要求|验收标准|派活单)[：:]?$/;
export function jobTitle(task, limit) {
  if (typeof task !== 'string') return '';
  for (const raw of task.split(/\r?\n/)) {
    const line = raw.replace(/\*\*/g, '').replace(/^\s*(#+|>|[-*]|\d+[.、])\s*/, '').trim();
    if (line && !HEADING_ONLY.test(line)) return firstLine(line, limit);
  }
  return '';
}

export function resultSummary(result) {
  if (typeof result !== 'string') return '';
  for (const raw of result.split(/\r\n|[\r\n]/)) {
    const line = raw.trim().replace(/^(?:>\s*)+/, '');
    if (!line || line.startsWith('#') || /^(?:`{3,}|~{3,})/.test(line)) continue;
    if (/^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,}|={3,})$/.test(line)) continue;
    // 先取出行内代码原文，保留文件名、通配符和算式里的标点。
    const text = line
      .replace(/^(?:[-+*]|\d+[.)])\s+/, '')
      .replace(/(`+)(.*?)\1|\*\*|__|~~|`|\*(\S(?:.*?\S)?)\*/g, (_, ticks, code, emphasis) => code ?? emphasis ?? '')
      .trim();
    if (text) return firstLine(text, 120);
  }
  return '';
}

export function parseReview(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const issues = (list) => Array.isArray(list) && list.every((x) => x && typeof x === 'object');
  if (typeof data?.summary !== 'string' || !issues(data.must_fix) || !issues(data.suggestions)) return null;
  return { data, mustFix: data.must_fix.length, suggestions: data.suggestions.length };
}

// 工具调用的描述是主控自己写的，可能是英文：页面上是一句中文（「主控在工作，正在…」），不是中文的就换成笼统的说法
const chinese = (s) => (/[\u3400-\u9fff]/.test(s) ? s : '');

export function describeToolUse(tool) {
  const name = firstLine(tool?.name);
  const input = tool?.input;
  switch (name) {
    case 'Bash':
    case 'PowerShell': {
      const description = firstLine(input?.description);
      if (description) return chinese(description) || '运行命令';
      return firstLine(input?.command, 60) || '运行命令';
    }
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'Read': {
      const file = path.basename(firstLine(input?.file_path) || firstLine(input?.notebook_path));
      const verb = name === 'Read' ? '看' : '改';
      return file ? `${verb} ${file}` : verb + '文件';
    }
    case 'Grep':
    case 'Glob': {
      const pattern = firstLine(input?.pattern);
      return pattern ? `搜 ${pattern}` : '搜索';
    }
    case 'Agent':
    case 'Task': {
      const description = chinese(firstLine(input?.description));
      return description ? `派子任务：${description}` : '派子任务';
    }
    case 'WebSearch':
    case 'WebFetch':
      return '查网页';
    case 'Skill':
      return firstLine(input?.skill) ? `用技能 ${firstLine(input.skill)}` : '用技能';
    case 'ToolSearch':
      return '找工具';
    case 'TodoWrite':
      return '更新计划';
    default:
      return name ? mcpAction(name) : null;
  }
}

export function latestMainAction(transcript) {
  const lines = transcript.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let record;
    try {
      record = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (record?.type !== 'assistant' || record.isSidechain) continue;
    const blocks = record.message?.content;
    if (!Array.isArray(blocks)) return null;
    const tool = blocks.findLast((b) => b?.type === 'tool_use');
    const text = describeToolUse(tool);
    const t = new Date(record.timestamp ?? NaN).getTime();
    return text && Number.isFinite(t) ? { text, t } : null;
  }
  return null;
}

export function projectFeed(events, project, requestedLimit) {
  const requested = Number(requestedLimit === '' ? 300 : requestedLimit ?? 300);
  const limit = Number.isFinite(requested) ? Math.max(0, Math.min(1000, Math.trunc(requested))) : 300;
  if (!limit) return [];
  return events.filter((e) => e.project === project).sort((a, b) => a.t - b.t).slice(-limit);
}

// 外接工具（名字是 mcp__服务__工具）：说人话，不露出工具的英文名
function mcpAction(name) {
  if (!name.startsWith('mcp__')) return `用 ${name}`;
  const n = name.toLowerCase();
  if (n.includes('browser') || n.includes('chrome')) return '用浏览器查看页面';
  if (n.includes('computer-use') || n.includes('computer_use')) return '操作电脑上的软件';
  if (n.includes('update_plan')) return '更新计划';
  if (n.includes('artifact')) return '整理要给你看的页面';
  return '用外接工具';
}

// ---------- 项目状态：按主控对话的钩子事件算 ----------
// 页面的状态：working 干活中 / idle 空闲 / off 没在运行。resume 是批准以后接着干活。
// 等批准不改变状态（批准只会在一轮干活中间出现）：等批准的对话单独列在 approvals 里
export const STATE_OF_EVENT = { prompt: 'working', resume: 'working', permission: 'working', stop: 'idle', start: 'idle', end: 'idle', idle: 'idle' };

export function isSessionEvent(e) {
  return e?.event === 'notification' || Object.hasOwn(STATE_OF_EVENT, e?.event);
}

// 等批准的钩子事件：新版是 permission，老的 notification 带 waitKind
export const isApprovalEvent = (e) => e?.event === 'permission' || (e?.event === 'notification' && e.waitKind === 'permission');

// 一条钩子事件（或对话状态文件）对应的状态；对话结束了是 off
export function eventState(e) {
  if (!e || e.event === 'end') return 'off';
  if (e.event === 'notification') return e.waitKind === 'permission' ? 'working' : 'idle';
  return STATE_OF_EVENT[e.event] || 'idle';
}

// 按项目合并每个对话的最新状态：有一个在干活就是干活中，否则有开着的就是空闲。
// since、transcript 取决定状态的那个对话（同一档里取最近的）。没有开着的对话的项目不在结果里（没在运行）。
// approvals：这个项目里还在等批准的对话 [{ session, since, message }]（钩子写在对话状态的 approval 里）
const STATE_RANK = { working: 2, idle: 1 };
export function projectSessionStates(records) {
  const out = new Map();
  const live = [];
  for (const r of records || []) {
    if (!r?.project) continue;
    const state = eventState(r);
    if (state === 'off') continue;
    live.push(r);
    const cur = out.get(r.project);
    const t = Number(r.t) || 0;
    if (cur && (STATE_RANK[cur.state] > STATE_RANK[state] || (cur.state === state && cur.since >= t))) continue;
    out.set(r.project, { state, since: t, session: r.session ?? null, transcript: r.transcript || null, ...(r.engine ? { engine: r.engine } : {}), approvals: [] });
  }
  for (const r of live) {
    if (r.approval) out.get(r.project).approvals.push({ session: r.session ?? null, since: Number(r.approval.since) || 0, message: r.approval.message || '' });
  }
  for (const p of out.values()) p.approvals.sort((a, b) => a.since - b.since);
  return out;
}

// 同一个项目开着的每个主控对话（页面按对话分开显示）：没结束、staleHours 小时内有动静的对话状态记录（和 core.liveSessions 同一个算法），
// 状态是 off 的不列。detail(r, state) 给这个对话的 { title, action, context }（要读记录文件，由调用方给，这里不碰文件）。
// doing：这个对话认领（任务上的 session 对得上）、状态是 doing 的任务号。干活中的在前，同一档按 since 从新到旧
export function projectSessionList(records, { project, tasks = [], nowMs = Date.now(), staleHours = 4, detail = () => ({}) } = {}) {
  const cutoff = nowMs - staleHours * 3600000;
  const out = [];
  for (const r of records || []) {
    if (!r || r.project !== project || !Number.isFinite(r.t) || r.t < cutoff || r.t > nowMs) continue;
    const state = eventState(r);
    const session = String(r.session || '').replace(/[^\w-]/g, '');
    if (state === 'off' || !session) continue;
    const d = detail(r, state) || {};
    out.push({
      session,
      short: session.slice(0, 8),
      ...(r.engine ? { engine: r.engine } : {}),
      title: d.title ?? null,
      state,
      since: r.t,
      action: d.action ?? null,
      context: d.context ?? null,
      approval: r.approval ? { since: Number(r.approval.since) || 0, message: r.approval.message || '' } : null,
      doing: (tasks || []).filter((t) => t?.status === 'doing' && t.session === session).map((t) => t.id),
    });
  }
  return out.sort((a, b) => (b.state === 'working') - (a.state === 'working') || b.since - a.since);
}

// 刚升级、还没有对话状态文件时：按事件文件里每个项目的最后一件钩子事件算（记录文件取这个项目最后报上来的那个）。
// 等批准的事件不改状态；每个对话最后一件是等批准的，算在 approvals 里
export function projectEventStates(events) {
  const last = new Map();
  const transcripts = new Map();
  const sessions = new Map();
  for (const e of events || []) {
    if (!e?.project || !isSessionEvent(e)) continue;
    sessions.set(e.session || '\0' + e.project, e);
    if (isApprovalEvent(e)) continue;
    last.set(e.project, e);
    if (e.transcript) transcripts.set(e.project, e.transcript);
  }
  const out = new Map();
  for (const [project, e] of last) {
    const state = eventState(e);
    if (state !== 'off') out.set(project, { state, since: e.t, session: e.session ?? null, transcript: transcripts.get(project) || null, ...(e.engine ? { engine: e.engine } : {}), approvals: [] });
  }
  for (const e of sessions.values()) {
    if (!isApprovalEvent(e)) continue;
    if (!out.has(e.project)) out.set(e.project, { state: 'working', since: e.t, session: e.session ?? null, transcript: transcripts.get(e.project) || null, ...(e.engine ? { engine: e.engine } : {}), approvals: [] });
    out.get(e.project).approvals.push({ session: e.session ?? null, since: e.t, message: e.message || '' });
  }
  return out;
}
