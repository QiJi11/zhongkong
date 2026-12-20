// 职位一键换人（lib/team-switch.mjs）：停用 / 启用一家工具、单个职位换人、团队方案，以及停用的那家不再派活、
// 报表和紧急会议跟着换人、网页接口
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { api, fixture, until } from './fixture.mjs';

// 这台机器上真实的 Codex 会话记录不能影响测试
process.env.CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);

const HOUR = 3600000;
const DAY = 86400000;
const OPUS = 'claude-opus-5-5';

async function load(f) {
  const imp = (file) => import(pathToFileURL(path.join(f.home, file)));
  return {
    T: await imp('lib/team-switch.mjs'),
    P: await imp('lib/pause.mjs'),
    R: await imp('lib/relay.mjs'),
    U: await imp('lib/usage.mjs'),
  };
}

const role = (C, id) => C.loadRoles().find((r) => r.id === id);
const pick = (r) => ({ engine: r.engine, mode: r.mode, model: r.model, ...(r.effort ? { effort: r.effort } : {}) });

// 三家的假命令：记下每次调用的参数；Claude 回一段包在 ```json 里的 JSON（像 Claude、Gemini 出报表时那样）
function installFakeEngines(f) {
  const calls = Object.fromEntries(['claude', 'codex', 'gemini'].map((e) => [e, path.join(f.home, `calls-${e}.jsonl`)]));
  const write = (name, body) => {
    const file = path.join(f.home, name);
    fs.writeFileSync(file, ['#!/usr/bin/env node', "const fs = require('node:fs');", 'const args = process.argv.slice(2);', ...body].join('\n'), { mode: 0o755 });
    return file;
  };
  const claude = write('fake-claude', [
    `fs.appendFileSync(${JSON.stringify(calls.claude)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
    "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-session-1' }));",
    "console.log(JSON.stringify({ type: 'result', result: '好的，结果如下：\\n```json\\n{\"mood\":\"平稳\",\"n\":3}\\n```', is_error: false }));",
  ]);
  const codex = write('fake-codex', [
    `fs.appendFileSync(${JSON.stringify(calls.codex)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
    "const o = args.indexOf('-o'); if (o >= 0 && args[o + 1]) fs.writeFileSync(args[o + 1], 'Codex 做好了');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-session-1' }));",
  ]);
  const gemini = write('fake-gemini', [
    `fs.appendFileSync(${JSON.stringify(calls.gemini)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
    "console.log(JSON.stringify({ event: 'init', init: { session_id: 'gemini-session-1' } }));",
    "console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'Antigravity 做好了' } }));",
  ]);
  const readCalls = (e) => f.C.readText(calls[e], '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { claude, codex, gemini, readCalls };
}

function gitInit(project) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), 'init');
  git('add', '-A');
  git('commit', '-qm', 'init');
}

// 命令行出错时（die）的输出
function failOut(fn) {
  try {
    fn();
  } catch (e) {
    return String(e.stderr || '') + String(e.stdout || '');
  }
  assert.fail('命令应该出错');
}

test('停用 Codex：按干活方式换到别家，主控处理的不动；停用前存了方案、记了停用记录；--dry-run 什么都不写', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T } = await load(f);
  // 加一个 Codex 上写文案的职位：文案先找 Gemini，用 gemini-4-neon-high、不带思考强度
  C.saveRoles([...C.loadRoles(), { id: 'writer2', name: '写手', engine: 'codex', mode: 'copy', model: 'gpt-6.2-sol', effort: 'xhigh', color: '#123456', onLow: 'gemini' }]);
  const before = C.loadRoles();
  const version = C.rolesVersion();

  // 换人规则本身
  assert.equal(T.replacementFor(role(C, 'pm'), ['claude']), null, '主控处理的不换');
  assert.deepEqual(T.replacementFor(role(C, 'backend'), ['codex']), { engine: 'claude', mode: 'write', model: OPUS, effort: 'xhigh' });
  assert.deepEqual(T.replacementFor(role(C, 'research'), ['codex']), { engine: 'claude', mode: 'read', model: OPUS, effort: 'high' });
  assert.deepEqual(T.replacementFor(role(C, 'ideas'), ['gemini']), { engine: 'claude', mode: 'plan', model: OPUS, effort: 'high' });
  assert.deepEqual(T.replacementFor(role(C, 'backend'), ['codex', 'claude']), { engine: 'gemini', mode: 'write', model: 'gemini-4-neon-xhigh' });
  assert.deepEqual(T.replacementFor(role(C, 'frontend'), ['gemini']), { engine: 'claude', mode: 'write', model: OPUS, effort: 'xhigh' });
  assert.deepEqual(T.replacementFor(role(C, 'frontend'), ['gemini', 'claude']), { engine: 'codex', mode: 'write', model: 'gpt-6.3-astra', effort: 'xhigh' },
    'Codex 写代码用 config.codex.write');
  assert.deepEqual(T.replacementFor(role(C, 'sage'), ['claude']), { engine: 'gemini', mode: 'consult', model: 'gemini-4-neon-xhigh' });
  assert.deepEqual(T.replacementFor(role(C, 'sage'), ['claude', 'gemini']), { engine: 'codex', mode: 'consult', model: 'gpt-6.2-sol', effort: 'xhigh' },
    '别的方式用 config.codex.review');

  // --dry-run：只返回会怎么换，职位表、停用记录、方案都不写
  const dry = T.engineOff('codex', { dryRun: true });
  assert.deepEqual(dry.changed.map((c) => c.id).sort(), ['backend', 'cfo', 'checker', 'research', 'reviewer', 'writer2']);
  assert.equal(C.rolesVersion(), version);
  assert.deepEqual(C.enginesOff(), {});
  assert.equal(fs.existsSync(T.PLANS_FILE), false);
  const dryOut = f.zk(['engine', 'off', 'codex', '--dry-run']);
  assert.match(dryOut, /停用 Codex 会换这些职位/);
  assert.match(dryOut, /后端大师：Codex · .+ \/ xhigh → Claude Code · Opus 5\.5 \/ xhigh/);
  assert.deepEqual(C.enginesOff(), {});

  // 真停用（走命令行）
  const out = f.zk(['engine', 'off', 'codex']);
  assert.match(out, /已停用 Codex/);
  assert.match(out, /后端大师：Codex · .+ \/ xhigh → Claude Code · Opus 5\.5 \/ xhigh/);
  assert.match(out, /写手：Codex · .+ → Antigravity · /);
  const expect = {
    backend: { engine: 'claude', mode: 'write', model: OPUS, effort: 'xhigh' },
    reviewer: { engine: 'claude', mode: 'review', model: OPUS, effort: 'xhigh' },
    research: { engine: 'claude', mode: 'read', model: OPUS, effort: 'high' },
    checker: { engine: 'claude', mode: 'read', model: OPUS, effort: 'high' },
    cfo: { engine: 'claude', mode: 'read', model: OPUS, effort: 'high' },
    writer2: { engine: 'gemini', mode: 'copy', model: 'gemini-4-neon-high' },
  };
  const after = C.loadRoles();
  for (const r of after) {
    if (expect[r.id]) assert.deepEqual(pick(r), expect[r.id], r.id);
    else assert.deepEqual(r, before.find((x) => x.id === r.id), `${r.id} 不该动`);
  }
  // 只换四项：名字、颜色、头像这些原样留着；onLow 是新工具自己时去掉
  const w2 = role(C, 'writer2');
  assert.deepEqual([w2.name, w2.color, w2.onLow], ['写手', '#123456', undefined]);
  assert.equal(role(C, 'backend').image, before.find((r) => r.id === 'backend').image);

  // 停用记录和自动存的方案
  const rec = C.enginesOff().codex;
  assert.ok(rec.at > 0);
  assert.deepEqual(rec.changed.map((c) => c.id).sort(), Object.keys(expect).sort());
  assert.deepEqual(rec.changed.find((c) => c.id === 'backend').from, { engine: 'codex', mode: 'write', model: 'gpt-6.3-astra', effort: 'xhigh' });
  const plans = T.listPlans();
  assert.equal(plans.length, 1);
  assert.deepEqual([plans[0].id, plans[0].name, plans[0].auto], [rec.plan, '停用 Codex 之前', 'engine-off']);
  assert.deepEqual(plans[0].assign.backend, { engine: 'codex', mode: 'write', model: 'gpt-6.3-astra', effort: 'xhigh' });
  assert.equal(Object.keys(plans[0].assign).length, before.length);

  // 事件和小决定
  const ev = C.readText(C.EVENTS, '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.event === 'engine-off');
  assert.equal(ev.engine, 'codex');
  assert.match(ev.text, /停用 Codex：后端大师换成 Claude Code · Opus 5\.5 \/ xhigh/);
  const decisions = C.readText(path.join(C.STATE, 'decisions.jsonl'), '').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(decisions.some((d) => d.level === 'small' && /^停用 Codex：/.test(d.what)), JSON.stringify(decisions));

  // zk engine 列表
  assert.match(f.zk(['engine']), /Codex：停用（\d\d-\d\d 起，zk engine on codex 启用）/);
});

