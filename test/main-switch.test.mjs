// 切换项目经理用哪家（lib/main-switch.mjs）：三家互换与还原、接手说明、链接编码、/api/state main 形状、/api/main、open-main、zk main
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { api, fixture } from './fixture.mjs';

const HOUR = 3600000;
const DAY = 86400000;

async function load(f) {
  const imp = (p) => import(pathToFileURL(path.join(f.home, p)));
  return {
    MS: await imp('lib/main-switch.mjs'),
    T: await imp('lib/team-switch.mjs'),
    S: await imp('lib/setup.mjs'),
    H: await imp('lib/health.mjs'),
    AH: await imp('lib/agent-hooks.mjs'),
  };
}

function fakeLaunch(code = 0, error = null) {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push({ cmd, args });
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => {
      if (error) child.emit('error', error);
      else child.emit('exit', code);
    });
    return child;
  };
  return { calls, spawn };
}

test('三家互换：self 职位一起换、外派不动、换回还原、每家的设置各记各的、钩子随换装卸', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { MS, T, AH } = await load(f);
  const codexFile = path.join(f.root, 'codex-hooks.json');
  const geminiFile = path.join(f.root, 'gemini-hooks.json');
  const hookOpts = { codexSettingsFile: codexFile, geminiSettingsFile: geminiFile, zkHome: f.home, platform: 'mac' };

  // 给设计师预设自定义模型和 onLow，给后端大师记快照
  C.updateRoles((list) => list.map((r) => (r.id === 'designer' ? { ...r, model: 'claude-sonnet-5-5', onLow: 'codex' } : r)));
  const dispatchedBefore = C.loadRoles().filter((r) => r.mode !== 'self');
  const selfIds = C.loadRoles().filter((r) => r.mode === 'self').map((r) => r.id).sort();

  // Claude → Codex
  const r1 = MS.switchMain('codex', { project: '甲', hookOpts });
  assert.equal(r1.ok, true);
  assert.equal(r1.main.engine, 'codex');
  assert.equal(r1.main.from, 'claude');
  assert.ok(r1.changed.length >= selfIds.length);
  assert.ok(C.loadRoles().filter((r) => selfIds.includes(r.id)).every((r) => r.engine === 'codex' && r.mode === 'self'));
  assert.deepEqual(C.loadRoles().filter((r) => r.mode !== 'self'), dispatchedBefore, '外派职位不动');
  assert.ok(fs.existsSync(codexFile), '换到 Codex 装钩子');
  assert.ok(AH.isCodexHook(f.C.readJSON(codexFile).hooks.SessionStart[0].hooks[0]));
  assert.equal(fs.existsSync(geminiFile), false);

  // Codex → Antigravity（卸载 Codex 钩子、装上 Antigravity 钩子）
  const r2 = MS.switchMain('antigravity', { project: '甲', hookOpts });
  assert.equal(r2.main.engine, 'gemini');
  assert.equal(r2.main.from, 'codex');
  assert.ok(C.loadRoles().filter((r) => selfIds.includes(r.id)).every((r) => r.engine === 'gemini' && r.mode === 'self'));
  assert.equal(f.C.readJSON(codexFile).hooks, undefined, '换走卸掉 Codex 钩子');
  assert.ok(f.C.readJSON(geminiFile).zhongkong?.SessionStart, '换到 Antigravity 装钩子');

  // 中途手动改两个职位：editor 改成外派 gemini/copy；secretary 保持 self 但改模型
  T.assignRole('editor', { engine: 'gemini', mode: 'copy', model: 'gemini-4-neon-xhigh' });
  C.updateRoles((list) => list.map((r) => (r.id === 'secretary' ? { ...r, model: 'custom-user-model' } : r)));

  // Antigravity → Claude（还原成上次在 Claude 的设置，卸掉 Antigravity 钩子）
  const r3 = MS.switchMain('claude', { project: '甲', hookOpts });
  assert.equal(r3.main.engine, 'claude');
  assert.equal(r3.main.from, 'gemini');
  assert.equal(f.C.readJSON(geminiFile).zhongkong, undefined, '换走卸掉 Antigravity 钩子');

  const after = C.loadRoles();
  const byId = (id) => after.find((r) => r.id === id);
  assert.deepEqual([byId('designer').engine, byId('designer').model, byId('designer').onLow], ['claude', 'claude-sonnet-5-5', 'codex']);
  assert.deepEqual([byId('pm').engine, byId('pm').model], ['claude', 'claude-opus-5-5']);
  assert.deepEqual([byId('editor').engine, byId('editor').mode, byId('editor').model], ['gemini', 'copy', 'gemini-4-neon-xhigh'], '改成外派的不动');
  assert.deepEqual([byId('secretary').engine, byId('secretary').model], ['claude', 'claude-opus-5-5'], '别家的模型名不带过来');
  assert.deepEqual(after.filter((r) => r.mode !== 'self' && r.id !== 'editor'), dispatchedBefore);

  // 再换回 Antigravity：上次在那边手动改的模型还在
  MS.switchMain('gemini', { project: '甲', hookOpts });
  assert.equal(C.loadRoles().find((r) => r.id === 'secretary').model, 'custom-user-model');

  // 坏 hooks.json：切换仍成功并返回 warning，原文件一字不动
  const badCodexFile = path.join(f.root, 'bad-codex-hooks.json');
  fs.writeFileSync(badCodexFile, '{broken');
  const warnRes = MS.switchMain('codex', { project: '甲', hookOpts: { codexSettingsFile: badCodexFile, geminiSettingsFile: geminiFile, zkHome: f.home, platform: 'mac' } });
  assert.equal(warnRes.ok, true);
  assert.ok(warnRes.warning);
  assert.equal(fs.readFileSync(badCodexFile, 'utf8'), '{broken');
  MS.switchMain('claude', { project: '甲', hookOpts });
});

