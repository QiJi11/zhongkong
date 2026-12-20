// 接力：有人额度用完了换一家接着做；团队共享上下文
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { platformName } from '../lib/platform.mjs';
import { fixture, until, writeCommand } from './fixture.mjs';

// 假的 Codex：写代码时先在副本里留一个半成品，然后报额度用完退出
const FAKE_CODEX = [
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-session' }));",
  "if (args.some((a) => a.includes('workspace-write'))) fs.writeFileSync('half.txt', 'Codex 写了一半');",
  "console.log(JSON.stringify({ type: 'error', message: \"You've hit your usage limit. Try again in 2 hours.\" }));",
  'process.exit(1);',
].join('\n');

// 假的 Claude：每次调用记下参数；能改文件时在副本里接着写；审查时交回 json 代码块
const fakeClaude = (calls) => [
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  "const prompt = process.platform === 'win32' ? fs.readFileSync(0, 'utf8') : args[args.indexOf('-p') + 1];",
  `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, prompt, cwd: process.cwd() }) + '\\n');`,
  "if (args.includes('acceptEdits')) fs.writeFileSync('rest.txt', 'Claude Code 接着写完');",
  "const review = '```json\\n' + JSON.stringify({ summary: '看过了', must_fix: [{ file: 'a.txt', line: 1, problem: '有问题', why: '会出错', fix: '改掉' }], suggestions: [] }) + '\\n```';",
  "const text = prompt.includes('只交回一个 json 代码块') ? review : '## 改了什么\\n- rest.txt：写完了\\n## 测试结果\\n没跑，验收时请跑：node --test\\n## 没做完 / 拿不准的地方\\n还差文档';",
  "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-session' }));",
  "console.log(JSON.stringify({ type: 'result', result: text, is_error: false, usage: { input_tokens: 1, output_tokens: 1 } }));",
].join('\n');

async function setup(t) {
  const f = await fixture(t);
  const { C, home, project } = f;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), '原来的');
  git('add', '-A');
  git('commit', '-qm', '起点');
  const codex = path.join(home, 'fake-codex.mjs');
  const claude = path.join(home, 'fake-claude.mjs');
  const calls = path.join(home, 'claude-calls.jsonl');
  writeCommand(codex, FAKE_CODEX);
  writeCommand(claude, fakeClaude(calls));
  // 写代码的位子默认先找 Gemini：这里的测试测 Claude 接着写，只留 Claude（Gemini 接的在 seats.test.mjs 里测）
  f.config({ failover: { enabled: true, writeOrder: ['claude'] }, codex: { command: codex }, claude: { command: claude, model: 'claude-test' } });
  const R = await import(pathToFileURL(path.join(home, 'lib/relay.mjs')));
  const claudeCalls = () => C.readText(calls).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const settled = async (id) => {
    assert.ok(await until(() => C.getJob(id) && C.getJob(id).status !== 'running', 8000), '未结束：' + id);
    return C.getJob(id);
  };
  return { ...f, git, R, claudeCalls, settled };
}

test('认出额度用完、挑接替的人、取出还剩什么', async (t) => {
  const { R } = await setup(t);
  const q = (s) => R.detectQuota(s);
  assert.deepEqual(q("You've hit your usage limit. Try again in 2 hours."), { reason: '套餐额度用完了', minutes: 120, until: null });
  assert.equal(q('Claude AI usage limit reached|1764633600').until, 1764633600000);
  assert.equal(q('{"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}').reason, '账号额度用完了');
  assert.equal(q('API Error: 402 insufficient balance').reason, '余额不足');
  assert.equal(q('Error: 额度不足，请充值').reason, '额度用完了');
  assert.equal(q('Too Many Requests, retry in 30 minutes').minutes, 30);
  assert.equal(q('TypeError: cannot read properties of undefined'), null);
  // 写代码的位子按 writeOrder 找（三家都能接）；只读的按 order。都要没在冷却、没试过的
  const until = Date.now() + 60000;
  const writeOrder = ['gemini', 'codex', 'claude'];
  assert.equal(R.pickSubstitute({ kind: 'codex', mode: 'write' }, { cool: {}, writeOrder }), 'gemini');
  assert.equal(R.pickSubstitute({ kind: 'codex', mode: 'write' }, { cool: { gemini: { until } }, writeOrder }), 'claude');
  assert.equal(R.pickSubstitute({ kind: 'codex', mode: 'write' }, { cool: { gemini: { until }, claude: { until } }, writeOrder }), null);
  assert.equal(R.pickSubstitute({ kind: 'codex', mode: 'review' }, { cool: {}, order: ['claude', 'codex', 'gemini'] }), 'claude');
  assert.equal(R.pickSubstitute({ kind: 'codex', mode: 'review' }, { cool: { claude: { until } }, order: ['claude', 'codex', 'gemini'] }), 'gemini');
  assert.equal(R.pickSubstitute({ kind: 'claude', mode: 'review', coveringFor: 'codex', failoverTried: ['codex', 'claude'] }, { cool: {}, order: ['claude', 'codex', 'gemini'] }), 'gemini');
  assert.doesNotMatch(R.handoffNote({ kind: 'claude' }, '额度用完了'), /也是替/);
  assert.match(R.handoffNote({ kind: 'gemini', coveringFor: 'claude' }, '额度用完了'), /Antigravity 在做（它也是替 Claude Code 顶上的）/);
  assert.equal(R.openItems('## 改了什么\n- x\n## 没做完 / 拿不准的地方\n无'), '');
  assert.equal(R.openItems('## 没做完 / 拿不准的地方\n还差文档\n和测试'), '还差文档 和测试');
});

