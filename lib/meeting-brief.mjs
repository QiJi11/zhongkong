// 紧急会议的会前简报：从主控对话记录、团队共享上下文和任务图拼出材料，请 Claude 的小模型压成 300～500 字。
// 压不成（退出码非 0、超时、没输出）就用材料原文截一段。主控对话本身不受影响：这里只读它的记录文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { killChild, prepareModelCall, spawn, writeChildStdin } from './platform.mjs';
import * as C from './core.mjs';
import * as R from './relay.mjs';
import { CLAUDE_NO_HOOKS } from './zk.mjs';
import { sessionTitle } from './history.mjs';

const ITEM_CHARS = 800; // 每条对话最多留多少字
const SUMMARY_CHARS = 1500; // 「更早的摘要」最多留多少字
const FALLBACK_CHARS = 2500; // 压不成时，原文摘录最多多少字
// 原文摘录按块分字数：议题全留，主控对话只留最近的，共享上下文留最近几条，任务图先列没做完的
const FALLBACK_PARTS = { summary: 300, conversation: 1100, context: 500, tasks: 450 };
const RECENT_DONE = 5; // 任务图里带上最近完成的几条

// 仍以码点计入总预算（含省略号），但只能在完整字素之间切。
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function clip(text, n) {
  const value = String(text ?? '');
  if (charCount(value) <= n) return value;
  if (n <= 0) return '';
  let remaining = Math.floor(n) - 1;
  let end = 0;
  for (const { segment } of graphemeSegmenter.segment(value)) {
    remaining -= charCount(segment);
    if (remaining < 0) break;
    end += segment.length;
  }
  return value.slice(0, end) + '…';
}

const charCount = (text) => [...text].length;
// 从末尾留 n 个字（共享上下文按时间排，最近的在后面），截掉了的开头补「…」
function clipTail(text, n) {
  const chars = [...String(text ?? '')];
  if (chars.length <= n) return chars.join('');
  return n > 0 ? '…' + chars.slice(chars.length - n + 1).join('') : '';
}

// 中控和 Claude 自己塞进用户消息里的提醒段、后台任务和别的对话报上来的事件，
// 以及用户用 ! 直接跑的命令和斜杠命令的输出（可能带路径、环境变量、令牌），都不是用户说的话
const REMINDERS = /<(system-reminder|user-prompt-submit-hook|task-notification|side-sessions-event|ci-monitor-event|bash-input|bash-stdout|bash-stderr|local-command-stdout|local-command-stderr|local-command-caveat)\b[^>]*>[\s\S]*?<\/\1>/g;
const textBlocks = (content) => typeof content === 'string' ? [content]
  : Array.isArray(content) ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text) : [];

// 主控对话记录（一行一个 JSON）里最近在聊什么：只取用户和主控说的文字，从最后往前取，到 maxChars 为止，
// 再按时间顺序输出，每条前面写「用户：」或「主控：」。自动压缩留下的摘要取最后一份，放在最前面（不算进 maxChars）
export function recentConversation(text, { maxChars = 6000, summaryChars = SUMMARY_CHARS } = {}) {
  const items = [];
  let summary = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || e.isSidechain || e.isMeta) continue;
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    // 新版记录里，用户真说的话 origin.kind 是 human；后台任务完成之类的通知也记成 user，但 origin 是别的
    if (e.type === 'user' && e.origin && e.origin.kind !== 'human') continue;
    const user = e.type === 'user';
    // 用户：字符串或 text 块（tool_result、image 跳过）；主控：只取 text 块（thinking、tool_use 跳过）
    const content = e.message?.content;
    let body = (user ? textBlocks(content) : Array.isArray(content) ? textBlocks(content) : []).join('\n');
    if (user) body = body.replace(REMINDERS, '');
    body = body.trim();
    if (!body) continue;
    if (user && e.isCompactSummary) {
      summary = body;
      continue;
    }
    if (user && /^<(command-|local-command-|bash-)/.test(body)) continue;
    items.push((user ? '用户：' : '主控：') + clip(body, ITEM_CHARS));
  }
  const out = [];
  let used = 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const left = maxChars - used;
    const item = items[i];
    // 放不下整条：最后一条截到剩下的长度（至少留得下前缀和几个字才放）
    if (charCount(item) > left) {
      if (left > 8) out.unshift(clip(item, left));
      break;
    }
    out.unshift(item);
    used += charCount(item) + 1;
  }
  if (summary && summaryChars > 0) out.unshift('更早的摘要：' + clip(summary, summaryChars));
  return out.join('\n');
}

