// 额度快用完：派活单里的交接提醒、职位的预设顶班、待处理里选人、到点还回去、主控写交接
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { api, fixture, until } from './fixture.mjs';

// 这台机器上真实的 Codex 会话记录不能影响测试：本进程里读 Codex 额度时指向一个不存在的目录
process.env.CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);

const HOUR = 3600000;
const ORDER = ['claude', 'codex', 'gemini'];
const CFG = { failover: { enabled: true, order: ORDER, warnAt: 85, cooldownMin: 60 } };
const lowUsage = (engine, used, resetsAt) => ({ claude: null, codex: null, gemini: null, [engine]: { short: { used, resetsAt }, shortLabel: '5 小时' } });

async function load(f) {
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const U = await import(pathToFileURL(path.join(f.home, 'lib/usage.mjs')));
  return { R, U };
}

function captureClaude(f) {
  const capture = path.join(f.home, 'prompt.txt');
  const fake = path.join(f.home, 'fake-claude');
  fs.writeFileSync(fake, [
    '#!/usr/bin/env node',
    `require('node:fs').writeFileSync(${JSON.stringify(capture)}, process.argv[process.argv.indexOf('-p') + 1]);`,
    `console.log(JSON.stringify({ type: 'result', result: '好了' }));`,
  ].join('\n'), { mode: 0o755 });
  f.config({ claude: { command: fake } });
  return async (id) => {
    assert.equal(await until(() => f.C.getJob(id)?.status !== 'running' && f.C.getJob(id)?.status), 'done');
    return fs.readFileSync(capture, 'utf8');
  };
}

// 子进程（zk 命令）的 HOME 是临时目录：在那里放一份 Codex 会话记录，让它读到「快用完了」
function writeCodexRollout(f, used, resetsAt) {
  const dir = path.join(f.root, '.codex/sessions/2026/12/02');
  fs.mkdirSync(dir, { recursive: true });
  const line = { timestamp: new Date().toISOString(), payload: { rate_limits: { primary: { used_percent: used, resets_at: Math.floor(resetsAt / 1000), window_minutes: 300 } } } };
  fs.writeFileSync(path.join(dir, 'rollout-test.jsonl'), JSON.stringify(line) + '\n');
}

const writeClaudeUsage = (C, used, resetsAt) => C.writeJSON(path.join(C.STATE, 'usage-claude.json'),
  { updated: Date.now(), rate_limits: { five_hour: { used_percentage: used, resets_at: Math.floor(resetsAt / 1000) } } });

test('过了预警线才算快用完；窗口已恢复、关掉预警都不算', async (t) => {
  const f = await fixture(t);
  const { U } = await load(f);
  const now = Date.now();
  const usage = lowUsage('codex', 90.4, now + HOUR);
  assert.deepEqual(U.lowQuota('codex', { usage, cfg: CFG, now }), { engine: 'codex', used: 90, resetsAt: now + HOUR, label: '5 小时' });
  assert.equal(U.lowQuota('claude', { usage, cfg: CFG, now }), null);
  assert.equal(U.lowQuota('codex', { usage: lowUsage('codex', 80, now + HOUR), cfg: CFG, now }), null);
  assert.equal(U.lowQuota('codex', { usage: lowUsage('codex', 95, now - 1), cfg: CFG, now }), null, '窗口已经过了');
  assert.ok(U.lowQuota('codex', { usage: lowUsage('codex', 95, null), cfg: CFG, now }), '不知道恢复时间也照样提醒');
  for (const warnAt of [0, 100]) assert.equal(U.lowQuota('codex', { usage, cfg: { failover: { warnAt } }, now }), null);
  assert.ok(U.lowQuota('codex', { usage, cfg: {}, now }), '没配就按 85%');
});

