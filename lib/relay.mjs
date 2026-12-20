// 接力：有人倒下了（额度用完、被限流）换一家接着做；每个项目一份团队共享上下文，谁接手都知道前面做到哪了
import { renameRetry } from './platform.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as C from './core.mjs';
import { jobTitle } from './feed.mjs';
import * as U from './usage.mjs';
import * as P from './pause.mjs';

export const ENGINE_NAME = C.ENGINE_NAME;

// ---------- 认出额度用完 ----------
// 只拿失败的外派任务的报错文字来认（不看它正常的输出，免得它写限流相关的代码时被误认）
const QUOTA_PATTERNS = [
  [/usage\s+limit/i, '套餐额度用完了'],
  [/\b5[- ]?hour\s+limit|weekly\s+limit|limit\s+will\s+reset/i, '周期额度用完了'],
  [/quota\s+(?:exceeded|exhausted)|resource[_\s]exhausted|exceeded\s+your\s+current\s+quota/i, '账号额度用完了'],
  [/insufficient[_\s]+(?:user[_\s]+)?(?:quota|balance|credits?)|credit\s+balance\s+is\s+too\s+low|payment\s+required|\b402\b/i, '余额不足'],
  [/rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|\b429\b/i, '被限流了'],
  [/额度(?:已)?(?:用完|用尽|不足|耗尽)|余额不足|超出限额/, '额度用完了'],
];

// 返回 { reason, minutes, until } 或 null。minutes / until 是报错里写的多久后恢复（没写就是 null）
export function detectQuota(text) {
  const s = String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
  const hit = QUOTA_PATTERNS.find(([re]) => re.test(s));
  if (!hit) return null;
  // Claude：「Claude AI usage limit reached|1764633600」，竖线后面是恢复时间（秒）
  const epoch = s.match(/limit\s+reached\|(\d{10})\b/i);
  const hours = s.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|小时)/i);
  const mins = s.match(/(\d+)\s*(?:minutes?|mins?|分钟)/i);
  const minutes = hours ? Math.round(Number(hours[1]) * 60) : mins ? Number(mins[1]) : null;
  return { reason: hit[1], minutes, until: epoch ? Number(epoch[1]) * 1000 : null };
}

// ---------- 冷却：某一家额度用完了，到点之前不再派给它 ----------
const cooldownFile = () => path.join(C.STATE, 'cooldown.json');

export function cooldowns(nowMs = Date.now()) {
  const out = {};
  const records = C.readJSON(cooldownFile(), {}) || {};
  for (const engine of Object.keys(ENGINE_NAME)) {
    const r = records[engine];
    if (r && r.until > nowMs) out[engine] = r;
  }
  return out;
}

// 冷却多久：报错里写了就按它（5 分钟到 10 小时之间），没写按 config 的 failover.cooldownMin
export function cooldownUntil(quota, nowMs = Date.now(), cfg = C.loadConfig()) {
  if (quota.until && quota.until > nowMs) return Math.min(quota.until, nowMs + 600 * 60000);
  const min = quota.minutes ?? cfg.failover?.cooldownMin ?? 60;
  return nowMs + Math.min(Math.max(min, 5), 600) * 60000;
}

export function setCooldown(engine, { until, reason, job = null }) {
  return C.withLock(cooldownFile(), () => {
    const all = C.readJSON(cooldownFile(), {}) || {};
    all[engine] = { until, reason, job, at: Date.now() };
    C.writeJSON(cooldownFile(), all);
  });
}

export function clearCooldown(engine) {
  return C.withLock(cooldownFile(), () => {
    const all = C.readJSON(cooldownFile(), {}) || {};
    if (!(engine in all)) return false;
    delete all[engine];
    C.writeJSON(cooldownFile(), all);
    return true;
  });
}

export const minutesLeft = (r, nowMs = Date.now()) => Math.max(1, Math.ceil((r.until - nowMs) / 60000));

// ---------- 谁来接 ----------
const READ_ORDER = ['claude', 'codex', 'gemini'];
const WRITE_ORDER = ['gemini', 'codex', 'claude'];

// 这个位子按什么顺序找人接：写代码的按 failover.writeOrder（谁接都在同一个隔离副本里接着改），其余按 failover.order
export function seatOrder(mode, { order, writeOrder } = {}) {
  if (mode === 'write') return writeOrder || C.loadConfig().failover?.writeOrder || WRITE_ORDER;
  return order || C.loadConfig().failover?.order || READ_ORDER;
}

