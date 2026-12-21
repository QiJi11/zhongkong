import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { eventState, projectEventStates, projectSessionStates } from '../lib/feed.mjs';
import { watchdogSessions } from '../lib/history.mjs';
import { api, fixture, testShell } from './fixture.mjs';

const rec = (session, event, t, more = {}) => ({ session, project: '甲', event, t, transcript: `/对话/${session}.jsonl`, ...more });

test('项目状态按对话合并：旧对话结束不盖掉还开着的新对话；等批准不改状态，单独列出', () => {
  // 旧对话的 end 比新对话的最后一件事还晚
  const two = projectSessionStates([rec('新', 'stop', 200), rec('旧', 'end', 300)]);
  assert.deepEqual(two.get('甲'), { state: 'idle', since: 200, session: '新', transcript: '/对话/新.jsonl', approvals: [] });
  // 干活中 > 空闲；since、记录文件取决定状态的那个对话；等批准的对话照常算干活中，另外列在 approvals 里
  const busy = projectSessionStates([rec('等', 'prompt', 400, { approval: { since: 500, message: '要跑 rm' } }), rec('干', 'prompt', 100), rec('闲', 'stop', 900)]);
  assert.deepEqual(busy.get('甲'), { state: 'working', since: 400, session: '等', transcript: '/对话/等.jsonl',
    approvals: [{ session: '等', since: 500, message: '要跑 rm' }] });
  // 等批准之前是空闲的，就还是空闲
  const idle = projectSessionStates([rec('等', 'stop', 400, { approval: { since: 500, message: '' } })]).get('甲');
  assert.deepEqual([idle.state, idle.approvals.length], ['idle', 1]);
  // 同一档里取最近的；批准以后的 resume 算干活中
  assert.equal(projectSessionStates([rec('a', 'prompt', 100), rec('b', 'resume', 300)]).get('甲').session, 'b');
  // 全结束了、或者没有项目的，都不在结果里（没在运行）
  assert.equal(projectSessionStates([rec('a', 'end', 100), rec('b', 'end', 50)]).has('甲'), false);
  assert.equal(projectSessionStates([{ ...rec('a', 'prompt', 1), project: null }]).size, 0);
  assert.deepEqual(['prompt', 'resume', 'stop', 'start', 'idle', 'permission', 'end'].map((event) => eventState({ event })),
    ['working', 'working', 'idle', 'idle', 'idle', 'working', 'off']);
});

