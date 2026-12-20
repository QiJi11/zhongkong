import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { codexWindowsSandboxArgs, killTree, modelOptions, platformName, prepareModelCall, spawn, statePath, writeChildStdin } from './platform.mjs';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import * as C from './core.mjs';
import { describeToolUse } from './feed.mjs';
import { parseCodex, parseGemini } from './history.mjs';
import { stopJob, resumeMeetingJob, geminiWrites, CLAUDE_NO_HOOKS } from './zk.mjs';
import { makeBrief, fallbackBrief } from './meeting-brief.mjs';
import { replacementFor } from './team-switch.mjs';

const root = path.join(C.STATE, 'meetings');
const meetingId = /^mt-\d{4}-\d{6}-[a-f0-9]{4}$/;
const rooms = new Map();
const defaults = {
  content: ['内容与设计代表', 'designer', 'editor'],
  backend: ['后端代表', 'backend'],
  ideas: ['点子王', 'ideas'],
  gate: ['把关代表', 'reviewer', 'checker'],
  pm: ['项目经理', 'pm'],
};
// 标准席位用的工具停用了要换人时，席位当哪种干活方式算（换人规则见 lib/team-switch.mjs 的 replacementFor）
const SEAT_MODE = { content: 'copy', backend: 'write', ideas: 'plan', gate: 'review', pm: 'consult' };
const importance = { 重要: 'key', 建议: 'suggest', 补充: 'extra' };
const emptyUsage = () => ({ input: null, cached: null, output: null });
const usageKeys = ['input', 'cached', 'output', 'thinking'];

// 只留拿到了数的几项
function counted(usage) {
  return Object.fromEntries(usageKeys.filter((k) => Number.isFinite(usage?.[k])).map((k) => [k, usage[k]]));
}

// Codex 的 turn.completed、Gemini 的 result 交的是整个会话到现在的累计：减去同一会话上一次的累计才是这一次的
function sinceLast(total, last) {
  if (!last) return counted(total);
  return Object.fromEntries(usageKeys.filter((k) => Number.isFinite(total[k]) && (!Number.isFinite(last[k]) || total[k] >= last[k]))
    .map((k) => [k, total[k] - (Number.isFinite(last[k]) ? last[k] : 0)]));
}

function problem(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

// 给用户看的简短原因：出错的地方写了 reason 就用它，否则取第一句（不超过 30 字）
function shortReason(e) {
  if (e?.reason) return e.reason;
  const first = String(e?.message ?? e ?? '').split(/[。！？\r\n]/)[0].trim();
  return [...first].slice(0, 30).join('') || '出了点问题';
}
const failure = (message, reason) => Object.assign(new Error(message), { reason });
const fileReasons = { EACCES: '没有写入权限', EPERM: '没有写入权限', ENOSPC: '磁盘空间不够', EROFS: '磁盘是只读的',
  ENOENT: '文件夹不在了', EEXIST: '同名文件已经存在', ENOTDIR: '路径被同名文件挡住了' };
const fileReason = (e) => fileReasons[e.code] || (e.code ? '写文件出错（' + e.code + '）' : shortReason(e));

export function listMeetings({ project, status } = {}) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((id) => meetingId.test(id))
    .map((id) => C.readJSON(path.join(root, id, 'meta.json')))
    .filter((m) => m && (project === undefined || m.project === project) && (!status || m.status === status))
    .sort((a, b) => b.started.localeCompare(a.started));
}

function projectInfo(name) {
  if (name == null) return null;
  return C.listProjects().find((p) => p.name === name) || problem('没有这个项目', 404);
}

// 席位当哪种干活方式算（换人规则用）：标准席位见 SEAT_MODE；邀请来的职位用它自己的，主控处理的当后台顾问
const seatMode = (seatId, role) =>
  Object.hasOwn(SEAT_MODE, seatId) ? SEAT_MODE[seatId] : role?.mode && role.mode !== 'self' ? role.mode : 'consult';

// 席位用的工具被用户停用了：按换人规则换到哪家坐（没停用、或者换不了返回 null）
function offSwap(engine, mode, off, cfg) {
  if (!engine || !off[engine]) return null;
  const to = replacementFor({ engine, mode }, new Set(Object.keys(off)), cfg);
  if (!to) return null;
  return { engine: to.engine, model: to.model, swappedFrom: engine,
    swapNote: `${C.ENGINES[engine].label} 停用中，这次换 ${C.ENGINES[to.engine].label} 来坐` };
}

function seatsFor(ids, project, cfg) {
  if (!Array.isArray(ids) || !ids.includes('pm')) problem('必须保留项目经理');
  const roles = C.loadRoles();
  const off = C.enginesOff();
  const library = C.avatarLibrary();
  const seats = [...new Set(ids)].map((seat) => {
    if (typeof seat !== 'string') problem('席位名无效');
    const standard = Object.hasOwn(defaults, seat);
    const front = !['gate', 'pm'].includes(seat);
    const [name, ...roleIds] = standard ? defaults[seat] : [null, seat];
    const roleId = seat === 'content' && project?.type === 'content' ? 'editor' : roleIds[0];
    const role = roles.find((r) => r.id === roleId);
    if (!standard && (!role || ['temp', 'secretary', 'system', 'user'].includes(seat))) problem('不能邀请这个职位：' + seat);
    let options = standard ? cfg.meeting.seats[seat] : role;
    // 席位用的工具被用户停用了：按换人规则换一家坐（席位当什么干活方式见 SEAT_MODE），席位上记下原来是哪家
    let swap = null;
    const sw = offSwap(options?.engine, seatMode(seat, role), off, cfg);
    if (sw) {
      swap = { swappedFrom: sw.swappedFrom, swapNote: sw.swapNote };
      options = { engine: sw.engine, model: sw.model };
    }
    const { engine } = options;
    const model = swap ? options.model : !standard && engine === 'gemini' ? cfg.meeting.seats.ideas.model : options.model || cfg[engine]?.model || cfg.codex.review.model;
    if (!['codex','claude','gemini'].includes(engine) || !model) problem('席位配置无效：' + seat);
    return { seat, name: name || role.name, roleIds, roleId, engine, model,
      effort: engine === 'codex' ? standard && options.effort || 'medium' : null, front, ...(swap || {}),
      color: role?.color, avatar: role?.avatar, image: role && C.roleImage(role, library, { engine })?.file, sessionId: null, lastSeenSeq: 0,
      usage: emptyUsage(), usageLog: [], sessionTotal: null, calls: 0, state: 'idle' };
  });
  if (!seats.some((s) => s.front)) problem('至少保留一个台前席位');
  return seats;
}

function sections(text, pattern) {
  const out = new Map();
  const marks = [...text.matchAll(pattern)];
  marks.forEach((match, i) => out.set(match[1], text.slice(match.index + match[0].length, marks[i + 1]?.index).trim()));
  return out;
}

