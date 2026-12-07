// 额度暂停：三家工具（Claude、Codex、Gemini）任何一家 5 小时或 7 天额度达到阈值（默认 90%）就暂停给它派新活。
// 5 小时额度过了重置时间自动恢复；7 天额度发 Mac 通知并进待处理，等用户点「继续」或运行 zk pause resume 才恢复（同一周期不再暂停）。
// 用户手动停用的工具（lib/team-switch.mjs）也算暂停（window 'off'），派活改派、接力找人、顶班候选都跳过它，直到用户启用。
import path from 'node:path';
import * as C from './core.mjs';
import * as U from './usage.mjs';

export const ENGINES = ['claude', 'codex', 'gemini'];
export const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

const CYCLE_TOLERANCE_MS = 12 * 3600000;
const WEEK_MS = 7 * 86400000;
const INBOX_RE = /^pause-7d:(claude|codex|gemini):(\d+)$/;

export const pauseFile = () => path.join(C.STATE, 'pause.json');

const notPaused = () => ({ paused: false, window: null, pct: null, resetAt: null, needsUser: false });

export function pauseThreshold(cfg = C.loadConfig()) {
  const n = Number(cfg?.pause?.threshold ?? 90);
  return Number.isFinite(n) ? n : 90;
}

function readPauseData() {
  const d = C.readJSON(pauseFile(), null);
  return d && typeof d === 'object' ? { resumed: d.resumed && typeof d.resumed === 'object' ? d.resumed : {} } : { resumed: {} };
}

function windowHit(w, threshold, now) {
  if (!w || w.used == null) return null;
  const used = Number(w.used);
  if (!Number.isFinite(used) || used < threshold) return null;
  const resetAt = Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null;
  if (resetAt && resetAt <= now) return null;
  return { pct: Math.round(used), resetAt };
}

export function isResumed7d(engine, resetAt, now = Date.now(), data = readPauseData()) {
  const rec = data?.resumed?.[engine];
  if (!rec || typeof rec !== 'object') return false;
  if (Number.isFinite(rec.resetAt) && rec.resetAt > 0) {
    if (Number.isFinite(resetAt) && resetAt > 0) return Math.abs(resetAt - rec.resetAt) < CYCLE_TOLERANCE_MS;
    return now < rec.resetAt;
  }
  return Number.isFinite(rec.until) && now < rec.until;
}

// 查询某一家是否暂停派活：{ paused, window: 'off'|'5h'|'7d'|null, pct, resetAt, needsUser }
// 用户手动停用的（state/engines-off.json）最先算：window 'off'，不看额度、不用用户点继续，一直到用户启用（zk engine on）。
// 读不到额度时不暂停；先检查需要用户确认的 7 天额度，再检查自动恢复的 5 小时额度
export function pauseState(engine, { usage = U.engineUsage(), cfg = C.loadConfig(), now = Date.now(), data, off } = {}) {
  if (!ENGINES.includes(engine)) return notPaused();
  if ((off ?? C.enginesOff())[engine]) return { paused: true, window: 'off', pct: null, resetAt: null, needsUser: false };
  const threshold = pauseThreshold(cfg);
  if (!(threshold > 0 && threshold <= 100)) return notPaused();
  const u = usage?.[engine];
  if (!u || typeof u !== 'object') return notPaused();
  const state = data || readPauseData();
  const hit7d = windowHit(u.long, threshold, now);
  if (hit7d && !isResumed7d(engine, hit7d.resetAt, now, state)) {
    return { paused: true, window: '7d', pct: hit7d.pct, resetAt: hit7d.resetAt, needsUser: true };
  }
  const hit5h = windowHit(u.short, threshold, now);
  if (hit5h) {
    return { paused: true, window: '5h', pct: hit5h.pct, resetAt: hit5h.resetAt, needsUser: false };
  }
  return notPaused();
}

export function allPauseStates({ usage = U.engineUsage(), cfg = C.loadConfig(), now = Date.now() } = {}) {
  const data = readPauseData();
  const off = C.enginesOff();
  return Object.fromEntries(ENGINES.map((e) => [e, pauseState(e, { usage, cfg, now, data, off })]));
}

export function pausedMap({ usage = U.engineUsage(), cfg = C.loadConfig(), now = Date.now() } = {}) {
  const out = {};
  const all = allPauseStates({ usage, cfg, now });
  for (const e of ENGINES) if (all[e].paused) out[e] = all[e];
  return out;
}