test('快用完时按预设换人顶班，没预设的进待处理（每个窗口只问一次），到点还回去', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { R } = await load(f);
  const preset = { backend: 'claude', research: 'none', checker: 'gemini' };
  C.saveRoles(C.loadRoles().map((r) => (preset[r.id] ? { ...r, onLow: preset[r.id] } : r)));
  const roles = C.loadRoles();
  const now = Date.now();
  const resetsAt = now + 2 * HOUR;
  const usage = lowUsage('codex', 90, resetsAt);
  const reason = '它的5 小时额度已用 90%';

  const events = R.watchQuota({ now, usage, cfg: CFG, roles });
  const ids = (kind) => events.filter((e) => e.kind === kind).map((e) => e.role.id).sort();
  assert.deepEqual(ids('start'), ['backend', 'checker']);
  assert.deepEqual(ids('ask'), ['cfo', 'reviewer'], '没预设的 Codex 职位要问；不换的、Claude 和 Gemini 的职位不动');
  const active = R.covers(now);
  assert.deepEqual(Object.keys(active).sort(), ['backend', 'checker']);
  assert.deepEqual({ ...active.backend, at: 0 }, { engine: 'claude', from: 'codex', until: resetsAt, reason, by: 'preset', at: 0 });
  assert.equal(active.checker.engine, 'gemini');

  const ask = C.listInbox().find((i) => i.key === `low-quota:reviewer:${resetsAt}`);
  // 称呼用职位名和「小时工」，额度是哪一家的照样写在说明里
  assert.equal(ask.title, '审查官的额度快用完了，要换人顶班吗？');
  assert.match(ask.detail, new RegExp(`Codex 的5 小时额度已用 90%（约 ${R.clock(resetsAt)} 恢复）`));
  assert.match(ask.detail, new RegExp(`可以先交给小时工顶班，约 ${R.clock(resetsAt)} 自动换回审查官`));
  assert.deepEqual(ask.choices, [
    { label: '交给小时工', action: 'cover', role: 'reviewer', engine: 'claude', until: resetsAt, reason },
    { label: '交给小时工（Gemini）', action: 'cover', role: 'reviewer', engine: 'gemini', until: resetsAt, reason },
    { label: '不换', action: 'none' },
  ]);
  assert.doesNotMatch(ask.title + ask.detail, /交给 ?(Claude|Codex|Gemini)|(Claude|Codex|Gemini) ?(接替|顶班)/);

  // 再看一次：顶着的不动，问过的不再问；用户点了「不换」（标成已处理）也不再问
  assert.deepEqual(R.watchQuota({ now: now + 60000, usage, cfg: CFG, roles }), []);
  // 用户把预设换出去的后端大师提前还回去：这个窗口里不再自动换出去
  assert.equal(R.releaseCover('backend', now + 60000).engine, 'claude');
  assert.equal(R.covers(now + 60000).backend, undefined);
  assert.equal(R.releaseCover('backend', now + 60000), null);
  assert.deepEqual(R.watchQuota({ now: now + 90000, usage, cfg: CFG, roles }), []);
  C.resolveInbox(ask.id);
  assert.deepEqual(R.watchQuota({ now: now + 120000, usage, cfg: CFG, roles }), []);
  // 恢复时间报得和上次差几十秒，也算同一个窗口
  assert.deepEqual(R.watchQuota({ now: now + 180000, usage: lowUsage('codex', 92, resetsAt + 30000), cfg: CFG, roles }), []);
  assert.equal(C.listInbox(true).filter((i) => i.key?.startsWith('low-quota:')).length, 2);
  // 用户在职位页给首席财务官安排了顶班：还没点的那一问收起来
  R.setCover('cfo', { engine: 'claude', from: 'codex', until: resetsAt, reason, by: 'user' });
  assert.ok(C.listInbox().some((i) => i.key === `low-quota:cfo:${resetsAt}`));
  R.watchQuota({ now: now + 240000, usage, cfg: CFG, roles });
  assert.equal(C.listInbox().some((i) => i.key === `low-quota:cfo:${resetsAt}`), false);

  // 到点：还回去（新窗口的额度没到预警线，不再换人）
  const back = R.watchQuota({ now: resetsAt + 1, usage: lowUsage('codex', 10, resetsAt + 5 * HOUR), cfg: CFG, roles });
  assert.deepEqual(back.map((e) => [e.kind, e.role.id]).sort(), [['end', 'cfo'], ['end', 'checker']], '提前还回去的不再报一次');
  assert.deepEqual(C.readJSON(path.join(C.STATE, 'cover.json')), {});
});