test('从 Codex / Antigravity 换走时收尾其未结束对话并清待处理，不动 Claude 对话', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { MS } = await load(f);
  const now = Date.now();
  const hookOpts = { skip: true };

  // 先切到 Codex，造一条正在等批准+压缩中的 Codex 对话，以及一条仍未结束的 Claude 对话
  MS.switchMain('codex', { project: '甲', hookOpts });
  C.writeSessionState({
    session: 'cc-stay', project: '甲', engine: 'claude', event: 'prompt', t: now - 1000, transcript: null,
  });
  C.writeSessionState({
    session: 'cx-active', project: '甲', engine: 'codex', event: 'prompt', t: now - 500, transcript: null,
    approval: { since: now - 400, message: '等批准' }, compacting: now - 300, waitKind: 'permission', message: '等批准', relayedAt: now - 200,
  });
  const cxWait = C.addInbox({ project: '甲', title: '主控等你批准', key: 'claude-wait:甲:cx-active', session: 'cx-active' });
  const cxStall = C.addInbox({ project: '甲', title: '可能卡住了', key: 'stall:cx-active', session: 'cx-active' });

  // Codex → Antigravity：收尾 Codex 对话和它的待处理，不动 Claude 对话
  MS.switchMain('gemini', { project: '甲', now, hookOpts });
  const cxAfter = C.readSessionState('cx-active');
  assert.deepEqual([cxAfter.event, cxAfter.engine, cxAfter.t], ['end', 'codex', now]);
  for (const k of ['approval', 'compacting', 'waitKind', 'message', 'relayedAt']) assert.equal(cxAfter[k], undefined);
  assert.ok(C.recentEvents().some((e) => e.event === 'end' && e.engine === 'codex' && e.session === 'cx-active' && e.reason === 'main-switch'));
  assert.equal(C.getInbox(cxWait.id).status, 'resolved');
  assert.equal(C.getInbox(cxStall.id).status, 'resolved');
  assert.equal(C.readSessionState('cc-stay').event, 'prompt', 'Claude 对话不动');

  // 造一条活跃的 Antigravity 对话，切回 Claude 时同样收尾
  C.writeSessionState({
    session: 'gm-active', project: '甲', engine: 'gemini', event: 'prompt', t: now, transcript: null,
    approval: { since: now, message: '等确认' }, compacting: now,
  });
  const gmWait = C.addInbox({ project: '甲', title: '主控等你批准', key: 'claude-wait:甲:gm-active', session: 'gm-active' });
  const gmStall = C.addInbox({ project: '甲', title: '可能卡住了', key: 'stall:gm-active', session: 'gm-active' });

  MS.switchMain('claude', { project: '甲', now: now + 1000, hookOpts });
  const gmAfter = C.readSessionState('gm-active');
  assert.deepEqual([gmAfter.event, gmAfter.engine, gmAfter.t], ['end', 'gemini', now + 1000]);
  assert.equal(gmAfter.approval, undefined);
  assert.equal(gmAfter.compacting, undefined);
  assert.ok(C.recentEvents().some((e) => e.event === 'end' && e.engine === 'gemini' && e.session === 'gm-active' && e.reason === 'main-switch'));
  assert.equal(C.getInbox(gmWait.id).status, 'resolved');
  assert.equal(C.getInbox(gmStall.id).status, 'resolved');
  assert.equal(C.readSessionState('cc-stay').event, 'prompt', 'Claude 对话仍保持原样');
});