test('停用的那家不派活：pauseState 为 off，派给它的写代码换别家做，换人和顶班候选都不选它，不进待处理、不发通知', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const { T, P, R, U } = await load(f);
  gitInit(project);
  const fake = installFakeEngines(f);
  // 关掉接力也一样：停用不会自己恢复，照样换别家
  f.config({
    failover: { enabled: false, order: ['codex', 'claude', 'gemini'], writeOrder: ['codex', 'claude', 'gemini'] },
    claude: { command: fake.claude },
    codex: { command: fake.codex },
    gemini: { command: fake.gemini },
  });
  const now = Date.now();
  // 停用前 Gemini 在给后端大师顶班（停用后后端大师已换人，这条清掉）；Codex 在给点子王顶班（提前还回去）
  R.setCover('backend', { engine: 'gemini', from: 'codex', until: now + HOUR, reason: '测试', by: 'user' }, now);
  R.setCover('ideas', { engine: 'codex', from: 'gemini', until: now + HOUR, reason: '测试', by: 'user' }, now);
  C.addInbox({ key: `low-quota:research:${now + HOUR}`, title: '额度快用完了', once: true });

  const r = T.engineOff('codex');
  assert.deepEqual(r.covers.sort(), ['backend', 'ideas']);
  assert.deepEqual(R.covers(now), {}, '顶班都结束了');
  assert.equal(C.listInbox().some((i) => String(i.key).startsWith('low-quota:research:')), false, '换了人的职位那一问收起来');

  assert.deepEqual(P.pauseState('codex'), { paused: true, window: 'off', pct: null, resetAt: null, needsUser: false });
  assert.equal(P.allPauseStates().codex.window, 'off');
  assert.equal(P.pausedMap().codex.window, 'off');
  assert.equal(P.pausedMap().claude, undefined);

  // 换人、顶班候选都跳过停用的
  const paused = P.pausedMap();
  assert.equal(R.pickSubstitute({ kind: 'gemini', mode: 'write' }, { cool: {}, paused, writeOrder: ['codex', 'claude', 'gemini'] }), 'claude');
  assert.deepEqual(R.coverCandidates({ engine: 'gemini', mode: 'write' }, { cool: {}, paused, writeOrder: ['codex', 'claude', 'gemini'] }), ['claude']);
  assert.throws(() => R.startCover('ideas', 'codex'), /Codex 停用中，先启用再换/);

  // 额度快满、7 天到线都不提醒
  const usage = { claude: null, gemini: null, codex: { updated: now, short: { used: 99, resetsAt: now + HOUR }, long: { used: 97, resetsAt: now + 3 * DAY }, shortLabel: '5 小时', longLabel: '7 天' } };
  assert.equal(U.lowQuota('codex', { usage, cfg: { failover: { warnAt: 85 } }, now }), null);
  const notices = [];
  assert.deepEqual(P.watchPause({ now, usage, cfg: { pause: { threshold: 90 } }, notify: (...a) => notices.push(a) }), []);
  assert.equal(P.ensurePauseInbox('codex', { paused: true, window: '7d', pct: 97, resetAt: now + 3 * DAY }, { now, notify: (...a) => notices.push(a) }), null);
  assert.deepEqual(notices, []);
  assert.equal(C.listInbox().some((i) => String(i.key).startsWith('pause-7d:')), false);
  assert.throws(() => P.resumePause('codex'), (e) => e.status === 400 && /Codex 是停用的，要用先启用/.test(e.message));

  // zk codex write：不起 Codex，换小时工（Claude，按 writeOrder 跳过停用的 Codex）来做
  const out = zk(['codex', 'write', project, '改一下配置']);
  assert.match(out, /小时工接替/);
  const id = out.match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status, 8000), 'done');
  const job = C.getJob(id);
  assert.deepEqual([job.kind, job.coveringFor], ['claude', 'codex']);
  assert.ok(job.warnings.some((w) => /Codex 已停用/.test(w)), job.warnings.join('\n'));
  assert.match(job.handoff, /Codex 已停用/);
  assert.equal(fake.readCalls('codex').length, 0, '停用的 Codex 不起进程');
  assert.equal(fake.readCalls('claude').length, 1);
  assert.equal(C.listInbox().length, 0, '不进待处理');

  // zk pause 显示停用；zk pause resume 告诉怎么启用
  assert.match(zk(['pause']), /Codex：已停用（\d\d-\d\d 起），zk engine on codex 启用/);
  assert.match(failOut(() => zk(['pause', 'resume', 'codex'])), /Codex 是停用的，要用先启用：zk engine on codex/);

  // 侧边栏的额度点标出停用的
  const S = await import(pathToFileURL(path.join(f.home, 'lib/sidebar.mjs')));
  const quotas = S.buildSidebar({ samples: [], usage: { claude: null, codex: null, gemini: null } }).quotas;
  assert.deepEqual(Object.fromEntries(quotas.map((q) => [q.engine, q.off])), { claude: false, codex: true, gemini: false });

  // 停用时结束的顶班是删掉（clearCover），不是「用户提前还回去」：之后 Gemini 额度快用完，点子王照常能安排顶班或问用户
  assert.equal(C.readJSON(path.join(C.STATE, 'cover.json'), {}).ideas, undefined);
  const geminiLow = { claude: null, codex: null, gemini: { updated: now, short: { used: 88, resetsAt: now + HOUR }, long: null, shortLabel: '5 小时', longLabel: '7 天' } };
  const watched = R.watchQuota({ now, usage: geminiLow, cfg: { failover: { enabled: true, warnAt: 85 } }, roles: C.loadRoles() });
  // 按预设换人的一个职位一条（role），要问的同一家合成一条（roles）
  const ideas = watched.find((o) => (o.roles || [o.role]).some((x) => x.id === 'ideas'));
  assert.ok(ideas && ['start', 'ask'].includes(ideas.kind), JSON.stringify(watched.map((o) => [o.kind, (o.roles || [o.role]).map((x) => x.id)])));
  if (ideas.kind === 'ask') assert.ok(ideas.item.choices.every((c) => c.engine !== 'codex'), '停用的 Codex 不在候选里');
});