// 位子还是原来的职位，只是换一家来坐。按 seatOrder 找第一家：没在冷却、没在额度暂停、这一串里还没试过、也不是这个位子本来那家
export function pickSubstitute(job, { cool = cooldowns(), paused = P.pausedMap(), order, writeOrder, avoid } = {}) {
  const seat = job.coveringFor || job.kind;
  const tried = new Set([seat, job.kind, ...(job.failoverTried || [])]);
  const available = seatOrder(job.mode, { order, writeOrder }).filter((e) => ENGINE_NAME[e] && !tried.has(e) && !cool[e] && !paused[e]);
  return available.find((e) => !avoid?.has(e)) || available[0] || null;
}

// 接替的那一家用什么模型：Codex 接写代码的位子用写代码的模型，接别的用审查的模型
export function substituteModel(engine, cfg = C.loadConfig(), mode = null) {
  if (engine === 'claude') return { model: cfg.claude.model };
  if (engine === 'codex') {
    const m = mode === 'write' ? cfg.codex.write : cfg.codex.review;
    return { model: m.model, effort: m.effort };
  }
  return { model: cfg.gemini.model };
}

// 接替的人看的说明：前一位是谁、为什么停、停之前做到哪了
export function handoffNote(prev, reason, { output = '', changes = [] } = {}) {
  const seat = prev.coveringFor || prev.kind;
  const who = prev.role?.name ? `「${prev.role.name}」这个位子` : '这个位子';
  const lines = [
    '# 接替说明',
    `${who}原来由 ${ENGINE_NAME[prev.kind] || prev.kind} 在做${prev.kind !== seat ? `（它也是替 ${ENGINE_NAME[seat] || seat} 顶上的）` : ''}，它${reason}，中途停了，现在换你接着做。`,
    '不要从头再来：先看清它已经做到哪，接着把没做完的做完；交回格式照下面的规矩。',
  ];
  if (changes.length) lines.push('', '隔离副本里已经有它留下的改动（git status）：', ...changes.slice(0, 40).map((c) => '  ' + c));
  const tail = String(output || '').trim();
  if (tail) lines.push('', '它停下前最后说的：', tail.length > 1500 ? '…' + tail.slice(-1500) : tail);
  return lines.join('\n');
}

