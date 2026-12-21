// 总秘书与动手事项自动确认：待处理列表/转告/回复、按对话投递一次的钩子递话、restart / rebuild 自动确认
import { pathKey, platformName, spawnSync, statePath, stripPathQuotes } from './platform.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import * as C from './core.mjs';
import { eventState } from './feed.mjs';
import { sessionTitle } from './history.mjs';
import { chooseCover } from './relay.mjs';
import { resumePause } from './pause.mjs';
import { engineUsage } from './usage.mjs';
import { revertDecision } from './decisions.mjs';
import { forMainApp } from './voices.mjs';
import { dispatchQueuedJobs } from './zk.mjs';

export const INBOX_NOTICES_DIR = path.join(C.STATE, 'inbox-notices');
export const AUTO_CONFIRM_NOTE = '你做完了，自动确认';
export const REBUILD_SETTLE_MS = 60 * 1000;

export function checkKinds(platform = platformName()) {
  const win = platform === 'win' || platform === 'win32';
  return {
    restart: { label: '重开中控', doneAction: '重开了中控' },
    rebuild: win
      ? { label: '重新安装中控软件', doneAction: '重新安装了中控软件' }
      : { label: '重新打包 Mac 软件', doneAction: '重新打包了 Mac 软件' },
  };
}
export const CHECK_KINDS = checkKinds();
export const VALID_CHECKS = Object.keys(CHECK_KINDS);
export const isValidCheck = (kind) => typeof kind === 'string' && Object.hasOwn(CHECK_KINDS, kind);

export const relayNoticeText = (title) => `总秘书已经把「${title}」告诉你的用户了，等回复，别重复问`;
export const answerNoticeText = (title, answer) => `用户回复了「${title}」：${answer}`;
// 用户在中控页面（网页、总览、侧边栏）里直接回的
export const webAnswerNoticeText = (title, answer) => `用户在中控回复了：${answer}（回的是你问的「${title}」）`;
export const autoConfirmNoticeText = (check, platform = platformName()) => `用户已经${checkKinds(platform)[check]?.doneAction || '完成这项操作'}，接着做`;
// Stop 钩子拦下这一轮结束时给主控的原因
export const stopNoticeReason = (texts) => [...texts, '（中控在你这一轮结束时递过来的，照着接着做）'].join('\n');

// 回复送没送到：按发问的对话现在的状态说。text 给页面（对用户说），note 给 zk inbox answer（对总秘书说）
export const DELIVERY = {
  working: { text: '已记下，主控这一轮做完就会收到。', note: '主控这一轮做完就会收到' },
  idle: {
    text: '已记下，主控下次说话时会收到。想让它马上接着做，到 Claude 桌面软件里对那个对话说一句「继续」。',
    note: '主控下次说话时会收到；想让它马上接着做，请用户到 Claude 桌面软件里对那个对话说一句「继续」',
  },
  // 对话状态还在、没结束，只是超过 config.sessions.staleHours 没有钩子事件：可能还开着（比如傍晚问、第二天早上回），回复在队列里
  quiet: {
    text: '已记下。发问的对话很久没动静了，如果还开着，下次对它说话时会收到；关了的话交给总秘书或新开一个对话。',
    note: '发问的对话很久没动静了，如果还开着，下次对它说话时会收到；关了的话请新开一个对话',
  },
  offline: {
    text: '已记下，但发问的对话已经关了。这条回复只记在待处理里，主控收不到；要接着做，交给总秘书或新开一个对话。',
    note: '发问的对话已经关了，这条回复只记在待处理里，主控收不到；要接着做请新开一个对话',
  },
  none: { text: '已记下。', note: '这项未记录发起对话' },
};
// 回复放进了递话队列以后，主控还能收到的几种
const REACHABLE = new Set(['working', 'idle', 'quiet']);

