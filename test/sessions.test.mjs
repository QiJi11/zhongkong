// 多个主控共用一个项目，所有命令都在 fixture 的独立目录里运行。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fixture, until } from './fixture.mjs';

const A = '2e21b76f-aaaa';
const B = '37d4e961-bbbb';
const start = ['task', 'set', 't1', '--status', 'doing'];
const state = (session, extra) => ({ session, project: '甲', event: 'prompt', t: Date.now(), ...extra });
const list = ['task', 'list'];

function command(f, session, args) {
  const env = { ...f.env };
  if (session != null) env.ZK_SESSION = session;
  return spawnSync(process.execPath, [path.join(f.home, 'lib/zk.mjs'), ...args], { cwd: f.project, env, encoding: 'utf8' });
}

test('每次前台 start 都能导出清洗后的对话号，同一行只写一次，后台不写', async (t) => {
  const { root, home, zk, C, env, project } = await fixture(t);
  const file = path.join(root, 'shell.env');
  const hook = (input, extra) => zk(['hook', 'start'], JSON.stringify(input), { CLAUDE_ENV_FILE: file, ...extra });
  hook({ session_id: A }, { ZK_BACKGROUND: '1' });
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, 'export ZK_SESSION=A-B_more'); // 相同前缀，不是同一行
  for (const source of ['startup', 'resume', 'compact']) hook({ source, session_id: 'A/!-B' });
  hook({ session_id: '...$$' });
  const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
  assert.deepEqual(rows.filter((line) => line.startsWith('export ZK_SESSION=')), ['export ZK_SESSION=A-B_more', 'export ZK_SESSION=A-B']);
  assert.equal(rows.filter((line) => line.includes('export PATH=')).length, 1);
  for (const source of ['compact', 'resume']) {
    fs.unlinkSync(file);
    hook({ source, session_id: A });
    assert.ok(fs.readFileSync(file, 'utf8').includes('export ZK_SESSION=' + A + '\n'));
  }
  const shell = spawnSync('sh', ['-c', '. "$1" && exec "$2" "$3" task add 新任务 --status doing', 'sh',
    file, process.execPath, path.join(home, 'lib/zk.mjs')], { cwd: project, env, encoding: 'utf8' });
  assert.equal(shell.status, 0, shell.stderr);
  assert.equal(C.loadTasks('甲').tasks[0].session, A);
});

test('liveSessions 按记录时间、项目和过期配置返回完整在线记录', async (t) => {
  const { C, config } = await fixture(t);
  assert.deepEqual(C.liveSessions(), []);
  const now = Date.now(), hour = 3600000;
  const one = state(A, { t: now - 4 * hour, transcript: '/甲.jsonl', extra: true });
  const two = state(B, { project: '乙', t: now });
  const older = state('old', { t: now - 5 * hour });
  for (const row of [one, two, older, state('ended', { t: now, event: 'end' })]) C.writeSessionState(row);
  assert.deepEqual(C.liveSessions(null, now), [two, one]);
  assert.deepEqual(C.liveSessions('甲', now), [one]);
  config({ sessions: { staleHours: 6 } });
  assert.deepEqual(C.liveSessions('甲', now), [one, older]);
});

