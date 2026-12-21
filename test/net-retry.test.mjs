import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { api, fixture, lines, until, writeCommand } from './fixture.mjs';
import { FATAL_PREFIX, isNetworkError, networkPlan } from '../lib/net-retry.mjs';

const message = 'There was a network issue connecting to the server, please try again.';
const geminiError = lines('error: ' + message,
  'AGY_ERROR: {"short_error":"agent executor error: dial tcp [::1]:443: connect: no route to host","status":"UNKNOWN","error_code":2,"code_kind":"grpc","retryable":true}',
  { event: 'result', result: { status: 'ERROR', error: message, finished_reason: 'error' } });
const prompt = '刚才网络断了，活没做完就停了。副本里你已经改了的都还在，先看一下现在的改动，接着把没做完的做完，按原来的格式交回。';

test('三家工具的网络诊断触发重试，额度、权限、成功、停止以及回答中引用的报错不触发', () => {
  assert.ok(isNetworkError('gemini', geminiError, 3));
  assert.ok(isNetworkError('gemini', 'AGY_ERROR: {"status":"UNKNOWN","retryable":true}', 3));
  assert.ok(isNetworkError('gemini', lines({ event: 'result', result: { status: 'ERROR', error: message } }), 3));
  for (const text of ['no route to host', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'socket hang up',
    'connection reset', 'TLS handshake timeout', '503 Service Unavailable', '502 Bad Gateway']) {
    assert.ok(isNetworkError('gemini', text, 3), text);
  }
  assert.ok(isNetworkError('codex', lines({ type: 'turn.failed', error: { message: 'stream disconnected before completion' } }), 1));
  assert.ok(isNetworkError('claude', lines({ type: 'result', is_error: true, result: 'API Error: 529 overloaded_error' }), 0));
  assert.ok(isNetworkError('codex', 'TypeError: fetch failed', 1));
  for (const quota of ['RESOURCE_EXHAUSTED', '429 Too Many Requests', 'usage limit reached']) {
    assert.equal(isNetworkError('gemini', geminiError + '\nerror: ' + quota, 3), false);
  }
  const denied = lines({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] } });
  assert.equal(isNetworkError('gemini', 'ECONNRESET\n' + denied, 3), false);
  assert.equal(isNetworkError('gemini', 'jetski: no output produced — a tool required the "write_file" permission', 0), false);
  assert.equal(isNetworkError('codex', 'ECONNRESET\ninterrupted by user', 1), false);
  for (const code of [0, null, 130, 137, 143]) assert.equal(isNetworkError('codex', 'ECONNRESET', code), false);
  assert.equal(isNetworkError('gemini', 'error: invalid model', 3), false);
  assert.equal(isNetworkError('codex', lines({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'ECONNRESET' } },
    { type: 'turn.failed', error: { message: 'invalid model' } }), 1), false);
  assert.equal(isNetworkError('gemini', lines({ event: 'step_update', step_update: { text_delta: geminiError } }, 'error: invalid model'), 3), false);
});

test('只看最后那条致命错误：中途自己恢复过的网络报错，不会让别的原因的失败被认成断网', () => {
  // Codex 原始输出：中途断流、自己重连上了，最后因为上下文用满失败
  const codexLog = lines(
    { type: 'error', message: 'Reconnecting... 1/5 (stream disconnected before completion: error sending request)' },
    { type: 'error', message: 'stream disconnected, retrying' },
    { type: 'item.completed', item: { type: 'agent_message', text: '接着做' } },
    { type: 'turn.failed', error: { message: 'context window exceeded' } });
  assert.equal(isNetworkError('codex', codexLog, 1), false);
  // 运行器攒下的诊断（errorText）：中途有一条没带 retrying 字样、后来恢复了的 ECONNRESET，最后模型拒答
  const runner = ['error: ECONNRESET', 'error: {"message":"stream disconnected, retrying"}',
    FATAL_PREFIX + '{"message":"model refused to answer"}'].join('\n');
  assert.equal(isNetworkError('codex', runner, 1), false);
  assert.equal(networkPlan({ kind: 'codex' }, runner, 1, { netRetry: { max: 3, delaysMin: [1, 3, 10] } }), null);
  // Claude：中途 529 自己重试过，最后提示词太长
  assert.equal(isNetworkError('claude', lines(
    { type: 'system', subtype: 'api_error', error: 'API Error: 529 overloaded_error, retrying in 5s' },
    { type: 'result', is_error: true, result: 'Prompt is too long' }), 1), false);
  // 最后那条致命错误确实是断网的，照样认
  assert.ok(isNetworkError('codex', ['error: {"message":"invalid model"}',
    FATAL_PREFIX + '{"message":"stream disconnected before completion"}'].join('\n'), 1));
  assert.ok(isNetworkError('codex', lines({ type: 'error', message: 'stream disconnected, retrying' },
    { type: 'turn.failed', error: { message: 'stream disconnected before completion' } }), 1));
});