const linesOf = (text) => String(text).replaceAll('\r\n', '\n').trim().split('\n');
const valueOf = (lines, mark) => lines.find((l) => l.startsWith('[' + mark + ']'))?.slice(mark.length + 2).trim() || '';
const frontMarkers = /^\[(跳过|轻重|回应|为什么重要|正文|下一位|核实|对用户说|继续听)\]/;

export function parseFront(text) {
  const lines = linesOf(text);
  if (lines.includes('[跳过]')) return { pass: true };
  const label = valueOf(lines, '轻重');
  const level = Object.hasOwn(importance, label) ? importance[label] : 'extra';
  const begin = lines.indexOf('[正文]');
  const body = lines.slice(begin + 1).filter((l) => !frontMarkers.test(l)).join('\n').trim();
  return { pass: false, importance: level, why: level === 'key' && valueOf(lines, '为什么重要') || null,
    text: body, replyTo: valueOf(lines, '回应') || null, next: valueOf(lines, '下一位') || null };
}

export function parseNotes(raw) {
  const text = linesOf(raw).join('\n');
  if (!text || text === '[无纸条]') return [];
  const notes = [];
  for (const match of text.matchAll(/^\[纸条\][ \t]*\n([\s\S]*?)^\[\/纸条\][ \t]*$/gm)) {
    const lines = linesOf(match[1]);
    const fields = ['类型','对象','依据','内容'].map((tag) => valueOf(lines, tag));
    if (fields.every(Boolean)) {
      const [type, target, basis, text] = fields;
      notes.push({ type, target, basis, text });
    }
  }
  const starts = linesOf(text).filter((l) => l.trimEnd() === '[纸条]').length;
  const ends = linesOf(text).filter((l) => l.trimEnd() === '[/纸条]').length;
  return notes.length && notes.length === starts && starts === ends ? notes.slice(0, 3) : [{ text: text.replace(/^\[(?:\/?纸条|类型|对象|依据|内容)\][ \t]*/gm, '').trim() }];
}

export function parseManager(raw) {
  const lines = linesOf(raw);
  const checks = [];
  for (const line of lines) {
    const m = line.match(/^\[核实\]\s*纸条\s*(\d+)\s*[|｜]\s*(属实|误报|暂不急)\s*[|｜]\s*(.+)$/);
    if (m) checks.push({ noteId: '纸条' + m[1], verdict: m[2], reason: m[3].trim() });
  }
  const speaks = lines.includes('[对用户说]');
  return { checks, recognized: speaks || lines.includes('[继续听]'), speech: speaks ? parseFront(raw) : null };
}

export function parseSummary(raw, roles, existing = []) {
  const block = linesOf(raw).join('\n').match(/^\[会议纪要\][ \t]*\n([\s\S]*?)^\[\/会议纪要\][ \t]*$/m);
  if (!block) problem('项目经理没有交回完整的会议纪要', 422);
  const parts = sections(block[1], /^\[(已经定下的事|还有分歧的地方|建议任务)\][ \t]*$/gm);
  if (parts.size !== 3) problem('会议纪要缺少栏目', 422);
  const proposals = [];
  const waits = [];
  for (const line of linesOf(parts.get('建议任务'))) {
    if (!line.trim() || /^-?\s*无[。.]?$/.test(line.trim())) continue;
    const m = line.trim().match(/^-\s*标题[：:]\s*(.+?)\s*[|｜]\s*交给[：:]\s*(.+?)\s*[|｜]\s*等待[：:]\s*(.+)$/);
    if (!m) problem('建议任务格式不完整：' + line, 422);
    const who = m[2] === '你' ? 'user' : roles.find((r) => r.name === m[2])?.id;
    if (!who) problem('建议任务没有对应的职位：' + m[2], 422);
    proposals.push({ key: 'p' + (proposals.length + 1), title: m[1], who, after: [], why: '' });
    waits.push(m[3].trim());
  }
  // 等待里写了却对不上任务或建议的，不悄悄丢掉前置：整份纪要算没写成（可以重新生成）
  for (const [i, p] of proposals.entries()) {
    const wait = waits[i];
    if (wait === '无') continue;
    const lookup = (title) => proposals.find((x) => x !== p && x.title === title)?.key || existing.find((t) => t.title === title)?.id;
    const names = lookup(wait) ? [wait] : wait.split(/[、，,]/).map((s) => s.trim()).filter(Boolean);
    const missing = names.length ? names.find((name) => !lookup(name)) : wait;
    if (missing) {
      const message = '「' + p.title + '」要等的「' + missing + '」找不到对应的任务或建议';
      throw Object.assign(new Error(message), { status: 422, reason: message });
    }
    p.after = [...new Set(names.map(lookup))];
  }
  return { decisions: parts.get('已经定下的事'), proposals,
    markdown: [...parts].map(([heading, body]) => '## ' + heading + '\n\n' + body).join('\n\n') + '\n' };
}

// 会前简报已经写在前情里，不再当消息发给席位
export function visibleMessages(messages, seat) {
  return messages.filter((m) => m.kind !== 'brief' && (m.updatedSeq || m.seq) > (seat.sessionId ? seat.lastSeenSeq : 0) &&
    (m.channel === 'public' || seat.seat === 'pm' || (!seat.front && m.from === seat.seat)));
}