test('停用时换了人的职位从「额度快用完」合成的那一问里去掉：一个职位不剩就收起，没换人的照样留着', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T, R } = await load(f);
  const now = Date.now();
  // 旧版合成提醒没有 kind，默认那家没标出来，额度说明里少了空格。
  const ask = (engine, ids) => C.addInbox({
    key: `low-quota:${engine}:${now + HOUR}`, once: true, source: 'zk', session: null, title: '额度快用完了', detail: `${R.ENGINE_NAME[engine]} 的5 小时额度已用 90%。\n要问的职位：…`,
    choices: [
      { label: '全部交给小时工', action: 'cover', roles: ids, engine: 'claude', from: engine, until: now + HOUR, reason: '它的5 小时额度已用 90%' },
      { label: '不换', action: 'none', roles: ids },
    ],
  });
  const codexAsk = ask('codex', ['reviewer', 'cfo']);
  const oldAsk = C.addInbox({ key: `low-quota:backend:${now + HOUR}`, title: '后端大师要换人顶班吗？', once: true });
  // Gemini 那条里拿调研员（Codex 的职位）凑一个，测「只去掉换了人的」
  const geminiAsk = ask('gemini', ['ideas', 'research']);

  T.engineOff('codex');
  for (const it of [codexAsk, oldAsk]) {
    assert.equal(C.getInbox(it.id).status, 'resolved');
    assert.deepEqual(C.recentEvents().filter((e) => e.inbox === it.id).map((e) => e.note), ['Codex 已停用，换人顶班那一问自动收起了']);
  }
  const left = C.getInbox(geminiAsk.id);
  assert.equal(left.status, 'open');
  assert.deepEqual(R.lowAskOf(left).roles, ['ideas'], '只去掉换了人的调研员');
  assert.equal(left.title, 'Antigravity 额度快用完了：点子王要不要换人顶班？');
  assert.ok(left.detail.startsWith('Antigravity 的 5 小时额度已用 90%。\n要问的职位：点子王。\n'), left.detail);
  assert.equal(left.choices[0].reason, '它的 5 小时额度已用 90%');
  assert.deepEqual(left.choices.map((c) => [c.label, c.roles, c.kind]), [
    ['交给小时工（Claude Code）', ['ideas'], 'primary'],
    ['交给小时工（Claude Code），以后都这样', ['ideas'], 'secondary'],
    ['不换', ['ideas'], 'secondary'],
  ]);
});

test('巡检时发现已停用的工具还留着提醒，即使额度仍高也收起，不重复记动态', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { R } = await load(f);
  const now = Date.now();
  const usage = { codex: { short: { used: 93, resetsAt: now + HOUR } } };
  const watch = () => R.watchQuota({ now, usage, cfg: { failover: { enabled: true } }, roles: C.loadRoles() });
  const [ask] = watch();
  C.writeJSON(C.ENGINES_OFF_FILE, { codex: { at: now } });
  assert.deepEqual(watch(), []);
  assert.equal(C.getInbox(ask.item.id).status, 'resolved');
  assert.deepEqual(watch(), []);
  assert.deepEqual(C.recentEvents().filter((e) => e.inbox === ask.item.id).map((e) => e.note), ['Codex 已停用，换人顶班那一问自动收起了']);
});

function writeCodexRollout(f, { short = null, shortReset = null } = {}) {
  const dir = path.join(f.root, '.codex/sessions/2026/12/07');
  fs.mkdirSync(dir, { recursive: true });
  const rate_limits = { primary: { used_percent: short, resets_at: shortReset ? Math.floor(shortReset / 1000) : null, window_minutes: 300 } };
  fs.writeFileSync(path.join(dir, 'rollout-test.jsonl'), JSON.stringify({ timestamp: new Date().toISOString(), payload: { rate_limits } }) + '\n');
}