// 续接过的外派任务，派活单只是最后追加的那句：往前找回原来的派活单，接替的人要看全
export function seatTask(job, getJob = C.getJob) {
  const parts = [];
  let cur = job;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    const parent = cur.parent && !cur.substituteFor && getJob(cur.parent);
    // 网络重试的提示只让它继续，重派的也是相同派活单，两者都没有追加需求。
    const networkFollow = cur.netRetryCount && parent?.netRetryAt && (parent.retrying || parent.retriedBy === cur.id);
    if (!networkFollow) parts.unshift(cur.task || '');
    cur = parent;
  }
  if (parts.length === 1) return parts[0];
  return `${parts[0]}\n\n后来追加的要求（按先后）：\n${parts.slice(1).map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
}

// ---------- 团队共享上下文 ----------
// 每个项目一份：每项外派任务结束时记一条（谁、做了什么、结果、还剩什么），派活时带最近几条，
// 新开的主控对话开头也带上。这样谁倒下了、换谁接手，都能从同一份记录接着做
const CONTEXT_DIR = () => path.join(C.STATE, 'context');
export const contextFile = (project) => path.join(CONTEXT_DIR(), `${C.sessionName(project)}.jsonl`);
const KEEP = 200;

// 先去掉各行的 Markdown 记号再合成一行，保留「1.」这样的列表序号。
function contextText(value) {
  return String(value || '')
    .replace(/^[ \t]*#+[ \t]*/gm, '')
    .replace(/\*\*([\s\S]*?)\*\*/g, '$1')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ').trim();
}

// 「没做完 / 拿不准的地方」那一节（写代码的交回格式里有），写「无」就是没有
export function openItems(result) {
  const m = String(result || '').match(/^#{1,4}\s*没做完[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|(?![\s\S]))/m);
  const text = contextText(m?.[1]);
  return !text || /^[（(]?无[)）。.]?$/.test(text) ? '' : text.slice(0, 200);
}

// 交回里的「## 交接」一节（额度快用完的那家照提醒写的），写「无」就是没有
export function handoffOf(result) {
  const m = String(result || '').match(/^#{1,4}\s*交接[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|(?![\s\S]))/m);
  const text = contextText(m?.[1]);
  return !text || /^[（(]?无[)）。.]?$/.test(text) ? '' : text.slice(0, 300);
}

export function recordContext(job, result = '') {
  if (!job.project || ['finance', 'task-plan'].includes(job.source)) return null;
  if (!['done', 'failed'].includes(job.status)) return null;
  const summary = contextText(job.quota ? `${ENGINE_NAME[job.kind]}${job.quota.reason}` : (job.networkError && job.statusNote) || job.summary);
  const open = job.status === 'done' && openItems(result);
  const handoff = handoffOf(result);
  // 只有后面还要接「；还剩」或「；交接」的段落才去掉末尾标点。
  const beforeNext = (s) => s.replace(/[。；，\s]+$/, '');
  const entry = {
    t: Date.now(),
    job: job.id,
    role: job.role ? { id: job.role.id, name: job.role.name } : null,
    engine: job.kind,
    mode: job.mode,
    ...(job.coveringFor ? { coveringFor: job.coveringFor } : {}),
    task: contextText(jobTitle(job.task, 80) || C.firstLine(job.task, 80)),
    status: job.status,
    summary: open || handoff ? beforeNext(summary) : summary,
    ...(open ? { open: handoff ? beforeNext(open) : open } : {}),
    ...(handoff ? { handoff } : {}),
    ...(job.changes?.length ? { changes: job.changes.length } : {}),
  };
  return appendContext(job.project, entry);
}

function appendContext(project, entry) {
  fs.mkdirSync(CONTEXT_DIR(), { recursive: true });
  const file = contextFile(project);
  C.withLock(file, () => {
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
    // 只留最近的，免得越来越大（原子替换，防止并发读到截断行）
    const rows = C.readText(file).split(/\r?\n/).filter(Boolean);
    if (rows.length > KEEP * 1.5) {
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmp, rows.slice(-KEEP).join('\n') + '\n');
        renameRetry(tmp, file);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
    }
  });
  return entry;
}

// 主控（或别的职位）快没额度时自己写的交接：zk handoff "内容"。新开的主控对话和派活单里的共享上下文都看得到
export function recordHandoff(project, { role = null, engine = 'claude', text }) {
  const body = contextText(text);
  if (!project || !body) return null;
  return appendContext(project, {
    t: Date.now(),
    job: 'handoff-' + Date.now().toString(36),
    kind: 'handoff',
    role: role ? { id: role.id, name: role.name } : null,
    engine,
    status: 'done',
    handoff: body.length > 600 ? body.slice(0, 600) + '…' : body,
  });
}

// 用户撤回了某项决定：记进项目的共享上下文，让后续对话和外派任务都知道
export function recordDecisionRevert(project, decision, text) {
  const body = contextText(text);
  if (!project || !body) return null;
  return appendContext(project, {
    t: Date.now(),
    job: `decision-${decision?.id || Date.now().toString(36)}`,
    kind: 'decision-revert',
    decision: decision?.id || null,
    what: decision?.what || '',
    who: decision?.who || '',
    status: 'done',
    text: body.length > 600 ? body.slice(0, 600) + '…' : body,
  });
}

export function readContext(project, limit = 20) {
  if (!project) return [];
  const out = [];
  for (const line of C.readText(contextFile(project)).split(/\r?\n/).filter(Boolean).slice(-limit)) {
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

const pad = (n) => String(n).padStart(2, '0');
const stamp = (t) => { const d = new Date(t); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// roles：职位表（小时工叫什么从这里读）。也会被 rows.map(contextLine) 直接调用，第二个参数是序号时照常读职位表
export function contextLine(e, roles) {
  const who = e.role?.name || ENGINE_NAME[e.coveringFor || e.engine] || e.coveringFor || e.engine;
  if (e.kind === 'handoff') return `- ${stamp(e.t)} ${who}（${ENGINE_NAME[e.engine] || e.engine}）写了交接：${e.handoff}`;
  if (e.kind === 'decision-revert') return `- ${stamp(e.t)} ${e.text}`;
  const worker = e.coveringFor
    ? `${C.standIn(e.engine, Array.isArray(roles) ? roles : undefined)}接替${who}`
    : `${who}（${ENGINE_NAME[e.engine] || e.engine}）`;
  const st = e.status === 'done' ? '完成' : '没做完';
  return `- ${stamp(e.t)} ${worker}「${e.task}」${st}${e.summary ? '：' + e.summary : ''}` +
    `${e.changes ? `（改了 ${e.changes} 个文件）` : ''}${e.open ? `；还剩：${e.open}` : ''}${e.handoff ? `；交接：${e.handoff}` : ''}（${e.job}）`;
}

// 派活单和主控对话里用的那一节；没有记录时是空字符串
export function contextBrief(project, { limit = 8, exclude = null, siblings = new Set() } = {}) {
  const rows = readContext(project, limit + 1 + siblings.size).filter((e) => e.job !== exclude && !siblings.has(e.job)).slice(-limit);
  if (!rows.length) return '';
  const roles = C.loadRoles();
  return `# 团队共享上下文（这个项目最近 ${rows.length} 件事：谁做了什么、还剩什么。接着做时以这里和任务图为准）\n${rows.map((e) => contextLine(e, roles)).join('\n')}\n\n`;
}