function promptFor(room, seat, mode, mentions) {
  const { meta } = room;
  const project = projectInfo(meta.project);
  const cwd = project ? path.resolve(project.dir, project.code || '.') : C.ROOT;
  const messages = visibleMessages(room.messages, seat);
  const images = [...new Set(messages.flatMap((m) => m.images).map((f) => path.join(room.dir, 'files', f)))];
  const parts = [];
  if (!seat.sessionId) {
    const rules = sections(fs.readFileSync(path.join(C.RULES, 'MEETING.md'), 'utf8'), /^## ([^\r\n]+)\r?$/gm);
    const title = Object.hasOwn(defaults, seat.seat) ? defaults[seat.seat][0] : '临时加入的台前代表';
    if (!rules.get('共用') || !rules.get(title)) throw new Error('会议规矩缺少章节：' + title);
    parts.push(rules.get('共用'), rules.get(title).replaceAll('{职位名}', seat.name).replaceAll('{职责}', C.findRole(seat.roleId)?.desc || ''),
      '议题：' + meta.topic, '前情：' + meta.brief, '参加席位：' + meta.seats.map((s) => s.name).join('、'),
      '可读目录：' + [cwd, project?.dir, C.RULES].filter(Boolean).join('、') + '。会议记录只使用发给你的消息与附件。');
    if (project) parts.push('项目 CLAUDE.md\n' + C.readText(path.join(project.dir, 'CLAUDE.md')),
      '未完成任务\n' + JSON.stringify(C.loadTasks(meta.project).tasks.filter((t) => t.status !== 'done')
        .map(({ id, status, who, title }) => ({ id, status, who, title }))));
  }
  parts.push('新消息\n' + JSON.stringify(messages.map((m) => ({ ...m, images: m.images.map((f) => path.join(room.dir, 'files', f)) }))));
  if (images.length && seat.engine !== 'codex') parts.push('请只读查看消息中的图片：\n' + images.join('\n'));
  if (mentions.includes(seat.seat)) parts.push('用户直接 @ 了你。');
  if (mode === 'summary') parts.push('现在散会，请按散会格式写会议纪要。可交给：' + C.loadRoles().map((r) => r.name).concat('你').join('、'));
  else parts.push('现在是第 ' + meta.round + ' 轮，请按' + seat.name + '的会中格式回应。');
  return { cwd, images, text: parts.join('\n\n'), seen: room.seq };
}

export function commandFor(seat, prompt, cfg, platform) {
  const { engine, model, effort, sessionId } = seat;
  if (engine === 'claude') {
    const rest = ['--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', model,
      '--strict-mcp-config', ...CLAUDE_NO_HOOKS, '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read', 'Glob', 'Grep', '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'];
    if (sessionId) rest.push('--resume', sessionId);
    return prepareModelCall('claude', cfg.claude.command, rest, prompt.text, { platform });
  }
  if (engine === 'codex') {
    const rest = ['exec', ...(sessionId ? ['resume'] : [])];
    // -i <FILE>... 会把后面所有不带横线的参数都当成图片，挪到带横线的选项前面，避免吞掉会话号和正文
    for (const image of prompt.images || []) rest.push('-i', image);
    if (cfg.codex.ignoreUserConfig) rest.push('--ignore-user-config');
    rest.push('--json', '--skip-git-repo-check',
      ...(sessionId ? ['-c', 'sandbox_mode="read-only"'] : ['--sandbox', 'read-only']),
      ...codexWindowsSandboxArgs(cfg, platform),
      '-m', model, '-c', `model_reasoning_effort="${effort}"`);
    if (sessionId) rest.push(sessionId);
    return prepareModelCall('codex', cfg.codex.command, rest, prompt.text, { platform });
  }
  // 和只读的外派单一样带上 readSettings：不带的话它想跑一次命令，这次发言就整个停掉
  const rest = ['--output-format', 'stream-json', '--model', model, '--add-dir', C.ROOT, '--mode', 'plan', '--sandbox',
    '--settings', JSON.stringify(cfg.gemini.readSettings || {})];
  if (sessionId) rest.push('--conversation', sessionId);
  return prepareModelCall('gemini', cfg.gemini.command, rest, prompt.text, { platform });
}

// 只推已经进入正文的字，标记刚好跨两个增量时，先留住可能是标记的那一行。
function preview(raw, seat) {
  if (seat.seat === 'gate') {
    const body = raw.match(/^\[内容\][ \t]*([^\r\n]*)/m);
    return body?.[1] || '';
  }
  if (!seat.front && !/^\[对用户说\][ \t]*\r?$/m.test(raw)) return '';
  const start = raw.match(/^\[正文\][ \t]*\r?\n/m);
  if (!start) return '';
  return raw.slice(start.index + start[0].length).split(/(?:^|\r?\n)\[/, 1)[0].trimEnd();
}

// 正文之前已经收到的轻重、为什么重要、回应；没写的给 null（和 parseFront 一样，只有重要的才带为什么）
function heading(raw) {
  const end = raw.search(/^\[正文\]/m);
  const lines = linesOf(end < 0 ? raw : raw.slice(0, end));
  const label = valueOf(lines, '轻重');
  const level = Object.hasOwn(importance, label) ? importance[label] : null;
  return { importance: level, why: level === 'key' && valueOf(lines, '为什么重要') || null, replyTo: valueOf(lines, '回应') || null };
}

// delta 收到 { text }；每次发言的第一段另带 importance、why、replyTo
function outputReader(seat, delta, activity) {
  let raw = '', final = null, sent = '', session = null, failed = null;
  let totals = null;
  const assistantUsage = new Map(); // 助手消息编号 → 这条消息的计量（同一条消息会分几次推来）
  const records = [];
  function partial(text) {
    raw += text;
    const body = preview(raw, seat);
    if (body.length > sent.length && body.startsWith(sent)) {
      delta(sent ? { text: body.slice(sent.length) } : { text: body, ...heading(raw) });
      sent = body;
    }
  }
  function tool(name, input = {}) {
    const file = input.file_path || input.Path || input.AbsolutePath || input.TargetFile;
    const command = String(input.command || input.CommandLine || '');
    const read = command.match(/\b(?:cat|head|tail|sed|get-content|gc|type)\s+[^;&|\n]*?([\w.\-/\\]+\.[\w-]+)(?:['"\s]|$)/i);
    const label = file || read ? describeToolUse({ name: 'Read', input: { file_path: file || read[1] } })
      : describeToolUse({ name: ({ PowerShell: 'Bash', command_execution: 'Bash', run_command: 'Bash', grep_search: 'Grep', find_by_name: 'Glob' })[name] || name });
    if (label) activity('正在' + label);
  }
  function line(line) {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (!e || typeof e !== 'object') return;
    if (seat.engine === 'codex') {
      if (e.type === 'thread.started') session = e.thread_id;
      if (e.type === 'turn.completed') records.push(line);
      if (e.type === 'turn.failed' || e.type === 'error') failed = `${C.ENGINE_NAME[seat.engine]} 发言失败`;
      const i = e.item;
      if (e.type === 'item.started' && i?.type === 'command_execution') tool(i.type, i);
      if (e.type === 'item.started' && i?.type === 'mcp_tool_call') tool(i.tool, i.arguments);
      if (e.type === 'item.completed' && i?.type === 'agent_message' && i.phase !== 'commentary' && typeof i.text === 'string') {
        final = i.text;
        if (preview(i.text, seat)) { raw = ''; partial(i.text); }
      }
    } else if (seat.engine === 'gemini') {
      if (e.event === 'init') session = e.conversation_id;
      const s = e.step_update;
      if (s?.step_type === 'agent_response') {
        if (s.state === 'DONE' && s.usage) records.push(JSON.stringify({ step_update: { step_index: s.step_index, step_type: s.step_type, state: s.state, usage: s.usage } }));
        if (typeof s.text_delta === 'string') partial(s.text_delta);
      }
      if (s?.step_type === 'tool') {
        const writes = geminiWrites(line);
        if (Object.values(writes).some((list) => list.length)) throw new Error(`把这次发言停下了：${C.ENGINE_NAME.gemini} 尝试改动文件，请查看项目。`);
        if (s.state === 'ACTIVE') tool(s.tool_name || s.tool_info?.name, s.tool_info?.parameters);
      }
      if (e.event === 'result') {
        final = e.result?.response;
        const u = e.result?.usage;
        if (u) totals = { input: u.input_tokens, cached: u.cache_read_tokens, output: u.output_tokens, thinking: u.thinking_tokens };
        if (e.result?.status && e.result.status !== 'SUCCESS') failed = `${C.ENGINE_NAME[seat.engine]} 发言失败`;
      }
    } else {
      session ||= e.session_id;
      if (e.parent_tool_use_id) return;
      if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta') partial(e.event.delta.text);
      if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
        const mu = e.message.usage;
        if (mu && e.message.id) assistantUsage.set(e.message.id, mu);
        const blocks = e.message.content;
        for (const b of blocks) if (b.type === 'tool_use') tool(b.name, b.input);
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        if (text) final = text;
      }
      if (e.type === 'result') {
        if (typeof e.result === 'string') final = e.result;
        if (e.is_error) failed = `${C.ENGINE_NAME[seat.engine]} 发言失败`;
        const u = e.usage;
        if (u) totals = { input: Number.isFinite(u.input_tokens) ? u.input_tokens + (u.cache_creation_input_tokens || 0) : null,
          cached: u.cache_read_input_tokens, output: u.output_tokens, thinking: u.output_tokens_details?.thinking_tokens ?? u.thinking_tokens };
      }
    }
  }
  // usage 是这一次的用量（Claude 的 result、Gemini 逐步的）；total 是会话累计（Codex 最后一个 turn.completed、Gemini 的 result）
  return { line, finish() {
    const result = { raw: final || raw, session, failed, sent };
    if (seat.engine === 'codex') return { ...result, usage: null, total: parseCodex(records.at(-1) || '').usage };
    if (seat.engine === 'gemini') return { ...result, usage: parseGemini(records.join('\n')).usage, total: totals };
    // result 没来（中途失败、被停）：用已经收到的助手消息计量
    let usage = totals;
    if (!usage && assistantUsage.size) {
      usage = { input: 0, cached: 0, output: 0, thinking: 0 };
      for (const u of assistantUsage.values()) {
        usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        usage.cached += u.cache_read_input_tokens || 0;
        usage.output += u.output_tokens || 0;
        usage.thinking += u.output_tokens_details?.thinking_tokens ?? u.thinking_tokens ?? 0;
      }
    }
    return { ...result, usage, total: null };
  } };
}

function meetingEvent(meta, event, extra = {}) {
  C.appendEvent({ event, meeting: meta.id, project: meta.project, topic: meta.topic, tasksAdded: meta.tasksAdded, ...extra });
}

function messagesOnDisk(dir) {
  const messages = new Map();
  for (const line of C.readText(path.join(dir, 'messages.jsonl')).split('\n')) {
    if (line) {
      const m = JSON.parse(line);
      messages.set(m.seq, m);
    }
  }
  return [...messages.values()];
}

export function getMeeting(id) {
  if (!meetingId.test(id)) problem('没有这场会议', 404);
  if (rooms.has(id)) return rooms.get(id);
  const dir = path.join(root, id);
  const meta = C.readJSON(path.join(dir, 'meta.json'));
  if (!meta) problem('没有这场会议', 404);
  const room = new Meeting(meta, dir, messagesOnDisk(dir));
  // 只有后台进程会走到这里。盘上还挂着散会中、写纪要中的，是上次后台退出时没走完：不会再接着跑，改成失败提示
  const stale = meta.summarizing;
  if (stale) Object.assign(meta, { summarizing: false, summaryError: '中控后台重启了，纪要没写完，请重新生成' });
  if (meta.status === 'open') {
    for (const seat of meta.seats) if (['reading', 'speaking'].includes(seat.state)) seat.state = 'idle';
    if (meta.ending) Object.assign(meta, { ending: false, endError: '中控后台重启了，散会没走完，请再点一次「散会」' });
  }
  // 会前简报没生成完后台就退出了：不再压缩，拼一份原文摘录顶上（写消息、存盘）
  if (meta.briefStatus === 'making') {
    try { room.finishBrief(fallbackBrief({ project: meta.project, topic: meta.topic })); } catch {}
  }
  if (meta.status === 'open' || stale) room.save();
  rooms.set(id, room);
  return room;
}

export function startMeeting({ project = null, topic, brief = '', seats = Object.keys(defaults) }) {
  const info = projectInfo(project);
  const existing = listMeetings({ project, status: 'open' })[0];
  if (existing) return getMeeting(existing.id).meta;
  if (typeof topic !== 'string' || !topic.trim() || typeof brief !== 'string') problem('请填写议题和文字前情');
  const id = C.newId('mt');
  // 传了前情就直接用；没传的在后台生成会前简报（briefStatus: making → done / fallback）
  const given = brief.trim() !== '';
  const meta = { id, project, topic: topic.trim(), brief: given ? brief : '', briefStatus: given ? 'done' : 'making', briefMissing: [],
    status: 'open', started: C.now(), ended: null, round: 0,
    seats: seatsFor(seats, info, C.loadConfig()), pausedJobs: [], pauseFailed: [], resumedJobs: [], proposals: null, tasksAdded: [], decision: null };
  const dir = path.join(root, id);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'files'));
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), '');
  const room = new Meeting(meta, dir, []);
  rooms.set(id, room);
  room.save();
  if (given) room.message('system', { system: true, channel: 'system', kind: 'brief', text: brief, missing: [], fallback: false });
  else room.prepareBrief();
  meetingEvent(meta, 'meeting_start');
  // 只有确实发出停止信号的才算暂停；没停下的记进 pauseFailed（带原因），接着处理下一项
  if (project) for (const job of C.readJobs()) {
    if (job.project !== project || (job.status !== 'running' && !C.waitingNetworkRetry(job)) || job.stopRequested || (job.pid && !C.isAlive(job.pid))) continue;
    let paused;
    try {
      paused = stopJob(job.id, id);
    } catch (e) {
      meta.pauseFailed.push({ job: job.id, reason: shortReason(e) });
      room.save();
      continue;
    }
    if (!paused) continue;
    meta.pausedJobs.push(job.id);
    room.save();
    meetingEvent(meta, 'meeting_pause', { job: job.id });
  }
  return meta;
}

