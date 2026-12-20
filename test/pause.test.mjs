// 额度快满自动暂停派活：90% 阈值、5 小时自动恢复、7 天确认才恢复、改派给别家、三家全停排队与自动派出、Claude 5 分钟缓存
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { api, fixture, until } from './fixture.mjs';

// 这台机器上真实的 Codex 会话记录不能影响测试
const NO_CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);
process.env.CODEX_HOME = NO_CODEX_HOME;

const HOUR = 3600000;
const DAY = 86400000;

async function load(f) {
  const P = await import(pathToFileURL(path.join(f.home, 'lib/pause.mjs')));
  const U = await import(pathToFileURL(path.join(f.home, 'lib/usage.mjs')));
  const Z = await import(pathToFileURL(path.join(f.home, 'lib/zk.mjs')));
  return { P, U, Z };
}

function mkUsage(engine, { short = null, shortReset = null, long = null, longReset = null } = {}) {
  return {
    claude: null,
    codex: null,
    gemini: null,
    [engine]: {
      updated: Date.now(),
      short: short == null ? null : { used: short, resetsAt: shortReset },
      long: long == null ? null : { used: long, resetsAt: longReset },
      shortLabel: '5 小时',
      longLabel: '7 天',
    },
  };
}

function writeClaudeUsage(C, { short = null, shortReset = null, long = null, longReset = null, updated = Date.now() } = {}) {
  const rate_limits = {};
  if (short != null) rate_limits.five_hour = { used_percentage: short, resets_at: shortReset ? Math.floor(shortReset / 1000) : null };
  if (long != null) rate_limits.seven_day = { used_percentage: long, resets_at: longReset ? Math.floor(longReset / 1000) : null };
  C.writeJSON(path.join(C.STATE, 'usage-claude.json'), { updated, rate_limits });
}

function writeGeminiUsage(C, { short = null, shortReset = null, long = null, longReset = null, updated = Date.now(), error = null } = {}) {
  const rec = {};
  if (updated != null) rec.updated = updated;
  if (short != null) rec.short = { used: short, resetsAt: shortReset };
  if (long != null) rec.long = { used: long, resetsAt: longReset };
  if (error) {
    rec.error = error;
    rec.errorAt = Date.now();
  }
  C.writeJSON(path.join(C.STATE, 'usage-gemini.json'), rec);
}

function writeCodexRollout(f, { short = null, shortReset = null, long = null, longReset = null } = {}) {
  const dir = path.join(f.root, '.codex/sessions/2026/12/02');
  fs.mkdirSync(dir, { recursive: true });
  const rate_limits = {};
  if (short != null) rate_limits.primary = { used_percent: short, resets_at: shortReset ? Math.floor(shortReset / 1000) : null, window_minutes: 300 };
  if (long != null) rate_limits.secondary = { used_percent: long, resets_at: longReset ? Math.floor(longReset / 1000) : null, window_minutes: 10080 };
  const line = { timestamp: new Date().toISOString(), payload: { rate_limits } };
  fs.writeFileSync(path.join(dir, 'rollout-test.jsonl'), JSON.stringify(line) + '\n');
}

