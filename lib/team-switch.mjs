// 职位一键换人：每个职位换「谁来做」（工具、模型、思考强度、干活方式）、整家工具停用 / 启用、团队方案存档和套用。
// - 停用的工具：state/engines-off.json（core.mjs 的 enginesOff 读；lib/pause.mjs 把它算成 window 'off'，派活一律跳过它）
//   { codex: { at, auto?: 'missing' | 'signed-out', plan: 停用前自动存的方案 id, changed: [{ id, name, from, to, onLow? }] } }（连着停用两家时换人连成一条，见 chainChanges）
// - 团队方案：state/team-plans.json，数组，新的在前：{ id, name, at, auto: null | 'engine-off' | 'before-apply', assign: { 职位 id: { engine, mode, model, effort? } } }
// 职位表一律走 C.updateRoles（在锁里读最新的表再改，别的窗口刚改的字段不会被盖掉），只动 engine、mode、model、effort 这四项。
// 几把锁的先后固定是：停用记录 → 职位表 → 团队方案，不会互相等死
import path from 'node:path';
import * as C from './core.mjs';
import * as R from './relay.mjs';
import * as D from './decisions.mjs';
import { modelLabels } from './models.mjs';

export const ENGINE_IDS = ['claude', 'codex', 'gemini'];
export const PLANS_FILE = path.join(C.STATE, 'team-plans.json');
export const MAX_PLANS = 30; // 手存的
export const MAX_AUTO_PLANS = 5; // 停用、套用、启用前自动存的
const OFF_LOCK = { busy: '工具停用记录正忙，稍后再试' };
const PLANS_LOCK = { busy: '团队方案正忙，稍后再试' };

const label = (e) => C.ENGINES[e]?.label || e;

// 停用记录（没有就是 {}）：页面 GET /api/state 的 enginesOff 就是它
export const enginesOff = () => C.enginesOff();

// 给用户看的错：接口按 400 回；need-mode 另带 code 和能选的干活方式
function fail(message, extra = {}) {
  return Object.assign(new Error(message), { status: 400, ...extra });
}

function engineKey(engine) {
  const key = String(engine || '').trim().toLowerCase();
  if (!ENGINE_IDS.includes(key)) throw fail('请指定 claude、codex 或 gemini');
  return key;
}

// ---------- 「谁来做」：{ engine, mode, model, effort? } ----------
export function assignOf(r) {
  return { engine: r.engine, mode: r.mode, model: r.model || '', ...(r.effort ? { effort: String(r.effort) } : {}) };
}

export const sameAssign = (a, b) =>
  !!a && !!b && a.engine === b.engine && a.mode === b.mode && (a.model || '') === (b.model || '') && (a.effort || '') === (b.effort || '');

// 只换这四项，名字、头像、技能、分组、onLow 这些原样留着（onLow 和新工具相同时 normalizeRoles 会去掉）
function withAssign(r, a) {
  const { engine, mode, model, effort, ...rest } = r;
  return { ...rest, engine: a.engine, mode: a.mode, model: a.model, ...(a.effort ? { effort: a.effort } : {}) };
}

// 「Codex · GPT-6.3 Astra / xhigh」：模型名查不到就显示原来的号
export function assignText(a, labels = modelLabels()) {
  if (!a) return '';
  return `${label(a.engine)} · ${labels[a.model] || a.model || '默认模型'}${a.effort ? ' / ' + a.effort : ''}`;
}

// ---------- 换人规则 ----------
// 按干活方式挑下一家：写代码、审查、顾问、调研先找 Claude；方案、文案、咨询先找 Gemini；Codex 都排最后
const ORDER_STRONG = ['claude', 'gemini', 'codex'];
const ORDER_LIGHT = ['gemini', 'claude', 'codex'];
const LIGHT_MODES = new Set(['plan', 'copy', 'ask']);
// Claude 用 xhigh 思考的干活方式，其余用 high
const XHIGH_MODES = new Set(['write', 'review', 'consult']);