// 发问的对话现在怎样：
// none 没有对话号；offline 找不到这个对话的状态，或最后一个事件是 end；
// quiet 没结束、但超过 config.sessions.staleHours 没动静（和 liveSessions 同一条线）；
// working 在干活，这一轮结束时 Stop 钩子会把回复递过去；
// idle 空闲，或者是被 Stop 钩子拦下后接着做的那一轮（状态里有 relayedAt）：那一轮结束时不会再拦，要等下次说话
export function sessionDelivery(session, { nowMs = Date.now() } = {}) {
  const sid = C.cleanSession(session);
  if (!sid) return 'none';
  const rec = C.readSessionState(sid);
  if (!rec || rec.event === 'end') return 'offline';
  const staleMs = C.loadConfig().sessions.staleHours * 3600000;
  if (!Number.isFinite(rec.t) || nowMs - rec.t > staleMs) return 'quiet';
  return eventState(rec) === 'working' && !rec.relayedAt ? 'working' : 'idle';
}

// ---------- 按对话递话（每条严格只递一次） ----------
function noticeFile(session) {
  const id = C.cleanSession(session);
  return id ? statePath(INBOX_NOTICES_DIR, id, '.json') : null;
}

// 送到了就在待处理上记 deliveredAt：只记回复、自动确认这两种（「已转告」那条还开着，不算送到回复）
const DELIVER_KINDS = new Set(['answer', 'check']);
function markDelivered(items, nowMs) {
  for (const x of items) {
    if (!x?.inbox || !DELIVER_KINDS.has(x.kind)) continue;
    try {
      C.updateInbox(x.inbox, (cur) => (cur.deliveredAt ? null : { ...cur, deliveredAt: nowMs }));
    } catch {}
  }
}

// 取走这个对话待递的话，取完即删；pick(items) 返回 false 时一条都不取、文件不动
function takeNotices(session, pick = () => true) {
  const file = noticeFile(session);
  if (!file || !fs.existsSync(file)) return [];
  return C.withLock(
    file,
    () => {
      if (!fs.existsSync(file)) return [];
      const data = C.readJSON(file, null);
      const items = (Array.isArray(data?.items) ? data.items : []).filter((x) => x && typeof x === 'object');
      if (!pick(items)) return [];
      fs.rmSync(file, { force: true });
      return items;
    },
    { busy: '对话消息队列正忙，稍后再试' },
  );
}

const noticeTexts = (items) => items.map((x) => x.text).filter((s) => typeof s === 'string' && s);

export function queueSessionNotice(session, { key = null, text, inbox = null, kind = 'inbox' } = {}) {
  const file = noticeFile(session);
  const msg = String(text || '').trim();
  if (!file || !msg) return false;
  return C.withLock(
    file,
    () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const data = C.readJSON(file, null);
      const items = Array.isArray(data?.items) ? data.items : [];
      if (key && items.some((x) => x?.key === key)) return false;
      items.push({ key, text: msg, inbox, kind, t: Date.now() });
      C.writeJSON(file, { items });
      return true;
    },
    { busy: '对话消息队列正忙，稍后再试' },
  );
}

// 发起的对话下次说话（prompt 钩子）时取走所有待递的话，取完即删，每条只递一次
export function secretaryContext(session, { nowMs = Date.now() } = {}) {
  const items = takeNotices(session);
  markDelivered(items, nowMs);
  return noticeTexts(items);
}

// 主控这一轮结束（Stop 钩子）时取走要它接着做的话：队列里有用户回复或自动确认才取，连同别的一起取走；
// 只有「总秘书已转告」这种不用接着做的，留到下次说话时再递，不为它多跑一轮。
// 同一条已经有回复了，「已转告、等回复」那句就不再说
export function takeStopNotices(session, { nowMs = Date.now() } = {}) {
  const items = takeNotices(session, (list) => list.some((x) => DELIVER_KINDS.has(x.kind)));
  if (!items.length) return [];
  markDelivered(items, nowMs);
  const settled = new Set(items.filter((x) => DELIVER_KINDS.has(x.kind) && x.inbox).map((x) => x.inbox));
  return noticeTexts(items.filter((x) => !(x.kind === 'relay' && settled.has(x.inbox))));
}

// ---------- 待处理清单与对话列表 ----------
export function formatInboxAge(itemOrMs, nowMs = Date.now()) {
  const at = typeof itemOrMs === 'number' ? itemOrMs : C.inboxCreatedAt(itemOrMs);
  if (!Number.isFinite(at)) return '时间未知';
  const minutes = Math.max(0, Math.floor((nowMs - at) / 60000));
  if (minutes < 1) return '不到 1 分钟前到你这';
  if (minutes < 60) return `${minutes} 分钟前到你这`;
  if (minutes < 1440) {
    const h = Math.floor(minutes / 60);
    const rem = minutes % 60;
    return rem ? `${h} 小时 ${rem} 分钟前到你这` : `${h} 小时前到你这`;
  }
  return `${Math.floor(minutes / 1440)} 天前到你这`;
}