function installFakeEngines(f, { claudeWaitFile = null } = {}) {
  const calls = {
    claude: path.join(f.home, 'calls-claude.jsonl'),
    codex: path.join(f.home, 'calls-codex.jsonl'),
    gemini: path.join(f.home, 'calls-gemini.jsonl'),
  };
  const claude = path.join(f.home, 'fake-claude');
  const codex = path.join(f.home, 'fake-codex');
  const gemini = path.join(f.home, 'fake-gemini');
  const waitSnippet = claudeWaitFile
    ? `if (args.some((a) => String(a).includes('HOLD_ME'))) { const end = Date.now() + 8000; while (!fs.existsSync(${JSON.stringify(claudeWaitFile)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); }`
    : '';
  fs.writeFileSync(claude, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(calls.claude)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
    waitSnippet,
    "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-session-1' }));",
    "console.log(JSON.stringify({ type: 'result', result: 'Claude Code 做好了', is_error: false }));",
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(codex, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(calls.codex)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
    "const o = args.indexOf('-o'); if (o >= 0 && args[o + 1]) fs.writeFileSync(args[o + 1], 'Codex 做好了');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-session-1' }));",
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(gemini, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(calls.gemini)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
    "console.log(JSON.stringify({ event: 'init', init: { session_id: 'gemini-session-1' } }));",
    "console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Antigravity 做好了' } }));",
  ].join('\n'), { mode: 0o755 });
  const readCalls = (e) => f.C.readText(calls[e], '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { claude, codex, gemini, calls, readCalls };
}

test('默认阈值为 90%；90% 暂停、89% 不暂停；读不到额度时不暂停', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { P } = await load(f);

  // config.json 不写 pause 时默认 90
  C.writeJSON(path.join(f.home, 'config.json'), {});
  const cfg = C.loadConfig();
  assert.equal(cfg.pause.threshold, 90);
  assert.equal(P.pauseThreshold({}), 90);

  const now = Date.now();
  assert.deepEqual(P.pauseState('claude', { usage: mkUsage('claude', { short: 89, shortReset: now + HOUR }), cfg, now }),
    { paused: false, window: null, pct: null, resetAt: null, needsUser: false });
  assert.deepEqual(P.pauseState('claude', { usage: mkUsage('claude', { short: 90, shortReset: now + HOUR }), cfg, now }),
    { paused: true, window: '5h', pct: 90, resetAt: now + HOUR, needsUser: false });

  assert.equal(P.pauseState('codex', { usage: mkUsage('codex', { long: 89, longReset: now + DAY }), cfg, now }).paused, false);
  assert.deepEqual(P.pauseState('codex', { usage: mkUsage('codex', { long: 90, longReset: now + DAY }), cfg, now }),
    { paused: true, window: '7d', pct: 90, resetAt: now + DAY, needsUser: true });

  assert.deepEqual(P.pauseState('gemini', { usage: mkUsage('gemini', { short: 91, shortReset: now + HOUR }), cfg, now }),
    { paused: true, window: '5h', pct: 91, resetAt: now + HOUR, needsUser: false });

  // 读不到额度（null 或仅有错误）都不暂停
  const unreadable = {
    claude: null,
    codex: null,
    gemini: { updated: null, short: null, long: null, error: '没装 Antigravity 命令行（agy）', errorAt: now },
  };
  for (const e of ['claude', 'codex', 'gemini', 'openai']) {
    assert.equal(P.pauseState(e, { usage: unreadable, cfg, now }).paused, false, e);
  }

  // 自定义阈值与关闭阈值
  assert.equal(P.pauseState('claude', { usage: mkUsage('claude', { short: 80, shortReset: now + HOUR }), cfg: { pause: { threshold: 80 } }, now }).paused, true);
  assert.equal(P.pauseState('claude', { usage: mkUsage('claude', { short: 79, shortReset: now + HOUR }), cfg: { pause: { threshold: 80 } }, now }).paused, false);
  assert.equal(P.pauseState('claude', { usage: mkUsage('claude', { short: 99, shortReset: now + HOUR }), cfg: { pause: { threshold: 0 } }, now }).paused, false);
});

test('5 小时额度到 90% 暂停，过 resetAt 自动恢复，不需用户手动继续', async (t) => {
  const f = await fixture(t);
  const { P } = await load(f);
  const cfg = { pause: { threshold: 90 } };
  const now = Date.now();
  const resetAt = now + 2 * HOUR;
  const usage = mkUsage('claude', { short: 92.4, shortReset: resetAt });

  assert.deepEqual(P.pauseState('claude', { usage, cfg, now }),
    { paused: true, window: '5h', pct: 92, resetAt, needsUser: false });
  assert.equal(P.resumePause('claude', { usage, cfg, now }).resumed, false);
  assert.equal(P.resumePause('claude', { usage, cfg, now }).reason, '5h');

  // 到点自动恢复
  assert.deepEqual(P.pauseState('claude', { usage, cfg, now: resetAt }),
    { paused: false, window: null, pct: null, resetAt: null, needsUser: false });
  assert.equal(P.pauseState('claude', { usage, cfg, now: resetAt + 1000 }).paused, false);
});

test('7 天额度到 90% 进待处理且不重复、发一条通知，resume 后本周期不再暂停，下周期再暂停', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { P } = await load(f);
  const cfg = { pause: { threshold: 90 } };
  const now = Date.now();
  const resetAt = now + 4 * DAY;
  const usage = mkUsage('codex', { long: 90, longReset: resetAt });

  const notices = [];
  const notify = (...args) => notices.push(args);

  const ev1 = P.watchPause({ now, usage, cfg, notify });
  assert.equal(ev1.length, 1);
  assert.equal(ev1[0].engine, 'codex');
  assert.equal(notices.length, 1, '发一条 Mac 通知');
  const open = C.listInbox();
  assert.equal(open.length, 1);
  assert.equal(open[0].key, `pause-7d:codex:${resetAt}`);
  assert.equal(open[0].choices[0].label, '继续');
  assert.equal(open[0].choices[0].action, 'pause-resume');

  // 重复检查（含重置时间小幅抖动）不重复进待处理、不重发通知
  assert.deepEqual(P.watchPause({ now: now + 60000, usage, cfg, notify }), []);
  assert.deepEqual(P.watchPause({ now: now + 120000, usage: mkUsage('codex', { long: 93, longReset: resetAt + 60000 }), cfg, notify }), []);
  assert.equal(notices.length, 1);
  assert.equal(C.listInbox(true).filter((i) => i.key?.startsWith('pause-7d:codex:')).length, 1);

  // 未点继续前一直暂停
  assert.equal(P.pauseState('codex', { usage, cfg, now: now + 180000 }).paused, true);

  // 用户点继续 / resumePause：落盘 state/pause.json、关闭待处理、本周期不再暂停
  const r = P.resumePause('codex', { usage, cfg, now: now + 180000 });
  assert.equal(r.resumed, true);
  assert.ok(fs.existsSync(P.pauseFile()));
  assert.equal(C.listInbox().length, 0, '对应的待处理已关掉');
  assert.equal(P.pauseState('codex', { usage: mkUsage('codex', { long: 96, longReset: resetAt + 30000 }), cfg, now: now + 240000 }).paused, false);

  // 解除 7 天后若 5 小时也在 >= 90%，仍按 5 小时暂停
  const both = mkUsage('codex', { short: 91, shortReset: now + HOUR, long: 95, longReset: resetAt });
  assert.deepEqual(P.pauseState('codex', { usage: both, cfg, now: now + 240000 }),
    { paused: true, window: '5h', pct: 91, resetAt: now + HOUR, needsUser: false });

  // 下一个 7 天周期再次到 90%：重新暂停并进待处理
  const nextReset = resetAt + 7 * DAY;
  const nextNow = resetAt + HOUR;
  const nextUsage = mkUsage('codex', { long: 91, longReset: nextReset });
  assert.equal(P.pauseState('codex', { usage: nextUsage, cfg, now: nextNow }).paused, true);
  const ev2 = P.watchPause({ now: nextNow, usage: nextUsage, cfg, notify });
  assert.equal(ev2.length, 1);
  assert.equal(notices.length, 2);
});