// 某一家坐某种干活方式时默认用的模型和思考强度
export function defaultAssign(engine, mode, cfg = C.loadConfig()) {
  if (engine === 'claude') {
    return { engine, mode, model: 'claude-opus-5-5', ...(mode === 'self' ? {} : { effort: XHIGH_MODES.has(mode) ? 'xhigh' : 'high' }) };
  }
  if (engine === 'gemini') {
    return { engine, mode, model: mode === 'copy' ? 'gemini-4-neon-high' : mode === 'self' ? (cfg.gemini?.model || 'gemini-4-neon-high') : 'gemini-4-neon-xhigh' };
  }
  const m = (mode === 'write' || mode === 'self' ? cfg.codex?.write : cfg.codex?.review) || {};
  return { engine, mode, model: m.model || '', ...(m.effort ? { effort: m.effort } : {}) };
}

// 这个职位停用（或要换掉）它现在这家时换到哪：取第一家没停用、也不是它现在这家的。主控处理的不换（返回 null），找不到也返回 null。
// 干活方式不变：三家都能坐除了主控处理以外的所有干活方式
export function replacementFor(role, offSet, cfg = C.loadConfig()) {
  if (!role || role.mode === 'self') return null;
  const off = offSet instanceof Set ? offSet : new Set(offSet || []);
  const order = LIGHT_MODES.has(role.mode) ? ORDER_LIGHT : ORDER_STRONG;
  const engine = order.find((e) => !off.has(e) && e !== role.engine);
  return engine ? defaultAssign(engine, role.mode, cfg) : null;
}

// ---------- 团队方案 ----------
function readPlansRaw() {
  const list = C.readJSON(PLANS_FILE, []);
  return Array.isArray(list)
    ? list.filter((p) => p && typeof p === 'object' && typeof p.id === 'string' && p.assign && typeof p.assign === 'object')
    : [];
}

export function listPlans() {
  return readPlansRaw().map(({ id, name, at, auto, assign }) => ({ id, name, at, auto: auto || null, assign }));
}

function updatePlans(fn) {
  return C.withLock(PLANS_FILE, () => {
    const next = fn(readPlansRaw());
    C.writeJSON(PLANS_FILE, next);
    return next;
  }, PLANS_LOCK);
}

// 新的在前：自动存的只留最近 MAX_AUTO_PLANS 份，多了删最旧的自动方案；手存的不动。
// 停用记录还引用着的（停用前存的那份，启用时要靠它）不算名额、也不删
function trimAuto(list) {
  const kept = new Set(Object.values(C.enginesOff()).map((r) => r.plan).filter(Boolean));
  let auto = 0;
  return list.filter((p) => !p.auto || kept.has(p.id) || ++auto <= MAX_AUTO_PLANS);
}

// 把职位表现在每个职位用谁存成一份方案。auto 为 null 是手存的：同名的手存方案覆盖掉（沿用它的 id）
function addPlan(name, auto, roles, now = Date.now()) {
  const assign = Object.fromEntries(roles.map((r) => [r.id, assignOf(r)]));
  let plan;
  updatePlans((list) => {
    let rest = list;
    let id = null;
    if (!auto) {
      id = list.find((p) => !p.auto && p.name === name)?.id || null;
      rest = list.filter((p) => !(!p.auto && p.name === name));
      if (rest.filter((p) => !p.auto).length >= MAX_PLANS) throw fail(`手存的团队方案最多 ${MAX_PLANS} 个，先删掉几个再存`);
    }
    plan = { id: id || C.newId('plan'), name, at: now, auto: auto || null, assign };
    return trimAuto([plan, ...rest]);
  });
  return plan;
}

// 按 id 或名字找：名字重了先认手存的
export function findPlan(ref) {
  const key = String(ref ?? '').trim();
  if (!key) return null;
  const list = readPlansRaw();
  return list.find((p) => p.id === key) || list.find((p) => !p.auto && p.name === key) || list.find((p) => p.name === key) || null;
}

export function savePlan(name, { now = Date.now() } = {}) {
  const n = String(name ?? '').trim();
  const len = [...n].length;
  if (!len || len > 20) throw fail('方案名要 1～20 个字');
  return addPlan(n, null, C.loadRoles(), now);
}

export function deletePlan(ref) {
  const plan = findPlan(ref);
  if (!plan) throw fail('没有这个团队方案');
  updatePlans((list) => list.filter((p) => p.id !== plan.id));
  return { plan: { id: plan.id, name: plan.name }, teamPlans: listPlans() };
}

