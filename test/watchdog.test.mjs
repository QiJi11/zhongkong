import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { api, fixture, until } from './fixture.mjs';

// 假的 Codex：第一次跑先报会话号再一直不出声（被看门狗停掉）；续接（resume）时交回结果
const FAKE_CODEX = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  "console.error(JSON.stringify({ type: 'thread.started', thread_id: 'fake-session' }));",
  "if (args.includes('resume')) { fs.writeFileSync(args[args.indexOf('-o') + 1], '重来后交回的结果'); process.exit(0); }",
  'setTimeout(() => {}, 6000);',
].join('\n');

async function stallFixture(t) {
  const f = await fixture(t);
  const fake = path.join(f.home, 'fake-codex');
  fs.writeFileSync(fake, FAKE_CODEX, { mode: 0o755 });
  f.config({ watchdog: { jobSilentMin: 0.01 }, codex: { command: fake } });
  const dispatch = (task) => f.zk(['role', 'research', f.project, task]).match(/工单号：(\S+)/)[1];
  return { ...f, dispatch };
}

test('zk wait 遇到看门狗自动重来，接着等重来的那一单，打印最后一单的结果并说明重来过', async (t) => {
  const { C, zk, dispatch } = await stallFixture(t);
  const id = dispatch('会卡住的活');
  const out = zk(['wait', id]);
  const orig = C.getJob(id);
  assert.equal(orig.status, 'stopped');
  assert.equal(orig.retrying, undefined);
  const retry = C.getJob(orig.retriedBy);
  assert.deepEqual([retry.parent, retry.autoRetry, retry.status], [id, true, 'done']);
  assert.match(out, new RegExp(`^注意：${id} 中途卡住，自动重来过一次（${id} → ${retry.id}），下面是最后一单的结果。`));
  assert.match(out, new RegExp(`工单 ${retry.id}｜`));
  assert.match(out, /----- 回复 -----\n重来后交回的结果/);
  // zk result 原单也看得到重来到哪一单了
  assert.match(zk(['result', id]), new RegExp(`中途卡住，自动重来了：${retry.id}`));
});

test('自动重来启动不了：原单和 zk wait 的输出写明原因，并报告给你', async (t) => {
  const { C, H, zk, project, dispatch } = await stallFixture(t);
  // 同一个会话上已经有一单在跑：自动重来要让路
  C.saveJob({ id: 'cx-busy', kind: 'codex', mode: 'read', project: '甲', cwd: project, status: 'running', pid: process.pid,
    sessionId: 'fake-session', started: C.now(), warnings: [] });
  const id = dispatch('会卡住的活');
  const out = zk(['wait', id]);
  const orig = C.getJob(id);
  assert.deepEqual([orig.status, orig.retriedBy, orig.retrying, orig.retryError], ['stopped', undefined, undefined, 'cx-busy 还在跑，等它结束']);
  assert.ok(orig.warnings.includes('自动重来没能启动：cx-busy 还在跑，等它结束'));
  assert.match(out, new RegExp(`^注意：${id} 中途卡住，自动重来没能启动：cx-busy 还在跑，等它结束`));
  assert.equal(C.readJobs().filter((j) => j.parent === id).length, 0);
  assert.deepEqual(C.listInbox().map((i) => i.key), [`watchdog:${id}`]);
  assert.deepEqual(H.historyEvents().filter((e) => e.event === 'watchdog' && e.job === id).map((e) => e.action), ['report']);
});

