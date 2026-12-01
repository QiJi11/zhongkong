import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import * as C from './core.mjs';
import { describeToolUse } from './feed.mjs';
import { parseCodex, parseGemini } from './history.mjs';
import { stopJob, resumeMeetingJob, geminiWrites } from './zk.mjs';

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
const importance = { 重要: 'key', 建议: 'suggest', 补充: 'extra' };
const emptyUsage = () => ({ input: null, cached: null, output: null });

function problem(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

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

function seatsFor(ids, project, cfg) {
  if (!Array.isArray(ids) || !ids.includes('pm')) problem('必须保留项目经理');
  const roles = C.loadRoles();
  const seats = [...new Set(ids)].map((seat) => {
    if (typeof seat !== 'string') problem('席位名无效');
    const standard = Object.hasOwn(defaults, seat);
    const front = !['gate', 'pm'].includes(seat);
    const [name, ...roleIds] = standard ? defaults[seat] : [null, seat];
    const roleId = seat === 'content' && project?.type === 'content' ? 'editor' : roleIds[0];
    const role = roles.find((r) => r.id === roleId);
    if (!standard && (!role || ['temp', 'secretary', 'system', 'user'].includes(seat))) problem('不能邀请这个职位：' + seat);
    const options = standard ? cfg.meeting.seats[seat] : role;
    const { engine } = options;
    const model = !standard && engine === 'gemini' ? cfg.meeting.seats.ideas.model : options.model || cfg[engine]?.model || cfg.codex.review.model;
    if (!['codex','claude','gemini'].includes(engine) || !model) problem('席位配置无效：' + seat);
    return { seat, name: name || role.name, roleIds, roleId, engine, model,
      effort: engine === 'codex' ? standard && options.effort || 'medium' : null, front,
      color: role?.color, avatar: role?.avatar, image: role?.image, sessionId: null, lastSeenSeq: 0,
      usage: emptyUsage(), calls: 0, state: 'idle' };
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
  for (const [i, p] of proposals.entries()) {
    const wait = waits[i];
    const lookup = (title) => proposals.find((x) => x !== p && x.title === title)?.key || existing.find((t) => t.title === title)?.id;
    if (wait !== '无') p.after = [...new Set((lookup(wait) ? [lookup(wait)] : wait.split(/[、，,]/).map((s) => lookup(s.trim()))).filter(Boolean))];
  }
  return { decisions: parts.get('已经定下的事'), proposals,
    markdown: [...parts].map(([heading, body]) => '## ' + heading + '\n\n' + body).join('\n\n') + '\n' };
}

export function visibleMessages(messages, seat) {
  return messages.filter((m) => (m.updatedSeq || m.seq) > (seat.sessionId ? seat.lastSeenSeq : 0) &&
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

export function commandFor(seat, prompt, cfg) {
  const { engine, model, effort, sessionId } = seat;
  let args;
  if (engine === 'claude') {
    args = ['-p', prompt.text, '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--model', model,
      '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read', 'Glob', 'Grep', '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'];
    if (sessionId) args.push('--resume', sessionId);
  } else if (engine === 'codex') {
    args = ['exec', ...(sessionId ? ['resume'] : []), ...(cfg.codex.ignoreUserConfig ? ['--ignore-user-config'] : []), '--json', '--skip-git-repo-check',
      ...(sessionId ? ['-c', 'sandbox_mode="read-only"'] : ['--sandbox', 'read-only']),
      '-m', model, '-c', `model_reasoning_effort="${effort}"`];
    for (const image of prompt.images) args.push('-i', image);
    if (sessionId) args.push(sessionId);
    args.push(prompt.text);
  } else {
    args = ['-p', prompt.text, '--output-format', 'stream-json', '--model', model, '--add-dir', C.ROOT, '--mode', 'plan', '--sandbox'];
    if (sessionId) args.push('--conversation', sessionId);
  }
  return { cmd: cfg[engine].command, args };
}

// 只推已经进入正文的字，标记刚好跨两个增量时，先留住可能是标记的那一行。
function preview(raw, seat) {
  if (seat.seat === 'gate') {
    const body = raw.match(/^\[内容\][ \t]*([^\n]*)/m);
    return body?.[1] || '';
  }
  if (!seat.front && !/^\[对用户说\][ \t]*$/m.test(raw)) return '';
  const start = raw.match(/^\[正文\][ \t]*\r?\n/m);
  if (!start) return '';
  return raw.slice(start.index + start[0].length).split(/(?:^|\n)\[/, 1)[0].trimEnd();
}

function outputReader(seat, delta, activity) {
  let raw = '', final = null, sent = '', session = null, failed = null;
  let totals = null;
  const records = [];
  function partial(text) {
    raw += text;
    const body = preview(raw, seat);
    if (body.length > sent.length && body.startsWith(sent)) {
      delta(body.slice(sent.length));
      sent = body;
    }
  }
  function tool(name, input = {}) {
    const file = input.file_path || input.Path || input.AbsolutePath || input.TargetFile;
    const command = String(input.command || input.CommandLine || '');
    const read = command.match(/\b(?:cat|head|tail|sed)\s+[^;&|\n]*?([\w.\-/]+\.[\w-]+)(?:['"\s]|$)/);
    const label = file || read ? describeToolUse({ name: 'Read', input: { file_path: file || read[1] } })
      : describeToolUse({ name: ({ command_execution: 'Bash', run_command: 'Bash', grep_search: 'Grep', find_by_name: 'Glob' })[name] || name });
    if (label) activity('正在' + label);
  }
  function line(line) {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (!e || typeof e !== 'object') return;
    if (seat.engine === 'codex') {
      if (e.type === 'thread.started') session = e.thread_id;
      if (e.type === 'turn.completed') records.push(line);
      if (e.type === 'turn.failed' || e.type === 'error') failed = 'Codex 发言失败';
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
        if (Object.values(writes).some((list) => list.length)) throw new Error('把这次发言停下了：Gemini 尝试改动文件，请查看项目。');
        if (s.state === 'ACTIVE') tool(s.tool_name || s.tool_info?.name, s.tool_info?.parameters);
      }
      if (e.event === 'result') {
        final = e.result?.response;
        const u = e.result?.usage;
        if (u) totals = { input: u.input_tokens, cached: u.cache_read_tokens, output: u.output_tokens };
        if (e.result?.status && e.result.status !== 'SUCCESS') failed = 'Gemini 发言失败';
      }
    } else {
      session ||= e.session_id;
      if (e.parent_tool_use_id) return;
      if (e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event.delta?.type === 'text_delta') partial(e.event.delta.text);
      if (e.type === 'assistant' && Array.isArray(e.message?.content)) {
        const blocks = e.message.content;
        for (const b of blocks) if (b.type === 'tool_use') tool(b.name, b.input);
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        if (text) final = text;
      }
      if (e.type === 'result') {
        if (typeof e.result === 'string') final = e.result;
        if (e.is_error) failed = 'Claude 发言失败';
        const u = e.usage;
        if (u) totals = { input: Number.isFinite(u.input_tokens) ? u.input_tokens + (u.cache_creation_input_tokens || 0) : null,
          cached: u.cache_read_input_tokens, output: u.output_tokens };
      }
    }
  }
  return { line, finish() {
    const rows = records.join('\n');
    const usage = (seat.engine === 'codex' ? parseCodex(rows).usage : seat.engine === 'gemini' ? parseGemini(rows).usage : null) || totals;
    return { raw: final || raw, session, usage, failed, sent };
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
  if (meta.status === 'open') {
    for (const seat of meta.seats) if (['reading', 'speaking'].includes(seat.state)) seat.state = 'idle';
    room.save();
  }
  rooms.set(id, room);
  return room;
}

export function startMeeting({ project = null, topic, brief = '', seats = Object.keys(defaults) }) {
  const info = projectInfo(project);
  const existing = listMeetings({ project, status: 'open' })[0];
  if (existing) return getMeeting(existing.id).meta;
  if (typeof topic !== 'string' || !topic.trim() || typeof brief !== 'string') problem('请填写议题和文字前情');
  const id = C.newId('mt');
  const meta = { id, project, topic: topic.trim(), brief, status: 'open', started: C.now(), ended: null, round: 0,
    seats: seatsFor(seats, info, C.loadConfig()), pausedJobs: [], resumedJobs: [], proposals: null, tasksAdded: [] };
  const dir = path.join(root, id);
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dir);
  fs.mkdirSync(path.join(dir, 'files'));
  fs.writeFileSync(path.join(dir, 'messages.jsonl'), '');
  const room = new Meeting(meta, dir, []);
  rooms.set(id, room);
  room.save();
  meetingEvent(meta, 'meeting_start');
  if (project) for (const job of C.readJobs()) {
    if (job.project !== project || job.status !== 'running' || job.stopRequested || (job.pid && !C.isAlive(job.pid))) continue;
    if (!stopJob(job.id, id)) continue;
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
  }

  save() { C.writeJSON(path.join(this.dir, 'meta.json'), this.meta); }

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

  async call(run, seat, mode, mentions = []) {
    const cfg = C.loadConfig();
    seat.calls++;
    this.state(seat, seat.front ? 'speaking' : 'reading');
    this.emit('usage', this.usage());
    try {
      const prompt = promptFor(this, seat, mode, mentions);
      const { cmd, args } = commandFor(seat, prompt, cfg);
      const result = await new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { cwd: prompt.cwd, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...process.env, ZK_MEETING: this.meta.id } });
        let stopped = null, killTimer;
        const signal = (s) => {
          if (!child.pid) return;
          try { process.kill(-child.pid, s); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        };
        const stop = (reason) => {
          if (stopped) return;
          stopped = reason;
          signal('SIGTERM');
          killTimer = setTimeout(() => signal('SIGKILL'), 500);
        };
        run.stop = stop;
        const timeout = setTimeout(() => stop('发言超时'), cfg.meeting.timeoutSeconds * 1000);
        const reader = outputReader(seat,
          (text) => { if (mode !== 'summary') this.emit('delta', { seat: seat.seat, text }); },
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
          run.stop = null;
          if (stopped) signal('SIGKILL');
          if (run.cancelled || stopped === 'skip') return resolve(null);
          if (stopped || launchError || code !== 0) return reject(new Error(stopped || launchError?.message || '代表进程退出，退出码 ' + code));
          const result = reader.finish();
          if (result.failed || !result.raw?.trim()) return reject(new Error(result.failed || '没有收到代表的回复'));
          resolve(result);
        });
      });
      if (!result || run.cancelled) {
        this.state(seat, run.cancelled ? 'idle' : 'passed');
        return null;
      }
      seat.sessionId = result.session || seat.sessionId;
      seat.lastSeenSeq = prompt.seen;
      for (const key of Object.keys(seat.usage)) {
        if (Number.isFinite(result.usage?.[key])) seat.usage[key] = (seat.usage[key] || 0) + result.usage[key];
      }
      this.state(seat, 'idle');
      this.emit('usage', this.usage());
      return result;
    } catch (e) {
      this.state(seat, 'error', e.message);
      if (mode === 'summary') throw e;
      return null;
    }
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

  skip() {
    this.requireOpen();
    this.run?.stop?.('skip');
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
    const round = this.meta.round;
    const run = { round, cancelled: false, stop: null };
    this.run = run;
    this.emit('round', { round, state: 'start', mode });
    run.done = (async () => {
      await previous;
      if (run.cancelled) return;
      this.checkQuota(quota);
      if (mode !== 'pm') {
        const last = this.messages.findLast((m) => m.from === 'user');
        await this.relay(run, mode === 'say' ? mentions : [], last, quota);
        const gate = seats.find((s) => s.seat === 'gate');
        if (gate && !run.cancelled) {
          const result = await this.call(run, gate, 'note');
          if (result && !run.cancelled) for (const note of parseNotes(result.raw)) {
            const number = this.usage().notes + 1;
            this.message('gate', { ...note, channel: 'note', to: 'pm', noteId: '纸条' + number });
          }
        }
      }
      if (run.cancelled) return;
      const pm = seats.find((s) => s.seat === 'pm');
      const result = await this.call(run, pm, 'listen', mode === 'pm' ? ['pm'] : mentions);
      if (!result || run.cancelled) return;
      const { checks, recognized, speech } = parseManager(result.raw);
      if (!recognized) fs.appendFileSync(path.join(this.dir, 'manager.log'), JSON.stringify({ round, text: result.raw }) + '\n');
      for (const check of checks) this.verify(check);
      if (speech?.text) this.speak(pm, speech, result, 'user');
      this.checkQuota(quota);
    })().catch((e) => this.state(seats.find((s) => s.seat === 'pm'), 'error', e.message)).finally(() => {
      if (this.run === run) {
        this.run = null;
        if (!run.cancelled) this.emit('round', { round, state: 'end' });
      }
    });
    return this.meta;
  }

  speak(seat, speech, result, to = 'all') {
    if (!result.sent) this.emit('delta', { seat: seat.seat, text: speech.text });
    const { next, ...fields } = speech;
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

  end() {
    if (this.ending) return this.ending;
    if (this.meta.status === 'ended') return Promise.resolve(this.meta);
    const previous = this.interrupt();
    const run = { cancelled: false };
    this.run = run;
    this.ending = (async () => {
      await previous;
      const m = this.meta;
      if (!m.summaryPath) {
        if (run.cancelled) problem('散会已打断', 409);
        const pm = m.seats.find((s) => s.seat === 'pm');
        const reply = await this.call(run, pm, 'summary');
        if (!reply || run.cancelled) problem('散会已打断', 409);
        try {
          const project = projectInfo(m.project);
          const summary = parseSummary(reply.raw, C.loadRoles(), project ? C.loadTasks(m.project).tasks : []);
          const local = path.join(this.dir, 'summary.md');
          fs.writeFileSync(local, summary.markdown);
          let dest = local;
          if (project) {
            const folder = path.join(project.dir, '会议纪要');
            fs.mkdirSync(folder, { recursive: true });
            const date = new Date().toLocaleDateString('sv-SE');
            const topic = [...m.topic.replace(/[/\\:\x00-\x1f]/g, '-').trim()].slice(0, 48).join('');
            dest = path.join(folder, date + '-' + topic + '.md');
            if (fs.existsSync(dest)) dest = dest.slice(0, -3) + '-' + m.id + '.md';
            fs.copyFileSync(local, dest, fs.constants.COPYFILE_EXCL);
          }
          Object.assign(m, { summaryPath: dest,
            decisions: summary.decisions, proposals: summary.proposals });
          this.save();
        } catch (e) { this.state(pm, 'error', e.message); throw e; }
      }
      const errors = [];
      for (const id of m.pausedJobs) {
        try {
          const job = await resumeMeetingJob(id, m.id);
          if (m.resumedJobs.includes(job.id)) continue;
          m.resumedJobs.push(job.id);
          this.save();
          meetingEvent(m, 'meeting_resume', { job: job.id, parent: id });
        } catch (e) { errors.push(id + '：' + e.message); }
      }
      if (errors.length) problem('纪要已保存，工单恢复失败：' + errors.join('、'), 409);
      if (m.status === 'open') {
        Object.assign(m, { status: 'ended', ended: C.now() });
        this.save();
        if (!m.project || !m.proposals.length) this.recordEnd();
        this.emit('ended', m);
      }
      return m;
    })().finally(() => { this.run = null; this.ending = null; });
    run.done = this.ending;
    return this.ending;
  }

  recordEnd() {
    if (this.meta.reportedTasks === this.meta.tasksAdded.length) return;
    meetingEvent(this.meta, 'meeting_end');
    this.meta.reportedTasks = this.meta.tasksAdded.length;
    this.save();
  }

  accept(keys) {
    const m = this.meta;
    if (m.status !== 'ended') problem('散会后才能勾选建议任务', 409);
    if (!Array.isArray(keys) || keys.some((k) => !m.proposals.some((p) => p.key === k))) problem('请选择纪要中的任务');
    if (!m.project && keys.length) problem('会议没有关联项目，无法写入任务图', 409);
    if (keys.length) projectInfo(m.project);
    const tasks = m.project ? C.loadTasks(m.project).tasks : [];
    const pending = new Set(keys);
    const ids = new Map(Object.entries(m.accepted || {}));
    const order = [];
    while (pending.size) {
      const p = m.proposals.find((p) => pending.has(p.key) && !p.after.some((k) => pending.has(k)));
      if (!p) problem('所选建议任务形成循环依赖');
      if (p.who !== 'user' && !C.findRole(p.who)) problem('职位已不存在：' + p.who);
      pending.delete(p.key);
      order.push(p);
    }
    for (const p of order) {
      if (ids.has(p.key)) continue;
      const note = '来自紧急会议 ' + m.id + '（' + p.key + '）';
      const after = p.after.map((k) => ids.get(k) || k).filter((id) => tasks.some((t) => t.id === id));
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
    return m;
  }
}

export async function shutdownMeetings() {
  await Promise.allSettled([...rooms.values()].map((room) => room.interrupt()));
}

export function followUp(now = Date.now()) {
  const hours = C.loadConfig().meeting.followUpHours;
  for (const m of listMeetings({ status: 'ended' })) {
    if (!m.tasksAdded.length) continue;
    const tasks = C.loadTasks(m.project).tasks;
    for (const t of tasks.filter((t) => m.tasksAdded.includes(t.id))) {
      const limit = t.status === 'todo' ? hours : t.status === 'doing' ? 24 : null;
      if (limit == null || now - Date.parse(t.statusSince || t.created) < limit * 3600000) continue;
      const title = '紧急会议任务「' + t.title + '」已' + C.TASK_STATUS[t.status] + '超过 ' + limit + ' 小时';
      const item = C.addInbox({ key: ['meeting', m.id, t.id, t.status].join(':'), project: m.project,
        title, detail: m.topic + ' · ' + t.id, source: 'meeting', once: true });
      if (item) C.macNotify(m.project + ' · 会议任务待落实', title);
    }
  }
}

function deliverOnce(dir, key) {
  try { fs.writeFileSync(path.join(dir, key), '', { flag: 'wx' }); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
}

export function meetingContext(project) {
  const out = [];
  for (const m of listMeetings({ project })) {
    const dir = path.join(root, m.id);
    if (m.status === 'open') out.push('这个项目正在开紧急会议（' + m.topic + '），先放下手头的事，等散会');
    else if (deliverOnce(dir, 'summary-delivered-' + m.tasksAdded.length)) {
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