// ---------- 顶班：某一家额度快用完了，它的职位临时交给别家坐，到点自动还回去 ----------
// state/cover.json：{ 职位 id: { engine 顶班的那家, from 原来那家, until 还回去的时间, reason 为什么换（「它的 5 小时额度已用 90%」）, by: preset|ask|user, at } }
// 用户提前还回去的记成 { off: true, from, until, at }：这个窗口里不再自动换人，covers() 不算它
const coverFile = () => path.join(C.STATE, 'cover.json');
const readCovers = () => C.readJSON(coverFile(), {}) || {};

export function covers(nowMs = Date.now()) {
  const out = {};
  for (const [id, r] of Object.entries(readCovers())) if (r && ENGINE_NAME[r.engine] && r.until > nowMs) out[id] = r;
  return out;
}

export function setCover(roleId, { engine, from, until, reason, by }, now = Date.now()) {
  return C.withLock(coverFile(), () => {
    const all = readCovers();
    if (by === 'preset' && all[roleId]?.until > now) return null;
    all[roleId] = { engine, from, until, reason, by, at: now };
    C.writeJSON(coverFile(), all);
    return all[roleId];
  });
}

// 用户提前还回去（职位页、zk cover 职位 off）：到原来的还回时间之前，后台不再按预设把它换出去
export function releaseCover(roleId, nowMs = Date.now()) {
  return C.withLock(coverFile(), () => {
    const all = readCovers();
    const rec = all[roleId];
    if (!rec || rec.off || !(rec.until > nowMs)) return null;
    all[roleId] = { off: true, from: rec.from, until: rec.until, at: nowMs };
    C.writeJSON(coverFile(), all);
    return rec;
  });
}

export function clearCover(roleId, expiredBy = Infinity) {
  return C.withLock(coverFile(), () => {
    const all = readCovers();
    const rec = all[roleId];
    if (!rec || rec.until > expiredBy) return null;
    delete all[roleId];
    C.writeJSON(coverFile(), all);
    return rec;
  });
}

// 能换人顶班的：派出去跑的职位（工作方式不是「主控处理」的）。主控兼任的 Claude 职位就是主控自己，换不了
export const coverable = (role) => !!role && role.mode !== 'self';

// 谁能来顶：写代码的位子按 failover.writeOrder（三家都能坐，在同一个隔离副本里改），其余按 failover.order。
// 去掉原来那家、在冷却的、在暂停的、也快用完的
export function coverCandidates(role, { cool = cooldowns(), low = {}, paused = P.pausedMap(), order, writeOrder } = {}) {
  return seatOrder(role.mode, { order, writeOrder }).filter((e) => ENGINE_NAME[e] && e !== role.engine && !cool[e] && !low[e] && !paused[e]);
}

export const clock = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const quotaUsed = (l) => `的 ${l.label}额度已用 ${l.used}%`;
export const lowText = (l) => `${ENGINE_NAME[l.engine]} ${quotaUsed(l)}${l.resetsAt ? `（约 ${clock(l.resetsAt)} 恢复）` : ''}`;
const lowReason = (l) => `它${quotaUsed(l)}`;