const MAX_CONVERSATIONS = 3; // 同时开着好几个主控对话时，最多带几个
const hasTranscript = (s) => typeof s.transcript === 'string' && s.transcript;
const conversationLabel = (rec) => {
  const title = sessionTitle(rec.transcript);
  return title ? [...title].slice(0, 20).join('') : String(C.cleanSession(rec.session) || '').slice(0, 8);
};

// 这个项目在线的主控对话记录文件（最新的在前，最多 3 个）：{ files: [{ file, label }] } 或 { missing: 原因 }。
// 一个在线的都没有时，退回同项目最新的那条对话记录
export function findTranscript(project) {
  if (project == null) return { missing: '这场会没有关联项目' };
  let recs = C.liveSessions(project).filter(hasTranscript).slice(0, MAX_CONVERSATIONS);
  if (!recs.length) {
    const states = C.readSessionStates() || [];
    recs = states.filter((s) => s.project === project && hasTranscript(s))
      .sort((a, b) => (Number(b.t) || 0) - (Number(a.t) || 0)).slice(0, 1);
  }
  return recs.length ? { files: recs.map((r) => ({ file: r.transcript, label: conversationLabel(r) })) } : { missing: '没找到这个项目的主控对话记录' };
}

// raw：读到的记录 [{ label, text }]（读不到的已跳过）；也收单个字符串（只有一个对话时）
function conversationPart(found, raw, maxChars, summaryChars = SUMMARY_CHARS) {
  if (found.missing) return { missing: found.missing };
  const convs = raw == null ? [] : Array.isArray(raw) ? raw : [{ text: raw }];
  if (!convs.length) return { missing: '主控对话记录读不到了' };
  let text;
  if (convs.length === 1) text = recentConversation(convs[0].text, { maxChars, summaryChars });
  else {
    // 几个对话平分字数，小节标题也算在各自的份里；更早的摘要也各截各的
    const share = Math.floor(maxChars / convs.length), summaryShare = Math.floor(summaryChars / convs.length);
    text = convs.map(({ label, text: body }) => {
      const heading = '### 对话「' + label + '」';
      const recent = recentConversation(body, { maxChars: Math.max(0, share - charCount(heading) - 1), summaryChars: summaryShare });
      return recent ? heading + '\n' + recent : '';
    }).filter(Boolean).join('\n');
  }
  return text ? { text } : { missing: '主控对话记录里还没有能用的内容' };
}

async function readConversations(found) {
  const read = await Promise.all((found.files || []).map(async ({ file, label }) => {
    try { return { label, text: await fs.promises.readFile(file, 'utf8') }; } catch { return null; }
  }));
  return read.filter(Boolean);
}

function readConversationsSync(found) {
  return (found.files || []).map(({ file, label }) => {
    try { return { label, text: fs.readFileSync(file, 'utf8') }; } catch { return null; }
  }).filter(Boolean);
}

function contextPart(project) {
  if (project == null) return { missing: '这场会没有关联项目' };
  try {
    const text = R.contextBrief(project, { limit: 10 }).trim().split(/\r?\n/).slice(1).join('\n');
    return text ? { text } : { missing: '还没有记录' };
  } catch {
    return { missing: '读不到' };
  }
}

function tasksPart(project) {
  if (project == null) return { missing: '这场会没有关联项目' };
  let tasks;
  try { tasks = C.loadTasks(project).tasks; } catch { return { missing: '读不到' }; }
  if (!tasks.length) return { missing: '还没有任务' };
  const roles = C.loadRoles();
  const who = (id) => id === 'user' ? '用户' : roles.find((r) => r.id === id)?.name || id || '没指定';
  const line = (t) => `- ${t.id} ${C.TASK_STATUS[t.status] || t.status} ${who(t.who)}：${t.title}`;
  const open = tasks.filter((t) => ['doing', 'todo', 'review', 'blocked'].includes(t.status));
  const when = (t) => Date.parse(t.statusSince || t.created) || 0;
  const done = tasks.filter((t) => t.status === 'done').sort((a, b) => when(b) - when(a)).slice(0, RECENT_DONE);
  const rows = [...(open.length ? ['没做完的：', ...open.map(line)] : ['没有没做完的任务']),
    ...(done.length ? ['最近完成的：', ...done.map(line)] : [])];
  return { text: rows.join('\n') };
}

