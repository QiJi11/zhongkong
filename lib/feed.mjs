import path from 'node:path';

export function firstLine(value, limit) {
  if (typeof value !== 'string') return '';
  const line = value.trim().split(/[\r\n]/, 1)[0];
  return limit === undefined ? line : [...line].slice(0, limit).join('');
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

export function describeToolUse(tool) {
  const name = firstLine(tool?.name);
  const input = tool?.input;
  switch (name) {
    case 'Bash':
      return firstLine(input?.description) || firstLine(input?.command, 60) || '运行命令';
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
      const description = firstLine(input?.description);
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
  const lines = transcript.split('\n');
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
// 页面的状态：working 干活中 / needs 等你批准 / idle 空闲 / off 没在运行。resume 是批准以后接着干活
export const STATE_OF_EVENT = { prompt: 'working', resume: 'working', stop: 'idle', start: 'idle', end: 'idle', idle: 'idle', permission: 'needs' };

export function isSessionEvent(e) {
  return e?.event === 'notification' || Object.hasOwn(STATE_OF_EVENT, e?.event);
}

// 一条钩子事件（或对话状态文件）对应的状态；对话结束了是 off
export function eventState(e) {
  if (!e || e.event === 'end') return 'off';
  if (e.event === 'notification') return e.waitKind === 'permission' ? 'needs' : 'idle';
  return STATE_OF_EVENT[e.event] || 'idle';
}

// 按项目合并每个对话的最新状态：有一个在干活就是干活中，否则有等批准的就是等你批准，否则有开着的就是空闲。
// since、message、transcript 取决定状态的那个对话（同一档里取最近的）。没有开着的对话的项目不在结果里（没在运行）
const STATE_RANK = { working: 3, needs: 2, idle: 1 };
export function projectSessionStates(records) {
  const out = new Map();
  for (const r of records || []) {
    if (!r?.project) continue;
    const state = eventState(r);
    if (state === 'off') continue;
    const cur = out.get(r.project);
    const t = Number(r.t) || 0;
    if (cur && (STATE_RANK[cur.state] > STATE_RANK[state] || (cur.state === state && cur.since >= t))) continue;
    out.set(r.project, { state, since: t, message: state === 'needs' ? r.message || '' : '', session: r.session ?? null, transcript: r.transcript || null });
  }
  return out;
}

// 刚升级、还没有对话状态文件时：按事件文件里每个项目的最后一件钩子事件算（记录文件取这个项目最后报上来的那个）
export function projectEventStates(events) {
  const last = new Map();
  const transcripts = new Map();
  for (const e of events || []) {
    if (!e?.project || !isSessionEvent(e)) continue;
    last.set(e.project, e);
    if (e.transcript) transcripts.set(e.project, e.transcript);
  }
  const out = new Map();
  for (const [project, e] of last) {
    const state = eventState(e);
    if (state !== 'off') out.set(project, { state, since: e.t, message: state === 'needs' ? e.message || '' : '', session: e.session ?? null, transcript: transcripts.get(project) || null });
  }
  return out;
}
