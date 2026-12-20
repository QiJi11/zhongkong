import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { fixture, api } from './fixture.mjs';
import { platformName } from '../lib/platform.mjs';

const url = '/api/projects/甲/tasks';
const row = (key, after = []) => ({ key, title: '任务 ' + key, who: 'pm', after, desc: '验收 ' + key });

test('只冻结待做任务，依赖穿过已完成的中间节点，直接冻结优先且仅用户可开始', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const request = await api(f);
  const post = (suffix, body) => request(url + suffix, 'POST', body);
  const add = (title, status = 'todo', after = []) => C.addTask('甲', { title, status, after });
  add('原料');
  add('中间', 'done', ['t1']);
  add('另一个原料');
  add('装配', 'todo', ['t2', 't3']);
  for (const status of ['doing', 'review', 'blocked']) add(status, status);
  const ids = C.loadTasks('甲').tasks.map((v) => v.id);
  const result = await post('/freeze', { ids: ids.filter((id) => id !== 't4'), frozen: true, by: 'claude' });
  assert.deepEqual(result, { code: 200, body: { ids: ['t1', 't3'] } });
  assert.deepEqual((await post('/freeze', { ids: ['t1'], frozen: true })).body.ids, []);
  const graph = C.loadTasks('甲');
  const state = C.freezeState(graph.tasks);
  assert.deepEqual([...state.frozen], ['t1', 't3']);
  assert.deepEqual(state.waiting.get('t4'), ['t1', 't3']);
  assert.ok(graph.freezeTouchedAt >= graph.tasks[0].frozenAt);
  assert.ok(graph.tasks.every((item) => !('waitFor' in item) && !('frozen' in item)));
  const tasks = (await request(url)).body.tasks;
  assert.equal(tasks[0].frozen, true);
  assert.deepEqual(tasks[1].waitFor, ['t1']);
  assert.deepEqual(tasks[3].waitFor, ['t1', 't3']);
  assert.throws(() => C.updateTask('甲', 't1', { status: 'doing' }), /t1 被你冻结了，解冻前不能开始/);
  assert.throws(() => C.updateTask('甲', 't4', { status: 'doing' }, 'zk'), /t4 要等 t1、t3 解冻/);
  assert.throws(() => C.updateTask('甲', 't4', { after: [], status: 'doing' }), /等 t1/);
  const editing = await post('/t4', { status: 'doing', desc: '验收要点', note: '有疑问', by: 'zk' });
  assert.equal(editing.body.status, 'doing');
  assert.equal(editing.body.updatedBy, 'user');
  assert.equal((await post('/t4', { note: '临时缺资料' })).body.desc, '验收要点');
  assert.match((await post('/t1', { after: ['t4'] })).body.error, /会连成环/);
  assert.match((await post('/t4', { after: ['t4'] })).body.error, /会连成环/);
  await post('/t1', { status: 'done' });
  assert.deepEqual((await request(url)).body.tasks[3].waitFor, ['t3']);
  assert.deepEqual((await post('/freeze', { ids: ['t1', 't3'], frozen: false })).body.ids, ['t1', 't3']);
  assert.ok(!('freezeTouchedAt' in C.loadTasks('甲')));
  assert.ok(!('waitFor' in (await request(url)).body.tasks[3]));
  assert.deepEqual(C.recentEvents().filter((e) => e.action === 'freeze').map((e) => [e.taskId, e.by]), [['t1', 'user'], ['t3', 'user']]);
});

