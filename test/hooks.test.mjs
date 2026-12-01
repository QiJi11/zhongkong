import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { eventState, projectEventStates, projectSessionStates } from '../lib/feed.mjs';
import { fixture } from './fixture.mjs';

const rec = (session, event, t, more = {}) => ({ session, project: '甲', event, t, transcript: `/对话/${session}.jsonl`, ...more });

test('项目状态按对话合并：旧对话结束不盖掉还开着的新对话', () => {
  // 旧对话的 end 比新对话的最后一件事还晚
  const two = projectSessionStates([rec('新', 'stop', 200), rec('旧', 'end', 300)]);
  assert.deepEqual(two.get('甲'), { state: 'idle', since: 200, message: '', session: '新', transcript: '/对话/新.jsonl' });
  // 干活中 > 等你批准 > 空闲；since、message、记录文件取决定状态的那个对话
  const busy = projectSessionStates([rec('等', 'permission', 500, { waitKind: 'permission', message: '要跑 rm' }), rec('干', 'prompt', 100), rec('闲', 'stop', 900)]);
  assert.deepEqual(busy.get('甲'), { state: 'working', since: 100, message: '', session: '干', transcript: '/对话/干.jsonl' });
  const wait = projectSessionStates([rec('等', 'notification', 500, { waitKind: 'permission', message: '要跑 rm' }), rec('闲', 'idle', 900, { waitKind: 'input' })]);
  assert.deepEqual([wait.get('甲').state, wait.get('甲').message, wait.get('甲').since], ['needs', '要跑 rm', 500]);
  // 同一档里取最近的；批准以后的 resume 算干活中
  assert.equal(projectSessionStates([rec('a', 'prompt', 100), rec('b', 'resume', 300)]).get('甲').session, 'b');
  // 全结束了、或者没有项目的，都不在结果里（没在运行）
  assert.equal(projectSessionStates([rec('a', 'end', 100), rec('b', 'end', 50)]).has('甲'), false);
  assert.equal(projectSessionStates([{ ...rec('a', 'prompt', 1), project: null }]).size, 0);
  assert.deepEqual(['prompt', 'resume', 'stop', 'start', 'idle', 'permission', 'end'].map((event) => eventState({ event })),
    ['working', 'working', 'idle', 'idle', 'idle', 'needs', 'off']);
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
  assert.deepEqual(Object.keys(latest).sort(), ['event', 'project', 'session', 't', 'transcript']);
  assert.equal(latest.transcript, '/对话/new-session.jsonl');
  assert.equal(projectSessionStates(records).get('甲').state, 'working');
  // 太久没动的不算
  const old = C.sessionStateFile('new-session');
  fs.utimesSync(old, new Date(Date.now() - 8 * 86400000), new Date(Date.now() - 8 * 86400000));
  assert.deepEqual(C.readSessionStates().map((r) => r.session), ['old-session']);
  // 退回按事件算：每个项目看最后一件钩子事件，派活这类事件不算
  const events = [{ event: 'prompt', project: '甲', session: 'a', transcript: '/a', t: 1 }, { event: 'dispatch', project: '甲', t: 2 },
    { event: 'resume', project: '乙', session: 'b', t: 3 }, { event: 'permission', project: '丙', waitKind: 'permission', message: '批准', t: 4 },
    { event: 'start', project: '丁', t: 5 }, { event: 'end', project: '丁', t: 6 }];
  const byEvents = projectEventStates(events);
  assert.deepEqual(byEvents.get('甲'), { state: 'working', since: 1, message: '', session: 'a', transcript: '/a' });
  assert.deepEqual([byEvents.get('乙').state, byEvents.get('丙').state, byEvents.get('丙').message, byEvents.has('丁')], ['working', 'needs', '批准', false]);
});

test('等批准后用完工具恢复成干活中，并关掉待处理；不在等批准时 tool 钩子什么都不写', async (t) => {
  const { C, H, zk } = await fixture(t);
  const send = (event, session, more = {}) => zk(['hook', event], JSON.stringify({ session_id: session, transcript_path: '/对话/s.jsonl', ...more }));
  send('prompt', 's');
  send('permission', 's', { message: 'Claude 要运行 rm' });
  assert.equal(C.readSessionState('s').waitKind, 'permission');
  assert.deepEqual(C.listInbox().map((i) => i.key), ['claude-wait:甲']);
  assert.equal(projectSessionStates(C.readSessionStates()).get('甲').state, 'needs');

  send('tool', 's', { tool_name: 'Bash', tool_response: { stdout: '好' } });
  const after = C.readSessionState('s');
  assert.equal(after.event, 'resume');
  assert.equal(after.waitKind, undefined);
  assert.equal(after.message, undefined);
  assert.equal(after.transcript, '/对话/s.jsonl');
  assert.deepEqual(C.listInbox(), []);
  const resume = H.historyEvents().filter((e) => e.event === 'resume');
  assert.deepEqual(resume.map(({ t, ...e }) => e), [{ event: 'resume', project: '甲', session: 's' }]);
  assert.equal(projectSessionStates(C.readSessionStates()).get('甲').state, 'working');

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
  // 从来没收到过清单的对话，库是空的就什么都不说
  assert.equal(send('start', 'other'), '');
  fs.mkdirSync(path.join(C.SKILLS, 'a'));
  fs.writeFileSync(path.join(C.SKILLS, 'a', 'SKILL.md'), '---\nname: 技能甲\n---\n');
  assert.match(context(send('prompt', 's')), /技能甲/);
});