test('同一个会话或工作树同一时间只许一单在跑：命令行和接口都拒绝，接口回 409 和在跑的那一单', async (t) => {
  const f = await fixture(t);
  const { C, root, project, config, zk } = f;
  const fake = path.join(f.home, 'fake-codex');
  fs.writeFileSync(fake, "#!/usr/bin/env node\nconst a = process.argv.slice(2);\nrequire('node:fs').writeFileSync(a[a.indexOf('-o') + 1], '好');\n", { mode: 0o755 });
  config({ codex: { command: fake } });
  const tree = path.join(root, '工作树');
  fs.mkdirSync(tree);
  const base = { kind: 'codex', mode: 'read', project: '甲', cwd: project, model: 'm', started: C.now(), warnings: [] };
  C.saveJob({ ...base, id: 'cx-old', status: 'done', sessionId: 'S1' });
  C.saveJob({ ...base, id: 'cx-tree', mode: 'write', status: 'done', sessionId: 'S2', worktree: tree });
  // 在跑的：一单续接着 S1，一单在同一个工作树上
  C.saveJob({ ...base, id: 'cx-run1', status: 'running', pid: process.pid, resumeSession: 'S1', sessionId: 'S1' });
  C.saveJob({ ...base, id: 'cx-run2', mode: 'write', status: 'running', pid: process.pid, sessionId: 'S9', worktree: tree });
  const refuse = (id) => {
    try {
      zk(['codex', 'resume', id, '再补一句']);
    } catch (e) {
      return e.stderr;
    }
    assert.fail('应当拒绝');
  };
  assert.match(refuse('cx-old'), /cx-run1 还在跑，等它结束/);
  assert.match(refuse('cx-tree'), /cx-run2 还在跑，等它结束/);
  assert.match(refuse('cx-run1'), /cx-run1 还在跑，等它结束再追加/);
  const request = await api(f);
  assert.deepEqual(await request('/api/jobs/cx-old/resume', 'POST', { text: '再补一句' }), { code: 409, body: { error: 'cx-run1 还在跑，等它结束', job: 'cx-run1' } });
  assert.deepEqual((await request('/api/jobs/cx-run2/resume', 'POST', { text: '再补一句' })).body.job, 'cx-run2');
  // 别的原因被拒（这里是没有会话号）：回 400，原因当报错给页面显示
  C.saveJob({ ...base, id: 'cx-nosess', status: 'done' });
  const refused = await request('/api/jobs/cx-nosess/resume', 'POST', { text: '再补一句' });
  assert.equal(refused.code, 400);
  assert.match(refused.body.error, /没有记录到会话号/);
  assert.equal(C.readJobs().filter((j) => j.parent).length, 0);
  // 那一单结束了就能续接
  C.updateJob('cx-run1', { status: 'done' });
  const ok = await request('/api/jobs/cx-old/resume', 'POST', { text: '再补一句' });
  assert.deepEqual([ok.code, ok.body.ok], [200, true]);
  const child = C.readJobs().find((j) => j.parent === 'cx-old');
  assert.equal(await until(() => C.getJob(child.id).status === 'done'), true);
});

test('进程已经退出的工单：zk wait 和后台检查共用一个标记和报告，只报告一次；报告出错不影响等待和结果', async (t) => {
  const { C, H, zk } = await fixture(t);
  const dead = { kind: 'codex', mode: 'read', project: '甲', model: 'm', status: 'running', pid: 2147483647, started: C.now(), warnings: [] };
  C.saveJob({ ...dead, id: 'cx-dead', task: '查东西' });
  const out = zk(['wait', 'cx-dead']);
  assert.match(out, /中断（进程不在了）/);
  assert.equal(C.getJob('cx-dead').status, 'lost');
  C.listJobs();
  zk(['wait', 'cx-dead']);
  assert.deepEqual(C.listInbox(true).map((i) => i.key), ['lost:cx-dead']);
  assert.equal(H.historyEvents().filter((e) => e.event === 'watchdog' && e.job === 'cx-dead').length, 1);
  // 后台先发现的，zk wait 不再报告
  C.saveJob({ ...dead, id: 'cx-dead2' });
  C.listJobs();
  zk(['wait', 'cx-dead2']);
  assert.equal(H.historyEvents().filter((e) => e.event === 'watchdog' && e.job === 'cx-dead2').length, 1);
  // 记事件出错（这里把事件文件换成文件夹）：照样标成中断、打印结果
  fs.renameSync(C.EVENTS, C.EVENTS + '.bak');
  fs.mkdirSync(C.EVENTS);
  C.saveJob({ ...dead, id: 'cx-dead3' });
  assert.match(zk(['wait', 'cx-dead3']), /工单 cx-dead3｜Codex 调研｜m｜中断（进程不在了）/);
  assert.equal(C.getJob('cx-dead3').status, 'lost');
});