test('停用前已经在排队的 Codex 单：派出时换别家、不起 Codex（关掉接力也一样），提示写已停用；停用期间续接在同一个副本里换人接着做', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const { T } = await load(f);
  const Z = await import(pathToFileURL(path.join(f.home, 'lib/zk.mjs')));
  gitInit(project);
  const fake = installFakeEngines(f);
  f.config({
    pause: { threshold: 90 },
    failover: { enabled: false, order: ['codex', 'claude', 'gemini'], writeOrder: ['codex', 'claude', 'gemini'] },
    claude: { command: fake.claude },
    codex: { command: fake.codex },
    gemini: { command: fake.gemini },
  });
  const settled = (id) => until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status !== 'queued' && C.getJob(id), 8000);

  // 先写一单 Codex 的代码（续接要用它的会话和副本）
  const wid = zk(['codex', 'write', project, '改配置']).match(/工单号：(\S+)/)[1];
  const first = await settled(wid);
  assert.equal(first.status, 'done', first.warnings.join('\n'));
  assert.ok(first.sessionId, 'Codex 会话号记下了');

  // Codex 5 小时额度到线、接力关着：调研员的活排队
  writeCodexRollout(f, { short: 91, shortReset: Date.now() + HOUR });
  const qOut = zk(['role', '调研员', project, '查一下资料']);
  assert.match(qOut, /排队中：额度暂停/);
  const qid = qOut.match(/工单号：(\S+)/)[1];
  assert.deepEqual([C.getJob(qid).status, C.getJob(qid).queueReason], ['queued', 'pause']);

  // 这时用户停用 Codex：排队的单派出时换 Claude（按 order 跳过停用的 Codex），不起 Codex
  T.engineOff('codex');
  const codexCalls = fake.readCalls('codex').length;
  const started = Z.dispatchQueuedJobs({ usage: { claude: null, codex: null, gemini: null } });
  assert.deepEqual(started.map((j) => j.id), [qid]);
  const q = await settled(qid);
  assert.equal(q.status, 'done', q.warnings.join('\n'));
  assert.deepEqual([q.kind, q.coveringFor, q.statusNote, q.queueReason], ['claude', 'codex', undefined, undefined]);
  assert.ok(q.warnings.some((w) => /排队结束：Codex 已停用/.test(w)), q.warnings.join('\n'));
  assert.match(q.handoff, /Codex 已停用/);
  assert.equal(fake.readCalls('codex').length, codexCalls, '停用的 Codex 不起进程');

  // 停用期间续接那一单 Codex 写代码：不排队，在同一个隔离副本里换 Claude 接着做，派活单补全，不带会话号
  const rOut = zk(['codex', 'resume', wid, '再加一个测试']);
  assert.doesNotMatch(rOut, /排队中/);
  const rid = rOut.match(/工单号：(\S+)/)[1];
  const resumed = await settled(rid);
  assert.equal(resumed.status, 'done', resumed.warnings.join('\n'));
  assert.deepEqual([resumed.kind, resumed.coveringFor, resumed.parent, resumed.worktree, resumed.resumeSession],
    ['claude', 'codex', wid, first.worktree, undefined]);
  assert.match(resumed.task, /^改配置/);
  assert.match(resumed.task, /再加一个测试$/);
  assert.match(resumed.handoff, /Codex 已停用，换你接着做/);
  assert.ok(resumed.warnings.some((w) => /续接改成在同一个隔离副本里换小时工接着做/.test(w)), resumed.warnings.join('\n'));
  const call = fake.readCalls('claude').at(-1);
  assert.equal(call.args.includes('--resume'), false, '不续 Codex 的会话');
  assert.equal(fs.realpathSync(call.cwd), fs.realpathSync(first.worktree), '在原来的隔离副本里做');
  assert.equal(fake.readCalls('codex').length, codexCalls);

  // 一时没人能接（Claude、Gemini 都冷却）才排队，写「排队中：工具停用」
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  C.writeJSON(path.join(C.STATE, 'cooldown.json'), Object.fromEntries(['claude', 'gemini'].map((e) => [e, { until: Date.now() + HOUR, reason: '测试', job: null, at: Date.now() }])));
  assert.deepEqual(Object.keys(R.cooldowns()).sort(), ['claude', 'gemini']);
  const oOut = zk(['codex', 'write', project, '停用中又没人接']);
  assert.match(oOut, /排队中：工具停用/);
  const oid = oOut.match(/工单号：(\S+)/)[1];
  assert.deepEqual([C.getJob(oid).status, C.getJob(oid).queueReason, C.getJob(oid).statusNote], ['queued', 'off', '排队中：工具停用']);
  assert.match(zk(['pause']), /排队中（工具停用，1 项）/);
  assert.match(zk(['stop', oid]), /已取消排队中的工单/);
});

test('启用：没手动改过的换回原来的，改过的和删掉的跳过；--keep 只启用不换回', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T, P } = await load(f);
  assert.throws(() => T.engineOn('codex'), /Codex 没有停用/);
  // 后端大师原来设了「额度快用完时交给 Claude」：换到 Claude 后这项和新工具相同被去掉，启用换回时要补回来
  C.saveRoles(C.loadRoles().map((r) => (r.id === 'backend' ? { ...r, onLow: 'claude' } : r)));
  const original = C.loadRoles();
  T.engineOff('codex');
  assert.equal(role(C, 'backend').onLow, undefined);
  assert.equal(C.enginesOff().codex.changed.find((c) => c.id === 'backend').onLow, 'claude');
  // 停用期间：核查员手动换成 Gemini，调研员删掉
  T.assignRole('checker', { engine: 'gemini' });
  C.saveRoles(C.loadRoles().filter((r) => r.id !== 'research'));

  const dry = T.engineOn('codex', { dryRun: true });
  assert.deepEqual(dry.restored.map((c) => c.id).sort(), ['backend', 'cfo', 'reviewer']);
  assert.ok(C.enginesOff().codex, 'dry-run 不启用');

  const r = T.engineOn('codex');
  assert.deepEqual(r.restored.map((c) => c.id).sort(), ['backend', 'cfo', 'reviewer']);
  const back = r.restored.find((c) => c.id === 'backend');
  assert.deepEqual([back.from.engine, back.to.engine], ['claude', 'codex'], 'from 是现在的，to 是换回去的');
  assert.deepEqual(r.skipped.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'checker', name: '核查员', why: '之后手动改过' },
    { id: 'research', name: '调研员', why: '职位已经删了' },
  ]);
  for (const id of ['backend', 'reviewer', 'cfo']) assert.deepEqual(pick(role(C, id)), pick(original.find((x) => x.id === id)), id);
  assert.equal(role(C, 'backend').onLow, 'claude', '「额度快用完时」补回来了');
  assert.equal(role(C, 'checker').engine, 'gemini', '手动改过的不动');
  assert.deepEqual(C.enginesOff(), {});
  assert.equal(P.pauseState('codex').paused, false);
  const backup = T.listPlans()[0];
  assert.deepEqual([backup.name, backup.auto, backup.id], ['启用 Codex 之前', 'before-apply', r.plan]);
  assert.deepEqual(r.backup, { id: backup.id, name: '启用 Codex 之前' });
  assert.equal(backup.assign.backend.engine, 'claude', '换回之前的分工存了一份，能撤回');

  // --keep：只启用，职位保持现在的；什么都没换回，不存备份（backup 为 null）
  T.engineOff('codex');
  const plansBefore = T.listPlans().length;
  const out = f.zk(['engine', 'on', 'codex', '--keep']);
  assert.match(out, /已启用 Codex。职位保持现在的分工。/);
  assert.doesNotMatch(out, /自动存成了/);
  assert.equal(role(C, 'backend').engine, 'claude');
  assert.deepEqual(C.enginesOff(), {});
  assert.equal(T.listPlans().length, plansBefore);
  T.engineOff('codex');
  assert.equal(T.engineOn('codex', { restore: false }).backup, null);
});