test('预设的那家来不了就问；写代码的位子按 writeOrder 三家都能顶；关掉接力只还不换', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { R } = await load(f);
  const now = Date.now();
  const cfo = { ...C.findRole('cfo'), onLow: 'gemini' };
  R.setCooldown('gemini', { until: now + HOUR, reason: '额度用完了' });
  const [ev] = R.watchQuota({ now, usage: lowUsage('codex', 88, now + HOUR), cfg: CFG, roles: [cfo] });
  assert.equal(ev.kind, 'ask');
  assert.match(ev.item.detail, /预设的小时工（Gemini）现在来不了/);
  assert.deepEqual(ev.item.choices.map((c) => c.label), ['交给小时工', '不换']);

  const WRITE = ['gemini', 'codex', 'claude'];
  assert.deepEqual(R.coverCandidates(C.findRole('backend'), { cool: {}, order: ORDER, writeOrder: WRITE }), ['gemini', 'claude']);
  assert.deepEqual(R.coverCandidates(C.findRole('backend'), { cool: { claude: {} }, low: { gemini: {} }, order: ORDER, writeOrder: WRITE }), []);
  assert.deepEqual(R.coverCandidates(C.findRole('frontend'), { cool: {}, order: ORDER, writeOrder: WRITE }), ['codex', 'claude']);
  assert.deepEqual(R.coverCandidates(C.findRole('ideas'), { cool: {}, low: { claude: {} }, order: ORDER }), ['codex']);
  assert.equal(R.coverable(C.findRole('pm')), false, '主控兼任的职位换不了');
  assert.equal(R.coverable(C.findRole('sage')), true, 'Claude 后台顾问能换');

  R.setCover('research', { engine: 'claude', from: 'codex', until: now + 1000, reason: '它的5 小时额度已用 90%', by: 'user' });
  const off = { failover: { ...CFG.failover, enabled: false } };
  const later = now + 2000;
  assert.deepEqual(R.watchQuota({ now: later, usage: lowUsage('codex', 99, later + HOUR), cfg: off, roles: C.loadRoles() }).map((e) => e.kind), ['end']);

  // 窗口过了、额度也恢复了：还没点的那一问收起来，不留在待处理里
  assert.ok(C.listInbox().some((i) => i.id === ev.item.id));
  R.watchQuota({ now: now + HOUR + 1, usage: lowUsage('codex', 5, now + 6 * HOUR), cfg: CFG, roles: [cfo] });
  assert.equal(C.listInbox().some((i) => i.id === ev.item.id), false);
});

test('待处理里选人顶班；职位页手动换人、提前还回去和出错的情况', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { R } = await load(f);
  const request = await api(f);
  const now = Date.now();
  const [ev] = R.watchQuota({ now, usage: lowUsage('codex', 91, now + HOUR), cfg: CFG, roles: [C.findRole('reviewer')] });
  const choose = (index) => request(`/api/inbox/${ev.item.id}/choose`, 'POST', { index });
  assert.equal((await choose(9)).code, 400);
  const chosen = await choose(1);
  assert.equal(chosen.code, 200);
  assert.equal(chosen.body.covers.reviewer.engine, 'gemini');
  assert.equal(chosen.body.covers.reviewer.by, 'ask');
  assert.equal(C.listInbox().some((i) => i.id === ev.item.id), false, '选完就标成已处理');
  assert.equal((await choose(0)).code, 404);
  assert.equal((await request('/api/state')).body.covers.reviewer.engine, 'gemini');
  assert.throws(() => R.chooseCover({ role: 'cfo', engine: 'claude', until: now - 1, reason: '' }), /已经恢复了/);

  assert.deepEqual((await request('/api/cover', 'POST', { role: '审查官', off: true })).body, { covers: {} });
  const manual = await request('/api/cover', 'POST', { role: 'research', engine: 'claude' });
  assert.equal(manual.code, 200);
  const rec = manual.body.covers.research;
  assert.deepEqual([rec.engine, rec.from, rec.by, rec.reason], ['claude', 'codex', 'user', '用户临时把它换了下来']);
  assert.ok(Math.abs(rec.until - (Date.now() + 5 * HOUR)) < 60000, '不知道什么时候恢复就顶 5 小时');
  for (const [body, error] of [
    [{ role: '项目经理', engine: 'codex' }, /主控兼任/],
    [{ role: 'backend', engine: 'codex' }, /选一家别的/],
    [{ role: 'research', engine: 'codex' }, /选一家别的/],
    [{ role: 'research', engine: 'openai' }, /选一家别的/],
    [{ role: '不存在', engine: 'claude' }, /没有这个职位/],
  ]) {
    const r = await request('/api/cover', 'POST', body);
    assert.equal(r.code, 400, JSON.stringify(body));
    assert.match(r.body.error, error);
  }
  assert.deepEqual(Object.keys(R.covers()), ['research']);
});