class Meeting {
  constructor(meta, dir, messages) {
    this.meta = meta;
    this.dir = dir;
    this.messages = messages;
    this.seq = messages.reduce((n, m) => Math.max(n, m.updatedSeq || m.seq), 0);
    this.events = new EventEmitter();
    this.run = null;
    this.ending = null;
    this.briefing = null; // 正在生成的会前简报；第一轮开始前等它
  }

  save() { C.writeJSON(path.join(this.dir, 'meta.json'), this.meta); }

  // 后台生成会前简报（生成本身有超时）。出了意外也退回原文摘录；会议目录已经不在了就算了，不让后台崩
  prepareBrief() {
    const { project, topic } = this.meta;
    this.briefing = makeBrief({ project, topic })
      .catch(() => fallbackBrief({ project, topic }))
      .catch(() => ({ brief: '议题：' + topic, status: 'fallback', missing: ['材料（读不到）'] }))
      .then((r) => this.finishBrief(r))
      .catch(() => {})
      .finally(() => { this.briefing = null; });
  }

  // 简报好了：写进 meta（席位第一次发言的「前情」），再记一条只给页面看的系统消息
  finishBrief({ brief, status, missing }) {
    if (this.meta.briefStatus !== 'making') return;
    this.update({ brief, briefStatus: status, briefMissing: missing });
    this.message('system', { system: true, channel: 'system', kind: 'brief', round: 0, text: brief, missing, fallback: status === 'fallback' });
  }