// 拼材料：议题 + 主控对话最近在聊什么 + 共享上下文最近 10 条 + 任务图。缺的块记进 missing（「主控对话（原因）」）
// excerpt：拼原文摘录（压不成时直接给席位看），每块按 FALLBACK_PARTS 分字数，保证最近的对话、共享上下文和任务图都在
export function briefMaterial({ project, topic, transcript = { missing: '没找到这个项目的主控对话记录' }, raw = null, conversationChars = 6000, excerpt = false }) {
  const cap = (part, n, cut = clip) => (excerpt && part.text ? { text: cut(part.text, n) } : part);
  const conversation = excerpt
    ? conversationPart(transcript, raw, Math.min(conversationChars, FALLBACK_PARTS.conversation), FALLBACK_PARTS.summary)
    : conversationPart(transcript, raw, conversationChars);
  const parts = [['主控对话', '主控对话最近在聊什么', conversation],
    ['共享上下文', '团队共享上下文（最近 10 条）', cap(contextPart(project), FALLBACK_PARTS.context, clipTail)],
    ['任务图', '任务图', cap(tasksPart(project), FALLBACK_PARTS.tasks)]];
  const blocks = ['议题：' + topic];
  const missing = [];
  for (const [name, title, part] of parts) {
    if (part.text) blocks.push('## ' + title + '\n' + part.text);
    else missing.push(name + '（' + part.missing + '）');
  }
  return { text: blocks.join('\n\n'), missing };
}

// 压缩在 General 外面的空目录里跑：不然小模型会读进 General/CLAUDE.md（主控规则），被带偏还多花 token
function scratchDir() {
  const dir = path.join(os.tmpdir(), 'zk-meeting-brief');
  try { fs.mkdirSync(dir, { recursive: true }); return dir; } catch { return os.tmpdir(); }
}

export function briefCommand(prompt, cfg = C.loadConfig(), platform) {
  const { model } = cfg.meeting.brief;
  return prepareModelCall('claude', cfg.claude.command, ['--model', model, '--tools', '', '--strict-mcp-config',
    ...CLAUDE_NO_HOOKS, '--output-format', 'text'], prompt, { platform });
}

// 请 Claude 的小模型压缩。成功返回简报正文，失败（启动不了、退出码非 0、超时、没输出）返回 null
export function compressBrief(material, missing, { cwd = scratchDir(), cfg = C.loadConfig(), platform } = {}) {
  const { timeoutSeconds } = cfg.meeting.brief;
  const prompt = [
    '你在给一场紧急会议写会前简报。参会的几位代表没看过主控和用户的对话，要靠这份简报知道前情。',
    '请根据下面的材料写一份 300～500 字的中文简报，依次写：现在在做什么；最近讨论和定下了什么；卡在哪里、在等用户定什么；和这次议题相关的背景。',
    '只写材料里有的，不要编；材料里没提到的那一点就写「材料里没有」。直接写简报正文，不要开场白。',
    missing.length ? '材料里缺了：' + missing.join('、') + '。' : '',
    '材料：\n' + material,
  ].filter(Boolean).join('\n\n');
  return new Promise((resolve) => {
    let child;
    try {
      const { cmd, args, stdin } = briefCommand(prompt, cfg, platform);
      child = spawn(cmd, args, { cwd, stdio: [stdin != null ? 'pipe' : 'ignore', 'pipe', 'ignore'], env: C.workerEnv({ ZK_BACKGROUND: '1' }) });
      if (stdin != null) writeChildStdin(child, stdin);
    } catch {
      return resolve(null);
    }
    let out = '', timedOut = false, settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { killChild(child); } catch {}
      done(null);
    }, timeoutSeconds * 1000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.once('error', () => done(null));
    child.once('close', (code) => done(!timedOut && code === 0 && out.trim() ? out.trim() : null));
  });
}

// 原文摘录：按块分好字数再拼，最后整体截一刀兜底（议题特别长时）
function fallback(source) {
  const material = briefMaterial({ ...source, excerpt: true });
  return { brief: clip(material.text, FALLBACK_CHARS), status: 'fallback', missing: material.missing };
}

// 生成会前简报（异步，读记录不卡住后台）：{ brief, status: 'done' | 'fallback', missing }
export async function makeBrief({ project, topic, cwd, cfg = C.loadConfig() }) {
  const transcript = findTranscript(project);
  const raw = await readConversations(transcript);
  const source = { project, topic, transcript, raw, conversationChars: cfg.meeting.brief.conversationChars };
  const material = briefMaterial(source);
  const brief = await compressBrief(material.text, material.missing, { cwd, cfg });
  return brief ? { brief, status: 'done', missing: material.missing } : fallback(source);
}

// 不压缩、同步拼一份原文摘录（后台重启时接手没生成完的简报用）
export function fallbackBrief({ project, topic, cfg = C.loadConfig() }) {
  const transcript = findTranscript(project);
  const raw = readConversationsSync(transcript);
  return fallback({ project, topic, transcript, raw, conversationChars: cfg.meeting.brief.conversationChars });
}