test('顶班期间派给这个职位的活交给顶班的那家，带顶班说明和职责说明，共享上下文记成顶上', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const { R } = await load(f);
  const prompt = captureClaude(f);
  const until = Date.now() + HOUR;
  R.setCover('research', { engine: 'claude', from: 'codex', until, reason: '它的5 小时额度已用 90%', by: 'preset' });
  const out = zk(['role', '调研员', project, '查一下资料']);
  assert.match(out, /「调研员」这段时间由 Claude 顶班/);
  const id = out.match(/工单号：((?:cc|cx)-[\w-]+)/)[1];
  const text = await prompt(id);
  assert.ok(text.includes(`# 顶班说明\n「调研员」这个位子本来由 Codex 坐，它的5 小时额度已用 90%，约 ${R.clock(until)} 之前由你顶班。`));
  assert.ok(text.includes(C.roleDoc('research').text));
  assert.ok(!text.includes('## 额度提醒'), '顶班的那家额度够，不用留交接提醒');
  const job = C.getJob(id);
  assert.deepEqual([job.kind, job.coveringFor], ['claude', 'codex']);
  const entry = R.readContext(job.project).at(-1);
  assert.equal(entry.job, id);
  assert.match(R.contextLine(entry), /调研员（小时工接替）「/);
  assert.match(R.contextLine({ ...entry, engine: 'gemini' }), /调研员（小时工接替 · Gemini）「/);

  // 顶班以后职位换了别家坐（顶的是 Codex，现在是 Claude）：这份顶班不算数，照常派
  R.setCover('sage', { engine: 'gemini', from: 'codex', until, reason: '它的5 小时额度已用 90%', by: 'user' });
  const sage = zk(['role', '大贤者', project, '看看架构']);
  assert.doesNotMatch(sage, /顶班/);
  const sageJob = C.getJob(sage.match(/工单号：(cc-[\w-]+)/)[1]);
  await prompt(sageJob.id);
  assert.deepEqual([sageJob.kind, sageJob.coveringFor], ['claude', undefined]);
});

test('快用完的那家：派活单让它留交接，主控对话提醒写交接，zk cover 看和改，zk handoff 记进共享上下文', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const { R } = await load(f);
  const resetsAt = Date.now() + HOUR;
  writeClaudeUsage(C, 92, resetsAt);
  writeCodexRollout(f, 90, resetsAt);
  const prompt = captureClaude(f);

  const out = zk(['role', '大贤者', project, '看看架构']);
  assert.match(out, /注意：Claude 的5 小时额度已用 92%.*zk cover 大贤者 claude/);
  const text = await prompt(out.match(/工单号：(cc-[\w-]+)/)[1]);
  assert.ok(text.includes('## 额度提醒\n你这家（Claude）的5 小时额度已用 92%'));
  assert.ok(text.includes('交回的最后加一节「## 交接」'));

  assert.match(zk(['cover', '调研员', 'claude']), /「调研员」这段时间由 Claude 顶班，约 \d\d:\d\d 自动还给 Codex/);
  const list = zk(['cover']);
  assert.match(list, /额度快用完了：Claude 的5 小时额度已用 92%.*；Codex 的5 小时额度已用 90%/);
  assert.match(list, /「调研员」由 Claude 顶班（它的5 小时额度已用 90%）/);
  assert.throws(() => zk(['cover', '项目经理', 'codex']), /主控兼任/);

  const start = JSON.parse(zk(['hook', 'start'], '{"session_id":"main"}')).hookSpecificOutput.additionalContext;
  assert.match(start, /顶班中：「调研员」由 Claude 顶班/);
  assert.match(start, /额度快用完了：Codex 的5 小时额度已用 90%/);
  for (const event of ['start', 'prompt']) {
    const ctx = JSON.parse(zk(['hook', event], '{"session_id":"main","prompt":"继续"}')).hookSpecificOutput.additionalContext;
    assert.match(ctx, /注意：Claude 的5 小时额度已用 92%.*zk handoff "交接内容"/, event);
  }

  assert.match(zk(['handoff', '接口写完了，', '还差测试']), /已记进项目「甲」的共享上下文/);
  const last = R.readContext('甲').at(-1);
  assert.deepEqual([last.kind, last.role.id, last.engine, last.handoff], ['handoff', 'pm', 'claude', '接口写完了， 还差测试']);
  assert.match(R.contextLine(last), /项目经理（Claude）写了交接：接口写完了， 还差测试$/);
  assert.match(JSON.parse(zk(['hook', 'start'], '{"session_id":"next"}')).hookSpecificOutput.additionalContext, /写了交接：接口写完了/);
  assert.match(zk(['cover', '调研员', 'off']), /「调研员」已还给 Codex/);
  assert.deepEqual(R.covers(), {});
});