export function inboxSessionText(item) {
  const sid = C.cleanSession(item?.session);
  if (!sid) return item?.source === 'zk' ? '中控系统' : '未记录';
  const rec = C.readSessionState(sid);
  const title = rec?.transcript && (!rec.engine || rec.engine === 'claude') ? sessionTitle(rec.transcript) : null;
  const short = sid.slice(0, 8);
  return title ? `「${C.firstLine(title, 24)}」（${short}）` : `对话 ${short}`;
}

export function hasActionChoices(item) {
  return Array.isArray(item?.choices) && item.choices.some((c) => c && c.action && c.action !== 'none');
}

// 快捷回复（zk ask --option）：只是几段现成的回复文字，点了等于用这段文字回复；不是要执行动作的 choices
export function inboxOptions(item) {
  return Array.isArray(item?.options) ? item.options.filter((o) => typeof o === 'string' && o.trim()) : [];
}

export function formatInboxChoices(choices) {
  if (!Array.isArray(choices) || !choices.length) return '';
  return choices.map((c, i) => `${i}: ${c?.label || '选项'}`).join('  ');
}

export function formatInboxList(items = C.listInbox(), { nowMs = Date.now() } = {}) {
  if (!items.length) return '现在没有待处理的事。';
  const blocks = [];
  for (const it of items) {
    const proj = it.project || '未归属项目';
    const age = formatInboxAge(it, nowMs);
    const from = inboxSessionText(it);
    const tags = [];
    if (it.relayedAt) tags.push('总秘书已转告');
    if (it.check && CHECK_KINDS[it.check]) tags.push(`自动确认：${CHECK_KINDS[it.check].label}`);
    const head = [it.id, `[${proj}]`, age, `发起对话：${from}`, ...tags.map((t) => `[${t}]`)].join('  ');
    const lines = [head, `  事项：${it.title || '（无标题）'}`];
    if (it.detail) lines.push(`  说明：${String(it.detail).replace(/\n/g, '\n       ')}`);
    if (Array.isArray(it.choices) && it.choices.length) {
      lines.push(`  按钮：${formatInboxChoices(it.choices)}（用 zk inbox choose ${it.id} <序号> --label "按钮文字" 处理）`);
    }
    const options = inboxOptions(it);
    if (options.length) {
      lines.push(`  快捷回复：${options.map((o) => `「${o}」`).join(' ')}（用户选了哪个，就 zk inbox answer ${it.id} "选项文字"）`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n');
}

export function formatSessions(project = null, { nowMs = Date.now() } = {}) {
  const rows = C.liveSessions(project, nowMs);
  if (!rows.length) return project ? `项目「${project}」现在没有在线的主控对话。` : '现在没有在线的主控对话。';
  const tasksCache = new Map();
  const tasksOf = (proj) => {
    if (!proj) return [];
    if (!tasksCache.has(proj)) tasksCache.set(proj, C.loadTasks(proj).tasks || []);
    return tasksCache.get(proj);
  };
  const lines = [];
  for (const r of rows) {
    const sid = C.cleanSession(r.session) || String(r.session || '');
    const title = r.transcript && (!r.engine || r.engine === 'claude') ? sessionTitle(r.transcript) : null;
    const label = title ? `「${C.firstLine(title, 24)}」` : `对话 ${sid.slice(0, 8)}`;
    const st = r.approval ? '等批准' : eventState(r) === 'working' ? '工作中' : '空闲';
    const proj = r.project || '未归属项目';
    const doing = tasksOf(r.project)
      .filter((t) => t.status === 'doing' && t.session === sid)
      .map((t) => `${t.id}「${t.title}」`);
    const mins = Math.max(0, Math.floor((nowMs - r.t) / 60000));
    const ago = mins < 1 ? '刚刚' : mins < 60 ? `${mins} 分钟前` : `${Math.floor(mins / 60)} 小时前`;
    lines.push(
      `${sid.slice(0, 8)}  [${proj}]  ${label}  [${st}]  最近动静 ${ago}${doing.length ? `  在做：${doing.join('、')}` : ''}`,
    );
  }
  return lines.join('\n');
}

// ---------- 总秘书操作：转告 / 回复 ----------
export function relayInbox(ids, { nowMs = Date.now() } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).map((s) => String(s || '').trim()).filter(Boolean))];
  if (!list.length) throw new Error('用法：zk inbox relay <待处理编号...>');
  const updated = [];
  const already = [];
  const errors = [];
  for (const id of list) {
    const cur = C.getInbox(id);
    if (!cur) {
      errors.push(`找不到待处理 ${id}`);
      continue;
    }
    if (cur.status !== 'open') {
      errors.push(`待处理 ${id} 已经处理过了`);
      continue;
    }
    let changed = false;
    const saved = C.updateInbox(id, (latest) => {
      if (latest.status !== 'open') return null;
      if (latest.relayedAt != null) return latest;
      changed = true;
      return { ...latest, relayed: true, relayedAt: nowMs, relayedNote: '总秘书已转告' };
    });
    if (!saved) {
      errors.push(`待处理 ${id} 已经处理过了`);
      continue;
    }
    if (changed) {
      if (saved.session) {
        queueSessionNotice(saved.session, {
          key: `relay:${saved.id}`,
          text: relayNoticeText(saved.title || saved.id),
          inbox: saved.id,
          kind: 'relay',
        });
      }
      updated.push(saved);
    } else {
      already.push(saved);
    }
  }
  return { updated, already, errors };
}