// 套用方案：方案里有、职位表里还在的职位才改；主控职位不换；方案里用的工具现在停用了的跳过（主控处理的不算用了那家）。
// 真改之前先自动存一份备份，想撤回就套用那一份：套用手存的方案叫「套用「xx」之前」，套用自动存的（就是在撤回）叫「撤回之前」。
// 停没停用在停用记录的锁里判断（锁的先后和 engineOff 一样：停用记录 → 职位表 → 团队方案），不会和同时在停用的那边交错
export function applyPlan(ref, { dryRun = false, now = Date.now() } = {}) {
  const plan = findPlan(ref);
  if (!plan) throw fail('没有这个团队方案');
  let off = C.enginesOff();
  const evaluate = (list) => {
    const mainEng = C.mainEngine(list);
    const changed = [];
    const skipped = [];
    for (const r of list) {
      const a = plan.assign[r.id];
      if (!a || r.main) continue;
      if (!C.ENGINES[a.engine]?.modes.includes(a.mode)) {
        skipped.push({ id: r.id, name: r.name, why: '方案里这一项设置不对' });
        continue;
      }
      if (a.mode === 'self' && a.engine !== mainEng) {
        skipped.push({ id: r.id, name: r.name, why: '主控处理的职位跟着项目经理走，请用 zk main 切换' });
        continue;
      }
      if (off[a.engine] && a.mode !== 'self') {
        skipped.push({ id: r.id, name: r.name, why: `${label(a.engine)} 停用中` });
        continue;
      }
      const to = { engine: a.engine, mode: a.mode, model: String(a.model || ''), ...(a.effort ? { effort: String(a.effort) } : {}) };
      const from = assignOf(r);
      if (!sameAssign(from, to)) changed.push({ id: r.id, name: r.name, from, to });
    }
    return { changed, skipped };
  };
  const planRef = { id: plan.id, name: plan.name };
  if (dryRun) return { ok: true, plan: planRef, ...evaluate(C.loadRoles()) };
  let result = { changed: [], skipped: [] };
  let backup = null;
  const saved = C.withLock(C.ENGINES_OFF_FILE, () => {
    off = C.enginesOff();
    return C.updateRoles((list) => {
      result = evaluate(list);
      if (!result.changed.length) return list;
      backup = addPlan(plan.auto ? '撤回之前' : `套用「${plan.name}」之前`, 'before-apply', list, now);
      const byId = new Map(result.changed.map((c) => [c.id, c.to]));
      return list.map((r) => (byId.has(r.id) ? withAssign(r, byId.get(r.id)) : r));
    }, { withVersion: true });
  }, OFF_LOCK);
  if (result.changed.length) {
    try {
      C.appendEvent({ event: 'team-plan', action: 'apply', plan: plan.id, name: plan.name, roles: result.changed.map(({ id, name }) => ({ id, name })),
        text: `套用团队方案「${plan.name}」：${changeText(result.changed)}` });
    } catch {}
  }
  return { ok: true, plan: planRef, ...result, backup: backup ? { id: backup.id, name: backup.name } : null, roles: saved.roles, version: saved.version };
}

// ---------- 单个职位换人 ----------
// 主控职位整个拒绝（它就是主控对话本身）；目标工具停用中拒绝；干活方式没给沿用现在的，现在的对新工具无效时报 need-mode。
// 模型没给用这一家这种干活方式的默认模型；思考强度只对 Claude（主控处理除外）和 Codex 留着，Gemini 去掉
export function assignRole(id, { engine, model, effort, mode } = {}, { version, cfg = C.loadConfig() } = {}) {
  const key = engineKey(engine);
  if (mode != null && mode !== '' && !Object.hasOwn(C.MODE_LABEL, String(mode))) throw fail(`不认识的干活方式：${mode}`);
  let changed = null;
  // 停没停用在停用记录的锁里判断，锁的先后和 engineOff 一样（停用记录 → 职位表）
  const saved = C.withLock(C.ENGINES_OFF_FILE, () => {
    if (C.engineIsOff(key)) throw fail(`${label(key)} 停用中，先启用再换`);
    return C.updateRoles((list) => {
      const r = list.find((x) => x.id === id) || list.find((x) => x.name === id);
      if (!r) throw fail('没有这个职位');
      const mainEng = C.mainEngine(list);
      if (r.main) throw fail(`${r.name}是主控对话本身，换项目经理用哪家请用 zk main <claude|codex|gemini>`);
      const modes = key === mainEng ? C.ENGINES[key].modes : C.ENGINES[key].modes.filter((m) => m !== 'self');
      const nextMode = mode ? String(mode) : r.mode;
      if (!modes.includes(nextMode)) {
        throw fail(mode ? `${label(key)} 不能用「${C.MODE_LABEL[nextMode]}」，换一种干活方式` : `换成 ${label(key)} 要选一种干活方式`,
          { code: 'need-mode', modes: [...modes] });
      }
      const d = defaultAssign(key, nextMode, cfg);
      const keepEffort = key === 'codex' || (key === 'claude' && nextMode !== 'self');
      const e = keepEffort ? String(effort || '').trim() || d.effort || '' : '';
      const to = { engine: key, mode: nextMode, model: String(model || '').trim() || d.model, ...(e ? { effort: e } : {}) };
      changed = { id: r.id, name: r.name, from: assignOf(r), to };
      return list.map((x) => (x === r ? withAssign(x, to) : x));
    }, { ...(version !== undefined && version !== null ? { version } : {}), withVersion: true });
  }, OFF_LOCK);
  return { ok: true, changed, roles: saved.roles, version: saved.version };
}