test('两个进程各顺序执行 20 次 zk task add，40 个任务及编号都保留', async (t) => {
  const { home, project, env, C } = await fixture(t);
  const cli = path.join(home, 'lib/zk.mjs');
  const script = `
    const { execFileSync } = require('node:child_process');
    for (let i = 0; i < 20; i++) execFileSync(process.execPath, [process.argv[1], 'task', 'add', process.env.ZK_SESSION + i]);
  `;
  const add = async (session) => {
    const child = spawn(process.execPath, ['-e', script, cli], { cwd: project, env: { ...env, ZK_SESSION: session }, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';
    child.stderr.on('data', (chunk) => { error += chunk; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, error);
  };
  await Promise.all([add(A), add(B)]);
  const graph = C.loadTasks('甲');
  assert.equal(graph.next, 41);
  assert.deepEqual(graph.tasks.map((v) => v.id), Array.from({ length: 40 }, (_, i) => 't' + (i + 1)));
  assert.equal(new Set(graph.tasks.map((v) => v.title)).size, 40);
});

test('在线认领、强制或离线接手、无对话号命令和页面修改', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const owner = () => C.loadTasks('甲').tasks[0].session;
  C.writeSessionState(state(A));
  C.writeSessionState(state(B));
  C.addTask('甲', { title: '做功能' });
  assert.equal(command(f, A, start).status, 0);
  assert.equal(owner(), A);
  assert.equal(command(f, A, start).status, 0);
  assert.match(command(f, A, list).stdout, /（这个对话在做）/);
  for (const session of [B, null]) {
    const denied = command(f, session, start);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /另一个主控对话做（对话 2e21b76f，最近动静 \d\d:\d\d）.*--take/);
    assert.match(command(f, session, list).stdout, /（另一个对话在做：2e21b76f）/);
  }
  assert.equal(C.updateTask('甲', 't1', { status: 'doing' }, 'user').session, A);
  assert.equal(command(f, B, [...start, '--take']).status, 0);
  assert.equal(owner(), B);
  for (const offline of [{ event: 'end' }, { t: Date.now() - 5 * 3600000 }]) {
    assert.equal(command(f, A, [...start, '--take']).status, 0);
    C.writeSessionState(state(A, offline));
    assert.doesNotMatch(command(f, B, list).stdout, /对话在做/);
    const out = command(f, B, start);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /原来在做的对话已经不在线，改由这个对话接手/);
    assert.equal(owner(), B);
  }
  assert.equal(command(f, B, ['task', 'done', 't1']).status, 0);
  assert.equal(owner(), B);
  assert.doesNotMatch(command(f, B, list).stdout, /对话在做/);
  assert.equal(command(f, null, start).status, 0);
  assert.ok(!Object.hasOwn(C.loadTasks('甲').tasks[0], 'session'));
  const add = command(f, A + '!', ['task', 'add', '另一件事', '--status', 'doing', '--take']);
  assert.equal(add.status, 0, add.stderr);
  assert.equal(C.loadTasks('甲').tasks[1].session, A);
});

test('派活前先查认领，同对话可以挂工单，运行器不给外派模型传对话号', async (t) => {
  const f = await fixture(t);
  const { C, home, project, config } = f;
  C.writeSessionState(state(A));
  C.writeSessionState(state(B));
  assert.equal(command(f, A, ['task', 'add', '做功能', '--status', 'doing']).status, 0);
  const dispatch = ['role', '后端大师', project, '做功能', '--task', 't1'];
  for (const [cmd, mode] of [['role', '后端大师'], ['codex', 'write'], ['codex', 'review'], ['role', 'sage'], ['role', 'research'], ['gemini', 'ask'], ['role', 'pm']]) {
    const denied = command(f, B, [cmd, mode, ...dispatch.slice(2)]);
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /另一个主控对话.*2e21b76f/);
  }
  assert.deepEqual(fs.readdirSync(C.JOBS), []);
  assert.ok(!fs.existsSync(path.join(project, C.WORKTREE_DIR)));
  const self = command(f, B, ['role', 'pm', project, '--task', 't1', '--take']);
  assert.equal(self.status, 0, self.stderr);
  assert.equal(C.loadTasks('甲').tasks[0].session, B);
  assert.equal(command(f, A, [...start, '--take']).status, 0);
  for (const args of [['init', '-q'], ['-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-qm', 'fixture']]) {
    const result = C.git(project, args);
    assert.ok(result.ok, result.err);
  }
  const fake = path.join(home, 'fake-codex');
  const capture = path.join(home, 'child.json');
  fs.writeFileSync(fake, `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ session: process.env.ZK_SESSION }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'worker-thread' }));
`, { mode: 0o755 });
  config({ codex: { command: fake } });
  const sent = command(f, A, dispatch);
  assert.equal(sent.status, 0, sent.stderr);
  const id = sent.stdout.match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(id)?.status === 'done'));
  assert.deepEqual(C.readJSON(capture), {});
  assert.deepEqual([C.getJob(id).session, C.getJob(id).sessionId, C.loadTasks('甲').tasks[0].session], [A, 'worker-thread', A]);
  assert.equal(command(f, A, start).status, 0);
  const again = command(f, B, ['codex', 'resume', id, '继续']);
  assert.equal(again.status, 0, again.stderr);
  const child = again.stdout.match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(child)?.status === 'done'));
  assert.equal(C.getJob(child).session, A);
  assert.equal(C.loadTasks('甲').tasks[0].session, A);
  assert.equal(command(f, A, start).status, 0);
  const take = command(f, B, ['codex', 'write', project, '接手', '--task', 't1', '--take']);
  assert.equal(take.status, 0, take.stderr);
  const taken = take.stdout.match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(taken)?.status === 'done'));
  assert.equal(C.getJob(taken).session, B);
  assert.equal(C.loadTasks('甲').tasks[0].session, B);
  const legacy = { ...C.getJob(child), id: 'cx-legacy' };
  delete legacy.session;
  C.saveJob(legacy);
  const old = command(f, B, ['codex', 'resume', legacy.id, '追加']);
  assert.equal(old.status, 0, old.stderr);
  const next = old.stdout.match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(next)?.status === 'done'));
  assert.ok(!Object.hasOwn(C.getJob(next), 'session'));
  assert.ok(!Object.hasOwn(C.loadTasks('甲').tasks[0], 'session'));
});