// 回复一条不带动作按钮的待处理（命令行 zk inbox answer 和页面 /api/inbox/:id/answer 共用）：记下回复、关掉，递给发问的对话。
// by：总秘书代回的是 'chief-secretary'，用户在页面上回的是 'user'。
// 返回 delivery（发问的对话现在怎样，见 DELIVERY）、deliveryText（给页面）、deliveryNote（给命令行）；
// delivered：回复已经放进递话队列、而且主控还能收到（working / idle / quiet；quiet 是对话还开着的话）
export function answerInbox(id, answer, { nowMs = Date.now(), by = 'chief-secretary' } = {}) {
  const web = by === 'user';
  const fail = (msg, status) => Object.assign(new Error(msg), { status });
  const key = String(id || '').trim();
  const reply = String(answer || '').trim();
  if (!key || !reply) throw fail(web ? '回复不能为空' : '用法：zk inbox answer <待处理编号> "回复"', 400);
  const existing = C.getInbox(key);
  if (!existing) throw fail(`找不到待处理 ${key}`, 404);
  if (existing.status !== 'open') throw fail(web ? '这一条已经处理过了' : `待处理 ${key} 已经处理过了`, 404);
  if (hasActionChoices(existing)) {
    if (web) throw fail('这一条要点上面的按钮处理，不能直接回复', 400);
    const list = existing.choices.map((c, i) => `  ${i}: ${c?.label || '选项'}`).join('\n');
    throw fail(`待处理 ${key} 带有操作按钮，不能用 zk inbox answer 直接回复，请改用 zk inbox choose ${key} <序号>：\n${list}`, 400);
  }
  // 页面上只能回主控问的事（C.canReplyInbox，和页面画不画回复框同一条）。「主控等你批准」这类回了也没用：
  // 批准框还在桌面软件里，主控一直停着。总秘书用命令行回不受这个限制
  if (web && !C.canReplyInbox(existing)) throw fail('这一条不能直接回复，处理完点「已处理」', 400);
  // 对话状态在关掉之前看：回复要等这一轮做完，还是要等下次说话
  const delivery = existing.session ? sessionDelivery(existing.session, { nowMs }) : 'none';
  const asker = existing.session ? C.readSessionState(existing.session)?.engine : null;
  const [deliveryText, deliveryNote] = [DELIVERY[delivery].text, DELIVERY[delivery].note].map((s) => forMainApp(s, asker));
  let closed = null;
  const saved = C.updateInbox(key, (cur) => {
    if (cur.status !== 'open') return null;
    closed = {
      ...cur,
      status: 'resolved',
      resolved: new Date(nowMs).toISOString(),
      resolvedAt: nowMs,
      answer: reply,
      answeredAt: nowMs,
      resolvedBy: by,
      delivery,
    };
    return closed;
  });
  if (!saved || !closed) throw fail(web ? '这一条已经处理过了' : `待处理 ${key} 已经处理过了`, 404);
  C.appendEvent({
    event: 'answered',
    project: closed.project ?? undefined,
    inbox: closed.id,
    title: closed.title,
    answer: C.firstLine(reply, 120),
    by,
    delivery,
    deliveryText,
  });
  let queued = false;
  if (closed.session) {
    const title = closed.title || closed.id;
    queued = queueSessionNotice(closed.session, {
      key: `answer:${closed.id}`,
      text: web ? webAnswerNoticeText(title, reply) : answerNoticeText(title, reply),
      inbox: closed.id,
      kind: 'answer',
    });
  }
  const delivered = queued && REACHABLE.has(delivery);
  return { item: closed, delivered, delivery, deliveryText, deliveryNote };
}