test('Codex 路由发现失败、超时和最后一次重连用尽走网络重试，只认最终诊断', () => {
  const reconnect = (n) => ({ type: 'error', message: `Reconnecting... ${n}/5 (workspace routing discovery failed)` });
  const fallback = { type: 'item.completed', item: { id: 'item_0', type: 'error',
    message: 'Falling back from WebSockets to HTTPS transport. workspace routing discovery failed' } };
  const failed = (message) => ({ type: 'turn.failed', error: { message } });
  const reason = 'workspace routing discovery failed';
  const log = lines(reconnect(5), fallback, reconnect(1), reconnect(5), { type: 'error', message: reason }, failed(reason));
  const cfg = { netRetry: { max: 3, delaysMin: [1, 3, 10] } };
  for (const errors of [log, FATAL_PREFIX + JSON.stringify({ message: reason })]) {
    for (const [netRetryCount, minutes] of cfg.netRetry.delaysMin.entries()) {
      const plan = networkPlan({ kind: 'codex', netRetryCount }, errors, 1, cfg, 100);
      assert.equal(plan.at, 100 + minutes * 60000);
    }
  }
  for (const message of ['workspace routing discovery timed out', 'Reconnecting... 5/5', 'error sending request',
    'stream disconnected before completion', 'Connection refused (os error 61)']) {
    assert.ok(isNetworkError('codex', lines(failed(message)), 1), message);
  }
  assert.ok(isNetworkError('codex', lines({ type: 'error', message: 'Reconnecting... 5/5' }), 1));
  const quote = { type: 'item.completed', item: { type: 'agent_message', text: lines(reconnect(5), failed(reason)) } };
  for (const errors of [lines(quote), lines(reconnect(2)), lines(reconnect(5), fallback), lines(reconnect(5), fallback, reconnect(1)),
    lines(reconnect(2), quote, failed('context window exceeded')),
    lines(reconnect(5), fallback, failed('invalid model')), lines(failed(reason), failed('invalid model')),
    lines(failed('invalid model'), reconnect(5)), lines(reconnect(5), { type: 'error', message: 'invalid model' }),
    lines(failed(reason), 'error: 429 Too Many Requests')]) {
    assert.equal(isNetworkError('codex', errors, 1), false, errors);
  }
  assert.equal(isNetworkError('codex', lines(reconnect(5), fallback, { type: 'turn.completed' }), 0), false);
});

test('重试到期时间按第几次分别读取设置', async (t) => {
  const { C } = await fixture(t);
  const cfg = C.loadConfig();
  assert.deepEqual(cfg.netRetry, { max: 3, delaysMin: [1, 3, 10] });
  for (const [index, delay] of cfg.netRetry.delaysMin.entries()) {
    const plan = networkPlan({ kind: 'codex', netRetryCount: index }, 'ECONNRESET', 1, cfg, 100);
    assert.equal(plan.at, 100 + delay * 60000);
    assert.equal(plan.count, index + 1);
  }
});

async function dispatch(t, body, delaysMin, configure = () => ({})) {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', args, { cwd: f.project });
  git('init', '-q');
  git('-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-qm', '起点');
  const fake = path.join(f.home, 'fake-agy.mjs');
  writeCommand(fake, `const fs = require('node:fs');
const args = process.argv.slice(2);
const say = (row) => console.log(JSON.stringify(row));
const done = () => say({ event: 'result', result: { status: 'SUCCESS', response: '续做完成' } });
const sid = () => say({ event: 'init', conversation_id: 'fake-conversation' });
const fail = () => { console.error(${JSON.stringify(geminiError)}); process.exitCode = 3; };
${body}
`);
  f.config({ gemini: { command: fake }, netRetry: { max: 3, delaysMin }, ...configure(f) });
  f.C.addTask('甲', { title: '写两段文字', who: 'partner' });
  const brief = '在文件里写下两段文字';
  const id = f.zk(['gemini', 'write', f.project, brief, '--task', 't1'], undefined, { ZK_SESSION: 'main-session' }).match(/工单号：(\S+)/)[1];
  return { ...f, id, brief };
}