test('钩子给每个对话写最新状态；两个对话时旧的结束不影响新的；没有状态文件时退回按事件算', async (t) => {
  const { C, zk } = await fixture(t);
  assert.equal(C.readSessionStates(), null);
  const hook = (event, session, more = {}) => zk(['hook', event], JSON.stringify({ session_id: session, transcript_path: `/对话/${session}.jsonl`, ...more }));
  hook('start', 'old-session');
  hook('prompt', 'new-session');
  hook('end', 'old-session');
  const records = C.readSessionStates();
  assert.deepEqual(records.map((r) => [r.session, r.project, r.event]).sort(), [['new-session', '甲', 'prompt'], ['old-session', '甲', 'end']]);
  const latest = C.readSessionState('new-session');
  assert.deepEqual(Object.keys(latest).sort(), ['engine', 'event', 'project', 'session', 't', 'transcript']);
  assert.equal(latest.engine, 'claude');
  assert.equal(latest.transcript, '/对话/new-session.jsonl');
  assert.equal(projectSessionStates(records).get('甲').state, 'working');
  // 干活中途压缩上下文（SessionStart，source 是 compact）：还在干活；空闲时手动压缩的照常算空闲
  hook('start', 'new-session', { source: 'compact' });
  assert.deepEqual([C.readSessionState('new-session').event, C.readSessionState('new-session').t], ['prompt', latest.t]);
  hook('stop', 'new-session');
  hook('start', 'new-session', { source: 'compact' });
  assert.equal(C.readSessionState('new-session').event, 'start');
  hook('prompt', 'new-session');
  // 太久没动的不算
  const old = C.sessionStateFile('new-session');
  fs.utimesSync(old, new Date(Date.now() - 8 * 86400000), new Date(Date.now() - 8 * 86400000));
  assert.deepEqual(C.readSessionStates().map((r) => r.session), ['old-session']);
  // 退回按事件算：每个项目看最后一件钩子事件，派活这类事件不算
  const events = [{ event: 'prompt', project: '甲', session: 'a', transcript: '/a', t: 1 }, { event: 'dispatch', project: '甲', t: 2 },
    { event: 'resume', project: '乙', session: 'b', t: 3 }, { event: 'permission', project: '丙', waitKind: 'permission', message: '批准', t: 4 },
    { event: 'start', project: '丁', t: 5 }, { event: 'end', project: '丁', t: 6 }];
  const byEvents = projectEventStates(events);
  assert.deepEqual(byEvents.get('甲'), { state: 'working', since: 1, session: 'a', transcript: '/a', approvals: [] });
  assert.deepEqual([byEvents.get('乙').state, byEvents.get('丙').state, byEvents.get('丙').approvals, byEvents.has('丁')],
    ['working', 'working', [{ session: null, since: 4, message: '批准' }], false]);
  // 等批准的事件不改状态：之前空闲就还是空闲
  const waitIdle = projectEventStates([{ event: 'stop', project: '戊', session: 's', t: 1 }, { event: 'permission', project: '戊', session: 's', message: '要批准', t: 2 }]);
  assert.deepEqual([waitIdle.get('戊').state, waitIdle.get('戊').approvals], ['idle', [{ session: 's', since: 2, message: '要批准' }]]);
});

test('等批准时对话照常算干活中；用完工具后清掉批准并关掉待处理；不在等批准时 tool 钩子什么都不写', async (t) => {
  const { C, H, zk } = await fixture(t);
  const send = (event, session, more = {}) => zk(['hook', event], JSON.stringify({ session_id: session, transcript_path: '/对话/s.jsonl', ...more }));
  send('prompt', 's');
  const promptAt = C.readSessionState('s').t;
  send('permission', 's', { message: 'Claude Code 要运行 rm' });
  const waiting = C.readSessionState('s');
  assert.deepEqual([waiting.event, waiting.t, waiting.approval.message], ['prompt', promptAt, 'Claude Code 要运行 rm']);
  assert.deepEqual(C.listInbox().map((i) => i.key), ['claude-wait:甲:s']);
  const state = projectSessionStates(C.readSessionStates()).get('甲');
  assert.deepEqual([state.state, state.approvals], ['working', [{ session: 's', since: waiting.approval.since, message: 'Claude Code 要运行 rm' }]]);

  send('tool', 's', { tool_name: 'Bash', tool_response: { stdout: '好' } });
  const after = C.readSessionState('s');
  assert.equal(after.event, 'resume');
  assert.equal(after.approval, undefined);
  assert.equal(after.waitKind, undefined);
  assert.equal(after.message, undefined);
  assert.equal(after.transcript, '/对话/s.jsonl');
  assert.deepEqual(C.listInbox(), []);
  const resume = H.historyEvents().filter((e) => e.event === 'resume');
  assert.deepEqual(resume.map(({ t, ...e }) => e), [{ event: 'resume', project: '甲', session: 's', engine: 'claude' }]);
  assert.deepEqual(projectSessionStates(C.readSessionStates()).get('甲').approvals, []);

  // 已经恢复了、或者本来就在干活：tool 钩子不写状态、不记事件
  const file = C.sessionStateFile('s');
  const before = [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs, fs.readFileSync(C.EVENTS, 'utf8')];
  send('tool', 's');
  send('tool', 'unseen-session');
  send('tool', '');
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs, fs.readFileSync(C.EVENTS, 'utf8')], before);
  assert.equal(fs.existsSync(C.sessionStateFile('unseen-session')), false);
  // 等你发消息（idle）不是等批准，也不恢复
  send('idle', 's');
  send('tool', 's');
  assert.equal(C.readSessionState('s').event, 'idle');

  // 主控的时间段：批准以后接着干，这一轮还没结束
  const tl = path.join(C.STATE, 'turn.jsonl');
  const now = Date.now();
  fs.writeFileSync(tl, [
    { type: 'user', timestamp: new Date(now - 5000).toISOString(), message: { content: '做' } },
    { type: 'assistant', timestamp: new Date(now - 4000).toISOString(), message: { id: 'a', model: 'm', stop_reason: 'end_turn', content: [] } },
  ].map((r) => JSON.stringify(r)).join('\n'));
  C.appendEvent({ event: 'prompt', project: '甲', session: 'turn', transcript: tl, t: now - 5000 });
  C.appendEvent({ event: 'permission', project: '甲', session: 'turn', waitKind: 'permission', t: now - 3500 });
  C.appendEvent({ event: 'resume', project: '甲', session: 'turn', t: now - 3000 });
  assert.equal(H.historyDetail('turn', 'turn', 1).call.ended, null);
});