// ---------- 停用 / 启用 ----------
// 停用记录里每个职位记 { id, name, from, to, onLow? }：from 是用户原来的设置，to 是换成的；onLow（额度快用完时怎么办）
// 换到别家时可能被 normalizeRoles 去掉（和新工具相同），记下来启用时补回
function offChanges(list, key, offSet, cfg) {
  const changed = [];
  const stuck = [];
  for (const r of list) {
    if (r.engine !== key || r.mode === 'self') continue;
    const to = replacementFor(r, offSet, cfg);
    if (to) changed.push({ id: r.id, name: r.name, from: assignOf(r), to, ...(r.onLow ? { onLow: r.onLow } : {}) });
    else stuck.push(r.name);
  }
  if (stuck.length) throw fail(`${stuck.join('、')}找不到别家能换（别家都停用了），先启用一家再停用 ${label(key)}`);
  return changed;
}

// 连着停用两家：先停 Codex 时后端大师 Codex→Claude，再停 Claude 时它 Claude→Gemini。把两次连起来：
// Codex 那条的 to 改成 Gemini，Claude 这次的记录里不再记它。这样不管先启用哪家，三家都开后都回到用户最早的设置。
// 改的是 all 里别家的记录；返回这次自己要记的
function chainChanges(all, changed) {
  const own = [];
  for (const c of changed) {
    const link = Object.values(all).flatMap((rec) => rec.changed || []).find((x) => x.id === c.id && sameAssign(x.to, c.from));
    if (!link) {
      own.push(c);
      continue;
    }
    link.to = c.to;
    if (!link.onLow && c.onLow) link.onLow = c.onLow;
  }
  return own;
}

// 换回去时补回原来的「额度快用完时」设置：职位现在没有才补（之后用户自己设过的不盖），和新工具相同的 normalizeRoles 会去掉
function restoreAssign(r, to, onLow) {
  const next = withAssign(r, to);
  if (!next.onLow && onLow) next.onLow = onLow;
  return next;
}

const backupRef = (p) => (p ? { id: p.id, name: p.name } : null);

function changeText(list, verb = '换成') {
  const labels = modelLabels();
  return list.map((c) => `${c.name}${verb} ${assignText(c.to, labels)}`).join('、');
}

function logDecision(what, why) {
  try {
    D.recordDecision({ what, level: 'small', why, project: null });
  } catch {}
}