// 用户自己让某个职位临时换人（职位页、zk cover）：到原来那家这个 5 小时窗口恢复的时候还回去，不知道就 5 小时后
export function startCover(roleRef, engine, { usage = U.engineUsage(), cfg = C.loadConfig(), now = Date.now() } = {}) {
  const role = typeof roleRef === 'string' ? C.findRole(roleRef) : roleRef;
  if (!role) throw new Error('没有这个职位');
  if (!coverable(role)) throw new Error(`「${role.name}」是主控兼任的职位，换不了人`);
  if (!ENGINE_NAME[engine] || engine === role.engine) throw new Error(`选一家别的来顶班（claude、codex、gemini，不能是它自己的 ${ENGINE_NAME[role.engine]}）`);
  if (C.engineIsOff(engine)) throw new Error(`${ENGINE_NAME[engine]} 停用中，先启用再换`);
  const w = usage?.[role.engine]?.short;
  const until = w?.resetsAt > now ? w.resetsAt : now + 300 * 60000;
  const l = U.lowQuota(role.engine, { usage, cfg, now });
  return setCover(role.id, { engine, from: role.engine, until, reason: l ? lowReason(l) : '用户临时把它换了下来', by: 'user' });
}

const names = (list) => list.map((x) => x.name).join('、');

// 待处理里选人顶班。choice 是那个按钮：
// - 同一家合成的一问：{ roles: [职位 id…], engine, from 快用完的那家, until, reason, remember? }。能换的都换，换不了的记进 skipped；
//   item 是那一问（待处理那一项）：里面没在这个按钮里的职位也记进 skipped，别的按钮能换的写「这次没选」，哪个按钮都没有的写「这次接不了」；
//   remember 时把换了的职位的「额度快用完时」（onLow）存成这一家。返回 { engine, until, covered, skipped, remembered, text }
// - 旧的一个职位一条（还躺在待处理里的）：{ role, engine, until, reason }，照旧只换这一个、换不了就报错，返回顶班记录（多一个 text）
export function chooseCover(choice, { roles = C.loadRoles(), now = Date.now(), item = null } = {}) {
  if (!Array.isArray(choice.roles)) {
    const role = roles.find((r) => r.id === choice.role);
    if (!role || !coverable(role)) throw new Error('这个职位已经不在了，或者现在换不了人');
    if (!ENGINE_NAME[choice.engine] || choice.engine === role.engine || C.engineIsOff(choice.engine)) throw new Error('这一家现在顶不了这个位子');
    if (!(choice.until > now)) throw new Error(`${ENGINE_NAME[role.engine]} 的额度已经恢复了，不用换人`);
    const rec = setCover(role.id, { engine: choice.engine, from: role.engine, until: choice.until, reason: choice.reason, by: 'ask' });
    return { ...rec, text: `已安排${C.standIn(choice.engine, roles)}给${role.name}顶班，约 ${clock(choice.until)} 换回来。` };
  }
  const from = ENGINE_NAME[choice.from] ? choice.from : null;
  if (!ENGINE_NAME[choice.engine] || choice.engine === from || C.engineIsOff(choice.engine)) throw new Error('这一家现在顶不了这些位子');
  if (!(choice.until > now)) throw new Error(`${ENGINE_NAME[from] || '那一家'} 的额度已经恢复了，不用换人`);
  const covered = [];
  const skipped = [];
  for (const id of choice.roles) {
    const role = roles.find((r) => r.id === id);
    const why = !role ? '已经不在了' : !coverable(role) ? '现在换不了人' : (from && role.engine !== from) || role.engine === choice.engine ? '已经换了人' : '';
    if (why) skipped.push({ id, name: role?.name || id, why });
    else covered.push({ id, name: role.name, from: role.engine, rec: setCover(id, { engine: choice.engine, from: role.engine, until: choice.until, reason: choice.reason, by: 'ask' }, now) });
  }
  const offered = new Set((item?.choices || []).filter((c) => c?.action === 'cover' && Array.isArray(c.roles)).flatMap((c) => c.roles));
  for (const id of (item && lowAskOf(item)?.roles) || []) {
    if (choice.roles.includes(id)) continue;
    skipped.push({ id, name: roles.find((r) => r.id === id)?.name || id, why: offered.has(id) ? '这次没选' : '这次接不了' });
  }
  if (!covered.length) throw new Error(`没有能换的职位：${skipped.map((s) => `${s.name}${s.why}`).join('；') || '这一问里没有职位'}`);
  // 「以后都这样」：在最新的职位表上改（C.updateRoles 带锁），只改还是快用完那家的；顶班已经安排上了，存不上只在结果里说一声
  let remembered = [];
  let rememberError = '';
  if (choice.remember) {
    const want = new Map(covered.map((c) => [c.id, c.from]));
    try {
      const saved = C.updateRoles((list) => list.map((r) => (want.get(r.id) === r.engine ? { ...r, onLow: choice.engine } : r)));
      remembered = saved.filter((r) => want.has(r.id) && r.onLow === choice.engine).map((r) => ({ id: r.id, name: r.name }));
    } catch (e) {
      rememberError = e.message;
    }
  }
  const who = C.standIn(choice.engine, roles);
  const text = [
    `已安排${who}给${names(covered)}顶班，约 ${clock(choice.until)} 换回来`,
    ...(remembered.length ? [`以后${names(remembered)}额度快用完时直接交给${who}`] : []),
    ...(rememberError ? [`「以后都这样」没存上（${rememberError}），可以到团队页改「额度快用完时」`] : []),
    ...(skipped.length ? [`没换的：${skipped.map((s) => `${s.name}（${s.why}）`).join('、')}`] : []),
  ].join('；') + '。';
  return { engine: choice.engine, until: choice.until, covered, skipped, remembered: remembered.map((r) => r.id), text };
}