export const STALE_CHOICE = '这一条刚更新过，再看一眼再点';

// 点的那个按钮是不是用户看到的那个：expect 里给了的字段（action、engine、remember、label…）逐个比，remember 按有没有比。
// 待处理会在后台重画（额度快用完那一问去掉了有人顶班的职位），同一个序号可能已经换成别的按钮
function sameChoice(choice, expect) {
  if (!choice) return false;
  return Object.entries(expect).every(([k, want]) => {
    if (want === undefined) return true;
    if (k === 'remember') return !!choice.remember === !!want;
    return JSON.stringify(choice[k] ?? null) === JSON.stringify(want ?? null);
  });
}

// 待处理里点选按钮（页面 /api/inbox/:id/choose 和命令行 zk inbox choose 共用）：按 action 执行对应动作后再标成已处理。
// opts.expect：点的时候看到的那个按钮（{ action, engine, remember, label } 里的几项）。对不上（这一条刚重画过）就 409，什么都不做，这一条照样开着；不给就不比
export function chooseInbox(id, index, opts = {}) {
  const key = String(id || '').trim();
  if (!key) throw Object.assign(new Error('用法：zk inbox choose <待处理编号> <序号>'), { status: 400 });
  const item = C.getInbox(key);
  if (!item) throw Object.assign(new Error(`找不到待处理 ${key}`), { status: 404 });
  if (item.status !== 'open') throw Object.assign(new Error('这一条已经处理过了'), { status: 404 });
  const choices = Array.isArray(item.choices) ? item.choices : [];
  if (!choices.length) throw Object.assign(new Error('这一条没有可点的按钮选项'), { status: 400 });
  const idx =
    typeof index === 'number'
      ? index
      : typeof index === 'string' && /^\d+$/.test(index.trim())
        ? Number(index.trim())
        : NaN;
  if (!Number.isInteger(idx) || idx < 0) throw Object.assign(new Error('没有这个选项'), { status: 400 });
  const choice = choices[idx] || null;
  const expect = opts.expect && typeof opts.expect === 'object' && !Array.isArray(opts.expect) ? opts.expect : null;
  // 带了 expect：按钮变少了（序号超出）也算这一条刚更新过
  if (expect && !sameChoice(choice, expect)) throw Object.assign(new Error(STALE_CHOICE), { status: 409 });
  if (!choice) throw Object.assign(new Error('没有这个选项'), { status: 400 });

  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  let coverResult = null;
  let pauseResult = null;
  let dispatched = [];
  let decisionResult = null;
  if (choice.action === 'cover') {
    // 同一家合成的一问：这个按钮没带上的职位（选了别家的、没人能接的）也写进结果里
    coverResult = chooseCover(choice, { now: nowMs, item });
  } else if (choice.action === 'pause-resume') {
    const usage = opts.usage ?? engineUsage();
    const cfg = opts.cfg ?? C.loadConfig();
    pauseResult = resumePause(choice.engine, { resetAt: choice.resetAt, usage, cfg, now: nowMs });
    const dispatch = opts.dispatchQueued ?? dispatchQueuedJobs;
    if (typeof dispatch === 'function') dispatched = dispatch({ now: nowMs, usage, cfg }) || [];
  } else if (choice.action === 'decision-revert') {
    decisionResult = revertDecision(choice.decisionId, { nowMs, ...(opts.revertOpts || {}) });
  } else if (choice.action && choice.action !== 'none') {
    throw Object.assign(new Error(`不支持的操作：${choice.action}`), { status: 400 });
  }

  C.resolveInbox(item.id, {
    chosenIndex: idx,
    chosenLabel: choice.label,
    ...(opts.by ? { resolvedBy: opts.by } : {}),
  });

  return {
    item: C.getInbox(item.id) || { ...item, status: 'resolved' },
    choice,
    index: idx,
    ...(coverResult ? { cover: coverResult } : {}),
    ...(pauseResult ? { pause: pauseResult, dispatched } : {}),
    ...(decisionResult ? { decision: decisionResult.decision, message: decisionResult.message } : {}),
  };
}