test('一家暂停时派活不起该家进程，按换人顺序自动改派给别家并标成小时工接替', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), 'init');
  git('add', '-A');
  git('commit', '-qm', 'init');

  const fake = installFakeEngines(f);
  f.config({
    pause: { threshold: 90 },
    failover: { enabled: true, order: ['claude', 'codex', 'gemini'], writeOrder: ['gemini', 'codex', 'claude'] },
    claude: { command: fake.claude },
    codex: { command: fake.codex },
    gemini: { command: fake.gemini },
  });

  // Codex 5 小时额度 91%：写代码按 writeOrder 改派给 Gemini，不起 Codex 进程
  writeCodexRollout(f, { short: 91, shortReset: Date.now() + HOUR });
  const out1 = zk(['role', '后端大师', project, '修改配置']);
  assert.match(out1, /已派出：后端大师（写代码（小时工接替 · Antigravity））/);
  const id1 = out1.match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => C.getJob(id1)?.status !== 'running' && C.getJob(id1)?.status, 8000), 'done');
  const j1 = C.getJob(id1);
  assert.deepEqual([j1.kind, j1.coveringFor], ['gemini', 'codex']);
  assert.equal(fake.readCalls('codex').length, 0, '暂停中的 Codex 不应起新进程');
  assert.equal(fake.readCalls('gemini').length, 1);

  // Gemini 也到 95%：写代码改派给 Claude
  writeGeminiUsage(C, { short: 95, shortReset: Date.now() + HOUR });
  const out2 = zk(['role', '后端大师', project, '再改一次']);
  assert.match(out2, /已派出：后端大师（写代码（小时工接替））/);
  const id2 = out2.match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => C.getJob(id2)?.status !== 'running' && C.getJob(id2)?.status, 8000), 'done');
  const j2 = C.getJob(id2);
  assert.deepEqual([j2.kind, j2.coveringFor], ['claude', 'codex']);
  assert.equal(fake.readCalls('codex').length, 0);
  assert.equal(fake.readCalls('gemini').length, 1);
  assert.equal(fake.readCalls('claude').length, 1);
});