test('技能库从有变成空时告诉主控对话一次', async (t) => {
  const { C, zk } = await fixture(t);
  fs.mkdirSync(path.join(C.SKILLS, 'a'), { recursive: true });
  fs.writeFileSync(path.join(C.SKILLS, 'a', 'SKILL.md'), '---\nname: 技能甲\n---\n');
  const send = (event, session) => zk(['hook', event], JSON.stringify({ session_id: session }));
  const context = (out) => (out ? JSON.parse(out).hookSpecificOutput.additionalContext : '');
  assert.match(context(send('start', 's')), /技能甲/);
  assert.equal(send('prompt', 's'), '');
  fs.rmSync(path.join(C.SKILLS, 'a'), { recursive: true });
  assert.match(context(send('prompt', 's')), /技能库现在是空的，之前分的技能都不在了/);
  assert.equal(send('prompt', 's'), '');
  // 从来没收到过清单的对话，库是空的就不提技能（同项目开着别的对话，会有一段别的对话在做什么的提示，那是另一回事）
  assert.doesNotMatch(context(send('start', 'other')), /技能/);
  fs.mkdirSync(path.join(C.SKILLS, 'a'));
  fs.writeFileSync(path.join(C.SKILLS, 'a', 'SKILL.md'), '---\nname: 技能甲\n---\n');
  assert.match(context(send('prompt', 's')), /技能甲/);
});

test('批准按对话分开：别的对话的事件不关它，同一个对话的任何后续事件都关它；页面状态带 approvals', async (t) => {
  const f = await fixture(t);
  const { C, zk } = f;
  const send = (event, session, more = {}) => zk(['hook', event], JSON.stringify({ session_id: session, transcript_path: `/对话/${session}.jsonl`, ...more }));
  send('prompt', 'a');
  send('permission', 'a', { message: '要改文件' });
  send('prompt', 'b');
  // 另一个对话发消息、做完、结束、重开，都不关 a 的批准
  for (const event of ['stop', 'idle', 'prompt', 'end', 'start']) send(event, 'b');
  assert.deepEqual(C.listInbox().map((i) => i.key), ['claude-wait:甲:a']);
  const request = await api(f);
  const state = await request('/api/state');
  const p = state.body.projects.find((x) => x.name === '甲');
  assert.equal(p.state, 'working');
  assert.equal(p.message, undefined);
  assert.deepEqual(p.approvals.map((x) => [x.session, x.message]), [['a', '要改文件']]);
  // 按对话分开：a 在干活、等批准，b 重开后空闲；记录文件不在时没有标题、那一步和上下文
  assert.deepEqual(p.sessions.map((s) => [s.session, s.short, s.state, s.approval?.message ?? null, s.title, s.action, s.context, s.doing]),
    [['a', 'a', 'working', '要改文件', null, null, null, []], ['b', 'b', 'idle', null, null, null, null, []]]);
  // 第二次等批准：从第一次开始算，待处理只有一条
  send('permission', 'a', { message: '还要跑命令' });
  assert.equal(C.readSessionState('a').approval.since, p.approvals[0].since);
  assert.deepEqual(C.listInbox().map((i) => [i.key, i.detail]), [['claude-wait:甲:a', '还要跑命令']]);
  // a 自己的任何后续事件（这里是做完了）把它关掉
  send('stop', 'a');
  assert.deepEqual(C.listInbox(), []);
  assert.equal(C.readSessionState('a').approval, undefined);
  // 归档项目时关掉这个项目里每个对话的批准，别的项目的不动
  send('prompt', 'c');
  send('permission', 'c', { message: '批准' });
  C.addInbox({ key: 'claude-wait:甲乙:x', project: '甲乙', title: '别的项目' });
  assert.equal((await request('/api/projects/甲/archive', 'POST')).code, 200);
  assert.deepEqual(C.listInbox().map((i) => i.key), ['claude-wait:甲乙:x']);
});

