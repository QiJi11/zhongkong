// 总秘书与动手事项自动确认：待处理列表/转告/回复、按对话投递一次的钩子递话、restart / rebuild 自动确认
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
import { dispatchQueuedJobs } from './zk.mjs';

export const INBOX_NOTICES_DIR = path.join(C.STATE, 'inbox-notices');
export const AUTO_CONFIRM_NOTE = '你做完了，自动确认';
export const REBUILD_SETTLE_MS = 60 * 1000;

export const CHECK_KINDS = {
  restart: { label: '重开中控', doneAction: '重开了中控' },
  rebuild: { label: '重新打包 Mac 软件', doneAction: '重新打包了 Mac 软件' },
};
export const VALID_CHECKS = Object.keys(CHECK_KINDS);
export const isValidCheck = (kind) => typeof kind === 'string' && Object.hasOwn(CHECK_KINDS, kind);

export const relayNoticeText = (title) => `总秘书已经把「${title}」告诉你的用户了，等回复，别重复问`;
export const answerNoticeText = (title, answer) => `用户回复了「${title}」：${answer}`;
export const autoConfirmNoticeText = (check) => `用户已经${CHECK_KINDS[check]?.doneAction || '完成这项操作'}，接着做`;

// ---------- 按对话递话（每条严格只递一次） ----------
function noticeFile(session) {
  const id = C.cleanSession(session);
  return id ? path.join(INBOX_NOTICES_DIR, `${id}.json`) : null;
}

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
export function secretaryContext(session) {
  const file = noticeFile(session);
  if (!file || !fs.existsSync(file)) return [];
  return C.withLock(
    file,
    () => {
      if (!fs.existsSync(file)) return [];
      const data = C.readJSON(file, null);
      fs.rmSync(file, { force: true });
      const items = Array.isArray(data?.items) ? data.items : [];
      return items.map((x) => x?.text).filter((s) => typeof s === 'string' && s);
    },
    { busy: '对话消息队列正忙，稍后再试' },
  );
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
  const title = rec?.transcript ? sessionTitle(rec.transcript) : null;
  const short = sid.slice(0, 8);
  return title ? `「${C.firstLine(title, 24)}」（${short}）` : `对话 ${short}`;
}

export function hasActionChoices(item) {
  return Array.isArray(item?.choices) && item.choices.some((c) => c && c.action && c.action !== 'none');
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
    const title = r.transcript ? sessionTitle(r.transcript) : null;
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

export function answerInbox(id, answer, { nowMs = Date.now() } = {}) {
  const key = String(id || '').trim();
  const reply = String(answer || '').trim();
  if (!key || !reply) throw new Error('用法：zk inbox answer <待处理编号> "回复"');
  const existing = C.getInbox(key);
  if (!existing) throw new Error(`找不到待处理 ${key}`);
  if (existing.status !== 'open') throw new Error(`待处理 ${key} 已经处理过了`);
  if (hasActionChoices(existing)) {
    const list = existing.choices.map((c, i) => `  ${i}: ${c?.label || '选项'}`).join('\n');
    throw new Error(`待处理 ${key} 带有操作按钮，不能用 zk inbox answer 直接回复，请改用 zk inbox choose ${key} <序号>：\n${list}`);
  }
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
      resolvedBy: 'chief-secretary',
    };
    return closed;
  });
  if (!saved || !closed) throw new Error(`待处理 ${key} 已经处理过了`);
  C.appendEvent({
    event: 'answered',
    project: closed.project ?? undefined,
    inbox: closed.id,
    title: closed.title,
    answer: C.firstLine(reply, 120),
    by: 'chief-secretary',
  });
  let delivered = false;
  if (closed.session) {
    delivered = queueSessionNotice(closed.session, {
      key: `answer:${closed.id}`,
      text: answerNoticeText(closed.title || closed.id, reply),
      inbox: closed.id,
      kind: 'answer',
    });
  }
  return { item: closed, delivered };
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

export function checkRebuild(item, { zkHome = C.ZK_HOME, appMtime, nowMs = Date.now(), settleMs = REBUILD_SETTLE_MS } = {}) {
  const askedAt = C.inboxCreatedAt(item);
  if (!Number.isFinite(askedAt)) return false;
  const mtime = appMtime !== undefined ? appMtime : latestDistAppMtime(zkHome);
  return Number.isFinite(mtime) && mtime > askedAt && nowMs - mtime >= settleMs;
}

export async function checkAutoConfirm(opts = {}) {
  const { nowMs = Date.now(), zkHome = C.ZK_HOME, port, healthUrl, fetchHealth, version, health, appMtime } = opts;
  const open = C.listInbox().filter((i) => i && i.status === 'open' && isValidCheck(i.check));
  if (!open.length) return [];

  let cachedHealth = health;
  let healthFetched = health !== undefined;
  let cachedVersion = version;
  let versionLoaded = version !== undefined;
  let cachedAppMtime = appMtime;
  let mtimeLoaded = appMtime !== undefined;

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
        cachedAppMtime = latestDistAppMtime(zkHome);
        mtimeLoaded = true;
      }
      ok = checkRebuild(item, { zkHome, appMtime: cachedAppMtime, nowMs });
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
        text: autoConfirmNoticeText(closed.check),
        inbox: closed.id,
        kind: 'check',
      });
    }
    confirmed.push(closed);
  }
  return confirmed;
}