test('server 关闭时在同一会话、隔离副本里续做，等待原编号拿到最终结果', async (t) => {
  const { C, zk, id } = await dispatch(t, `
    if (!args.includes('--conversation')) { sid(); fs.writeFileSync('文字.txt', '上半段'); fail(); }
    else { fs.appendFileSync('文字.txt', '下半段'); done(); }
  `, [0.025, 0, 0]);
  assert.ok(await until(() => C.getJob(id).retrying, 10000));
  const waiting = C.getJob(id);
  assert.equal(C.loadTasks('甲').tasks[0].status, 'doing');
  assert.equal(waiting.retriedBy, undefined);
  assert.match(waiting.statusNote, /网络断了，第 1 次自动重试（约 \d\d:\d\d）/);
  assert.equal(C.recentEvents().find(e => e.event === 'return' && e.job === id).netRetryNote, waiting.statusNote);
  const out = zk(['wait', id]);
  const first = C.getJob(id);
  const next = C.getJob(first.retriedBy);
  assert.equal(first.retrying, undefined);
  assert.ok(Date.parse(next.started) >= first.netRetryAt);
  assert.deepEqual([next.status, next.parent, next.session, next.resumeSession, next.netRetryCount, next.worktree, next.task],
    ['done', id, 'main-session', 'fake-conversation', 1, first.worktree, prompt]);
  assert.equal(fs.readFileSync(path.join(first.worktree, '文字.txt'), 'utf8'), '上半段下半段');
  assert.equal(C.loadTasks('甲').tasks[0].status, 'review');
  assert.match(out, /中途网络断了 1 次，自动重试后做完/);
  assert.match(out, /----- 回复 -----\n续做完成/);
  assert.doesNotMatch(out, /中途卡住/);
  assert.deepEqual(C.listInbox(), []);
});

test('旧会话不存在，在同一副本重派完整派活单，不额外计一次断网', async (t) => {
  const { C, zk, id, brief } = await dispatch(t, `
    if (!fs.existsSync('上半段')) { sid(); fs.writeFileSync('上半段', ''); fail(); }
    else if (args.includes('--conversation')) { console.error('Conversation not found'); process.exitCode = 1; }
    else {
      const text = args.includes('--input-format') ? JSON.parse(fs.readFileSync(0, 'utf8').trim()).message.content : args[args.indexOf('-p') + 1];
      fs.writeFileSync('收到的派活单', text);
      done();
    }
  `, [0, 0, 0]);
  const out = zk(['wait', id]);
  const first = C.getJob(id);
  const expired = C.getJob(first.retriedBy);
  const next = C.getJob(expired.retriedBy);
  assert.deepEqual([next.task, next.netRetryCount, next.worktree, next.resumeSession], [brief, 1, first.worktree, undefined]);
  assert.ok(fs.readFileSync(path.join(first.worktree, '收到的派活单'), 'utf8').includes(brief));
  assert.match(out, /中途网络断了 1 次，自动重试后做完/);
});

test('没有会话号也会在原副本重派，三次仍断网只进一条待处理，页面续做不占返工轮次', async (t) => {
  const f = await dispatch(t, `
    if (!fs.existsSync('网络已恢复')) fail();
    else done();
  `, [0.001, 0.002, 0.003]);
  const { C, zk, id, brief } = f;
  const out = zk(['wait', id]);
  let prev = C.getJob(id);
  const tree = prev.worktree;
  for (let count = 1; count <= 3; count++) {
    const retry = C.getJob(prev.retriedBy);
    assert.deepEqual([retry.netRetryCount, retry.worktree, retry.task, retry.parent], [count, tree, brief, prev.id]);
    assert.ok(Date.parse(retry.started) >= prev.netRetryAt);
    prev = retry;
  }
  assert.deepEqual([prev.retriedBy, prev.retrying, C.readJobs().length, C.loadTasks('甲').tasks[0].status], [undefined, undefined, 4, 'blocked']);
  const inbox = C.listInbox();
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].title, prev.role.name + '的外派任务网络断了，重试 3 次都没连上');
  assert.match(inbox[0].detail, new RegExp(`agy-ask resume ${prev.id} .* --keep-round$`));
  assert.ok(out.includes(`agy-ask resume ${prev.id} "追加内容" --keep-round`));
  assert.doesNotMatch(out, /自动重试后做完/);
  fs.writeFileSync(path.join(tree, '网络已恢复'), '');
  C.updateJob(id, { followRound: 2 });
  const request = await api(f);
  const detail = await request('/api/jobs/' + prev.id);
  assert.deepEqual([!!detail.body.job.networkError, detail.body.maxFollowRound], [true, 2]);
  const resumed = await request('/api/jobs/' + prev.id + '/resume', 'POST', { text: '接着把没做完的做完，按原来的格式交回。', keepRound: true });
  assert.equal(resumed.code, 200);
  const manual = resumed.body.out.match(/工单号：(\S+)/)[1];
  assert.deepEqual([C.getJob(manual).followRound, C.getJob(manual).forcedRound], [2, undefined]);
  assert.match(zk(['wait', manual]), /----- 回复 -----\n续做完成/);
  assert.ok(C.getJob(manual).task.includes(brief));
});