  // 改 meta、存盘、推 meta 事件。页面把它合并进自己那份，所以清掉的字段写 false / null，不删
  update(fields) {
    Object.assign(this.meta, fields);
    this.save();
    this.emit('meta', this.meta);
  }

  usage() {
    return { round: this.meta.round, public: this.messages.filter((m) => m.channel === 'public').length,
      notes: this.messages.filter((m) => m.channel === 'note').length,
      seats: this.meta.seats.map(({ seat, calls, usage }) => ({ seat, calls, ...usage })) };
  }

  emit(event, data) { this.events.emit('event', event, data); }

  writeMessage(m) {
    fs.appendFileSync(path.join(this.dir, 'messages.jsonl'), JSON.stringify(m) + '\n');
    this.emit('message', m);
  }

  message(from, fields) {
    const m = { seq: ++this.seq, t: Date.now(), from, channel: 'public', to: 'all', importance: null, why: null,
      text: '', images: [], round: this.meta.round, pass: false, ...fields };
    this.messages.push(m);
    this.writeMessage(m);
    this.emit('usage', this.usage());
    return m;
  }

  verify(check) {
    const note = this.messages.find((m) => m.channel === 'note' && m.noteId === check.noteId);
    if (!note) return;
    note.verification = { verdict: check.verdict, reason: check.reason };
    note.updatedSeq = ++this.seq;
    this.writeMessage(note);
  }

  subscribe(after, send) {
    const pending = this.messages.filter((m) => (m.updatedSeq || m.seq) > after)
      .sort((a, b) => (a.updatedSeq || a.seq) - (b.updatedSeq || b.seq));
    for (const m of pending) send('message', m);
    for (const s of this.meta.seats) send('seat', s);
    send('usage', this.usage());
    send('round', { round: this.meta.round, state: this.run && !this.run.cancelled ? 'start' : 'end' });
    send('meta', this.meta);
    if (this.meta.status === 'ended') send('ended', this.meta);
    this.events.on('event', send);
    return () => this.events.off('event', send);
  }

  requireOpen() {
    if (this.meta.status !== 'open' || this.ending || this.meta.summaryPath) problem('会议已经散会或正在写纪要', 409);
  }

  upload(dataUrl) {
    this.requireOpen();
    const match = typeof dataUrl === 'string' && dataUrl.match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
    if (!match) problem('只支持 png、jpg、webp、gif 图片');
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length > 8 * 1024 * 1024) problem('图片最多 8MB', 413);
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    const valid = { png: buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
      jpg: buf[0] === 255 && buf[1] === 216 && buf[2] === 255,
      gif: /^GIF8[79]a/.test(buf.toString('ascii', 0, 6)),
      webp: buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP' };
    if (!valid[ext]) problem('图片内容和格式不符');
    const file = crypto.randomUUID() + '.' + ext;
    fs.writeFileSync(path.join(this.dir, 'files', file), buf, { flag: 'wx' });
    return { file };
  }

  image(file) {
    if (typeof file !== 'string' || !/^[a-f0-9-]{36}\.(png|jpg|gif|webp)$/.test(file)) problem('无效的图片名');
    const full = path.join(this.dir, 'files', file);
    if (!fs.existsSync(full)) problem('这场会议没有这张图片', 404);
    return full;
  }

  state(seat, state, error = null) {
    Object.assign(seat, { state, error });
    this.save();
    this.emit('seat', seat);
  }

  // 开会之后用户才停用了这个席位的工具：起进程前当场按 seatsFor 的规则换一家坐。换了人就是新会话（清掉会话号，
  // 下一次发言带上规矩、议题、前情和全部消息）；swappedFrom 记最早那家
  swapIfOff(seat, cfg) {
    const role = C.findRole(seat.roleId);
    const sw = offSwap(seat.engine, seatMode(seat.seat, role), C.enginesOff(), cfg);
    if (!sw) return false;
    Object.assign(seat, { engine: sw.engine, model: sw.model, effort: sw.engine === 'codex' ? 'medium' : null,
      image: role && C.roleImage(role, C.avatarLibrary(), { engine: sw.engine })?.file,
      swappedFrom: seat.swappedFrom || sw.swappedFrom, swapNote: sw.swapNote, sessionId: null, lastSeenSeq: 0, sessionTotal: null });
    this.save();
    this.emit('seat', seat);
    return true;
  }