// 顶班的人看的说明（派活单开头）
export function coverNote(job, cover) {
  const seat = job.role?.name ? `「${job.role.name}」这个位子` : '这个位子';
  return [
    '# 顶班说明',
    `${seat}本来由 ${ENGINE_NAME[cover.from] || cover.from} 坐，${cover.reason}，约 ${clock(cover.until)} 之前由你顶班。`,
    '照下面的职责说明和派活单做，交回格式不变；项目的团队共享上下文里有它留下的交接，先看一眼再动手，别重复做。',
  ].join('\n');
}

// 快用完的那家自己写交接：派活单里加这一节
export function lowQuotaNote(low) {
  return `## 额度提醒\n你这家（${ENGINE_NAME[low.engine]}）${quotaUsed(low)}，可能做到一半就被停下。先做最要紧的部分；交回的最后加一节「## 交接」，写清做到哪了、下一步做什么、要注意什么，换人接手时照着接着做。\n\n`;
}

// ---------- 「额度快用完了，要不要换人顶班」那一问 ----------
// 同一家、同一个额度窗口要问的职位合成一条：key 是 low-quota:<快用完的那家>:<还回时间>，按钮都带 roles（「不换」带全部职位）。
// 以前是一个职位一条：key 是 low-quota:<职位 id>:<还回时间>，按钮带 role；还躺在待处理里的照样认。
// 返回 { until, engine, roles } 或 { until, role }，不是这一问的返回 null
export function lowAskOf(it) {
  const m = /^low-quota:([\w-]+):(\d+)$/.exec(it?.key || '');
  if (!m) return null;
  const until = Number(m[2]);
  const choices = Array.isArray(it.choices) ? it.choices : [];
  if (ENGINE_NAME[m[1]] && choices.some((c) => Array.isArray(c?.roles))) {
    return { until, engine: m[1], roles: [...new Set(choices.flatMap((c) => (Array.isArray(c?.roles) ? c.roles : [])))] };
  }
  return { until, role: m[1] };
}

// 合成那一问的标题、说明和按钮（新建、去掉几个职位后重画都用它）。
// asks：[{ id, name, preset?, cands }]，preset 是预设的那家（能来就直接换了，进这一问说明它来不了），cands 是按 coverCandidates 算的能来顶的那几家。
// 说明的第一行是额度那一句（lowLine），重画时沿用原来的用量和恢复时间。
function groupAsk({ engine, until, lowLine, reason, asks, roles }) {
  const temp = C.tempName(roles);
  const standIn = (e) => `${temp}（${ENGINE_NAME[e]}）`;
  const can = asks.filter((a) => a.cands.length);
  const engines = [...new Set(can.flatMap((a) => a.cands))];
  // 没有一家能接下所有能换的职位时，才分开写明各家接哪几个。
  const full = engines.filter((e) => can.every((a) => a.cands.includes(e)));
  const offers = full.length ? full.map((e) => [e, can]) : engines.map((e) => [e, can.filter((a) => a.cands.includes(e))]);
  const primary = offers.map(([e, list]) => ({
    label: `${full.length ? '' : names(list)}交给${standIn(e)}`,
    kind: 'primary', action: 'cover', roles: list.map((a) => a.id), engine: e, from: engine, until, reason,
  }));
  const lines = [lowLine, `要问的职位：${names(asks)}。`];
  if (offers.length) {
    const how = full.length ? `可以先交给${temp}顶班` : `这几个职位能接的不一样：${offers.map(([e, list]) => `${names(list)}能交给${standIn(e)}`).join('；')}`;
    lines.push(`${how}，约 ${clock(until)} 自动换回来；选「以后都这样」的，以后额度快用完时直接交给那一家，不再问。`);
  }
  const none = asks.filter((a) => !a.cands.length);
  if (none.length) lines.push(none.length === asks.length ? `${temp}现在也来不了。` : `${names(none)}现在没人能接，这次换不了。`);
  const presets = {};
  for (const a of asks) if (a.preset) (presets[a.preset] ||= []).push(a);
  for (const [e, list] of Object.entries(presets)) lines.push(`${names(list)}预设的${standIn(e)}现在来不了。`);
  lines.push(`不换的话照常用到额度用完，用完了中控会自动换${temp}接着做。`);
  return {
    title: `${ENGINE_NAME[engine]} 额度快用完了：${asks.length > 1 ? `${asks.length} 个职位` : asks[0].name}要不要换人顶班？`,
    detail: lines.join('\n'),
    choices: [
      ...primary,
      ...primary.map((c) => ({ ...c, label: `${c.label}，以后都这样`, kind: 'secondary', remember: true })),
      { label: '不换', kind: 'secondary', action: 'none', roles: asks.map((a) => a.id) },
    ],
  };
}