test('中控新增默认跟着冻结，显式 false 和主控新增可独立开始，CLI 提示并拒绝改冻结时间', async (t) => {
  const f = await fixture(t);
  const { C, zk, project, home } = f;
  const request = await api(f);
  const add = async (body) => (await request(url, 'POST', body)).body;
  await add({ title: '先放着', frozen: true });
  const manual = await add({ title: '手动加', desc: '单独保存' });
  assert.ok(manual.frozenAt);
  assert.equal(manual.desc, '单独保存');
  assert.equal((await add({ title: '单独加', frozen: false })).frozenAt, undefined);
  const before = C.loadTasks('甲').freezeTouchedAt;
  zk(['task', 'add', '主控加', '--after', 't1', '--desc', '分步验证']);
  assert.equal(C.loadTasks('甲').tasks[3].frozenAt, undefined);
  assert.equal(C.loadTasks('甲').freezeTouchedAt, before);
  const list = zk(['task', 'list']);
  for (const s of ['有 2 个任务被你冻结了：只有你能在中控里解冻', '先放着 [已冻结]', '主控加 [等 t1 解冻]', '分步验证']) assert.ok(list.includes(s));
  const bad = spawnSync(process.execPath, [path.join(home, 'lib/zk.mjs'), 'task', 'set', 't1', '--frozenAt', '0'], { cwd: project, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /只有用户/);
  await request(url + '/t1', 'POST', { frozenAt: null });
  assert.ok(C.loadTasks('甲').tasks[0].frozenAt);
});

test('冻结或等待的任务在所有派活入口报同样的错，不建工作树、不写 diff、记录或 git 排除规则', async (t) => {
  const { C, project, home } = await fixture(t);
  C.addTask('甲', { title: '冻结', frozen: true, by: 'user' });
  C.addTask('甲', { title: '等原料', after: ['t1'] });
  assert.ok(C.git(project, ['init', '-q']).ok);
  const exclude = path.join(project, '.git/info/exclude');
  const before = C.readText(exclude);
  const events = C.recentEvents();
  const prior = { id: 'cc-original', project: '甲', status: 'done', sessionId: 'existing', taskId: 't1' };
  C.saveJob(prior);
  for (const [cmd, mode] of [['codex', 'write'], ['codex', 'review'], ['role', 'research'], ['gemini', 'ask'],
    ['role', 'sage'], ['role', 'backend'], ['role', 'reviewer'], ['role', 'ideas'], ['role', 'pm']]) {
    for (const [id, message] of [['t1', 't1 被你冻结了，解冻前不能开始'], ['t2', 't2 要等 t1 解冻']]) {
      const result = spawnSync(process.execPath, [path.join(home, 'lib/zk.mjs'), cmd, mode, project, '检查内容', '--task', id],
        { cwd: project, encoding: 'utf8' });
      assert.equal(result.status, 1, cmd + ' ' + mode);
      assert.equal(result.stderr.trim(), message);
    }
  }
  const resume = spawnSync(process.execPath, [path.join(home, 'lib/zk.mjs'), 'claude', 'resume', prior.id, '接着做'], { cwd: project, encoding: 'utf8' });
  assert.equal(resume.stderr.trim(), 't1 被你冻结了，解冻前不能开始');
  assert.deepEqual(fs.readdirSync(C.JOBS), ['cc-original.json']);
  assert.deepEqual(C.recentEvents(), events);
  assert.equal(C.readText(exclude), before);
  assert.ok(!fs.existsSync(path.join(project, C.WORKTREE_DIR)));
});

test('批量加入解析前向引用，只写一次任务图，失败时不占号、不写事件', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  C.addTask('甲', { title: '已有', frozen: true, by: 'user' });
  const request = await api(f);
  const batch = (body) => request(url + '/batch', 'POST', body);
  const initial = C.readText(C.tasksFile('甲')), events = C.recentEvents();
  for (const rows of [[row('p1', ['p2']), row('p2', ['p1'])], [row('p1', ['t2'])],
    [row('t1')], [row('p1'), row('p1')], [{ ...row('p'), who: '未知职位' }]]) {
    assert.equal((await batch({ tasks: rows })).code, 400);
    assert.equal(C.readText(C.tasksFile('甲')), initial);
    assert.deepEqual(C.recentEvents(), events);
  }
  const writes = t.mock.method(fs, 'renameSync');
  const added = await batch({ tasks: [row('p1', ['t1', 'p2']), row('p2')], text: '原话第一行\n第二行' });
  assert.equal(writes.mock.calls.filter((c) => c.arguments[1] === C.tasksFile('甲')).length, 1);
  assert.deepEqual(added, { code: 200, body: { ids: { p1: 't2', p2: 't3' } } });
  const [, first, second] = C.loadTasks('甲').tasks;
  assert.deepEqual(first.after, ['t1', 't3']);
  assert.equal(first.desc, '验收 p1');
  assert.ok(first.frozenAt && second.frozenAt);
  assert.deepEqual(C.recentEvents().filter((e) => e.action === 'add').map((e) => e.taskId), ['t1', 't2', 't3']);
  const event = C.recentEvents().at(-1);
  assert.deepEqual([event.action, event.by, event.ids, event.text], ['plan-added', 'user', added.body.ids, '原话第一行']);
  await batch({ tasks: [row('p')], frozen: false });
  assert.equal(C.loadTasks('甲').tasks.at(-1).frozenAt, undefined);
});