test('三家都暂停时外派任务排队且不打断已在跑的任务；恢复后自动派出且 zk wait 会等到完成', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const goFile = path.join(f.home, 'go-running');
  const fake = installFakeEngines(f, { claudeWaitFile: goFile });
  f.config({
    pause: { threshold: 90 },
    failover: { enabled: true, order: ['claude', 'codex', 'gemini'], writeOrder: ['gemini', 'codex', 'claude'] },
    claude: { command: fake.claude },
    codex: { command: fake.codex },
    gemini: { command: fake.gemini },
  });

  // 先派一个正在跑的任务，验证额度到 90% 时不会打断它
  const runningOut = zk(['role', '大贤者', project, 'HOLD_ME 正在跑的任务']);
  const runningId = runningOut.match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => fake.readCalls('claude').length === 1, 5000));
  assert.equal(C.getJob(runningId).status, 'running');

  // 三家全部达到 >= 90%
  const now = Date.now();
  writeClaudeUsage(C, { short: 92, shortReset: now + HOUR });
  writeCodexRollout(f, { short: 93, shortReset: now + HOUR });
  writeGeminiUsage(C, { long: 91, longReset: now + 3 * DAY });

  // 挂在任务图上派给点子王（Gemini）→ 应排队
  C.addTask('甲', { title: '出个方案', who: 'ideas' });
  const qOut = zk(['role', '点子王', project, '想想方案', '--task', 't1']);
  assert.match(qOut, /已派出：.*排队中：额度暂停/);
  const qid = qOut.match(/工单号：(\S+)/)[1];
  const qJob = C.getJob(qid);
  assert.equal(qJob.status, 'queued');
  assert.equal(qJob.statusNote, '排队中：额度暂停');
  assert.equal(qJob.pid, undefined);
  assert.equal(fake.readCalls('gemini').length, 0, '排队时不应起新进程');
  assert.equal(fake.readCalls('codex').length, 0);
  assert.match(zk(['task', 'list']), /排队中：额度暂停/);
  const pauseList = zk(['pause']);
  assert.match(pauseList, /Claude Code：已暂停派活（5 小时额度 92%/);
  assert.match(pauseList, /Codex：已暂停派活（5 小时额度 93%/);
  assert.match(pauseList, /Antigravity：已暂停派活（7 天额度 91%/);
  assert.match(pauseList, new RegExp(`排队中.*${qid}`));

  // 已在跑的任务不受影响，放行后正常完成
  assert.equal(C.getJob(runningId).status, 'running');
  fs.writeFileSync(goFile, 'ok');
  assert.equal(await until(() => C.getJob(runningId)?.status === 'done', 8000), true);

  // zk wait 会等待排队中的任务，直到 Claude 5 小时额度过期恢复后自动改派并完成
  const cli = path.join(f.home, 'lib/zk.mjs');
  const waitChild = spawn(process.execPath, [cli, 'wait', qid], { cwd: project, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { waitChild.kill('SIGKILL'); } catch {} });
  let waitStdout = '';
  let waitCode = null;
  waitChild.stdout.setEncoding('utf8');
  waitChild.stdout.on('data', (d) => { waitStdout += d; });
  const waitDone = new Promise((resolve) => waitChild.once('close', (code) => { waitCode = code; resolve(code); }));

  await new Promise((r) => setTimeout(r, 350));
  assert.equal(waitCode, null, '恢复前 zk wait 应持续等待');
  assert.equal(C.getJob(qid).status, 'queued');

  // 让 Claude 5 小时窗口重置：排队中的任务由 Claude 接替自动派出并完成
  writeClaudeUsage(C, { short: 92, shortReset: Date.now() - 1000 });
  const code = await Promise.race([waitDone, new Promise((_, rej) => setTimeout(() => rej(new Error('zk wait 超时')), 12000))]);
  assert.equal(code, 0);
  assert.match(waitStdout, /Claude Code 做好了/);
  const done1 = C.getJob(qid);
  assert.equal(done1.status, 'done');
  assert.deepEqual([done1.kind, done1.coveringFor], ['claude', 'gemini']);
  assert.equal(done1.queueReason, undefined);

  // 再次三家全停 → 排队 → zk pause resume gemini 解除 7 天暂停并自动派出
  writeClaudeUsage(C, { short: 95, shortReset: Date.now() + HOUR });
  const q2Out = zk(['role', '点子王', project, '第二个方案']);
  const qid2 = q2Out.match(/工单号：(\S+)/)[1];
  assert.equal(C.getJob(qid2).status, 'queued');
  const resumeOut = zk(['pause', 'resume', 'gemini']);
  assert.match(resumeOut, /已解除 Antigravity 的 7 天额度暂停/);
  assert.match(resumeOut, new RegExp(`已自动派出 1 项排队中的工单：${qid2}`));
  assert.equal(await until(() => C.getJob(qid2)?.status === 'done', 8000), true);
  assert.deepEqual([C.getJob(qid2).kind, C.getJob(qid2).coveringFor], ['gemini', undefined]);
  assert.equal(fake.readCalls('gemini').length, 1);

  // 取消排队中的任务：zk stop
  writeGeminiUsage(C, { short: 96, shortReset: Date.now() + HOUR });
  const q3Out = zk(['role', '点子王', project, '取消这个排队']);
  const qid3 = q3Out.match(/工单号：(\S+)/)[1];
  assert.equal(C.getJob(qid3).status, 'queued');
  assert.match(zk(['stop', qid3]), /已取消排队中的工单/);
  assert.equal(C.getJob(qid3).status, 'stopped');
});