test('Stop 钩子递回复：有回复时拦下这一轮结束、取走递话、记 deliveredAt、记成 resume；stop_hook_active 时不拦；没有回复时照旧', async (t) => {
  const f = await fixture(t);
  const { C, zk } = f;
  const request = await api(f);
  const send = (event, session, more = {}) => zk(['hook', event], JSON.stringify({ session_id: session, transcript_path: `/对话/${session}.jsonl`, ...more }));
  const ask = (session, title, ...opts) => zk(['ask', title, ...opts.flatMap((o) => ['--option', o])], undefined, { ZK_SESSION: session }).match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  const queue = (session) => path.join(C.STATE, 'inbox-notices', `${session}.json`);
  const lastHook = (session) => C.recentEvents().filter((e) => e.session === session).at(-1);

  // 没有递话：stop 什么都不输出，照旧记 stop
  send('prompt', 's');
  assert.equal(send('stop', 's'), '');
  assert.equal(C.readSessionState('s').event, 'stop');
  assert.equal(lastHook('s').event, 'stop');

  // 主控在干活时用户在中控点了快捷回复 A：这一轮结束时拦下，原因里写回复
  send('prompt', 's');
  const id = ask('s', '用 A 还是 B', 'A', 'B');
  const res = await request(`/api/inbox/${id}/answer`, 'POST', { answer: 'A' });
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.deliveryText, '已记下，主控这一轮做完就会收到。');
  assert.ok(fs.existsSync(queue('s')));
  const out = JSON.parse(send('stop', 's'));
  assert.deepEqual(Object.keys(out).sort(), ['decision', 'reason']);
  assert.equal(out.decision, 'block');
  assert.match(out.reason, /^用户在中控回复了：A（回的是你问的「用 A 还是 B」）\n/);
  // 取走了：队列空了，待处理记上 deliveredAt
  assert.equal(fs.existsSync(queue('s')), false);
  assert.equal(typeof C.getInbox(id).deliveredAt, 'number');
  // 这一轮没结束：对话状态和事件记成 resume（带 relay），不记 stop
  assert.equal(C.readSessionState('s').event, 'resume');
  assert.deepEqual([lastHook('s').event, lastHook('s').relay], ['resume', 'inbox']);
  assert.equal(C.recentEvents().filter((e) => e.session === 's' && e.event === 'stop').length, 1);

  // 拦下后接着做的这一轮：对话状态记 relayedAt，这一轮里等批准、批准后接着干都留着
  assert.equal(typeof C.readSessionState('s').relayedAt, 'number');
  send('permission', 's', { message: '要跑命令' });
  assert.equal(typeof C.readSessionState('s').relayedAt, 'number', '等批准时留着');
  send('tool', 's');
  assert.deepEqual([C.readSessionState('s').event, typeof C.readSessionState('s').relayedAt], ['resume', 'number'], '批准以后接着干也留着');
  // 这时再回复：这一轮结束时不会再拦（stop_hook_active），要等下次说话，送达说明按空闲说
  const idMid = ask('s', '顺便改个名');
  const mid = await request(`/api/inbox/${idMid}/answer`, 'POST', { answer: '改' });
  assert.deepEqual([mid.code, mid.body.delivery, mid.body.delivered], [200, 'idle', true]);
  assert.equal(mid.body.deliveryText, '已记下，主控下次说话时会收到。想让它马上接着做，到 Claude 桌面软件里对那个对话说一句「继续」。');
  // 接着做完的那次 stop（stop_hook_active）照常结束、不拦，清掉 relayedAt
  assert.equal(send('stop', 's', { stop_hook_active: true }), '');
  assert.equal(C.readSessionState('s').event, 'stop');
  assert.equal(C.readSessionState('s').relayedAt, undefined);
  assert.ok(fs.existsSync(queue('s')), '这一轮里的回复还在队列里');
  // 下次说话时收到这一轮里的回复；第一条只递过一次，不再递
  const next = send('prompt', 's');
  assert.match(next, /用户在中控回复了：改/);
  assert.doesNotMatch(next, /用户在中控回复了：A/);
  assert.equal(C.readSessionState('s').relayedAt, undefined);

  // stop_hook_active 为 true（已经是被拦下后接着做的那一轮）：有回复也不拦，防止停不下来；留到下次说话时递
  const id2 = ask('s', '要不要清缓存');
  assert.equal((await request(`/api/inbox/${id2}/answer`, 'POST', { answer: '清' })).code, 200);
  assert.equal(send('stop', 's', { stop_hook_active: true }), '');
  assert.equal(C.readSessionState('s').event, 'stop');
  assert.ok(fs.existsSync(queue('s')), '没取走');
  assert.equal(C.getInbox(id2).deliveredAt, undefined);
  assert.match(send('prompt', 's'), /用户在中控回复了：清/);
  assert.equal(typeof C.getInbox(id2).deliveredAt, 'number');

  // 只有「总秘书已转告」（不用接着做）：stop 不拦，照旧记 stop，留到下次说话时递
  const id3 = ask('s', '换不换主题');
  zk(['inbox', 'relay', id3]);
  assert.equal(send('stop', 's'), '');
  assert.equal(C.readSessionState('s').event, 'stop');
  assert.ok(fs.existsSync(queue('s')));
  assert.match(send('prompt', 's'), /总秘书已经把「换不换主题」告诉你的用户了/);
  assert.equal(C.getInbox(id3).deliveredAt, undefined, '还开着的不算送到回复');

  // 转告过、后来又回复了：一起取走，「已转告、等回复」那句不再说；别的对话的 stop 拿不到
  const id4 = ask('s', '用哪个端口');
  zk(['inbox', 'relay', id4]);
  zk(['inbox', 'answer', id4, '7788']);
  send('prompt', 'other');
  assert.equal(send('stop', 'other'), '');
  const out4 = JSON.parse(send('stop', 's'));
  assert.match(out4.reason, /用户回复了「用哪个端口」：7788/);
  assert.doesNotMatch(out4.reason, /总秘书已经把/);
  assert.equal(fs.existsSync(queue('s')), false);
});