test('主控的下一次 UserPromptSubmit 按项目各带一次冻结、解冻、智能确认，保留当时的标题和原话', async (t) => {
  const { C, zk } = await fixture(t);
  const context = (event, session) => {
    const out = zk(['hook', event], JSON.stringify({ session_id: session }));
    return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  };
  // 对话先开着（start 时还没有留言），之后用户在中控里操作
  // Windows 的开场总会带上两种 shell 的命令写法，别的什么都不带
  const opening = context('start', 's');
  if (platformName() === 'win') assert.match(opening, /^在这个对话里直接用 zk、codex-worker、agy-ask 就行[^]* task list$/);
  else assert.equal(opening, '');
  C.addTask('甲', { title: '先准备' });
  C.addTask('乙', { title: '别的项目', by: 'user', frozen: true });
  C.setTasksFrozen('甲', ['t1'], true);
  C.setTasksFrozen('甲', ['t1'], false);
  C.addTaskBatch('甲', { text: '用户第一行\n第二行', tasks: [row('p1')] });
  C.updateTask('甲', 't2', { title: '改了名字' }, 'user');
  const out = JSON.parse(zk(['hook', 'prompt'], '{"session_id":"s"}')).hookSpecificOutput;
  assert.equal(out.hookEventName, 'UserPromptSubmit');
  assert.match(out.additionalContext, /冻结了 t1「先准备」\n用户在中控里解冻了 t1「先准备」/);
  assert.match(out.additionalContext, /智能加任务确认加入了 t2「任务 p1」\n用户原话：用户第一行/);
  assert.doesNotMatch(out.additionalContext, /第二行|别的项目|改了名字/);
  // 同一个对话只带一次；没有 start 记录的另一个对话（升级前就开着的）也各带一次
  assert.doesNotMatch(context('prompt', 's'), /用户在中控里|智能加任务/);
  assert.match(context('prompt', 'other'), /冻结了 t1「先准备」/);
  assert.doesNotMatch(context('prompt', 'other'), /用户在中控里|智能加任务/);
  // 没有对话号：给最近的，不记进度
  assert.equal(C.taskContext('乙').length, 1);
  assert.equal(C.taskContext('乙').length, 1);
});

async function reminderFixture(t) {
  const f = await fixture(t);
  const { C, home } = f;
  const { runFreezeReminders } = await import(pathToFileURL(path.join(home, 'lib/freeze.mjs')));
  let wall = Date.now(), monotonic = 0;
  t.mock.method(Date, 'now', () => wall);
  const quiet = C.quietTracker(() => monotonic, () => wall);
  const notices = [];
  const tick = () => runFreezeReminders(quiet, wall, (...msg) => notices.push(msg));
  const advance = (awake, asleep = 0) => { wall += (awake + asleep) * 60000; monotonic += awake * 60000; tick(); };
  C.addTask('甲', { title: '等验收', frozen: true, by: 'user' });
  return { ...f, tick, advance, notices, last: () => C.loadTasks('甲').freezeReminded };
}