// 停用某一家：用它的职位（主控处理的除外）按换人规则换到别家；停用之前自动存一份方案，启用时能换回来。
// 和这家有关的顶班记录一并删掉；停用期间它不派活、不提醒额度（见 lib/pause.mjs、lib/usage.mjs 的 lowQuota）
export function engineOff(engine, { dryRun = false, now = Date.now(), cfg = C.loadConfig(), auto } = {}) {
  const key = engineKey(engine);
  const check = () => {
    const off = C.enginesOff();
    const mainEng = C.mainEngine();
    if (auto && (key === mainEng || off[key])) return null;
    if (off[key]) throw fail(`${label(key)} 已经停用了`);
    const offSet = new Set([...Object.keys(off), key]);
    if (ENGINE_IDS.every((e) => offSet.has(e))) {
      if (auto) return null;
      throw fail('至少要留一家工具开着');
    }
    return offSet;
  };
  if (dryRun) return { ok: true, engine: key, changed: offChanges(C.loadRoles(), key, check(), cfg) };
  let changed = [];
  let planId = null;
  const saved = C.withLock(C.ENGINES_OFF_FILE, () => {
    const offSet = check();
    if (!offSet) return null;
    const out = C.updateRoles((list) => {
      changed = offChanges(list, key, offSet, cfg);
      // 自动停用不存方案：新用户没停过什么，方案列表里不该凭空多出几份；换回来靠 changed
      if (!auto) planId = addPlan(`停用 ${label(key)} 之前`, 'engine-off', list, now).id;
      const byId = new Map(changed.map((c) => [c.id, c.to]));
      return list.map((r) => (byId.has(r.id) ? withAssign(r, byId.get(r.id)) : r));
    }, { withVersion: true });
    const all = C.enginesOff();
    all[key] = { at: now, ...(auto ? { auto } : {}), plan: planId, changed: chainChanges(all, changed) };
    C.writeJSON(C.ENGINES_OFF_FILE, all);
    return out;
  }, OFF_LOCK);

  if (!saved) return;
  // 顶班：这家在给别人顶班的、职位原来是这家的（已经换了人），顶班记录都删掉（clearCover）。
  // 不用 releaseCover：那是「用户提前还回去」，watchQuota 会把职位当成这个窗口不再安排顶班；这里还要能重新安排或问用户
  const covers = [];
  const stale = new Set(changed.map((c) => c.id));
  for (const [id, rec] of Object.entries(R.covers(now))) if (rec.engine === key) stale.add(id);
  for (const id of stale) {
    try {
      const rec = R.clearCover(id);
      if (rec && !rec.off) covers.push(id);
    } catch {}
  }
  // 停用这家的提醒直接收起，其他提醒只去掉换了人的职位。
  try { R.dropLowAsks(changed.map((c) => c.id), { disabledEngine: key }); } catch {}
  const action = auto ? `${label(key)} ${auto === 'missing' ? '还没安装' : '还没登录'}，已自动停用` : `停用 ${label(key)}`;
  const text = `${action}：${changed.length ? changeText(changed) : '没有职位要换'}`;
  try {
    C.appendEvent({ event: 'engine-off', engine: key, ...(auto ? { auto } : {}), plan: planId, roles: changed.map(({ id, name }) => ({ id, name })), ...(covers.length ? { covers } : {}), text });
  } catch {}
  if (!auto) logDecision(text, `用户停用了 ${label(key)}，用它的职位按换人规则换到别家；启用时没手动改过的换回来`);
  return { ok: true, engine: key, changed, plan: planId, covers, roles: saved.roles, version: saved.version };
}

// 更新自动停用的原因（missing ↔ signed-out）：进锁后重新读，仍是自动停用且原因变了才写；不记动态、不改职位
export function updateAutoOffReason(engine, reason) {
  const key = engineKey(engine);
  const mainEng = C.mainEngine();
  if (key === mainEng || !['missing', 'signed-out'].includes(reason)) return false;
  return C.withLock(C.ENGINES_OFF_FILE, () => {
    const all = C.enginesOff();
    if (!all[key]?.auto || all[key].auto === reason) return false;
    all[key] = { ...all[key], auto: reason };
    C.writeJSON(C.ENGINES_OFF_FILE, all);
    return true;
  }, OFF_LOCK);
}