test('等待时可以停止，原编号结束等待，定时器不再派出续单', async (t) => {
  const { C, zk, id } = await dispatch(t, 'fail();', [1, 3, 10]);
  assert.ok(await until(() => C.getJob(id).retrying, 10000));
  zk(['stop', id]);
  assert.match(zk(['wait', id]), /已停止/);
  assert.ok(await until(() => !C.isAlive(C.getJob(id).pid), 5000));
  assert.deepEqual(C.readJobs().map(j => [j.id, j.retrying, j.retriedBy]), [[id, undefined, undefined]]);
  assert.deepEqual(C.listInbox(), []);
});

test('重连后遇到额度错误走小时工接替，等待结果保留断网次数和换人经过', async (t) => {
  const { C, zk, id, brief } = await dispatch(t, `
    if (!args.includes('--conversation')) { sid(); fail(); }
    else {
      console.error('AGY_ERROR: {"retryable":true}');
      say({ event: 'result', result: { status: 'ERROR', error: '429 Too Many Requests' } });
      process.exitCode = 3;
    }
  `, [0, 0, 0], (f) => {
    const fake = path.join(f.home, 'fake-claude.mjs');
    writeCommand(fake, 'console.log(JSON.stringify({type:"result",result:"接替后完成"}));\n');
    return { failover: { enabled: true, writeOrder: ['claude'] }, claude: { command: fake } };
  });
  const out = zk(['wait', id]);
  const first = C.getJob(id);
  const quota = C.getJob(first.retriedBy);
  const sub = C.getJob(quota.substitutedBy);
  assert.deepEqual([quota.quota.reason, quota.retriedBy, quota.retrying], ['被限流了', undefined, undefined]);
  assert.deepEqual([sub.netRetryCount, sub.task, sub.worktree, sub.status], [1, brief, first.worktree, 'done']);
  assert.deepEqual([first.followRound, quota.followRound, sub.followRound], [0, 0, 0]);
  assert.match(out, /中途网络断了 1 次，自动重试后做完/);
  assert.match(out, /中途换过人/);
  assert.match(out, /----- 回复 -----\n接替后完成/);
});

test('网络重试派出新单后，对原单号 zk stop 停的是正在跑的重试单', async (t) => {
  const { C, zk, id } = await dispatch(t, `
    sid();
    if (!args.includes('--conversation')) fail();
    else setTimeout(done, 60000);
  `, [0, 0, 0]);
  const retryId = await until(() => C.getJob(id).retriedBy, 10000);
  assert.ok(retryId, '应派出网络重试单');
  assert.ok(await until(() => C.getJob(retryId)?.status === 'running' && C.getJob(retryId).pid > 0, 10000));
  assert.equal(C.getJob(id).status, 'failed');
  const out = zk(['stop', id]);
  assert.match(out, new RegExp(`工单 ${id} 已经由 ${retryId} 接着做，停的是 ${retryId}`));
  assert.match(out, new RegExp(`已让工单 ${retryId} 停下`));
  assert.doesNotMatch(out, /已经是「/);
  assert.equal(await until(() => C.getJob(retryId).status === 'stopped', 10000), true);
  assert.equal(C.getJob(id).status, 'failed');
});

test('刚派出去就停：运行器还没准备好收尾，工单照样变成已停止，任务退回待做', async (t) => {
  const { C, zk, id } = await dispatch(t, `
    sid(); setTimeout(done, 60000);
  `, [0, 0, 0], (f) => {
    // 运行器起步慢 1.5 秒，停止请求必然先到
    const slow = path.join(f.home, 'slow.mjs');
    fs.writeFileSync(slow, "if (process.argv[2] === '_run') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);");
    f.env.NODE_OPTIONS = `--import=${pathToFileURL(slow).href}`;
    return {};
  });
  const job = C.getJob(id);
  assert.deepEqual([job.status, job.pid > 0], ['running', true]);
  assert.match(zk(['stop', id]), new RegExp(`已让工单 ${id} 停下`));
  assert.equal(await until(() => C.getJob(id).status === 'stopped', 10000), true);
  assert.ok(await until(() => !C.isAlive(job.pid), 10000));
  assert.equal(C.getJob(id).status, 'stopped');
  assert.equal(C.loadTasks('甲').tasks[0].status, 'todo');
  assert.deepEqual(C.recentEvents().filter((e) => e.event === 'return' && e.job === id).map((e) => e.status), ['stopped']);
  assert.deepEqual(C.listInbox(), []);
});