// ---------- 动手的事自动确认（restart / rebuild） ----------
export function repoVersion(zkHome = C.ZK_HOME) {
  try {
    const text = fs.readFileSync(path.join(zkHome, 'app', 'server.mjs'), 'utf8');
    return text.match(/^export const ZK_VERSION = ['"]([^'"]*)['"]/m)?.[1] || null;
  } catch {
    return null;
  }
}

export function fetchHealthz(url, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    let req;
    try {
      req = http.get(url, { timeout: timeoutMs, agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) return done(null);
          try {
            const parsed = JSON.parse(body);
            done(parsed && typeof parsed === 'object' ? parsed : null);
          } catch {
            done(null);
          }
        });
        res.on('error', () => done(null));
      });
    } catch {
      return done(null);
    }
    req.on('error', () => done(null));
    req.on('timeout', () => {
      req.destroy();
      done(null);
    });
  });
}

async function safeHealthz(url, fetchHealth) {
  try {
    return await (fetchHealth ? fetchHealth(url) : fetchHealthz(url));
  } catch {
    return null;
  }
}

export async function checkRestart(item, { zkHome = C.ZK_HOME, port, healthUrl, fetchHealth, version, health } = {}) {
  const askedAt = C.inboxCreatedAt(item);
  if (!Number.isFinite(askedAt)) return false;
  const want = version !== undefined ? version : repoVersion(zkHome);
  if (!want) return false;
  let info = health;
  if (info === undefined) {
    const p = port ?? Number(process.env.ZK_PORT || C.loadConfig().port || 7788);
    const url = healthUrl || `http://127.0.0.1:${p}/healthz`;
    info = await safeHealthz(url, fetchHealth);
  }
  if (!info || info.ok !== true) return false;
  if (String(info.version ?? '') !== String(want)) return false;
  const startedAt = typeof info.startedAt === 'number' ? info.startedAt : Date.parse(info.startedAt || '');
  return Number.isFinite(startedAt) && startedAt > askedAt;
}

function appBundleMtime(appDir) {
  let latest = null;
  const note = (file) => {
    try {
      const st = fs.statSync(file);
      if (st.isFile() && Number.isFinite(st.mtimeMs) && (latest === null || st.mtimeMs > latest)) {
        latest = st.mtimeMs;
      }
    } catch {}
  };
  note(path.join(appDir, 'Contents', 'Info.plist'));
  const macosDir = path.join(appDir, 'Contents', 'MacOS');
  try {
    for (const ent of fs.readdirSync(macosDir, { withFileTypes: true })) {
      if (ent.isFile() || ent.isSymbolicLink()) note(path.join(macosDir, ent.name));
    }
  } catch {}
  return latest;
}

export function latestDistAppMtime(zkHome = C.ZK_HOME) {
  const dist = path.join(zkHome, 'mac', 'dist');
  let latest = null;
  const scan = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (ent.name.endsWith('.app')) {
        const mtime = appBundleMtime(full);
        if (Number.isFinite(mtime) && (latest === null || mtime > latest)) latest = mtime;
      } else if (depth < 1) {
        scan(full, depth + 1);
      }
    }
  };
  scan(dist, 0);
  return latest;
}