test('连着停用两家再启用：两次换人连成一条，不管先启用哪家，三家都开后每个职位回到最早的设置', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T } = await load(f);
  const snapshot = () => Object.fromEntries(C.loadRoles().map((r) => [r.id, pick(r)]));
  const original = snapshot();
  for (const order of [['codex', 'claude'], ['claude', 'codex']]) {
    T.engineOff('codex');
    assert.equal(role(C, 'backend').engine, 'claude');
    T.engineOff('claude');
    assert.deepEqual(pick(role(C, 'backend')), { engine: 'gemini', mode: 'write', model: 'gemini-4-neon-xhigh' });
    assert.deepEqual(pick(role(C, 'sage')), { engine: 'gemini', mode: 'consult', model: 'gemini-4-neon-xhigh' });
    // Codex 那条的 to 改成了 Gemini，Claude 这次的记录里不再重复记后端大师
    const off = C.enginesOff();
    const link = off.codex.changed.find((c) => c.id === 'backend');
    assert.deepEqual([link.from.engine, link.to.engine], ['codex', 'gemini']);
    assert.equal(off.claude.changed.some((c) => c.id === 'backend'), false);
    assert.deepEqual(off.claude.changed.map((c) => c.id), ['sage']);

    const firstOn = T.engineOn(order[0]);
    assert.deepEqual(firstOn.skipped, [], `先启用 ${order[0]}：没有被当成「手动改过」的`);
    if (order[0] === 'codex') assert.equal(role(C, 'backend').engine, 'codex');
    else assert.deepEqual([role(C, 'sage').engine, role(C, 'backend').engine], ['claude', 'gemini']);
    T.engineOn(order[1]);
    assert.deepEqual(snapshot(), original, order.join(' → '));
    assert.deepEqual(C.enginesOff(), {});
  }

  // 换回的设置用的那家还停着：按换人规则换到开着的家，记进那家的停用记录，以后启用它时再换回
  T.assignRole('sage', { engine: 'gemini' });
  const sageOrig = original.sage;
  const sageNow = pick(role(C, 'sage'));
  C.writeJSON(C.ENGINES_OFF_FILE, {
    codex: { at: 1, plan: null, changed: [{ id: 'sage', name: '大贤者', from: sageOrig, to: sageNow }] },
    claude: { at: 1, plan: null, changed: [] },
  });
  const on = T.engineOn('codex');
  assert.deepEqual(on.restored, [], '换到的正好是现在这家，不用动');
  assert.deepEqual(pick(role(C, 'sage')), sageNow);
  assert.deepEqual(C.enginesOff().claude.changed, [{ id: 'sage', name: '大贤者', from: sageOrig, to: sageNow }]);
  T.engineOn('claude');
  assert.deepEqual(pick(role(C, 'sage')), sageOrig);
});

test('不能全停、不能换到停用的工具、主控不能换；need-mode、给了干活方式、版本对不上', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T } = await load(f);

  assert.throws(() => T.engineOff('openai'), /请指定 claude、codex 或 gemini/);
  T.engineOff('codex');
  assert.throws(() => T.engineOff('codex'), /Codex 已经停用了/);
  T.engineOff('gemini');
  // Gemini 的职位按规则换到 Claude（Codex 已停用）
  assert.deepEqual(pick(role(C, 'ideas')), { engine: 'claude', mode: 'plan', model: OPUS, effort: 'high' });
  assert.deepEqual(pick(role(C, 'copywriter')), { engine: 'claude', mode: 'copy', model: OPUS, effort: 'high' });
  assert.throws(() => T.engineOff('claude'), (e) => e.status === 400 && e.message === '至少要留一家工具开着');
  assert.throws(() => T.engineOff('claude', { dryRun: true }), /至少要留一家工具开着/);
  assert.deepEqual(Object.keys(C.enginesOff()).sort(), ['codex', 'gemini']);

  // 换到停用的工具
  assert.throws(() => T.assignRole('ideas', { engine: 'gemini' }), /Antigravity 停用中，先启用再换/);
  assert.match(failOut(() => f.zk(['role', 'set', '点子王', 'codex'])), /Codex 停用中，先启用再换/);
  T.engineOn('gemini', { restore: false });

  // 主控是主控对话本身
  assert.throws(() => T.assignRole('pm', { engine: 'gemini' }), /项目经理是主控对话本身，只能用 Claude Code/);
  assert.equal(role(C, 'pm').engine, 'claude');

  // 主控处理的职位换到 Gemini：没给干活方式 → need-mode
  assert.throws(() => T.assignRole('designer', { engine: 'gemini' }),
    (e) => e.status === 400 && e.code === 'need-mode' && e.message === '换成 Antigravity 要选一种干活方式' && !e.modes.includes('self') && e.modes.includes('write'));
  assert.match(failOut(() => f.zk(['role', 'set', '前端设计师', 'gemini'])), /换成 Antigravity 要选一种干活方式：加 --mode，可选 .*write（写代码）/);
  // 给了干活方式：默认模型，Gemini 不带思考强度
  const r = T.assignRole('designer', { engine: 'gemini', mode: 'copy' });
  assert.deepEqual(r.changed.to, { engine: 'gemini', mode: 'copy', model: 'gemini-4-neon-high' });
  assert.deepEqual(pick(role(C, 'designer')), { engine: 'gemini', mode: 'copy', model: 'gemini-4-neon-high' });
  assert.equal(role(C, 'designer').name, '前端设计师');
  assert.equal(r.version, C.rolesVersion());
  // 给了模型和思考强度照用
  T.assignRole('sage', { engine: 'claude', model: 'claude-sonnet-5-5', effort: 'max' });
  assert.deepEqual(pick(role(C, 'sage')), { engine: 'claude', mode: 'consult', model: 'claude-sonnet-5-5', effort: 'max' });
  // 命令行
  assert.match(f.zk(['role', 'set', '点子王', 'claude']), /「点子王」换好了：.* → Claude Code · Opus 5\.5 \/ high（独立方案）/);
  assert.throws(() => T.assignRole('ideas', { engine: 'claude', mode: 'fly' }), /不认识的干活方式/);

  // 版本对不上（页面拿的旧表）：RolesChangedError，什么都不改
  const v = C.rolesVersion();
  assert.throws(() => T.assignRole('ideas', { engine: 'gemini' }, { version: 'old-version' }), (e) => e instanceof C.RolesChangedError && e.status === 409);
  assert.equal(C.rolesVersion(), v);
  const ok = T.assignRole('ideas', { engine: 'gemini' }, { version: v });
  assert.equal(ok.changed.to.model, 'gemini-4-neon-xhigh');
});