test('等完以后工单锁一直拿不到：旧单不再停在等重试，任务图标受阻、进待处理', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const N = await import(pathToFileURL(path.join(f.home, 'lib/net-retry.mjs')));
  C.addTask('甲', { title: '写两段文字', who: 'backend' });
  const id = 'cx-1203-000000-ab01';
  C.saveJob({ id, kind: 'codex', mode: 'write', status: 'failed', retrying: true, networkError: true, netRetryAt: Date.now(),
    statusNote: '网络断了，第 1 次自动重试', project: '甲', taskId: 't1', cwd: f.project, task: '写两段文字',
    started: C.now(), ended: C.now(), role: { id: 'backend', name: '后端大师' }, warnings: [] });
  const graph = C.loadTasks('甲');
  Object.assign(graph.tasks[0], { status: 'doing', jobs: [id] });
  C.writeJSON(C.tasksFile('甲'), graph);
  // 另一个还活着的进程一直拿着这一单的锁
  const lock = C.jobFile(id) + '.lock';
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner-test'), JSON.stringify({ pid: process.pid, t: Date.now() }));
  t.after(() => fs.rmSync(lock, { recursive: true, force: true }));
  let followed = false;
  await N.retryNetworkJob(C.getJob(id), { at: Date.now(), count: 1, fresh: false },
    () => { followed = true; return { id: 'cx-never' }; }, 'codex-worker');
  fs.rmSync(lock, { recursive: true, force: true });
  const job = C.getJob(id);
  assert.equal(followed, false);
  assert.deepEqual([job.status, job.retrying, job.retriedBy], ['failed', undefined, undefined]);
  assert.match(job.retryError, /正忙/);
  assert.match(job.statusNote, /自动重试没能启动/);
  assert.equal(C.loadTasks('甲').tasks[0].status, 'blocked');
  const inbox = C.listInbox();
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].key, `net-retry:${id}`);
  assert.match(inbox[0].detail, new RegExp(`codex-worker resume ${id} .* --keep-round$`));
});

test('紧急会议暂停等待中的网络重试，散会后接回原任务', async (t) => {
  const { C, zk, home, id, brief } = await dispatch(t, "if (fs.existsSync('散会')) done(); else fail();", [1, 3, 10]);
  const { stopJob, resumeMeetingJob } = await import(pathToFileURL(path.join(home, 'lib/zk.mjs')));
  assert.ok(await until(() => C.getJob(id).retrying, 10000));
  assert.equal(stopJob(id, 'meeting-test'), true);
  const old = C.getJob(id);
  assert.deepEqual([old.status, old.pausedByMeeting, old.retrying, old.retriedBy], ['stopped', 'meeting-test', undefined, undefined]);
  fs.writeFileSync(path.join(old.cwd, '散会'), '');
  const { job } = await resumeMeetingJob(id, 'meeting-test');
  assert.equal(job.task, brief);
  assert.match(zk(['wait', job.id]), /----- 回复 -----\n续做完成/);
  assert.deepEqual(C.readJobs().map(j => j.id).sort(), [id, job.id].sort());
});

test('手动续接后断网再换人，两次自动接力都沿用手动轮次', async (t) => {
  const { C, zk, id } = await dispatch(t, `
    if (!args.includes('--conversation')) { sid(); done(); }
    else if (!fs.existsSync('断过网')) { fs.writeFileSync('断过网', ''); fail(); }
    else { console.error('error: 429 Too Many Requests'); process.exitCode = 3; }
  `, [0, 0, 0], (f) => {
    const fake = path.join(f.home, 'fake-claude.mjs');
    writeCommand(fake, 'console.log(JSON.stringify({type:"result",result:"接替后完成"}));\n');
    return { failover: { enabled: true, writeOrder: ['claude'] }, claude: { command: fake } };
  });
  assert.ok(await until(() => C.getJob(id).status === 'done', 10000));
  const manual = zk(['gemini', 'resume', id, '继续']).match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(manual).retriedBy, 10000));
  const retry = C.getJob(manual).retriedBy;
  const sub = await until(() => C.getJob(retry).substitutedBy, 10000);
  assert.ok(sub);
  assert.ok(await until(() => C.getJob(sub).status === 'done', 10000));
  for (const j of [manual, retry, sub]) assert.equal(C.getJob(j).followRound, 1);
  assert.match(zk(['wait', manual]), /接替后完成/);
});
