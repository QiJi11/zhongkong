// 同一个项目里别的在线主控对话在做什么、刚做完什么：钩子 start / prompt 时拼一段给主控的提示。
// 每个对话在 state/peers/<对话号>.json 记上次给它的内容（hash）和上次查看的时间，只在有变化时才给。
import { statePath } from './platform.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as C from './core.mjs';
import { eventState } from './feed.mjs';
import { sessionTitle } from './history.mjs';

const PEERS = path.join(C.STATE, 'peers');
const SHOW = 3;
const MAX_LINES = 6;
const STATUS_NAME = { review: '待验收', done: '已完成' };

// 给主控看的对话称呼：有标题用标题（截到 20 字），没有就用对话号前 8 位
export function sessionLabel(rec, session) {
  const title = rec?.transcript ? sessionTitle(rec.transcript) : null;
  const id = C.cleanSession(session ?? rec?.session) || '';
  return '「' + (title ? [...title].slice(0, 20).join('') : '对话 ' + id.slice(0, 8)) + '」';
}

const taskName = (t) => t.id + '「' + t.title + '」';

// 这个对话认领、还在做的任务
const claimed = (rec, tasks) => {
  const id = C.cleanSession(rec.session);
  return tasks.filter((t) => t.status === 'doing' && t.session === id);
};

function peerState(rec, tasks) {
  if (eventState(rec) !== 'working') return '空闲';
  const doing = claimed(rec, tasks);
  return doing.length ? '在做 ' + doing.slice(0, 2).map(taskName).join('、') : '在干活';
}

// 别的对话那一行：列出来的几个按对话号排
function peerStatus(peers, tasks) {
  const shown = peers.slice(0, SHOW).sort((a, b) => String(a.session).localeCompare(String(b.session)));
  const items = shown.map((r) => sessionLabel(r) + peerState(r, tasks));
  if (peers.length > SHOW) items.push('还有 ' + (peers.length - SHOW) + ' 个');
  return `同一个项目里另外还有 ${peers.length} 个主控对话开着：${items.join('；')}。别去做它们手上的任务；要改同一批文件，先跟用户说一声。`;
}

export function peerContext(project, session, nowMs = Date.now()) {
  const id = C.cleanSession(session);
  if (!project || !id) return [];
  const file = statePath(PEERS, id, '.json');
  const rawPrev = C.readJSON(file, null);
  const prev = rawPrev && (!rawPrev.project || rawPrev.project === project) ? rawPrev : null;
  const peers = C.liveSessions(project, nowMs).filter((r) => C.cleanSession(r.session) !== id);
  const tasks = C.loadTasks(project).tasks;

  // 算不算变化只看有哪些对话、各自认领了哪些任务：对方每一轮都会在「干活」和「空闲」之间来回，按它算会每轮都提醒。
  // 先算 hash，没变就不拼那段提示，也就不读别的对话的标题
  const key = peers.map((r) => [C.cleanSession(r.session), claimed(r, tasks).map((t) => t.id)])
    .sort((a, b) => a[0].localeCompare(b[0]));
  const hash = peers.length ? crypto.createHash('sha1').update(JSON.stringify(key)).digest('hex') : '';

  // 别的对话在上次查看之后、这次查看之前把任务标成待验收或完成
  const since = Number.isFinite(prev?.t) ? prev.t : nowMs;
  const finished = tasks.filter((t) => {
    if (!t.session || t.session === id || !STATUS_NAME[t.status]) return false;
    const at = Date.parse(t.statusSince);
    return at > since && at <= nowMs;
  }).sort((a, b) => Date.parse(a.statusSince) - Date.parse(b.statusSince));

  const lines = [];
  if (hash !== (prev?.hash || '')) {
    if (peers.length) lines.push(peerStatus(peers, tasks));
    else if (prev?.hash) lines.push('同一个项目里现在只剩这一个主控对话了。');
  }
  const room = MAX_LINES - lines.length;
  const listed = finished.length > room ? finished.slice(-(room - 1)) : finished;
  if (finished.length > listed.length) lines.push(`刚做完：别的对话还标了 ${finished.length - listed.length} 件，用 zk task list 查看`);
  for (const t of listed) {
    const rec = peers.find((r) => C.cleanSession(r.session) === t.session) || C.readSessionState(t.session);
    const time = new Date(Date.parse(t.statusSince)).toTimeString().slice(0, 5);
    lines.push(`刚做完：${sessionLabel(rec, t.session)}把 ${taskName(t)}标成了${STATUS_NAME[t.status]}（${time}）`);
  }

  fs.mkdirSync(PEERS, { recursive: true });
  C.writeJSON(file, { project, hash, t: nowMs });
  return lines.length ? [lines.join('\n')] : [];
}