test('团队方案：存、同名覆盖、套用（自动备份、停用的跳过、dry-run 不写）、删、自动存的最多 5 份', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T } = await load(f);
  assert.throws(() => T.savePlan('  '), /方案名要 1～20 个字/);
  assert.throws(() => T.savePlan('字'.repeat(21)), /方案名要 1～20 个字/);

  const base = T.savePlan('默认');
  assert.equal(base.auto, null);
  T.assignRole('backend', { engine: 'claude' });
  T.assignRole('reviewer', { engine: 'gemini' });
  const allClaude = T.savePlan('省 Codex');
  assert.deepEqual(allClaude.assign.backend, { engine: 'claude', mode: 'write', model: OPUS, effort: 'xhigh' });
  // 同名覆盖：方案号不变，只有一份
  const again = T.savePlan('省 Codex');
  assert.equal(again.id, allClaude.id);
  assert.equal(T.listPlans().filter((p) => p.name === '省 Codex').length, 1);

  // dry-run：只看会换哪些
  const v = C.rolesVersion();
  const dry = T.applyPlan('默认', { dryRun: true });
  assert.deepEqual(dry.changed.map((c) => c.id).sort(), ['backend', 'reviewer']);
  assert.equal(C.rolesVersion(), v);
  assert.equal(T.listPlans().length, 2);

  // 套用：先自动存一份「套用「默认」之前」
  const r = T.applyPlan('默认');
  assert.deepEqual(r.changed.map((c) => c.id).sort(), ['backend', 'reviewer']);
  assert.equal(role(C, 'backend').engine, 'codex');
  assert.equal(role(C, 'reviewer').engine, 'codex');
  assert.deepEqual([r.backup.name, T.listPlans()[0].auto], ['套用「默认」之前', 'before-apply']);
  assert.equal(T.listPlans()[0].assign.backend.engine, 'claude');
  // 撤回（套用自动存的那份）：备份叫「撤回之前」，再撤回一次也不套娃
  const undo = T.applyPlan(r.backup.id);
  assert.equal(undo.backup.name, '撤回之前');
  assert.equal(role(C, 'backend').engine, 'claude');
  const redo = T.applyPlan(undo.backup.id);
  assert.equal(redo.backup.name, '撤回之前');
  assert.equal(role(C, 'backend').engine, 'codex');
  assert.ok(T.listPlans().every((p) => !/之前」?之前/.test(p.name)), T.listPlans().map((p) => p.name).join('、'));
  // 和现在一样再套一次：没有改动、不再存备份
  const same = T.applyPlan(base.id);
  assert.deepEqual([same.changed, same.backup], [[], null]);

  // Codex 停用中套用：用 Codex 的职位跳过
  T.engineOff('codex');
  const off = T.applyPlan('默认');
  assert.deepEqual(off.changed, []);
  assert.ok(off.skipped.some((s) => s.id === 'backend' && s.why === 'Codex 停用中'), JSON.stringify(off.skipped));
  assert.equal(role(C, 'backend').engine, 'claude');
  T.engineOn('codex');

  // 主控不跟着方案换：手改方案文件让 pm 用 Gemini，也不动
  const plans = C.readJSON(T.PLANS_FILE);
  plans.find((p) => p.id === base.id).assign.pm = { engine: 'gemini', mode: 'consult', model: 'gemini-4-neon-xhigh' };
  C.writeJSON(T.PLANS_FILE, plans);
  T.applyPlan('默认');
  assert.equal(role(C, 'pm').engine, 'claude');

  // 命令行
  assert.match(f.zk(['plan']), /省 Codex（plan-/);
  assert.match(f.zk(['plan', 'apply', '省 Codex', '--dry-run']), /套用「省 Codex」会换这些职位/);
  assert.match(f.zk(['plan', 'apply', '省 Codex']), /已套用「省 Codex」，换了这些职位：[\s\S]*套用前的分工自动存成了「套用「省 Codex」之前」/);
  assert.equal(role(C, 'backend').engine, 'claude');

  // 自动存的最多 5 份，手存的不受影响
  for (let i = 0; i < 6; i++) T.applyPlan(i % 2 ? '省 Codex' : '默认');
  const list = T.listPlans();
  assert.equal(list.filter((p) => p.auto).length, T.MAX_AUTO_PLANS);
  assert.deepEqual(list.filter((p) => !p.auto).map((p) => p.name).sort(), ['默认', '省 Codex'].sort());
  assert.ok(list.every((p, i) => i === 0 || list[i - 1].at >= p.at), '新的在前');

  // 删
  T.deletePlan('默认');
  assert.equal(T.findPlan('默认'), null);
  assert.throws(() => T.deletePlan('默认'), /没有这个团队方案/);
  assert.match(f.zk(['plan', 'delete', '省 Codex']), /已删掉团队方案「省 Codex」/);
  assert.throws(() => T.applyPlan('省 Codex'), /没有这个团队方案/);

  // 停用记录引用着的那份（停用前存的）不算进 5 个名额、也不删，启用时还要靠它
  T.engineOff('codex');
  const offPlan = C.enginesOff().codex.plan;
  T.assignRole('designer', { engine: 'gemini', mode: 'copy' });
  T.savePlan('甲方案');
  T.assignRole('designer', { engine: 'claude', mode: 'self' });
  T.savePlan('乙方案');
  for (let i = 0; i < 2 * T.MAX_AUTO_PLANS; i++) assert.ok(T.applyPlan(i % 2 ? '乙方案' : '甲方案').backup);
  const autos = T.listPlans().filter((p) => p.auto);
  assert.ok(autos.some((p) => p.id === offPlan), '停用前存的那份还在');
  assert.equal(autos.filter((p) => p.id !== offPlan).length, T.MAX_AUTO_PLANS);
});