// 启用某一家：restore 时把停用时换掉的职位换回来（只换之后没手动改过的；职位删了、改过的列进 skipped），
// 原来的「额度快用完时」设置一并补回；真换了才先自动存一份方案（backup），想撤回就套用它。
// 换回的设置用的那家还停着（只剩那一家停着时）：按换人规则换到开着的家，记进那家的停用记录，以后启用它时再换回
export function engineOn(engine, { restore = true, dryRun = false, now = Date.now(), cfg = C.loadConfig(), auto = false } = {}) {
  const key = engineKey(engine);
  // all：停用记录（含 key 这家）；返回 restored、skipped 给调用方看，onLow、parked 只在这里用
  const evaluate = (list, all) => {
    const restored = [];
    const skipped = [];
    const onLow = {};
    const parked = [];
    if (!restore) return { restored, skipped, onLow, parked };
    const stillOff = new Set(Object.keys(all).filter((e) => e !== key));
    for (const c of all[key].changed || []) {
      const r = list.find((x) => x.id === c.id);
      if (!r) {
        skipped.push({ id: c.id, name: c.name, why: '职位已经删了' });
        continue;
      }
      if (!sameAssign(assignOf(r), c.to)) {
        skipped.push({ id: c.id, name: r.name, why: '之后手动改过' });
        continue;
      }
      let to = c.from;
      if (stillOff.has(to.engine)) {
        const alt = replacementFor({ engine: to.engine, mode: to.mode }, stillOff, cfg);
        if (!alt) {
          skipped.push({ id: c.id, name: r.name, why: `${label(to.engine)} 停用中` });
          continue;
        }
        parked.push({ engine: to.engine, entry: { id: c.id, name: r.name, from: c.from, to: alt, ...(c.onLow ? { onLow: c.onLow } : {}) } });
        to = alt;
      }
      if (c.onLow) onLow[c.id] = c.onLow;
      if (!sameAssign(assignOf(r), to)) restored.push({ id: c.id, name: r.name, from: c.to, to });
    }
    return { restored, skipped, onLow, parked };
  };
  const current = () => {
    const all = C.enginesOff();
    const mainEng = C.mainEngine();
    if (auto && (key === mainEng || !all[key]?.auto)) return null;
    if (!all[key]) throw fail(`${label(key)} 没有停用`);
    return all;
  };
  if (dryRun) {
    const { restored, skipped } = evaluate(C.loadRoles(), current());
    return { ok: true, engine: key, restored, skipped };
  }
  let result = { restored: [], skipped: [], onLow: {}, parked: [] };
  let backup = null;
  const saved = C.withLock(C.ENGINES_OFF_FILE, () => {
    const all = current();
    if (!all) return null;
    let out = null;
    if (restore && (all[key].changed || []).length) {
      out = C.updateRoles((list) => {
        result = evaluate(list, all);
        if (!result.restored.length) return list;
        if (!auto) backup = addPlan(`启用 ${label(key)} 之前`, 'before-apply', list, now);
        const byId = new Map(result.restored.map((c) => [c.id, c.to]));
        return list.map((r) => (byId.has(r.id) ? restoreAssign(r, byId.get(r.id), result.onLow[r.id]) : r));
      }, { withVersion: true });
    }
    for (const { engine: e, entry } of result.parked) {
      if (all[e]) all[e].changed = [...(all[e].changed || []).filter((x) => x.id !== entry.id), entry];
    }
    delete all[key];
    C.writeJSON(C.ENGINES_OFF_FILE, all);
    return out || C.rolesSnapshot();
  }, OFF_LOCK);
  if (!saved) return;
  const planId = backup?.id || null;
  const { restored, skipped } = result;
  const parts = [];
  if (restored.length) parts.push(changeText(restored, '换回'));
  if (skipped.length) parts.push(`${skipped.map((s) => s.name).join('、')}没换回（${[...new Set(skipped.map((s) => s.why))].join('、')}）`);
  if (!restore) parts.push('职位不换回');
  const action = auto ? `${label(key)} 已登录，已自动启用` : `启用 ${label(key)}`;
  const text = action + (parts.length ? '：' + parts.join('；') : '');
  try {
    C.appendEvent({ event: 'engine-on', engine: key, ...(auto ? { auto: true } : {}), restore, ...(planId ? { plan: planId } : {}),
      roles: restored.map(({ id, name }) => ({ id, name })), ...(skipped.length ? { skipped: skipped.map(({ id, name, why }) => ({ id, name, why })) } : {}), text });
  } catch {}
  if (!auto) logDecision(text, restore ? `用户启用了 ${label(key)}，停用时换掉的职位没手动改过的换回原来的` : `用户启用了 ${label(key)}，职位保持现在的分工`);
  return { ok: true, engine: key, restored, skipped, plan: planId, backup: backupRef(backup), roles: saved.roles, version: saved.version };
}

// 三家现在的情况：开着 / 停用（几号起），用它的职位（主控处理的单列）
export function engineStatus(roles = C.loadRoles()) {
  const off = C.enginesOff();
  return ENGINE_IDS.map((e) => ({
    engine: e,
    label: label(e),
    off: !!off[e],
    at: off[e]?.at ?? null,
    roles: roles.filter((r) => r.engine === e).map((r) => ({ id: r.id, name: r.name, mode: r.mode, model: r.model, ...(r.effort ? { effort: r.effort } : {}), ...(r.main ? { main: true } : {}) })),
  }));
}