test('全局钩子出错时退出码 0、什么都不输出：输入坏了、重模块加载失败、后台和会议里的对话、不认识的事件', async (t) => {
  const { C, root, home, env } = await fixture(t);
  const run = (entry, event, input, extraEnv = {}, cwd = root) =>
    spawnSync(process.execPath, [entry, event], { cwd, env: { ...env, ...extraEnv }, input, encoding: 'utf8' });
  const quiet = (r, what) => assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], what);
  const entry = path.join(home, 'lib/global-hook.mjs');
  const fresh = path.join(root, '新文件夹');
  fs.mkdirSync(fresh);

  quiet(run(entry, 'start', '{坏的 JSON'), '输入不是 JSON');
  quiet(run(entry, 'start', ''), '没有输入');
  quiet(run(entry, 'start', '[1,2]'), '输入不是对象');
  quiet(run(entry, 'start', JSON.stringify({ cwd: fresh }), { CLAUDE_PROJECT_DIR: fresh }), '没有对话号');
  quiet(run(entry, 'bogus', JSON.stringify({ session_id: 'gbogus01', cwd: fresh }), { CLAUDE_PROJECT_DIR: fresh }), '不认识的事件');
  quiet(run(entry, 'start', JSON.stringify({ session_id: 'gbg00001', cwd: fresh }), { CLAUDE_PROJECT_DIR: fresh, ZK_BACKGROUND: '1' }), '后台对话');
  quiet(run(entry, 'start', JSON.stringify({ session_id: 'gmeet001', cwd: fresh }), { CLAUDE_PROJECT_DIR: fresh, ZK_MEETING: 'm1' }), '会议对话');
  assert.equal(fs.existsSync(path.join(fresh, C.PROJECT_SETTINGS)), false);
  assert.equal(fs.existsSync(path.join(C.STATE, 'autolinked')), false);

  // 只有入口文件、重模块都不在（比如中控装坏了）：加载失败也吞掉
  const broken = path.join(root, '_坏的中控');
  fs.mkdirSync(path.join(broken, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(broken, 'state', 'autolinked'), { recursive: true });
  fs.copyFileSync(entry, path.join(broken, 'lib/global-hook.mjs'));
  fs.writeFileSync(path.join(broken, 'state', 'autolinked', 'gbroken1'), '1');
  const brokenEntry = path.join(broken, 'lib/global-hook.mjs');
  for (const ev of ['prompt', 'stop', 'start']) {
    quiet(run(brokenEntry, ev, JSON.stringify({ session_id: 'gbroken1', cwd: fresh }), { CLAUDE_PROJECT_DIR: fresh }), `已接上的对话，${ev}`);
  }
  quiet(run(brokenEntry, 'start', JSON.stringify({ session_id: 'gbroken2', cwd: fresh }), { CLAUDE_PROJECT_DIR: fresh }), '新对话');
  // 装进设置里的完整命令（带 2>/dev/null || true）：入口文件不在了也不报错
  const G = await import(pathToFileURL(path.join(home, 'lib/global-hooks.mjs')));
  const gone = spawnSync(testShell(), ['-c', G.globalHookCommand('start', path.join(root, '_不存在的中控'))], { env, input: '{}', encoding: 'utf8' });
  assert.deepEqual([gone.status, gone.stdout, gone.stderr], [0, '', '']);
});

test('等批准的提醒按对话算：别的对话有动静不打断，同一次等批准只提醒一次', () => {
  const thresholds = { mainSilentMin: 30, permissionRemindMin: 10 };
  const ev = (session, event, min) => ({ session, event, t: min * 60000, project: '甲', transcript: '/log/' + session });
  const states = (events, min) => watchdogSessions(events, thresholds, min * 60000, () => 1);
  const events = [ev('a', 'prompt', 0), ev('a', 'permission', 1), ev('b', 'prompt', 5), ev('b', 'stop', 8)];
  const a = states(events, 12).find((s) => s.session === 'a');
  assert.deepEqual([a.waiting, a.waitSince, a.remind], [true, 60000, true]);
  // 提醒过了就不再提醒，直到这次等批准结束
  const reminded = [...events, { event: 'watchdog', action: 'remind', session: 'a', t: 12 * 60000 }];
  assert.equal(states(reminded, 40).find((s) => s.session === 'a').remind, false);
  // b 在 a 等批准期间干活，30 分钟没动静按 b 自己算
  const b = states([...events, ev('b', 'prompt', 9)], 40).find((s) => s.session === 'b');
  assert.deepEqual([b.stalled, b.report], [true, true]);
});