test('共享上下文写入时清理 Markdown 和拼接处的标点，保留序号、末句和旧记录', async (t) => {
  const { home } = await fixture(t);
  const R = await import(pathToFileURL(path.join(home, 'lib/relay.mjs')));
  const file = R.contextFile('甲');
  const old = { job: 'cx-old', summary: '原文。', open: '1. **旧记录**' };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(old) + '\n');
  const job = { id: 'cx-1', project: '甲', kind: 'codex', mode: 'write', task: '# 修复 `relay.mjs`', status: 'done', summary: '## **没跑测试**。  ' };
  R.recordContext(job, '## 没做完 / 拿不准的地方\n1. **测试方式**：跑 `node --test`。； ，  \n## 交接\n**看** `test/`。');
  const [first, entry] = R.readContext('甲');
  assert.deepEqual(first, old);
  assert.deepEqual([entry.task, entry.summary, entry.open, entry.handoff], ['修复 relay.mjs', '没跑测试', '1. 测试方式：跑 node --test', '看 test/。']);
  assert.match(R.contextLine(entry), /完成：没跑测试；还剩：1\. 测试方式：跑 node --test；交接：看 test\/。（cx-1）$/);
  const handoff = R.recordContext({ ...job, id: 'cx-2', summary: '已改，' }, '## 交接\n还差文档。');
  assert.match(R.contextLine(handoff), /完成：已改；交接：还差文档。（cx-2）$/);
  assert.equal(R.recordContext({ ...job, id: 'cx-3' }, '## 没做完\n**无**').summary, '没跑测试。');
  assert.equal(R.recordHandoff('甲', { text: '# 进展\n## 1. **检查** `relay.mjs`' }).handoff, '进展 1. 检查 relay.mjs');
  assert.equal(R.recordDecisionRevert('甲', { id: 'd1' }, '撤回了 **修改** `relay.mjs`').text, '撤回了 修改 relay.mjs');
});