test('没装、没登录、停用时拒绝；满了允许换；停用当前项目经理和自动停用跳过当前项目经理', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { MS, T, S, H } = await load(f);
  const hookOpts = { skip: true };

  assert.throws(() => MS.switchMain('codex', { setup: { codex: { state: 'missing' } }, hookOpts }), (e) => e.status === 400 && /还没装 Codex/.test(e.message));
  assert.throws(() => MS.switchMain('gemini', { setup: { gemini: { state: 'signed-out' } }, hookOpts }), (e) => e.status === 400 && /还没登录 Antigravity/.test(e.message));
  T.engineOff('codex');
  assert.throws(() => MS.switchMain('codex', { setup: { codex: { state: 'ready' } }, hookOpts }), (e) => e.status === 400 && /Codex 停用中/.test(e.message));
  T.engineOn('codex');

  // 满了允许换（只由页面提示）
  const fullOk = MS.switchMain('codex', { setup: { codex: { state: 'ready' } }, hookOpts });
  assert.equal(fullOk.ok, true);
  assert.equal(fullOk.main.engine, 'codex');

  // 当前项目经理是 Codex 时：手动停用 Codex 只停外派，项目经理照常；自动停用不动 Codex；上手第 1 步和自查都按 Codex 算
  T.engineOff('codex');
  assert.equal(C.mainEngine(), 'codex');
  assert.equal(C.loadRoles().find((r) => r.id === 'editor').engine, 'codex', '主控处理的职位不换');
  assert.notEqual(C.loadRoles().find((r) => r.id === 'backend').engine, 'codex', '外派职位换到别家');
  T.engineOn('codex');
  assert.equal(T.engineOff('codex', { auto: 'missing' }), undefined);
  assert.equal(C.engineIsOff('codex'), false);
  assert.equal(T.updateAutoOffReason('codex', 'missing'), false);

  C.writeJSON(path.join(C.STATE, 'setup.json'), {
    engines: {
      claude: { state: 'missing', version: '', checkedAt: Date.now() },
      codex: { state: 'ready', version: '0.177.0', checkedAt: Date.now() },
      gemini: { state: 'ready', version: '1.5.22', checkedAt: Date.now() },
    },
  });
  assert.equal(S.getSetup().steps.claude, true, '第 1 步跟着当前项目经理 Codex 算');
  assert.equal(H.setupHealth().ok, true);
  C.writeJSON(path.join(C.STATE, 'setup.json'), {
    engines: {
      claude: { state: 'ready', version: '2.1.0', checkedAt: Date.now() },
      codex: { state: 'signed-out', version: '0.177.0', checkedAt: Date.now() },
      gemini: { state: 'ready', version: '1.5.22', checkedAt: Date.now() },
    },
  });
  assert.equal(S.getSetup().steps.claude, false);
  assert.equal(H.setupHealth().ok, false);
});