test('关掉接力时，暂停的那家的活进排队、不换人；额度恢复后由它自己做', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const { Z } = await load(f);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), 'init');
  git('add', '-A');
  git('commit', '-qm', 'init');

  const fake = installFakeEngines(f);
  f.config({
    pause: { threshold: 90 },
    failover: { enabled: false, order: ['claude', 'codex', 'gemini'], writeOrder: ['gemini', 'codex', 'claude'] },
    claude: { command: fake.claude },
    codex: { command: fake.codex },
    gemini: { command: fake.gemini },
  });
  const now = Date.now();
  writeCodexRollout(f, { short: 91, shortReset: now + HOUR });

  const out = zk(['role', '后端大师', project, '修改配置']);
  assert.match(out, /排队中：额度暂停/);
  const id = out.match(/工单号：(\S+)/)[1];
  const job = C.getJob(id);
  assert.equal(job.status, 'queued');
  assert.equal(job.statusNote, '排队中：额度暂停');
  assert.deepEqual([job.kind, job.coveringFor], ['codex', undefined]);
  assert.ok(job.warnings.some((w) => /关掉了接力，不换人/.test(w)), job.warnings.join('\n'));
  assert.equal(job.pid, undefined);

  // 定时检查：Codex 还在暂停，接力关着，也不换给空着的 Gemini、Claude
  assert.deepEqual(Z.dispatchQueuedJobs({ usage: mkUsage('codex', { short: 91, shortReset: now + HOUR }) }), []);
  assert.equal(C.getJob(id).status, 'queued');
  assert.equal(fake.readCalls('gemini').length + fake.readCalls('claude').length + fake.readCalls('codex').length, 0);

  // Codex 恢复后由它自己做
  assert.deepEqual(Z.dispatchQueuedJobs({ usage: mkUsage('codex', { short: 10, shortReset: now + HOUR }) }).map((j) => j.id), [id]);
  assert.equal(await until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status, 8000), 'done');
  assert.deepEqual([C.getJob(id).kind, C.getJob(id).coveringFor], ['codex', undefined]);
  assert.equal(fake.readCalls('gemini').length + fake.readCalls('claude').length, 0);
  assert.equal(fake.readCalls('codex').length, 1);
});