const pad = (n) => String(n).padStart(2, '0');
export function clockText(t) {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function resetLabel(t, now) {
  const d = new Date(t);
  if (t - now < 86400000) return d.toDateString() === new Date(now).toDateString() ? `约 ${clockText(t)}` : `明天 ${clockText(t)}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${clockText(t)}`;
}

// 7 天额度达到阈值：进待处理（带 key 去重，choices 给「继续」）并发一条 Mac 通知。停用的工具不进待处理、不发通知
export function ensurePauseInbox(engine, st = pauseState(engine), { now = Date.now(), notify = C.macNotify } = {}) {
  if (!ENGINES.includes(engine) || !st?.paused || st.window !== '7d' || C.engineIsOff(engine)) return null;
  const resetAt = Number.isFinite(st.resetAt) && st.resetAt > 0 ? st.resetAt : 0;
  for (const it of C.listInbox(true)) {
    const m = INBOX_RE.exec(it.key || '');
    if (!m || m[1] !== engine) continue;
    const at = Number(m[2]);
    const sameCycle =
      (at > 0 && resetAt > 0 && Math.abs(at - resetAt) < CYCLE_TOLERANCE_MS) ||
      (at === 0 && resetAt === 0 && Math.abs(now - Date.parse(it.created || 0)) < WEEK_MS);
    if (sameCycle) return null;
  }
  const name = ENGINE_LABEL[engine] || engine;
  const resetPart = resetAt ? `（${resetLabel(resetAt, now)}恢复）` : '';
  const item = C.addInbox({
    key: `pause-7d:${engine}:${resetAt}`,
    once: true,
    source: 'zk',
    session: null,
    title: `${name} 7 天额度已用 ${st.pct}%，已暂停派活`,
    detail: `${name} 的 7 天额度已达 ${st.pct}%${resetPart}，已暂停给它派新活。确认还要继续用它，请点「继续」，本周期内不再因此暂停。`,
    choices: [{ label: '继续', action: 'pause-resume', engine, ...(resetAt ? { resetAt } : {}) }],
  });
  if (item) {
    notify(...C.noticeArgs('pause-7d', { 内容: `${name} 7 天额度已用 ${st.pct}%` }, { link: C.pageLink({ inbox: item.id }) }));
  }
  return item;
}

// 解除某家工具的 7 天额度暂停：记在 state/pause.json 里，本 7 天周期不再因此暂停，同时关掉对应的待处理。
// 用户手动停用的工具不在这里解除（报错 400，提示先启用）：停用只有 zk engine on 或页面上启用才解除
export function resumePause(engine, { usage = U.engineUsage(), cfg = C.loadConfig(), now = Date.now(), resetAt: hintResetAt = null } = {}) {
  const key = String(engine || '').trim().toLowerCase();
  if (!ENGINES.includes(key)) throw new Error('请指定 claude、codex 或 gemini');
  if (C.engineIsOff(key)) throw Object.assign(new Error(`${ENGINE_LABEL[key]} 是停用的，要用先启用`), { status: 400, engineOff: true });
  const st = pauseState(key, { usage, cfg, now });
  const canResume = (st.paused && st.window === '7d') || (Number.isFinite(hintResetAt) && hintResetAt > now && !st.paused);
  if (!canResume) {
    if (!st.paused || st.window !== '7d') {
      C.resolveInbox((i) => i.status === 'open' && String(i.key || '').startsWith(`pause-7d:${key}:`));
    }
    return { resumed: false, reason: st.paused ? '5h' : 'not-paused', engine: key, state: st };
  }
  const resetAt = st.window === '7d' ? st.resetAt : hintResetAt;
  const until = Number.isFinite(resetAt) && resetAt > now ? resetAt : now + WEEK_MS;
  C.withLock(pauseFile(), () => {
    const data = readPauseData();
    // 顺手清掉已过期的旧周期记录
    for (const [e, rec] of Object.entries(data.resumed)) {
      const end = Number.isFinite(rec?.resetAt) && rec.resetAt > 0 ? rec.resetAt : rec?.until;
      if (Number.isFinite(end) && end <= now) delete data.resumed[e];
    }
    data.resumed[key] = { resetAt: Number.isFinite(resetAt) && resetAt > 0 ? resetAt : null, until, at: now };
    C.writeJSON(pauseFile(), data);
  });
  C.resolveInbox((i) => i.status === 'open' && String(i.key || '').startsWith(`pause-7d:${key}:`));
  return { resumed: true, engine: key, resetAt: Number.isFinite(resetAt) ? resetAt : null, state: pauseState(key, { usage, cfg, now }) };
}

// 后台定时检查：7 天额度到阈值进待处理并发通知；已恢复或已过周期的待处理自动收起。
// 停用的工具状态是 window 'off'：它的 7 天待处理照样收起，也不会新建、不发通知
export function watchPause({ now = Date.now(), usage = U.engineUsage(), cfg = C.loadConfig(), notify = C.macNotify } = {}) {
  const states = allPauseStates({ usage, cfg, now });
  for (const it of C.listInbox()) {
    const m = INBOX_RE.exec(it.key || '');
    if (!m) continue;
    const [, engine, rawAt] = m;
    const at = Number(rawAt);
    const st = states[engine];
    if (!st?.paused || st.window !== '7d' || (at > 0 && at <= now)) C.resolveInbox(it.id);
  }
  const out = [];
  for (const e of ENGINES) {
    const st = states[e];
    if (st.paused && st.window === '7d') {
      const item = ensurePauseInbox(e, st, { now, notify });
      if (item) out.push({ engine: e, state: st, item });
    }
  }
  return out;
}
