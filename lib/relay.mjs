// 接力：有人倒下了（额度用完、被限流）换一家接着做；每个项目一份团队共享上下文，谁接手都知道前面做到哪了
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as C from './core.mjs';
import { jobTitle } from './feed.mjs';
import * as U from './usage.mjs';
import * as P from './pause.mjs';

export const ENGINE_NAME = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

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
  for (const [engine, r] of Object.entries(C.readJSON(cooldownFile(), {}) || {})) {
    if (ENGINE_NAME[engine] && r && r.until > nowMs) out[engine] = r;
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
export function pickSubstitute(job, { cool = cooldowns(), paused = P.pausedMap(), order, writeOrder } = {}) {
  const seat = job.coveringFor || job.kind;
  const tried = new Set([seat, job.kind, ...(job.failoverTried || [])]);
  return seatOrder(job.mode, { order, writeOrder }).find((e) => ENGINE_NAME[e] && !tried.has(e) && !cool[e] && !paused[e]) || null;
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
  const seat = ENGINE_NAME[prev.coveringFor || prev.kind] || prev.kind;
  const who = prev.role?.name ? `「${prev.role.name}」这个位子` : '这个位子';
  const lines = [
    '# 接替说明',
    `${who}原来由 ${ENGINE_NAME[prev.kind] || prev.kind} 在做${prev.kind !== seat ? `（它也是替 ${seat} 顶上的）` : ''}，它${reason}，中途停了，现在换你接着做。`,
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

// 「没做完 / 拿不准的地方」那一节（写代码的交回格式里有），写「无」就是没有
export function openItems(result) {
  const m = String(result || '').match(/^#{1,4}\s*没做完[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|(?![\s\S]))/m);
  const text = m?.[1].replace(/\s+/g, ' ').trim() || '';
  return !text || /^[（(]?无[)）。.]?$/.test(text) ? '' : text.slice(0, 200);
}

// 交回里的「## 交接」一节（额度快用完的那家照提醒写的），写「无」就是没有
export function handoffOf(result) {
  const m = String(result || '').match(/^#{1,4}\s*交接[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|(?![\s\S]))/m);
  const text = m?.[1].replace(/\s+/g, ' ').trim() || '';
  return !text || /^[（(]?无[)）。.]?$/.test(text) ? '' : text.slice(0, 300);
}

export function recordContext(job, result = '') {
  if (!job.project || ['finance', 'task-plan'].includes(job.source)) return null;
  if (!['done', 'failed'].includes(job.status)) return null;
  const entry = {
    t: Date.now(),
    job: job.id,
    role: job.role ? { id: job.role.id, name: job.role.name } : null,
    engine: job.kind,
    mode: job.mode,
    ...(job.coveringFor ? { coveringFor: job.coveringFor } : {}),
    task: jobTitle(job.task, 80) || C.firstLine(job.task, 80),
    status: job.status,
    summary: job.quota ? `${ENGINE_NAME[job.kind]}${job.quota.reason}` : (job.networkError && job.statusNote) || job.summary || '',
    ...(job.status === 'done' && openItems(result) ? { open: openItems(result) } : {}),
    ...(handoffOf(result) ? { handoff: handoffOf(result) } : {}),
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
    const rows = C.readText(file).split('\n').filter(Boolean);
    if (rows.length > KEEP * 1.5) {
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmp, rows.slice(-KEEP).join('\n') + '\n');
        fs.renameSync(tmp, file);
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
  const body = String(text || '').replace(/\s+/g, ' ').trim();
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

// 用户推翻/撤回了某项决定：记进项目的共享上下文，让后续对话和外派任务都知道
export function recordDecisionRevert(project, decision, text) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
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
  for (const line of C.readText(contextFile(project)).split('\n').filter(Boolean).slice(-limit)) {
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
export function contextBrief(project, { limit = 8, exclude = null } = {}) {
  const rows = readContext(project, limit + 1).filter((e) => e.job !== exclude).slice(-limit);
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
export const lowText = (l) => `${ENGINE_NAME[l.engine]} 的${l.label}额度已用 ${l.used}%${l.resetsAt ? `（约 ${clock(l.resetsAt)} 恢复）` : ''}`;
const lowReason = (l) => `它的${l.label}额度已用 ${l.used}%`;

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

// 待处理里点了「交给 X」
export function chooseCover(choice, { roles = C.loadRoles(), now = Date.now() } = {}) {
  const role = roles.find((r) => r.id === choice.role);
  if (!role || !coverable(role)) throw new Error('这个职位已经不在了，或者现在换不了人');
  if (!ENGINE_NAME[choice.engine] || choice.engine === role.engine || C.engineIsOff(choice.engine)) throw new Error('这一家现在顶不了这个位子');
  if (!(choice.until > now)) throw new Error(`${ENGINE_NAME[role.engine]} 的额度已经恢复了，不用换人`);
  return setCover(role.id, { engine: choice.engine, from: role.engine, until: choice.until, reason: choice.reason, by: 'ask' });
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
  return `## 额度提醒\n你这家（${ENGINE_NAME[low.engine]}）的${low.label}额度已用 ${low.used}%，可能做到一半就被停下。先做最要紧的部分；交回的最后加一节「## 交接」，写清做到哪了、下一步做什么、要注意什么，换人接手时照着接着做。\n\n`;
}

// 后台每分钟看一次：到点的顶班还回去；快用完的那家，它的职位按预设换人顶班，没预设（或预设的那家来不了）就进待处理让用户选。
// 职位的 onLow：没有 = 先问我，'none' = 不换，'claude' | 'codex' | 'gemini' = 交给它。返回这次做了什么，通知由调用的人发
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
  // 问过的（不管处理没处理）：key 的最后一段是那一问的还回时间，没过就算同一个窗口，不再问
  const asked = {};
  for (const it of C.listInbox(true)) {
    const m = /^low-quota:([\w-]+):(\d+)$/.exec(it.key || '');
    if (!m) continue;
    const at = Number(m[2]);
    if (at > now) asked[m[1]] = true;
    // 窗口过了，或者已经有人顶班了：还没点的那一问收起来
    if (it.status === 'open' && (at <= now || active[m[1]])) C.resolveInbox(it.id);
  }
  if (cfg.failover?.enabled === false) return out;
  // 用户停用的工具：不提醒额度快用完、不按它开顶班（lowQuota 对它也返回 null，这里先跳过）
  const off = C.enginesOff();
  const low = {};
  for (const e of Object.keys(ENGINE_NAME)) {
    if (off[e]) continue;
    const l = U.lowQuota(e, { usage, cfg, now });
    if (l) low[e] = l;
  }
  if (!Object.keys(low).length) return out;
  const cool = cooldowns(now);
  const paused = P.pausedMap({ usage, cfg, now });
  for (const role of roles) {
    const l = low[role.engine];
    if (!l || !coverable(role) || active[role.id] || held[role.id]) continue;
    const pref = role.onLow || 'ask';
    if (pref === 'none') continue;
    const cands = coverCandidates(role, { cool, low, paused, order: cfg.failover?.order, writeOrder: cfg.failover?.writeOrder });
    const until = l.resetsAt || now + (cfg.failover?.cooldownMin ?? 60) * 60000;
    const reason = lowReason(l);
    if (pref !== 'ask' && cands.includes(pref)) {
      const rec = setCover(role.id, { engine: pref, from: role.engine, until, reason, by: 'preset' }, now);
      if (!rec) continue;
      out.push({ kind: 'start', role, rec });
      C.resolveInbox((it) => it.status === 'open' && it.key?.startsWith(`low-quota:${role.id}:`));
      continue;
    }
    // 每个职位、每个额度窗口只问一次（处理过也不再问）
    if (asked[role.id]) continue;
    const item = C.addInbox({
      key: `low-quota:${role.id}:${until}`,
      once: true,
      source: 'zk',
      session: null,
      title: `${role.name}的额度快用完了，要换人顶班吗？`,
      detail:
        `${lowText(l)}。` +
        (pref !== 'ask' ? `预设的${C.standIn(pref, roles)}现在来不了。` : '') +
        (cands.length ? `可以先交给${C.tempName(roles)}顶班，约 ${clock(until)} 自动换回${role.name}。` : `${C.tempName(roles)}现在也来不了。`) +
        `不换的话照常用到额度用完，用完了中控会自动换${C.tempName(roles)}接着做。`,
      choices: [...cands.map((e) => ({ label: `交给${C.standIn(e, roles)}`, action: 'cover', role: role.id, engine: e, until, reason })), { label: '不换', action: 'none' }],
    });
    if (item) out.push({ kind: 'ask', role, low: l, item });
  }
  return out;
}