test('冻结提醒按醒着的时间在 10、30 分钟触发，之后每 2 小时一次；全部解冻立即关闭待处理', async (t) => {
  const { C, tick, advance, last, notices } = await reminderFixture(t);
  tick();
  advance(9, 300);
  assert.equal(last(), undefined);
  advance(1);
  assert.equal(last().kind, 'idle');
  const item = C.listInbox()[0];
  assert.deepEqual([item.key, item.source, item.project], ['freeze:甲', 'zk', '甲']);
  assert.match(item.title, /甲.*手头的活已经做完了，后面的任务在等你解冻.*t1「等验收」/);
  advance(19, 240);
  assert.equal(notices.length, 1);
  advance(1);
  assert.equal(last().kind, 'quiet');
  assert.match(C.listInbox()[0].title, /冻结后 30 分钟没动过任务图/);
  advance(119, 600);
  assert.equal(notices.length, 2);
  advance(1);
  assert.equal(last().kind, 'repeat');
  tick();
  advance(120);
  assert.equal(notices.length, 4);
  assert.equal(C.listInbox().length, 1);
  assert.equal(C.listInbox()[0].id, item.id);
  const events = C.recentEvents().filter((e) => e.kind === 'freeze');
  assert.equal(events.length, 4);
  assert.ok(events.every((e) => e.event === 'watchdog' && e.action === 'remind' && e.project === '甲' && e.reason));
  C.setTasksFrozen('甲', ['t1'], false);
  assert.deepEqual(C.listInbox(), []);
  assert.equal(last(), undefined);
  advance(600);
  assert.equal(notices.length, 4);
});

test('有进行中的任务或外派时不报空闲，用户改图后重新计 30 分钟，旧图按最早冻结时间算', async (t) => {
  const { C, advance, last, tick, notices } = await reminderFixture(t);
  C.addTask('甲', { title: '正做', status: 'doing' });
  C.saveJob({ id: 'cx-run', project: '甲', status: 'running' });
  const data = C.loadTasks('甲');
  delete data.freezeTouchedAt;
  C.writeJSON(C.tasksFile('甲'), data);
  tick();
  advance(15);
  C.updateTask('甲', 't1', { desc: '新描述' }, 'user');
  tick();
  advance(29);
  assert.equal(last(), undefined);
  advance(1);
  assert.equal(last().kind, 'quiet');
  C.updateTask('甲', 't2', { status: 'done' });
  advance(15);
  assert.equal(notices.length, 1);
  C.updateJob('cx-run', { status: 'done', ended: new Date(Date.now()).toISOString() });
  tick();
  advance(9);
  assert.equal(notices.length, 1);
  advance(1);
  assert.equal(last().kind, 'idle');
  C.removeTask('甲', 't1', 'user');
  assert.equal(C.listInbox().length, 0);

  C.addTask('甲', { title: '仍有工作', status: 'doing' });
  const legacy = C.loadTasks('甲');
  legacy.tasks[0].frozenAt = Date.now() - 35 * 60000;
  C.writeJSON(C.tasksFile('甲'), legacy);
  const { runFreezeReminders } = await import(pathToFileURL(path.join(C.ZK_HOME, 'lib/freeze.mjs')));
  runFreezeReminders(C.quietTracker(() => 0, Date.now), Date.now(), () => {});
  assert.equal(last().kind, 'quiet');
});

test('用户冻结后首轮检查前合盖也不累计睡眠；待验收改完成不重新计算空闲', async (t) => {
  let wall = Date.now(), awake = 0;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => awake);
  const { C, home } = await fixture(t);
  const { runFreezeReminders } = await import(pathToFileURL(path.join(home, 'lib/freeze.mjs')));
  const advance = (minutes, sleep = 0) => { wall += (minutes + sleep) * 60000; awake += minutes * 60000; };
  C.addTask('甲', { title: '稍后再做', by: 'user', frozen: true });
  C.addTask('甲', { title: '已有成果', status: 'review' });
  advance(1, 480);
  runFreezeReminders();
  assert.equal(C.loadTasks('甲').freezeReminded, undefined);
  advance(8);
  C.updateTask('甲', 't2', { status: 'done' }, 'user');
  runFreezeReminders();
  assert.equal(C.loadTasks('甲').freezeReminded, undefined);
  advance(1);
  runFreezeReminders();
  assert.equal(C.loadTasks('甲').freezeReminded.kind, 'idle');
});