test('取消排队单时在锁里复查：刚被派出去的照正在跑的停，不把状态盖成已停止', async (t) => {
  const f = await fixture(t);
  const { C, project } = f;
  const id = 'gm-1203-000000-q001';
  C.saveJob({ id, kind: 'gemini', mode: 'read', status: 'queued', queueReason: 'pause', statusNote: '排队中：额度暂停',
    project: '甲', cwd: project, task: '排队的活', started: C.now(), queuedAt: C.now(), warnings: [] });
  // 假装是被派出去的运行器：单独一个进程组
  const runner = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-runner.pid, 'SIGKILL'); } catch {} });
  const runnerExit = new Promise((resolve) => runner.once('exit', (code, signal) => resolve(signal)));

  // 定时检查正拿着这一单的锁
  const lock = C.jobFile(id) + '.lock';
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner-test'), JSON.stringify({ pid: process.pid, t: Date.now() }));
  t.after(() => fs.rmSync(lock, { recursive: true, force: true }));

  const stop = spawn(process.execPath, [path.join(f.home, 'lib/zk.mjs'), 'stop', id], { cwd: project, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { stop.kill('SIGKILL'); } catch {} });
  let stdout = '';
  stop.stdout.setEncoding('utf8');
  stop.stdout.on('data', (d) => { stdout += d; });
  const stopDone = new Promise((resolve) => stop.once('close', resolve));

  // zk stop 读到「排队中」后在等锁；这期间定时检查把它派了出去，然后放开锁
  await new Promise((r) => setTimeout(r, 1500));
  C.saveJob({ ...C.getJob(id), status: 'running', pid: runner.pid, queueReason: undefined, statusNote: undefined, started: C.now() });
  fs.rmSync(lock, { recursive: true, force: true });

  assert.equal(await stopDone, 0);
  assert.match(stdout, new RegExp(`已让工单 ${id} 停下`));
  assert.doesNotMatch(stdout, /已取消排队中的工单/);
  const job = C.getJob(id);
  assert.deepEqual([job.status, job.stopRequested], ['running', true], '状态留给运行器收尾时写，不被直接盖成已停止');
  const signal = await Promise.race([runnerExit, new Promise((r) => setTimeout(() => r('timeout'), 5000))]);
  assert.equal(signal, 'SIGTERM', '正在跑的运行器收到了停止信号');
});