  async call(run, seat, mode, mentions = []) {
    const cfg = C.loadConfig();
    this.swapIfOff(seat, cfg);
    seat.calls++;
    this.state(seat, seat.front ? 'speaking' : 'reading');
    this.emit('usage', this.usage());
    try {
      const prompt = promptFor(this, seat, mode, mentions);
      const { cmd, args, stdin } = commandFor(seat, prompt, cfg);
      const { result, error, quiet } = await new Promise((resolve) => {
        const child = spawn(cmd, args, modelOptions({ cwd: prompt.cwd, stdio: [stdin != null ? 'pipe' : 'ignore', 'pipe', 'ignore'],
          env: C.workerEnv({ ZK_MEETING: this.meta.id }) }));
        if (stdin != null) writeChildStdin(child, stdin);
        let stopped = null, killTimer;
        const signal = (s) => {
          if (!child.pid) return;
          try { killTree(child.pid, { force: s === 'SIGKILL' }); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        };
        const stop = (reason) => {
          if (stopped) return;
          stopped = reason;
          signal('SIGTERM');
          killTimer = setTimeout(() => signal('SIGKILL'), 500);
        };
        Object.assign(run, { stop, seat: seat.seat });
        const timeout = setTimeout(() => stop('timeout'), cfg.meeting.timeoutSeconds * 1000);
        const reader = outputReader(seat,
          (delta) => { if (mode !== 'summary') this.emit('delta', { seat: seat.seat, ...delta }); },
          (text) => this.emit('activity', { seat: seat.seat, text }));
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
        lines.on('line', (line) => {
          if (!stopped && !run.cancelled) {
            try { reader.line(line); } catch (e) { stop(e.message); }
          }
        });
        let launchError;
        child.once('error', (e) => { launchError = e; });
        child.once('close', (code) => {
          clearTimeout(timeout);
          clearTimeout(killTimer);
          Object.assign(run, { stop: null, seat: null });
          if (stopped) signal('SIGKILL');
          const result = reader.finish();
          const quiet = run.cancelled || stopped === 'skip';
          const error = quiet ? null
            : stopped === 'timeout' ? failure('发言超时', '等待超时')
            : stopped ? new Error(stopped)
            : launchError ? failure(launchError.message, '程序没能启动')
            : code !== 0 ? failure('代表进程退出，退出码 ' + code, '程序意外退出')
            : result.failed ? new Error(result.failed)
            : !result.raw?.trim() ? failure('没有收到代表的回复', '没有收到回复') : null;
          resolve({ result, error, quiet });
        });
      });
      // 失败、被打断、被跳过的，拿到了计量也照样入账
      this.meter(seat, result, !quiet && !error);
      if (error) throw error;
      if (quiet || run.cancelled) {
        this.state(seat, run.cancelled ? 'idle' : 'passed');
        return null;
      }
      seat.sessionId = result.session || seat.sessionId;
      seat.lastSeenSeq = prompt.seen;
      this.state(seat, 'idle');
      return result;
    } catch (e) {
      const reason = shortReason(e);
      this.state(seat, 'error', reason);
      if (mode === 'summary') throw e;
      // 会中没回应：记一条系统消息（只给项目经理看），页面按它画提示和重试按钮，刷新后也在。被打断的不算
      if (!run.cancelled) this.message('system', { system: true, channel: 'system', kind: 'seat-error', seat: seat.seat, reason });
      return null;
    }
  }

  // 每次发言调用记一条：结束时间 t（毫秒）、ok（这次说成了没有）和这一次的用量，存在 seats[].usageLog；
  // 席位累计 usage 由它加总。会话累计记在 sessionTotal，下一次续接时扣掉。拿不到计量的不记
  meter(seat, result, ok) {
    const session = result.session || seat.sessionId;
    const last = seat.sessionTotal?.session === session ? seat.sessionTotal : null;
    const usage = result.usage ? counted(result.usage) : result.total ? sinceLast(result.total, last) : {};
    if (result.total && session) seat.sessionTotal = { session, ...counted(result.total) };
    if (!Object.keys(usage).length) return;
    seat.usageLog ||= [];
    seat.usageLog.push({ t: Date.now(), ok, ...usage });
    seat.usage = emptyUsage();
    for (const row of seat.usageLog) for (const k of usageKeys) if (Number.isFinite(row[k])) seat.usage[k] = (seat.usage[k] || 0) + row[k];
    // 存盘交给紧接着的 state()
    this.emit('usage', this.usage());
  }

  interrupt() {
    const run = this.run;
    if (run && !run.cancelled) {
      run.cancelled = true;
      if (run.round != null) this.emit('round', { round: run.round, state: 'end' });
      run.stop?.('interrupt');
    }
    return run?.done;
  }

  // 只停你点的那一位：正在发言的确实是这个席位才停下，否则（已经换棒、这一轮说完了、正在散会）什么都不做
  skip(seat) {
    const run = this.run;
    if (this.meta.status === 'open' && !this.ending && run && !run.cancelled && run.seat === seat) run.stop?.('skip');
    return this.meta;
  }

  startRound(mode, body = {}, quota = () => false) {
    this.requireOpen();
    const { text = '', images = [], mentions = [] } = body;
    const seats = this.meta.seats;
    if (mode === 'say') {
      if (typeof text !== 'string' || !Array.isArray(images) || (!text.trim() && !images.length)) problem('请发文字或图片');
      images.forEach((file) => this.image(file));
      if (!Array.isArray(mentions) || mentions.some((id) => !seats.some((s) => s.seat === id && (s.front || id === 'pm')))) problem('只能 @ 台前代表和项目经理');
    }
    const previous = this.interrupt();
    if (mode !== 'pm') this.meta.round++;
    this.save();
    if (mode === 'say') this.message('user', { text: text.trim(), images, mentions });
    return this.launch(mode, previous, async (run) => {
      this.checkQuota(quota);
      if (mode !== 'pm') {
        const last = this.messages.findLast((m) => m.from === 'user');
        await this.relay(run, mode === 'say' ? mentions : [], last, quota);
        await this.writeNotes(run);
      }
      await this.listen(run, mode === 'pm' ? ['pm'] : mentions, quota);
    });
  }

  // 重试没回应的那一席，不加轮次。台前的：只请这一位再说一次（不接力别人），然后照常写纸条、经理听会；
  // 把关的：重新写纸条，然后经理听会（核实）。项目经理的重试走 startRound('pm')
  retry(seat, quota = () => false) {
    this.requireOpen();
    if (this.run && !this.run.cancelled) problem('这一轮还在进行，等说完再重试', 409);
    const target = this.meta.seats.find((s) => s.seat === seat && (s.front || s.seat === 'gate'));
    if (!target) problem('只能请台前代表或把关代表重试');
    return this.launch('retry', this.run?.done, async (run) => {
      if (target.front) {
        const result = await this.call(run, target, 'speak');
        const speech = result && !run.cancelled && parseFront(result.raw);
        if (speech?.text && !speech.pass) this.speak(target, speech, result);
        else if (speech?.pass) this.state(target, 'passed');
      }
      await this.writeNotes(run);
      await this.listen(run, [], quota);
    });
  }

  launch(mode, previous, work) {
    const round = this.meta.round;
    const run = { round, cancelled: false, stop: null, seat: null };
    this.run = run;
    this.emit('round', { round, state: 'start', mode });
    run.done = (async () => {
      await previous;
      // 会前简报还在生成：等它好了再开始（生成有超时，不会一直等）
      await this.briefing;
      if (!run.cancelled) await work(run);
    })().catch((e) => this.state(this.meta.seats.find((s) => s.seat === 'pm'), 'error', e.message)).finally(() => {
      if (this.run === run) {
        this.run = null;
        if (!run.cancelled) this.emit('round', { round, state: 'end' });
      }
    });
    return this.meta;
  }

  async writeNotes(run) {
    const gate = this.meta.seats.find((s) => s.seat === 'gate');
    if (!gate || run.cancelled) return;
    const result = await this.call(run, gate, 'note');
    if (result && !run.cancelled) for (const note of parseNotes(result.raw)) {
      const number = this.usage().notes + 1;
      this.message('gate', { ...note, channel: 'note', to: 'pm', noteId: '纸条' + number });
    }
  }

  async listen(run, mentions, quota) {
    if (run.cancelled) return;
    const pm = this.meta.seats.find((s) => s.seat === 'pm');
    const result = await this.call(run, pm, 'listen', mentions);
    if (!result || run.cancelled) return;
    const { checks, recognized, speech } = parseManager(result.raw);
    if (!recognized) fs.appendFileSync(path.join(this.dir, 'manager.log'), JSON.stringify({ round: run.round, text: result.raw }) + '\n');
    for (const check of checks) this.verify(check);
    if (speech?.text) this.speak(pm, speech, result, 'user');
    this.checkQuota(quota);
  }

  speak(seat, speech, result, to = 'all') {
    const { next, ...fields } = speech;
    if (!result.sent) this.emit('delta', { seat: seat.seat, text: speech.text, importance: speech.importance, why: speech.why, replyTo: speech.replyTo });
    this.message(seat.seat, { ...fields, to });
  }

  checkQuota(quota) {
    if (this.meta.wrapNotice) return;
    const reason = this.meta.round > 10 ? '这一场已超过 10 轮' : quota() ? '5 小时额度已用到八成' : null;
    if (!reason) return;
    this.meta.wrapNotice = true;
    this.save();
    this.message('pm', { system: true, to: 'user', text: reason + '。建议收尾，或只 @ 一位代表。' });
  }

  async relay(run, mentions, last, quota) {
    const cfg = C.loadConfig().meeting;
    const seats = this.meta.seats.filter((s) => s.front && (!mentions.length || mentions.includes(s.seat)));
    if (!seats.length) return;
    const text = last?.text || this.meta.topic;
    const firstId = last?.images.length || /体验|内容|设计|贴图/.test(text) ? 'content'
      : /报错|数据|架构/.test(text) ? 'backend' : /思路|点子/.test(text) ? 'ideas' : 'content';
    let next = seats.find((s) => s.seat === (mentions[0] || firstId)) || seats[0];
    const turns = new Map(seats.map((s) => [s, 0]));
    const passes = new Set();
    let count = 0;
    while (next && !run.cancelled && count < cfg.maxPublicPerRound) {
      const current = next;
      turns.set(current, turns.get(current) + 1);
      const result = await this.call(run, current, 'speak', mentions);
      if (run.cancelled) return;
      const speech = result && parseFront(result.raw);
      if (speech?.text && !speech.pass) {
        this.speak(current, speech, result);
        passes.clear();
        count++;
        this.checkQuota(quota);
      } else {
        if (speech?.pass) this.state(current, 'passed');
        passes.add(current);
      }
      const available = seats.filter((s) => turns.get(s) < cfg.maxTurnsPerSeat);
      if (!available.length || available.every((s) => passes.has(s))) break;
      const cursor = seats.indexOf(current) + 1;
      const ordered = [...seats.slice(cursor), ...seats.slice(0, cursor)].filter((s) => available.includes(s));
      next = ordered.find((s) => speech?.next === s.name || speech?.next === s.seat) ||
        ordered.sort((a, b) => turns.get(a) - turns.get(b))[0];
    }
  }

  // 散会一定能散：先写纪要，再接着做暂停的外派任务，最后标成已散会。纪要写不成、外派任务恢复不了都只记下原因
  end() {
    if (this.ending) return this.ending;
    if (this.meta.status === 'ended') return Promise.resolve(this.meta);
    const previous = this.interrupt();
    const run = { cancelled: false, stop: null, seat: null };
    this.run = run;
    const m = this.meta;
    this.update({ ending: true, endError: null });
    this.ending = (async () => {
      await previous;
      // 刚开会就散会：等会前简报好了再写纪要，项目经理才看得到前情
      await this.briefing;
      if (!m.summaryPath && !run.cancelled) await this.summarize(run);
      if (!run.cancelled) await this.resumePaused(run);
      // 只有后台关闭会打断散会：ending 留在盘上，重启后提示用户再点一次
      if (run.cancelled) problem('散会已打断', 409);
      this.update({ status: 'ended', ended: C.now(), ending: false });
      if (m.summaryPath && (!m.project || !m.proposals.length)) this.recordEnd();
      this.emit('ended', m);
      return m;
    })().catch((e) => {
      if (!run.cancelled) this.update({ ending: false, endError: shortReason(e) });
      throw e;
    }).finally(() => {
      if (this.run === run) this.run = null;
      this.ending = null;
    });
    run.done = this.ending;
    return this.ending;
  }

  // 请项目经理写纪要。写不成记 summaryError（简短原因）；写成先存进中控，再复制到项目的「会议纪要」，复制失败记 summaryCopyError
  async summarize(run) {
    const m = this.meta;
    const pm = m.seats.find((s) => s.seat === 'pm');
    this.update({ summarizing: true, summaryError: null, summaryCopyError: null });
    let summary;
    try {
      const reply = await this.call(run, pm, 'summary');
      // 只有后台关闭会打断：summarizing 留在盘上，重启后提示重新生成
      if (run.cancelled) return;
      if (!reply) throw failure('没有收到项目经理的纪要', '没有收到回复');
      const project = m.project ? C.listProjects().find((p) => p.name === m.project) : null;
      summary = parseSummary(reply.raw, C.loadRoles(), project ? C.loadTasks(m.project).tasks : []);
    } catch (e) {
      if (!run.cancelled) this.update({ summarizing: false, summaryError: shortReason(e) });
      return;
    }
    const local = path.join(this.dir, 'summary.md');
    try {
      fs.writeFileSync(local, summary.markdown);
    } catch (e) {
      return this.update({ summarizing: false, summaryError: '纪要没能存进中控：' + fileReason(e) });
    }
    let dest = local, copyError = null;
    if (m.project) {
      try { dest = this.copySummary(local); } catch (e) { copyError = fileReason(e); }
    }
    this.update({ summarizing: false, summaryPath: dest, decisions: summary.decisions, proposals: summary.proposals, summaryCopyError: copyError });
  }

  copySummary(local) {
    const m = this.meta;
    const project = C.listProjects().find((p) => p.name === m.project);
    if (!project) throw new Error('项目已经不在了');
    const folder = path.join(project.dir, '会议纪要');
    fs.mkdirSync(folder, { recursive: true });
    const date = new Date().toLocaleDateString('sv-SE');
    const invalid = platformName() === 'win' ? /[<>:"/\\|?*\x00-\x1f]/g : /[/\\:\x00-\x1f]/g;
    const topic = [...m.topic.replace(invalid, '-').trim()].slice(0, 48).join('');
    let dest = path.join(folder, date + '-' + topic + '.md');
    if (fs.existsSync(dest)) dest = dest.slice(0, -3) + '-' + m.id + '.md';
    fs.copyFileSync(local, dest, fs.constants.COPYFILE_EXCL);
    return dest;
  }

  // 已散会、纪要没写成的：请项目经理重新写。成功后没有建议任务的照旧记 meeting_end
  regenerateSummary() {
    const m = this.meta;
    if (m.status !== 'ended') problem('散会后才能重新生成纪要', 409);
    if (m.summaryPath) problem('这场会已经有纪要了', 409);
    if (m.summarizing || this.run) problem('项目经理正在整理纪要，请稍等', 409);
    const run = { cancelled: false, stop: null, seat: null };
    this.run = run;
    run.done = this.summarize(run).then(() => {
      if (m.summaryPath && (!m.project || !m.proposals.length)) this.recordEnd();
      return m;
    }).finally(() => {
      if (this.run === run) this.run = null;
    });
    return run.done;
  }

  // 接着做开会时暂停的外派任务：每一项单独记进 resumeResults，失败的另放进「待处理」，都不影响散会。
  // 等原来的运行进程退出最多 15 秒（这一场所有项共用），到点还没退出的算失败，不杀进程
  async resumePaused(run) {
    const m = this.meta;
    const deadline = Date.now() + 15000;
    const results = new Map((m.resumeResults || []).map((r) => [r.job, r]));
    for (const id of m.pausedJobs) {
      if (run.cancelled) return;
      let result;
      try {
        const { how, job } = await resumeMeetingJob(id, m.id, { deadline, cancelled: () => run.cancelled });
        result = { job: id, ok: true, how, newJob: job.id };
      } catch (e) {
        if (run.cancelled) return;
        result = { job: id, ok: false, how: 'resumed', reason: shortReason(e) };
        C.addInbox({ key: 'meeting-resume:' + m.id + ':' + id, project: m.project, jobId: id, source: 'zk', session: null,
          title: '散会后外派任务没能自动恢复', detail: result.reason });
      }
      if (result.ok && result.how !== 'manual' && !m.resumedJobs.includes(result.newJob)) {
        m.resumedJobs.push(result.newJob);
        meetingEvent(m, 'meeting_resume', { job: result.newJob, parent: id });
      }
      results.set(id, result);
      this.update({ resumeResults: m.pausedJobs.filter((j) => results.has(j)).map((j) => results.get(j)) });
    }
  }

  recordEnd() {
    if (this.meta.reportedTasks === this.meta.tasksAdded.length) return;
    meetingEvent(this.meta, 'meeting_end');
    this.meta.reportedTasks = this.meta.tasksAdded.length;
    this.save();
  }

  // 勾选建议任务进任务图。只认第一次确认（decision）：之后同样的选择照常（补完上次没写完的），不同的拒绝
  accept(keys) {
    const m = this.meta;
    if (m.status !== 'ended') problem('散会后才能勾选建议任务', 409);
    if (!m.proposals) problem('这场会还没有纪要，没有可勾选的建议任务', 409);
    if (!Array.isArray(keys) || keys.some((k) => !m.proposals.some((p) => p.key === k))) problem('请选择纪要中的任务');
    const chosen = new Set(keys);
    if (m.decision && (m.decision.keys.length !== chosen.size || m.decision.keys.some((k) => !chosen.has(k)))) {
      problem('这场会的建议任务已经确认过了', 409);
    }
    if (!m.project && chosen.size) problem('会议没有关联项目，无法写入任务图', 409);
    if (chosen.size) projectInfo(m.project);
    // 要等另一条建议的，那一条也得勾上，不能悄悄丢掉前置
    for (const p of m.proposals.filter((p) => chosen.has(p.key))) {
      const wait = p.after.map((k) => m.proposals.find((q) => q.key === k)).find((q) => q && !chosen.has(q.key));
      if (wait) problem('「' + p.title + '」要等「' + wait.title + '」，请一起勾选');
    }
    // 要等的已有任务（或上次已经写进任务图的那条建议）在纪要之后被删掉了：拒绝，在写下第一次确认之前就拦住
    const tasks = m.project ? C.loadTasks(m.project).tasks : [];
    for (const p of m.proposals.filter((p) => chosen.has(p.key) && !m.accepted?.[p.key])) {
      const gone = p.after.map((k) => m.proposals.some((q) => q.key === k) ? m.accepted?.[k] : k)
        .find((id) => id && !tasks.some((t) => t.id === id));
      if (gone) problem('「' + p.title + '」要等的任务 ' + gone + ' 已经从任务图里删掉了，请取消勾选「' + p.title + '」');
    }
    const pending = new Set(chosen);
    const ids = new Map(Object.entries(m.accepted || {}));
    const order = [];
    while (pending.size) {
      const p = m.proposals.find((p) => pending.has(p.key) && !p.after.some((k) => pending.has(k)));
      if (!p) problem('所选建议任务形成循环依赖');
      if (p.who !== 'user' && !C.findRole(p.who)) problem('职位已不存在：' + p.who);
      pending.delete(p.key);
      order.push(p);
    }
    if (!m.decision) this.update({ decision: { keys: [...chosen], at: C.now() } });
    for (const p of order) {
      if (ids.has(p.key)) continue;
      const note = '来自紧急会议 ' + m.id + '（' + p.key + '）';
      const after = p.after.map((k) => ids.get(k) || k);
      let task = tasks.find((t) => t.by === 'meeting' && t.note === note);
      if (!task) {
        task = C.addTask(m.project, { title: p.title, who: p.who, by: 'meeting', after, note });
        tasks.push(task);
      }
      ids.set(p.key, task.id);
      m.accepted = Object.fromEntries(ids);
      m.tasksAdded = [...ids.values()];
      this.save();
    }
    this.recordEnd();
    this.emit('meta', m);
    return m;
  }
}

export async function shutdownMeetings() {
  await Promise.allSettled([...rooms.values()].map((room) => room.interrupt()));
}

export function followUp(now = Date.now()) {
  const hours = C.loadConfig().meeting.followUpHours;
  for (const m of listMeetings({ status: 'ended' })) {
    if (!m.project || !m.tasksAdded.length) continue;
    const tasks = C.loadTasks(m.project).tasks;
    for (const t of tasks.filter((t) => m.tasksAdded.includes(t.id))) {
      const limit = t.status === 'todo' ? hours : t.status === 'doing' ? 24 : null;
      if (limit == null || now - Date.parse(t.statusSince || t.created) < limit * 3600000) continue;
      const title = '紧急会议任务「' + t.title + '」已' + C.TASK_STATUS[t.status] + '超过 ' + limit + ' 小时';
      const item = C.addInbox({ key: ['meeting', m.id, t.id, t.status].join(':'), project: m.project,
        title, detail: m.topic + ' · ' + t.id, source: 'meeting', session: null, once: true });
      if (item) C.macNotify(...C.noticeArgs('meeting-task', { 项目: m.project, 任务: t.title, 状态: C.TASK_STATUS[t.status], 小时: limit }, { link: C.pageLink({ inbox: item.id }) }));
    }
  }
}

function deliverOnce(dir, key) {
  try { fs.writeFileSync(statePath(dir, key), '', { flag: 'wx' }); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
}

export function meetingContext(project) {
  if (!project) return [];
  const out = [];
  for (const m of listMeetings({ project })) {
    const dir = path.join(root, m.id);
    if (m.status === 'open') out.push('这个项目正在开紧急会议（' + m.topic + '），先放下手头的事，等散会');
    // 纪要没写成的先不带：重新生成以后再带回去
    else if (m.summaryPath && deliverOnce(dir, 'summary-delivered-' + m.tasksAdded.length)) {
      out.push('刚开完紧急会议：' + m.topic + '\n纪要：' + m.summaryPath + '\n已经定下的事：' + m.decisions +
        '\n新任务号：' + (m.tasksAdded.join('、') || '无') + '。请按任务图推进，你负责盯落实。');
    }
  }
  for (const i of C.listInbox().filter((i) => i.source === 'meeting' && i.project === project)) {
    const [, id, taskId, status] = i.key.split(':');
    if (meetingId.test(id) && C.loadTasks(project).tasks.find((t) => t.id === taskId)?.status === status &&
      deliverOnce(path.join(root, id), 'reminded-' + i.id)) out.push('紧急会议落实提醒：' + i.title + '（' + taskId + '）');
  }
  return out;
}