export function repoAppVersion(zkHome = C.ZK_HOME) {
  const pkg = C.readJSON(path.join(zkHome, 'mac', 'package.json'), null);
  return typeof pkg?.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null;
}

export function compareSemver(a, b) {
  const norm = (v) => String(v || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  const sa = norm(a);
  const sb = norm(b);
  if (!/^\d+(?:\.\d+)*$/.test(sa) || !/^\d+(?:\.\d+)*$/.test(sb)) return null;
  const pa = sa.split('.').map(Number);
  const pb = sb.split('.').map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export function parseWinUninstallReg(stdout) {
  const blocks = String(stdout || '').split(/\r?\n\r?\n+/);
  for (const block of blocks) {
    const props = {};
    for (const line of block.split(/\r?\n/)) {
      const m = line.match(/^\s{4,}(DisplayName|DisplayVersion|InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
      if (m) props[m[1].toLowerCase()] = m[2].trim();
    }
    const name = props.displayname || '';
    if (!/^中控(?:\s|$)/.test(name)) continue;
    let installLocation = stripPathQuotes(props.installlocation || '', 'win');
    if (!installLocation && props.displayicon) {
      const iconPath = stripPathQuotes(props.displayicon.replace(/,\d+$/, ''), 'win');
      if (iconPath) installLocation = path.win32.dirname(iconPath);
    }
    if (!installLocation && props.uninstallstring) {
      const exeMatch = props.uninstallstring.trim().match(/^"([^"]+)"|^(\S+)/);
      const uninstPath = exeMatch ? (exeMatch[1] || exeMatch[2]) : '';
      if (uninstPath) installLocation = path.win32.dirname(uninstPath);
    }
    if (!installLocation && !props.displayversion) continue;
    return {
      displayName: name,
      version: props.displayversion || null,
      installLocation: installLocation || null,
    };
  }
  return null;
}

function readWinUninstallEntry({ run = spawnSync, env = process.env } = {}) {
  const sysRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  const regExe = path.win32.join(sysRoot, 'System32', 'reg.exe');
  for (const key of [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]) {
    try {
      const r = run(regExe, ['query', key, '/s'], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
      if (r.status !== 0 || !r.stdout) continue;
      const hit = parseWinUninstallReg(r.stdout);
      if (hit) return hit;
    } catch {}
  }
  return null;
}

export function winInstallCandidates({ env = process.env, regEntry = null } = {}) {
  const localAppData = env.LOCALAPPDATA || env.LocalAppData || '';
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || '';
  const raw = [
    regEntry?.installLocation,
    localAppData && path.win32.join(localAppData, 'Programs', '中控'),
    localAppData && path.win32.join(localAppData, 'Programs', 'zhongkong'),
    programFiles && path.win32.join(programFiles, '中控'),
  ].filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const dir of raw) {
    const key = pathKey(dir, 'win');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function readDirPkgVersion(dir) {
  for (const parts of [['resources', 'app', 'package.json'], ['package.json']]) {
    const pkg = C.readJSON(path.join(dir, ...parts), null);
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  }
  return null;
}

export function latestWinInstallInfo({ installDirs, env = process.env, readReg = readWinUninstallEntry } = {}) {
  const regEntry = Array.isArray(installDirs) ? null : (typeof readReg === 'function' ? readReg({ env }) : null);
  const dirs = Array.isArray(installDirs) ? installDirs : winInstallCandidates({ env, regEntry });
  for (const dir of dirs) {
    let latest = null;
    for (const parts of [['中控.exe'], ['resources', 'app.asar'], ['resources', 'app', 'package.json']]) {
      try {
        const st = fs.statSync(path.join(dir, ...parts));
        if (st.isFile() && Number.isFinite(st.mtimeMs) && (latest === null || st.mtimeMs > latest)) {
          latest = st.mtimeMs;
        }
      } catch {}
    }
    if (latest === null) continue;
    const fromReg = regEntry?.installLocation && pathKey(regEntry.installLocation, 'win') === pathKey(dir, 'win') ? regEntry.version : null;
    return {
      dir,
      mtime: latest,
      version: readDirPkgVersion(dir) || fromReg || null,
    };
  }
  return null;
}

export function checkRebuild(
  item,
  { zkHome = C.ZK_HOME, appMtime, nowMs = Date.now(), settleMs = REBUILD_SETTLE_MS, platform = platformName(), installDirs, installedVersion, wantVersion, env = process.env, readReg } = {},
) {
  const askedAt = C.inboxCreatedAt(item);
  if (!Number.isFinite(askedAt)) return false;
  if (platform === 'win' || platform === 'win32') {
    const needInfo = appMtime === undefined || installedVersion === undefined;
    const info = needInfo ? latestWinInstallInfo({ installDirs, env, readReg }) : null;
    const mtime = appMtime !== undefined ? appMtime : info?.mtime;
    const curVer = installedVersion !== undefined ? installedVersion : info?.version ?? null;
    const targetVer = wantVersion !== undefined ? wantVersion : repoAppVersion(zkHome);
    if (curVer && targetVer) {
      const cmp = compareSemver(curVer, targetVer);
      if (cmp !== null && cmp < 0) return false;
    }
    return Number.isFinite(mtime) && mtime > askedAt && nowMs - mtime >= settleMs;
  }
  const mtime = appMtime !== undefined ? appMtime : latestDistAppMtime(zkHome);
  return Number.isFinite(mtime) && mtime > askedAt && nowMs - mtime >= settleMs;
}

export async function checkAutoConfirm(opts = {}) {
  const { nowMs = Date.now(), zkHome = C.ZK_HOME, port, healthUrl, fetchHealth, version, health, appMtime, platform = platformName(), installDirs, installedVersion, wantVersion, env, readReg } = opts;
  const open = C.listInbox().filter((i) => i && i.status === 'open' && isValidCheck(i.check));
  if (!open.length) return [];

  let cachedHealth = health;
  let healthFetched = health !== undefined;
  let cachedVersion = version;
  let versionLoaded = version !== undefined;
  let cachedAppMtime = appMtime;
  let cachedInstallInfo = null;
  let mtimeLoaded = appMtime !== undefined;
  const isWin = platform === 'win' || platform === 'win32';

  const confirmed = [];
  for (const item of open) {
    let ok = false;
    if (item.check === 'restart') {
      if (!versionLoaded) {
        cachedVersion = repoVersion(zkHome);
        versionLoaded = true;
      }
      if (!healthFetched) {
        const p = port ?? Number(process.env.ZK_PORT || C.loadConfig().port || 7788);
        const url = healthUrl || `http://127.0.0.1:${p}/healthz`;
        cachedHealth = await safeHealthz(url, fetchHealth);
        healthFetched = true;
      }
      ok = await checkRestart(item, { zkHome, version: cachedVersion, health: cachedHealth });
    } else if (item.check === 'rebuild') {
      if (!mtimeLoaded) {
        if (isWin) {
          cachedInstallInfo = latestWinInstallInfo({ installDirs, env, readReg });
          cachedAppMtime = cachedInstallInfo?.mtime;
        } else {
          cachedAppMtime = latestDistAppMtime(zkHome);
        }
        mtimeLoaded = true;
      }
      ok = checkRebuild(item, {
        zkHome,
        appMtime: cachedAppMtime,
        nowMs,
        platform,
        installDirs,
        installedVersion: installedVersion !== undefined ? installedVersion : cachedInstallInfo?.version,
        wantVersion,
        env,
        readReg,
      });
    }
    if (!ok) continue;

    let closed = null;
    C.updateInbox(item.id, (cur) => {
      if (cur.status !== 'open') return null;
      closed = {
        ...cur,
        status: 'resolved',
        resolved: new Date(nowMs).toISOString(),
        resolvedAt: nowMs,
        autoConfirmed: true,
        resolvedNote: AUTO_CONFIRM_NOTE,
      };
      return closed;
    });
    if (!closed) continue;

    C.appendEvent({
      event: 'answered',
      project: closed.project ?? undefined,
      inbox: closed.id,
      title: closed.title,
      auto: true,
      check: closed.check,
      note: AUTO_CONFIRM_NOTE,
    });
    if (closed.session) {
      queueSessionNotice(closed.session, {
        key: `check:${closed.id}`,
        text: autoConfirmNoticeText(closed.check, platform),
        inbox: closed.id,
        kind: 'check',
      });
    }
    confirmed.push(closed);
  }
  return confirmed;
}