test('首席财务官换成 Claude Code 只读也能出报表：单号 cc- 开头，不带 General 读权限；交回包在 ```json 里也能读；会议席位跟着换', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { T } = await load(f);
  const fake = installFakeEngines(f);
  f.config({ claude: { command: fake.claude }, codex: { command: fake.codex }, gemini: { command: fake.gemini } });
  const fin = path.join(C.STATE, 'finance');
  fs.mkdirSync(fin, { recursive: true });

  T.assignRole('cfo', { engine: 'claude' });
  assert.deepEqual(pick(role(C, 'cfo')), { engine: 'claude', mode: 'read', model: OPUS, effort: 'high' });
  // 报表外派任务的单号按职位现在的工具：前缀对不上（还当它是 Codex）拒绝
  assert.match(failOut(() => f.zk(['role', '首席财务官', fin, '出报表'], undefined, { ZK_FINANCE_JOB: 'cx-1207-100000-abcd' })), /报表职位或外派任务参数不正确/);
  const id = 'cc-1207-100000-abcd';
  f.zk(['role', '首席财务官', fin, '出报表'], undefined, { ZK_FINANCE_JOB: id });
  assert.equal(await until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status, 8000), 'done');
  const job = C.getJob(id);
  assert.deepEqual([job.kind, job.source, job.cwd], ['claude', 'finance', fin]);
  const call = fake.readCalls('claude')[0];
  assert.ok(call, 'Claude Code 被调用了');
  assert.equal(call.args.includes('--add-dir'), false, '出报表的不加 General 的读权限');
  assert.equal(fake.readCalls('codex').length, 0);

  // Claude、Gemini 交回的 JSON：整段、围栏里、前后带话都能读
  const FT = await import(pathToFileURL(path.join(f.home, 'lib/finance-text.mjs')));
  assert.deepEqual(FT.parseReply(C.readText(C.jobResult(id))), { mood: '平稳', n: 3 });
  assert.deepEqual(FT.parseReply('{"a":1}'), { a: 1 });
  assert.deepEqual(FT.parseReply('这是结果：{"a":{"b":2}} 完'), { a: { b: 2 } });
  assert.equal(FT.parseReply('没有 JSON'), null);
  assert.equal(FT.parseReply('[1,2]'), null);
  // 文案高手换成 Claude 的文案方式也能出报表，单号 cc-
  T.assignRole('copywriter', { engine: 'claude' });
  const cid = 'cc-1207-100001-abcd';
  f.zk(['role', '文案高手', fin, '写文字'], undefined, { ZK_FINANCE_JOB: cid });
  assert.equal(await until(() => C.getJob(cid)?.status !== 'running' && C.getJob(cid)?.status, 8000), 'done');
  assert.equal(C.getJob(cid).kind, 'claude');
  // 换成写代码的方式不能出报表
  T.assignRole('copywriter', { engine: 'claude', mode: 'write' });
  assert.match(failOut(() => f.zk(['role', '文案高手', fin, '写文字'], undefined, { ZK_FINANCE_JOB: 'cc-1207-100002-abcd' })), /报表职位或外派任务参数不正确/);

  // 停用前就开着的会：下一次起席位前当场换人，清掉会话号，不再起 Codex
  const dir = path.join(f.home, 'avatars');
  fs.mkdirSync(dir);
  for (const file of ['ai-chatgpt-backend.webp', 'ai-claude-backend.webp', 'ai-claude.webp']) fs.writeFileSync(path.join(dir, file), file);
  C.writeJSON(path.join(dir, 'library.json'), { 'ai-claude.webp': { engine: 'claude' } });
  const M = await import(pathToFileURL(path.join(f.home, 'lib/meeting.mjs')));
  const early = M.getMeeting(M.startMeeting({ project: null, topic: '早开的会', brief: '前情' }).id);
  const earlyBackend = early.meta.seats.find((x) => x.seat === 'backend');
  assert.equal(earlyBackend.engine, 'codex');
  assert.equal(earlyBackend.image, 'ai-chatgpt-backend.webp');
  Object.assign(earlyBackend, { sessionId: 'codex-meeting-session', lastSeenSeq: 3 });
  T.engineOff('codex');
  assert.equal(early.swapIfOff(earlyBackend, C.loadConfig()), true);
  assert.equal(earlyBackend.image, 'ai-claude-backend.webp');
  assert.deepEqual([earlyBackend.engine, earlyBackend.model, earlyBackend.effort, earlyBackend.sessionId, earlyBackend.lastSeenSeq, earlyBackend.swappedFrom, earlyBackend.swapNote],
    ['claude', OPUS, null, null, 0, 'codex', 'Codex 停用中，这次换 Claude Code 来坐']);
  assert.equal(M.commandFor(earlyBackend, { text: '发言', images: [] }, C.loadConfig()).cmd, fake.claude, '起的是 Claude Code');
  assert.equal(early.swapIfOff(earlyBackend, C.loadConfig()), false, '已经换过的不再换');
  assert.equal(early.swapIfOff(early.meta.seats.find((x) => x.seat === 'ideas'), C.loadConfig()), false, 'Antigravity 的席位不动');

  // 停用之后开的会：后端代表（写代码）和把关代表（审查）一开始就换 Claude 坐，席位上写明
  const meta = M.startMeeting({ project: '甲', topic: '议题', brief: '前情' });
  const seat = (s) => meta.seats.find((x) => x.seat === s);
  for (const s of ['backend', 'gate']) {
    assert.deepEqual([seat(s).engine, seat(s).model, seat(s).swappedFrom, seat(s).swapNote], ['claude', OPUS, 'codex', 'Codex 停用中，这次换 Claude Code 来坐'], s);
  }
  assert.equal(seat('backend').image, 'ai-claude-backend.webp');
  assert.equal(seat('gate').image, 'ai-claude.webp');
  assert.equal(seat('ideas').engine, 'gemini');
  assert.equal(seat('ideas').swappedFrom, undefined);
  assert.equal(seat('pm').engine, 'claude');
});