test('网页接口：/api/state 返回 pauses，POST /api/pause/resume 和待处理「继续」恢复派活并派出排队任务', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const { P } = await load(f);
  const fake = installFakeEngines(f);
  f.config({
    pause: { threshold: 90 },
    failover: { enabled: true, order: ['claude', 'codex', 'gemini'], writeOrder: ['gemini', 'codex', 'claude'] },
    claude: { command: fake.claude },
    codex: { command: fake.codex },
    gemini: { command: fake.gemini },
  });

  const now = Date.now();
  writeClaudeUsage(C, { short: 95, shortReset: now + HOUR });
  writeCodexRollout(f, { short: 95, shortReset: now + HOUR });
  writeGeminiUsage(C, { long: 91, longReset: now + 3 * DAY });
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(f.root, '.codex');
  t.after(() => { process.env.CODEX_HOME = prevCodexHome; });

  const request = await api(f);
  const state = await request('/api/state');
  assert.equal(state.code, 200);
  assert.equal(state.body.pauses.claude.paused, true);
  assert.equal(state.body.pauses.claude.window, '5h');
  assert.equal(state.body.pauses.codex.paused, true);
  assert.equal(state.body.pauses.codex.window, '5h');
  assert.equal(state.body.pauses.gemini.paused, true);
  assert.equal(state.body.pauses.gemini.window, '7d');
  assert.equal(state.body.pauses.gemini.needsUser, true);

  // 排队一条 Gemini 任务，然后通过 /api/pause/resume 解除并立即派出
  const qid = zk(['role', '点子王', project, '接口恢复测试']).match(/工单号：(\S+)/)[1];
  assert.equal(C.getJob(qid).status, 'queued');

  assert.equal((await request('/api/pause/resume', 'POST', { engine: 'openai' })).code, 400);
  const resumed = await request('/api/pause/resume', 'POST', { engine: 'gemini' });
  assert.equal(resumed.code, 200);
  assert.equal(resumed.body.ok, true);
  assert.equal(resumed.body.resumed, true);
  assert.ok(resumed.body.dispatched.includes(qid));
  assert.equal(resumed.body.pauses.gemini.paused, false);
  assert.equal(await until(() => C.getJob(qid)?.status === 'done', 8000), true);

  // 待处理里的「继续」按钮（/api/inbox/:id/choose）也能解除 7 天暂停
  writeClaudeUsage(C, { long: 94, longReset: now + 5 * DAY });
  P.watchPause({ now, notify: () => {} });
  const item = C.listInbox().find((i) => String(i.key || '').startsWith('pause-7d:claude:'));
  assert.ok(item, '7 天额度应进待处理');
  assert.equal(item.choices[0].label, '继续');
  const chosen = await request(`/api/inbox/${item.id}/choose`, 'POST', { index: 0 });
  assert.equal(chosen.code, 200);
  assert.equal(chosen.body.pauses.claude.paused, false);
  assert.equal(C.listInbox().some((i) => i.id === item.id), false);
});

test('Claude Code 额度最多每 5 分钟读一次：5 分钟内用缓存不重跑探针，过期后再读', async (t) => {
  const f = await fixture(t);
  const { U } = await load(f);
  const countFile = path.join(f.home, 'probe-count.txt');
  const valFile = path.join(f.home, 'probe-val.json');
  const fakeProbe = path.join(f.home, 'fake-claude-probe');
  fs.writeFileSync(valFile, JSON.stringify({ five: 0.42, seven: 0.55 }));
  fs.writeFileSync(fakeProbe, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(countFile)}, 'x');`,
    `const v = JSON.parse(fs.readFileSync(${JSON.stringify(valFile)}, 'utf8'));`,
    "console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: v.five, resetsAt: 1900000000 }, seven_day: { utilization: v.seven, resetsAt: 1900500000 } } } }));",
  ].join('\n'), { mode: 0o755 });
  f.config({ claude: { command: fakeProbe } });

  const t0 = 1_700_000_000_000;
  const r1 = await U.refreshClaudeUsage({ now: t0 });
  assert.equal(fs.readFileSync(countFile, 'utf8'), 'x');
  assert.equal(Math.round(r1.short.used), 42);
  assert.equal(Math.round(r1.long.used), 55);

  // 4 分钟后（未过期）：不重跑探针，直接用缓存
  fs.writeFileSync(valFile, JSON.stringify({ five: 0.91, seven: 0.88 }));
  const r2 = await U.refreshClaudeUsage({ now: t0 + 4 * 60000 });
  assert.equal(fs.readFileSync(countFile, 'utf8'), 'x');
  assert.equal(Math.round(r2.short.used), 42);

  // 5 分钟过期后：重新运行探针并更新缓存
  const r3 = await U.refreshClaudeUsage({ now: t0 + U.CLAUDE_USAGE_TTL + 1 });
  assert.equal(fs.readFileSync(countFile, 'utf8'), 'xx');
  assert.equal(Math.round(r3.short.used), 91);
  assert.equal(Math.round(r3.long.used), 88);
});