// 合成的那一条只留下 left 这几个职位，重画：能交给谁从原来的按钮里读，预设看现在的职位表。
function regroup(cur, left, roles) {
  const q = lowAskOf(cur);
  const choices = cur.choices.filter((c) => c?.action === 'cover');
  const asks = left.map((id) => {
    const role = roles.find((r) => r.id === id);
    return {
      id,
      name: role?.name || id,
      ...(ENGINE_NAME[role?.onLow] ? { preset: role.onLow } : {}),
      cands: [...new Set(choices.filter((c) => c.roles?.includes(id)).map((c) => c.engine))],
    };
  });
  const spaceBeforeNumber = (text) => text.replace(/的(?=\d)/, '的 ');
  const lowLine = spaceBeforeNumber(String(cur.detail || '').split(/\r?\n/)[0]);
  const reason = spaceBeforeNumber(choices[0]?.reason || '');
  return groupAsk({ engine: q.engine, until: q.until, lowLine, reason, asks, roles });
}

function resolveLowAsk(it, reason) {
  C.resolveInbox(it.id);
  C.appendEvent({
    event: 'answered', project: it.project ?? undefined, inbox: it.id, title: it.title,
    auto: true, note: `${reason}，换人顶班那一问自动收起了`,
  });
}

// 这些职位不用再问了（有人顶班了、换了人）：旧的一个职位一条的直接收起；同一家合成的那一条把它们去掉重画，一个职位都不剩就收起
export function dropLowAsks(ids, { roles = null, disabledEngine = null } = {}) {
  const drop = new Set(ids);
  if (!drop.size && !disabledEngine) return;
  roles ||= C.loadRoles();
  for (const it of C.listInbox()) {
    const q = lowAskOf(it);
    if (!q) continue;
    // 停用时职位表已经换过人了，旧的单职位提醒按这次换人的名单认。
    if (disabledEngine && (q.engine === disabledEngine || drop.has(q.role))) {
      resolveLowAsk(it, `${ENGINE_NAME[disabledEngine]} 已停用`);
      continue;
    }
    if (q.role) {
      if (drop.has(q.role)) C.resolveInbox(it.id);
      continue;
    }
    if (!q.roles.some((id) => drop.has(id))) continue;
    C.updateInbox(it.id, (cur) => {
      const c = cur.status === 'open' && lowAskOf(cur);
      if (!c?.roles) return null;
      const left = c.roles.filter((id) => !drop.has(id));
      if (left.length === c.roles.length) return null;
      if (!left.length) return { ...cur, status: 'resolved', resolved: C.now() };
      return { ...cur, ...regroup(cur, left, roles), updated: C.now() };
    });
  }
}

// 合成那一问的 Mac 通知（lib/voices.mjs 的 cover-ask）怎么填：一两个职位写名字；更多的写前两个，再说一共几个
export function askNoticeVars(ev) {
  const list = ev.roles.map((r) => r.name);
  return { 职位: list.slice(0, 2).join('、'), 个数: list.length > 2 ? list.length : null, 比例: ev.low.used };
}