test('接手、顶班的人统称小时工（用职位表里的名字），外派任务名写「写代码（小时工接替）」', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { R } = await load(f);
  // jobLabel：接手的是 Claude 只写小时工，别家带上是哪一家；不是接替的照旧
  assert.equal(C.jobLabel({ kind: 'claude', mode: 'write', coveringFor: 'codex' }), '写代码（小时工接替）');
  assert.equal(C.jobLabel({ kind: 'gemini', mode: 'read', coveringFor: 'codex' }), '调研（小时工接替 · Gemini）');
  assert.equal(C.jobLabel({ kind: 'codex', mode: 'write' }), 'Codex 写代码');
  assert.equal(C.standIn('claude'), '小时工');
  assert.equal(C.standIn('gemini'), '小时工（Gemini）');

  // 用户在职位页把小时工改名成「替班」：按钮、共享上下文、外派任务名都跟着用新名字
  C.saveRoles(C.loadRoles().map((r) => (r.id === 'temp' ? { ...r, name: '替班' } : r)));
  const roles = C.loadRoles();
  assert.equal(C.tempName(), '替班');
  const now = Date.now();
  const [ev] = R.watchQuota({ now, usage: lowUsage('codex', 90, now + HOUR), cfg: CFG, roles: roles.filter((r) => r.id === 'reviewer' || r.id === 'temp') });
  assert.equal(ev.item.title, '审查官的额度快用完了，要换人顶班吗？');
  assert.deepEqual(ev.item.choices.map((c) => c.label), ['交给替班', '交给替班（Gemini）', '不换']);
  const entry = { t: now, job: 'cc-1', role: { id: 'backend', name: '后端大师' }, engine: 'claude', coveringFor: 'codex', task: '做个功能', status: 'done' };
  assert.match(R.contextLine(entry), /后端大师（替班接替）「做个功能」完成/);
  assert.match(R.contextLine(entry, roles), /后端大师（替班接替）/);
  assert.equal(C.jobLabel({ kind: 'claude', mode: 'write', coveringFor: 'codex' }), '写代码（替班接替）');

  // 职位表里没有小时工了：退回「小时工」
  C.saveRoles(C.loadRoles().filter((r) => r.id !== 'temp'));
  assert.equal(C.tempName(), '小时工');
  assert.match(R.contextLine(entry), /后端大师（小时工接替）/);
});

test('交回里的「## 交接」一节记进共享上下文；职位的 onLow 只留有效值', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { R } = await load(f);
  assert.equal(R.handoffOf('结论\n## 交接\n做到第 3 步，\n  下一步跑测试\n## 没做完的地方\n无'), '做到第 3 步， 下一步跑测试');
  assert.equal(R.handoffOf('## 交接\n（无）'), '');
  assert.equal(R.handoffOf('没有这一节'), '');
  const entry = R.recordContext({ id: 'cx-1', project: '甲', kind: 'codex', mode: 'read', role: { id: 'research', name: '调研员' }, task: '查资料', status: 'done', summary: '查到了' },
    '## 交接\n还差两个出处');
  assert.match(R.contextLine(entry), /「查资料」完成：查到了；交接：还差两个出处（cx-1）$/);

  const want = { backend: 'claude', research: 'codex', checker: 'none', cfo: 'openai', sage: 'gemini' };
  C.saveRoles(C.loadRoles().map((r) => (want[r.id] ? { ...r, onLow: want[r.id] } : r)));
  const got = Object.fromEntries(Object.keys(want).map((id) => [id, C.findRole(id).onLow]));
  assert.deepEqual(got, { backend: 'claude', research: undefined, checker: 'none', cfo: undefined, sage: 'gemini' }, '自己那家和不认识的不留');
});