test('同一项待做任务被两个在线对话同时开始，只有成功的对话被记为负责人', async (t) => {
  const { C, home, project, env } = await fixture(t);
  C.addTask('甲', { title: '同时开始' });
  for (const session of [A, B]) C.writeSessionState(state(session));
  const claim = async (session) => {
    const child = spawn(process.execPath, [path.join(home, 'lib/zk.mjs'), ...start], {
      cwd: project, env: { ...env, ZK_SESSION: session }, stdio: ['ignore', 'ignore', 'pipe'],
    });
    let error = '';
    child.stderr.on('data', (chunk) => { error += chunk; });
    const [code] = await once(child, 'close');
    return { session, code, error };
  };
  const results = await Promise.all([claim(A), claim(B)]);
  assert.deepEqual(results.map((r) => r.code).sort(), [0, 1]);
  const winner = results.find((r) => r.code === 0).session;
  assert.equal(C.loadTasks('甲').tasks[0].session, winner);
  assert.ok(results.find((r) => r.code === 1).error.includes('另一个主控对话做（对话 ' + winner.slice(0, 8)));
});

test('文件锁回收已退出的 owner 和过期锁，回调出错也能释放', async (t) => {
  const { C, root } = await fixture(t);
  const file = path.join(root, 'graph');
  const dir = file + '.lock';
  const exited = spawnSync(process.execPath, ['-e', '']);
  assert.equal(exited.status, 0);
  for (const record of [{ pid: exited.pid, t: Date.now() }, { pid: process.pid, t: Date.now() - 11000 }]) {
    fs.mkdirSync(dir);
    C.writeJSON(path.join(dir, 'owner'), record);
    assert.equal(C.withLock(file, () => 42), 42);
    assert.ok(!fs.existsSync(dir));
  }
  assert.throws(() => C.withLock(file, () => { throw new Error('回调失败'); }), /回调失败/);
  assert.ok(!fs.existsSync(dir));
});

test('仍有人持有锁时报告任务图正忙，不执行第二个写操作', async (t) => {
  const { C, root } = await fixture(t);
  const file = path.join(root, 'busy');
  C.withLock(file, () => {
    assert.throws(() => C.withLock(file, () => assert.fail('第二个写操作进了锁')), /任务图正忙，稍后再试/);
    assert.ok(fs.existsSync(file + '.lock'));
  });
  assert.ok(!fs.existsSync(file + '.lock'));
});