// 后台每分钟看一次：到点的顶班还回去；快用完的那家，它的职位按预设换人顶班，没预设（或预设的那家来不了）的同一家合成一条进待处理让用户选。
// 职位的 onLow：没有 = 先问我，'none' = 不换，'claude' | 'codex' | 'gemini' = 交给它。返回这次做了什么，通知由调用的人发：
// { kind: 'start' | 'end', role, rec }，{ kind: 'ask', engine, roles, low, item }（一家一条）
export function watchQuota({ now = Date.now(), usage = U.engineUsage(), cfg = C.loadConfig(), roles = C.loadRoles() } = {}) {
  const out = [];
  const held = {};
  for (const [id, rec] of Object.entries(readCovers())) {
    if (rec?.until > now) {
      if (rec.off) held[id] = true;
      continue;
    }
    const expired = clearCover(id, now);
    if (expired && !expired.off) out.push({ kind: 'end', role: roles.find((r) => r.id === id) || { id, name: id }, rec: expired });
  }
  const active = covers(now);
  const off = C.enginesOff();
  const enabled = cfg.failover?.enabled !== false;
  const low = {};
  for (const e of Object.keys(ENGINE_NAME)) {
    if (!enabled || off[e]) continue;
    const l = U.lowQuota(e, { usage, cfg, now });
    if (l) low[e] = l;
  }
  // 问过的（不管处理没处理）：key 的最后一段是那一问的还回时间，没过就算同一个窗口，不再问。
  // 合成的一条按那一家记，以前一个职位一条的按职位记
  const askedEngine = {};
  const askedRole = {};
  const coveredNow = [];
  for (const it of C.listInbox(true)) {
    const q = lowAskOf(it);
    if (!q) continue;
    if (q.until > now) {
      if (q.engine) askedEngine[q.engine] = true;
      else askedRole[q.role] = true;
    }
    if (it.status !== 'open') continue;
    const engine = q.engine || roles.find((r) => r.id === q.role)?.engine;
    if (q.until <= now || !low[engine]) {
      const name = ENGINE_NAME[engine];
      const w = usage?.[engine]?.short;
      let reason;
      if (!engine) reason = '职位已移除';
      else if (off[engine]) reason = `${name} 已停用`;
      else if (!enabled) reason = '失败接力已关闭';
      else if (q.until <= now || (w?.resetsAt && w.resetsAt <= now)) reason = `${name} 的额度窗口已结束`;
      else if (cfg.failover?.warnAt <= 0 || cfg.failover?.warnAt >= 100) reason = `${name} 的额度预警已关闭`;
      else if (w?.used != null) reason = `${name} 额度回落到 ${Math.round(w.used)}%`;
      else reason = `${name} 当前无需额度提醒`;
      resolveLowAsk(it, reason);
      continue;
    }
    coveredNow.push(...(q.roles || [q.role]).filter((id) => active[id]));
  }
  dropLowAsks(coveredNow);
  if (!Object.keys(low).length) return out;
  const cool = cooldowns(now);
  const paused = P.pausedMap({ usage, cfg, now });
  const untilOf = (l) => l.resetsAt || now + (cfg.failover?.cooldownMin ?? 60) * 60000;
  const started = [];
  const asks = {};
  for (const role of roles) {
    const l = low[role.engine];
    if (!l || !coverable(role) || active[role.id] || held[role.id]) continue;
    const pref = role.onLow || 'ask';
    if (pref === 'none') continue;
    const cands = coverCandidates(role, { cool, low, paused, order: cfg.failover?.order, writeOrder: cfg.failover?.writeOrder });
    if (pref !== 'ask' && cands.includes(pref)) {
      const rec = setCover(role.id, { engine: pref, from: role.engine, until: untilOf(l), reason: lowReason(l), by: 'preset' }, now);
      if (!rec) continue;
      out.push({ kind: 'start', role, rec });
      started.push(role.id);
      continue;
    }
    // 每一家、每个额度窗口只问一次（处理过也不再问）；以前一个职位一条问过的职位也不再问
    if (askedEngine[role.engine] || askedRole[role.id]) continue;
    (asks[role.engine] ||= []).push({ role, ask: { id: role.id, name: role.name, ...(pref !== 'ask' ? { preset: pref } : {}), cands } });
  }
  dropLowAsks(started);
  for (const [engine, list] of Object.entries(asks)) {
    const l = low[engine];
    const until = untilOf(l);
    const item = C.addInbox({
      key: `low-quota:${engine}:${until}`,
      once: true,
      source: 'zk',
      session: null,
      ...groupAsk({ engine, until, lowLine: `${lowText(l)}。`, reason: lowReason(l), asks: list.map((x) => x.ask), roles }),
    });
    if (item) out.push({ kind: 'ask', engine, roles: list.map((x) => x.role), low: l, item });
  }
  return out;
}