test('写代码的额度用完：Claude Code 在同一个副本里接着写，任务图、共享上下文、zk wait 都接上；冷却期间新派的活直接换人', async (t) => {
  const { C, R, zk, project, claudeCalls, settled } = await setup(t);
  C.addTask('甲', { title: '做个功能', who: 'backend' });
  const out = zk(['codex', 'write', project, '做个功能：写两个文件', '--task', 't1'], undefined, { ZK_SESSION: 'main-relay' });
  const id = out.match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(id)?.substitutedBy, 8000), '没换人');
  const orig = C.getJob(id);
  const sub = await settled(orig.substitutedBy);
  assert.deepEqual([orig.status, orig.quota.reason, orig.failingOver], ['failed', '套餐额度用完了', undefined]);
  assert.deepEqual([sub.kind, sub.mode, sub.coveringFor, sub.substituteFor, sub.worktree, sub.role.id, sub.status, sub.model],
    ['claude', 'write', 'codex', id, orig.worktree, 'backend', 'done', 'claude-test']);
  assert.deepEqual([orig.session, sub.session], ['main-relay', 'main-relay']);
  assert.deepEqual(sub.changes.sort(), ['?? half.txt', '?? rest.txt']);
  // 接替的 Claude：只能在副本里改文件、不能跑命令；看得到接替说明、前一位留下的改动和原派活单
  const [call] = claudeCalls();
  assert.equal(fs.realpathSync.native(call.cwd), fs.realpathSync.native(orig.worktree));
  assert.equal(call.args[call.args.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.equal(call.args[call.args.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write,MultiEdit');
  assert.equal(call.args[call.args.indexOf('--disallowedTools') + 1], 'Bash');
  assert.ok(!call.args.includes('--add-dir'));
  const promptOf = (c) => {
    if (platformName() === 'win') {
      assert.equal(c.args[0], '-p');
      assert.ok(c.args[1].startsWith('--'));
      return c.prompt;
    }
    return c.args[c.args.indexOf('-p') + 1];
  };
  const prompt = promptOf(call);
  for (const s of ['不能跑命令时写代码的规矩', '# 接替说明', '「后端大师」这个位子原来由 Codex 在做', '?? half.txt', '# 本次：写代码（接替）', '做个功能：写两个文件'])
    assert.ok(prompt.includes(s), '提示词里没有：' + s);
  // 任务图：两单都挂在 t1 上，接替的做完就待验收
  const task = C.loadTasks('甲').tasks.find((x) => x.id === 't1');
  assert.deepEqual([task.status, task.who, task.jobs], ['review', 'backend', [id, sub.id]]);
  // Codex 冷却到报错里说的两小时后
  const cool = R.cooldowns().codex;
  assert.equal(cool.reason, '套餐额度用完了');
  assert.ok(Math.abs(cool.until - Date.now() - 2 * 3600000) < 60000);
  const ev = C.recentEvents().find((e) => e.event === 'failover');
  assert.deepEqual([ev.job, ev.from, ev.to, ev.newJob, ev.taskId], [id, 'codex', 'claude', sub.id, 't1']);
  // 共享上下文：两条都记下了，接替那条带着还剩什么
  const ctx = R.readContext('甲');
  assert.deepEqual(ctx.map((e) => [e.job, e.status, e.engine, e.coveringFor, e.summary, e.open, e.changes]), [
    [id, 'failed', 'codex', undefined, 'Codex套餐额度用完了', undefined, 1],
    [sub.id, 'done', 'claude', 'codex', 'rest.txt：写完了', '还差文档', 2],
  ]);
  // zk wait 原单：跟到接替那一单，说明换过人
  const waited = zk(['wait', id]);
  assert.match(waited, new RegExp(`^注意：${id} 中途换过人（${id} → ${sub.id}）：Codex套餐额度用完了，换 Claude Code 接着做。`));
  assert.match(waited, /还差文档/);
  assert.match(zk(['result', id]), new RegExp(`Codex套餐额度用完了，换人接着做了：${sub.id}`));
  assert.match(zk(['result', sub.id]), /接替：Claude Code 替 Codex 坐「后端大师」/);
  // 冷却期间再派写代码：直接换 Claude，并且带上共享上下文
  const second = zk(['codex', 'write', project, '第二件事']);
  assert.match(second, /注意：Codex套餐额度用完了（约 1\d\d 分钟后恢复），这一单换 Claude Code 接替来做。/);
  assert.match(second, /已派出：后端大师（写代码（小时工接替））/);
  const j2 = await settled(second.match(/工单号：(\S+)/)[1]);
  assert.deepEqual([j2.kind, j2.coveringFor, j2.status], ['claude', 'codex', 'done']);
  const p2 = promptOf(claudeCalls()[1]);
  assert.match(p2, /# 团队共享上下文（这个项目最近 2 件事/);
  assert.match(p2, /小时工接替后端大师「做个功能：写两个文件」完成：rest\.txt：写完了（改了 2 个文件）；还剩：还差文档/);
  // 接替写的也能采纳
  zk(['adopt', sub.id, '接替写完的功能']);
  for (const n of ['half.txt', 'rest.txt']) assert.ok(fs.existsSync(path.join(project, n)), n);
  // 手动解除冷却
  assert.match(zk(['cooldown']), /Codex：套餐额度用完了，约 1\d\d 分钟后恢复/);
  assert.match(zk(['cooldown', 'clear', 'codex']), /已解除 Codex 的冷却/);
  assert.deepEqual(R.cooldowns(), {});
  // 新开的主控对话：开头带上共享上下文
  const start = JSON.parse(zk(['hook', 'start'], '{"session_id":"main"}'));
  assert.match(start.hookSpecificOutput.additionalContext, /团队共享上下文[\s\S]*小时工接替后端大师/);
});

test('任务这期间被对话 B 用 --take 接走：对话 A 派的那一单额度用完，接替单照常挂上任务，任务还是 B 的', async (t) => {
  const { C, home, zk, project, settled, config } = await setup(t);
  const A = 'aaaa1111-relay', B = 'bbbb2222-relay';
  for (const session of [A, B]) C.writeSessionState({ session, project: '甲', event: 'prompt', t: Date.now() });
  // 这个假 Codex 等到 go 文件出现才报额度用完，好让 B 先把任务接走
  const go = path.join(home, 'go');
  const codex = path.join(home, 'fake-codex-wait.mjs');
  writeCommand(codex, FAKE_CODEX.replace("const args = process.argv.slice(2);",
    `const args = process.argv.slice(2);\nconst end = Date.now() + 8000;\nwhile (!fs.existsSync(${JSON.stringify(go)}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);`));
  config({ failover: { enabled: true, writeOrder: ['claude'] }, codex: { command: codex }, claude: C.loadConfig().claude });
  C.addTask('甲', { title: '做个功能', who: 'backend' });
  const id = zk(['codex', 'write', project, '做个功能', '--task', 't1'], undefined, { ZK_SESSION: A }).match(/工单号：(\S+)/)[1];
  assert.equal(C.loadTasks('甲').tasks[0].session, A);
  zk(['task', 'set', 't1', '--status', 'doing', '--take'], undefined, { ZK_SESSION: B });
  assert.equal(C.loadTasks('甲').tasks[0].session, B);
  fs.writeFileSync(go, '');
  assert.ok(await until(() => C.getJob(id)?.substitutedBy, 8000), '没换人');
  const sub = await settled(C.getJob(id).substitutedBy);
  assert.deepEqual([sub.status, sub.session, sub.taskId], ['done', A, 't1']);
  const task = C.loadTasks('甲').tasks[0];
  assert.deepEqual([task.session, task.jobs], [B, [id, sub.id]]);
  assert.ok(!C.listInbox().some((i) => i.key === `failover:${id}`), '接替失败进了待处理');
});

test('只读的位子：审查由 Claude Code 接着审，结果照常解析；谁都接不了就放进待处理，任务标卡住', async (t) => {
  const { C, R, zk, project, claudeCalls, settled, config } = await setup(t);
  fs.writeFileSync(path.join(project, 'a.txt'), '改过的');
  const id = zk(['codex', 'review', project, '看看这次改动']).match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(id)?.substitutedBy, 8000), '没换人');
  const sub = await settled(C.getJob(id).substitutedBy);
  assert.deepEqual([sub.kind, sub.mode, sub.coveringFor, sub.role.id, sub.status, sub.mustFix, sub.suggestions], ['claude', 'review', 'codex', 'reviewer', 'done', 1, 0]);
  const call = claudeCalls()[0];
  assert.ok(call.args.includes('--add-dir') && !call.args.includes('acceptEdits'));
  assert.equal(call.args[call.args.indexOf('--disallowedTools') + 1], 'Edit');
  assert.match(C.readText(C.jobResult(sub.id)), /有问题/);
  // Claude 也在冷却、只许 Claude 接：没人能接
  R.setCooldown('claude', { until: Date.now() + 3600000, reason: '套餐额度用完了' });
  R.clearCooldown('codex');
  config({ failover: { enabled: true, order: ['claude'] }, codex: { command: C.loadConfig().codex.command }, claude: C.loadConfig().claude });
  C.addTask('甲', { title: '查资料', who: 'research' });
  const lone = zk(['role', 'research', project, '查一下', '--task', 't1']).match(/工单号：(\S+)/)[1];
  const j = await settled(lone);
  assert.ok(await until(() => C.listInbox().some((i) => i.key === `failover:${lone}`), 5000), '没进待处理');
  assert.deepEqual([j.status, j.substitutedBy, C.loadTasks('甲').tasks[0].status], ['failed', undefined, 'blocked']);
  assert.equal(C.listInbox().find((i) => i.key === `failover:${lone}`).title, '调研员套餐额度用完了，没人能接着做');
});