test('网页接口：/api/state 带 enginesOff 和 teamPlans；停用 dry-run 和真停用；单个职位换人 need-mode、版本对不上；方案存、套用、删', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const request = await api(f);

  const s0 = await request('/api/state');
  assert.equal(s0.code, 200);
  assert.deepEqual([s0.body.enginesOff, s0.body.teamPlans], [{}, []]);

  // dry-run：只有 ok、engine、changed，不写
  const v0 = C.rolesVersion();
  const dry = await request('/api/engines/off', 'POST', { engine: 'codex', dryRun: true });
  assert.equal(dry.code, 200);
  assert.deepEqual(Object.keys(dry.body).sort(), ['changed', 'engine', 'ok']);
  const backend = dry.body.changed.find((c) => c.id === 'backend');
  assert.deepEqual(backend, { id: 'backend', name: '后端大师',
    from: { engine: 'codex', mode: 'write', model: 'gpt-6.3-astra', effort: 'xhigh' }, to: { engine: 'claude', mode: 'write', model: OPUS, effort: 'xhigh' } });
  assert.equal(C.rolesVersion(), v0);
  assert.deepEqual(C.enginesOff(), {});

  // 真停用
  const off = await request('/api/engines/off', 'POST', { engine: 'codex' });
  assert.equal(off.code, 200);
  assert.equal(off.body.ok, true);
  assert.equal(off.body.engine, 'codex');
  assert.ok(off.body.enginesOff.codex);
  assert.equal(off.body.teamPlans[0].auto, 'engine-off');
  assert.equal(off.body.version, C.rolesVersion());
  const pageBackend = off.body.roles.find((r) => r.id === 'backend');
  assert.deepEqual([pageBackend.engine, pageBackend.engineLabel, pageBackend.modeLabel], ['claude', 'Claude Code', '写代码']);
  assert.equal(pageBackend.readOnly, false, '和 /api/state 的 roles 同样形状');
  assert.equal((await request('/api/engines/off', 'POST', { engine: 'codex' })).code, 400);
  const all = await request('/api/engines/off', 'POST', { engine: 'gemini' });
  assert.equal(all.code, 200);
  const last = await request('/api/engines/off', 'POST', { engine: 'claude' });
  assert.deepEqual([last.code, last.body.error], [400, '至少要留一家工具开着']);
  const s1 = await request('/api/state');
  assert.deepEqual(Object.keys(s1.body.enginesOff).sort(), ['codex', 'gemini']);
  assert.equal(s1.body.pauses.codex.window, 'off');
  assert.ok(s1.body.teamPlans.every((p) => 'id' in p && 'name' in p && 'at' in p && 'auto' in p && 'assign' in p));

  // 启用 Gemini（换回）
  const on = await request('/api/engines/on', 'POST', { engine: 'gemini' });
  assert.equal(on.code, 200);
  assert.ok(on.body.restored.some((c) => c.id === 'ideas' && c.to.engine === 'gemini'));
  assert.deepEqual(on.body.skipped, []);
  assert.equal(on.body.backup.name, '启用 Antigravity 之前');
  assert.equal(on.body.teamPlans[0].id, on.body.backup.id);
  assert.deepEqual(Object.keys(on.body.enginesOff), ['codex']);
  assert.equal((await request('/api/engines/on', 'POST', { engine: 'gemini' })).code, 400);
  // 解除暂停不等于启用
  const resume = await request('/api/pause/resume', 'POST', { engine: 'codex' });
  assert.equal(resume.code, 400);
  assert.match(resume.body.error, /Codex 是停用的，要用先启用/);

  // 单个职位换人
  const need = await request('/api/roles/assign', 'POST', { id: 'designer', engine: 'gemini' });
  assert.equal(need.code, 400);
  assert.deepEqual([need.body.code, need.body.error], ['need-mode', '换成 Antigravity 要选一种干活方式']);
  assert.ok(Array.isArray(need.body.modes) && need.body.modes.includes('copy') && !need.body.modes.includes('self'));
  const v1 = C.rolesVersion();
  const stale = await request('/api/roles/assign', 'POST', { id: 'designer', engine: 'gemini', mode: 'copy', version: 'old' });
  assert.equal(stale.code, 409);
  assert.equal(C.rolesVersion(), v1);
  const assigned = await request('/api/roles/assign', 'POST', { id: 'designer', engine: 'gemini', mode: 'copy', version: v1 });
  assert.equal(assigned.code, 200);
  assert.deepEqual(Object.keys(assigned.body).sort(), ['ok', 'roles', 'version']);
  assert.equal(assigned.body.roles.find((r) => r.id === 'designer').model, 'gemini-4-neon-high');
  assert.equal(assigned.body.version, C.rolesVersion());
  assert.equal((await request('/api/roles/assign', 'POST', { id: 'pm', engine: 'gemini' })).code, 400);
  assert.equal((await request('/api/roles/assign', 'POST', { id: 'backend', engine: 'codex' })).code, 400, 'Codex 停用中');

  // 方案
  assert.equal((await request('/api/team-plans', 'POST', { name: '' })).code, 400);
  const saved = await request('/api/team-plans', 'POST', { name: '白天' });
  assert.equal(saved.code, 200);
  const plan = saved.body.teamPlans.find((p) => p.name === '白天');
  assert.ok(plan && plan.auto === null);
  await request('/api/roles/assign', 'POST', { id: 'designer', engine: 'claude', mode: 'self' });
  const dryApply = await request('/api/team-plans/apply', 'POST', { id: plan.id, dryRun: true });
  assert.deepEqual(Object.keys(dryApply.body).sort(), ['changed', 'ok', 'skipped']);
  assert.deepEqual(dryApply.body.changed.map((c) => c.id), ['designer']);
  const applied = await request('/api/team-plans/apply', 'POST', { id: plan.id });
  assert.equal(applied.code, 200);
  assert.deepEqual(applied.body.changed.map((c) => c.id), ['designer']);
  assert.equal(applied.body.roles.find((r) => r.id === 'designer').engine, 'gemini');
  assert.equal(applied.body.teamPlans[0].name, '套用「白天」之前');
  assert.deepEqual(applied.body.backup, { id: applied.body.teamPlans[0].id, name: '套用「白天」之前' });
  assert.equal(applied.body.version, C.rolesVersion());
  // 什么都没换：backup 为 null，也不存
  const again = await request('/api/team-plans/apply', 'POST', { id: plan.id });
  assert.deepEqual([again.code, again.body.changed, again.body.backup], [200, [], null]);
  assert.equal(again.body.teamPlans.length, applied.body.teamPlans.length);
  // 撤回（套用自动存的那份）：备份叫「撤回之前」
  const undo = await request('/api/team-plans/apply', 'POST', { id: applied.body.backup.id });
  assert.deepEqual([undo.code, undo.body.backup.name], [200, '撤回之前']);
  assert.equal(undo.body.roles.find((r) => r.id === 'designer').engine, 'claude');
  await request('/api/team-plans/apply', 'POST', { id: plan.id });
  const del = await request('/api/team-plans/delete', 'POST', { id: plan.id });
  assert.equal(del.code, 200);
  assert.equal(del.body.teamPlans.some((p) => p.id === plan.id), false);
  assert.equal((await request('/api/team-plans/delete', 'POST', { id: plan.id })).code, 400);
});