test('接手说明内容、链接编码（中文、空格、&、%、长链接截断）与 openMain（含 Windows 失败兜底）', async (t) => {
  const f = await fixture(t);
  const { C, project } = f;
  const { MS } = await load(f);

  C.addTask('甲', { title: '完成切换接口', status: 'doing' });
  C.addInbox({ project: '甲', title: '确认推送时机' });
  const r = MS.switchMain('gemini', { project: '甲', hookOpts: { skip: true } });
  assert.ok(r.handoffPath && fs.existsSync(r.handoffPath));
  const doc = fs.readFileSync(r.handoffPath, 'utf8');
  assert.match(doc, /# 接手说明：你现在是「甲」的项目经理/);
  assert.match(doc, new RegExp(path.join(C.ROOT, 'CLAUDE.md').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(doc, /context --project/);
  assert.match(doc, /task list --project/);
  assert.match(doc, /完成切换接口/);
  assert.match(doc, /确认推送时机/);
  assert.match(doc, /一定要先问用户的/);
  assert.match(doc, /说话的规矩/);
  assert.equal(r.open.prompt, `你现在是「甲」的项目经理。先读 ${r.handoffPath}，照里面做。`);
  assert.equal(r.open.how, 'folder');
  assert.equal(r.open.copy, true);
  assert.equal(r.open.needTrust, false);

  // Windows 接手说明也提示带上 ZK_SESSION，不写「直接跑即可」
  const winHandoff = MS.generateHandoff({ name: '甲', dir: 'C:\\proj\\甲' }, { from: 'claude', to: 'codex', platform: 'win', bin: 'C:\\zk\\bin' });
  const winDoc = fs.readFileSync(winHandoff, 'utf8');
  assert.match(winDoc, /\$env:ZK_SESSION='<对话号>'/);
  assert.match(winDoc, /ZK_SESSION=<对话号>/);
  assert.doesNotMatch(winDoc, /Windows 里直接跑即可/);

  // codexLink 编码中文、空格、&、%、!'()*
  const trickyDir = '/Users/测试 用户/a&b%c!(d)';
  const trickyPrompt = '读 100% & 继续！';
  const link = MS.codexLink(trickyDir, trickyPrompt);
  const u = new URL(link);
  assert.equal(u.protocol, 'codex:');
  assert.equal(u.searchParams.get('path'), trickyDir);
  assert.equal(u.searchParams.get('prompt'), trickyPrompt);
  assert.ok(!link.includes('!') && !link.includes('(') && !link.includes(')'));
  const tooLong = MS.codexLink('/proj/甲', '字'.repeat(1000));
  assert.equal(tooLong, `codex://new?path=${encodeURIComponent('/proj/甲')}`);

  // openMain：Claude / Codex（needTrust 变化）/ Antigravity Mac 和 Windows 失败
  const okOpen = async () => true;
  const failOpen = async () => false;
  assert.deepEqual(await MS.openMain({ name: '甲', dir: project }, { engine: 'claude', prompt: '你好', open: okOpen }), {
    ok: true, engine: 'claude', how: 'link', prompt: '你好', copy: false, needTrust: false,
  });
  const cx1 = await MS.openMain({ name: '甲', dir: project }, { engine: 'codex', prompt: 'hi', open: okOpen });
  assert.deepEqual(cx1, { ok: true, engine: 'codex', how: 'link', prompt: 'hi', copy: false, needTrust: true });
  MS.recordHookSeen('codex');
  const cx2 = await MS.openMain({ name: '甲', dir: project }, { engine: 'codex', prompt: 'hi', open: okOpen });
  assert.equal(cx2.needTrust, false);
  const cxFail = await MS.openMain({ name: '甲', dir: project }, { engine: 'codex', prompt: 'hi', open: failOpen });
  assert.equal(cxFail.ok, false);
  assert.match(cxFail.error, /Codex/);

  const macLaunch = fakeLaunch(0);
  const gmMac = await MS.openMain({ name: '甲', dir: project }, {
    engine: 'gemini',
    prompt: '接手',
    platform: 'mac',
    openApp: (d, p) => import(pathToFileURL(path.join(f.home, 'lib/platform.mjs'))).then((P) => P.openAntigravity(d, p, macLaunch.spawn)),
  });
  assert.deepEqual(gmMac, { ok: true, engine: 'gemini', how: 'folder', prompt: '接手', copy: true, needTrust: false });
  assert.deepEqual(macLaunch.calls[0], { cmd: 'open', args: ['-a', 'Antigravity', project] });

  const winLaunch = fakeLaunch(1, Object.assign(new Error('ENOENT raw detail'), { code: 'ENOENT' }));
  const gmWin = await MS.openMain({ name: '甲', dir: project }, {
    engine: 'gemini',
    prompt: '接手',
    platform: 'win',
    openApp: (d, p) => import(pathToFileURL(path.join(f.home, 'lib/platform.mjs'))).then((P) => P.openAntigravity(d, p, winLaunch.spawn)),
  });
  assert.equal(gmWin.ok, false);
  assert.equal(gmWin.how, 'folder');
  assert.equal(gmWin.copy, true);
  assert.doesNotMatch(gmWin.error, /ENOENT|raw detail/);
});

test('/api/state 的 main 形状和 suggest、POST /api/main、POST /api/projects/<名字>/open-main、zk main 输出', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { MS } = await load(f);
  const now = Date.now();

  // mainState 推荐逻辑：当前主控 7 天 ≥ 90% 且别家有空 → 推荐最空的那家
  const st = MS.mainState({
    now,
    roles: C.loadRoles(),
    off: {},
    cool: {},
    setup: {
      claude: { state: 'ready', fix: null },
      codex: { state: 'ready', fix: null },
      gemini: { state: 'ready', fix: null },
    },
    usage: {
      claude: { short: { used: 30, resetsAt: now + HOUR }, long: { used: 92, resetsAt: now + 2 * DAY }, shortLabel: '5 小时', longLabel: '7 天' },
      codex: { short: { used: 50, resetsAt: now + HOUR }, long: { used: 40, resetsAt: now + 2 * DAY }, shortLabel: '5 小时', longLabel: '7 天' },
      gemini: { short: { used: 10, resetsAt: now + HOUR }, long: { used: 20, resetsAt: now + 2 * DAY }, shortLabel: '5 小时', longLabel: '7 天' },
    },
    pauses: {
      claude: { paused: false, window: null, pct: null, resetAt: null, needsUser: false },
      codex: { paused: false, window: null, pct: null, resetAt: null, needsUser: false },
      gemini: { paused: false, window: null, pct: null, resetAt: null, needsUser: false },
    },
  });
  assert.equal(st.engine, 'claude');
  assert.deepEqual(st.options.map((o) => o.engine), ['claude', 'codex', 'gemini']);
  for (const o of st.options) {
    assert.deepEqual(Object.keys(o).sort(), ['current', 'engine', 'fix', 'full', 'name', 'off', 'resetsAt', 'state', 'usedLong', 'usedShort']);
  }
  assert.deepEqual(st.suggest, { engine: 'gemini', reason: 'Claude Code 7 天额度已用 92%' });

  // 任一窗口 ≥ 97% 标 full 且带 resetsAt
  const resetAt = now + 3 * HOUR;
  const fullSt = MS.mainState({
    now,
    roles: C.loadRoles(),
    off: {},
    cool: {},
    setup: { claude: { state: 'ready' }, codex: { state: 'ready' }, gemini: { state: 'missing', fix: { text: '还没装', command: 'install' } } },
    usage: {
      claude: { short: { used: 98, resetsAt: resetAt }, long: { used: 20, resetsAt: now + DAY }, shortLabel: '5 小时', longLabel: '7 天' },
      codex: { short: { used: 97, resetsAt: resetAt }, long: null, shortLabel: '5 小时', longLabel: '7 天' },
      gemini: null,
    },
    pauses: { claude: { paused: false }, codex: { paused: false }, gemini: { paused: false } },
  });
  assert.equal(fullSt.options[0].full, true);
  assert.equal(fullSt.options[0].resetsAt, resetAt);
  assert.equal(fullSt.options[1].full, true);
  assert.equal(fullSt.suggest, null, 'Codex 满且 Gemini 没装时不推荐');

  // 网页接口：/api/state、/api/main、/api/projects/甲/open-main
  // api(f) 在当前进程里加载 app/server.mjs：把 HOME / USERPROFILE / CODEX_HOME 指到临时目录，绝不碰用户真实的 ~/.gemini 和 ~/.codex
  const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = f.root;
  process.env.USERPROFILE = f.root;
  process.env.CODEX_HOME = path.join(f.root, '.codex');
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const request = await api(f);
  const s0 = await request('/api/state');
  assert.equal(s0.code, 200);
  assert.equal(s0.body.main.engine, 'claude');
  assert.equal(s0.body.main.options.length, 3);

  C.writeJSON(path.join(C.STATE, 'setup.json'), {
    engines: {
      claude: { state: 'ready', version: '2.1.0', checkedAt: now },
      codex: { state: 'missing', version: '', checkedAt: now },
      gemini: { state: 'ready', version: '1.5.22', checkedAt: now },
    },
  });
  const bad = await request('/api/main', 'POST', { engine: 'codex', project: '甲' });
  assert.equal(bad.code, 400);
  assert.match(bad.body.error, /还没装 Codex/);

  const ok = await request('/api/main', 'POST', { engine: 'gemini', project: '甲' });
  assert.equal(ok.code, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.main.engine, 'gemini');
  assert.equal(ok.body.project, '甲');
  assert.ok(ok.body.changed.length >= 1);
  assert.equal(ok.body.open.how, 'folder');
  assert.ok(fs.existsSync(path.join(f.root, '.gemini', 'config', 'hooks.json')), '钩子只写进临时目录');

  const missingProj = await request('/api/projects/不存在/open-main', 'POST', { prompt: 'hi' });
  assert.deepEqual([missingProj.code, missingProj.body.error], [404, '没有这个项目']);
  const missingClaude = await request('/api/projects/不存在/open-claude', 'POST', { prompt: 'hi' });
  assert.deepEqual([missingClaude.code, missingClaude.body.error], [404, '没有这个项目']);

  // 系统错误（带 e.code）返回通用 500 中文提示，不透传本机路径（用当前引擎 gemini，不改变下面的状态断言）
  const origHandoffDir = path.join(C.STATE, '接手');
  const savedHandoffDir = path.join(C.STATE, '接手.bak');
  fs.renameSync(origHandoffDir, savedHandoffDir);
  fs.writeFileSync(origHandoffDir, 'not-a-dir');
  t.after(() => {
    if (fs.existsSync(origHandoffDir) && !fs.statSync(origHandoffDir).isDirectory()) {
      fs.rmSync(origHandoffDir, { force: true });
      fs.renameSync(savedHandoffDir, origHandoffDir);
    }
  });
  const sysErr = await request('/api/main', 'POST', { engine: 'gemini', project: '甲' });
  assert.equal(sysErr.code, 500);
  assert.equal(sysErr.body.error, '切换失败，请稍后重试');
  assert.ok(!String(sysErr.body.error).includes(f.root));
  fs.rmSync(origHandoffDir, { force: true });
  fs.renameSync(savedHandoffDir, origHandoffDir);

  // 侧边栏跳过非 Claude 对话的记录文件解析
  const SB = await import(pathToFileURL(path.join(f.home, 'lib', 'sidebar.mjs')));
  const touched = [];
  SB.buildSidebar({
    projects: [{ name: '甲', dir: f.project }],
    sessions: [{ session: 'cx-1', project: '甲', engine: 'codex', event: 'prompt', t: now, transcript: '/tmp/cx.jsonl' }],
    jobs: [],
    samples: [],
    usage: { claude: null, codex: null, gemini: null },
    titleOf: (p) => { touched.push(p); return '不应读'; },
    actionOf: (p) => { touched.push(p); return { text: '不应读' }; },
  });
  assert.deepEqual(touched, []);

  // zk main 输出与 requireMain 拦截
  const statusOut = f.zk(['main']);
  assert.match(statusOut, /现在项目经理是：Antigravity（从 Claude Code 换过来的）/);
  assert.match(statusOut, /claude\s+Claude Code：可用/);
  assert.match(statusOut, /codex\s+Codex：没装/);

  const backOut = f.zk(['main', 'claude', '--project', f.project]);
  assert.match(backOut, /已把项目经理换到 Claude Code/);
  assert.match(backOut, /接手说明：/);
  assert.equal(C.mainEngine(), 'claude');

  assert.throws(() => f.zk(['main', 'gemini'], undefined, { ZK_JOB: 'cx-1221-100000-abcd' }));
});
