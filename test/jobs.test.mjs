import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { geminiWrites } from '../lib/zk.mjs';
import { fixture, lines, until } from './fixture.mjs';

const step = (step_index, state, tool_name, parameters) => ({ event: 'step_update', step_update: { step_index, state, step_type: 'tool', tool_name, tool_info: { parameters } } });
// 改了（DONE）、失败了（ERROR）、只有开始（ACTIVE）、读文件和不写文件的命令不算
const WRITES = [
  step(1, 'ACTIVE', 'write_to_file', { TargetFile: '/改了.md' }), step(1, 'DONE', 'write_to_file', { TargetFile: '/改了.md' }),
  step(2, 'ACTIVE', 'run_command', { CommandLine: 'rm -rf /失败' }), { event: 'step_update', step_update: { step_index: 2, state: 'ERROR' } },
  step(3, 'ACTIVE', 'replace_file_content', { TargetFile: '/不明.md' }),
  step(4, 'DONE', 'read_file', { Path: '/读.md' }), step(5, 'DONE', 'run_command', { CommandLine: 'ls 2>&1 >/dev/null' }),
];

test('Gemini 改文件按每一步最后的状态分：改了、失败了、结果不明', () => {
  assert.deepEqual(geminiWrites(lines(...WRITES, '不是 JSON 的 "step_update"')), {
    done: ['write_to_file：/改了.md'],
    failed: ['命令：rm -rf /失败'],
    unknown: ['replace_file_content：/不明.md'],
  });
  assert.deepEqual(geminiWrites(''), { done: [], failed: [], unknown: [] });
});

async function geminiFixture(t) {
  const f = await fixture(t);
  const fake = path.join(f.home, 'fake-gemini');
  fs.writeFileSync(fake, [
    '#!/usr/bin/env node',
    "const prompt = process.argv[process.argv.indexOf('-p') + 1];",
    'const out = (o) => console.log(JSON.stringify(o));',
    `if (prompt.includes('改文件')) for (const row of ${JSON.stringify(WRITES)}) out(row);`,
    `if (prompt.includes('记下')) require('node:fs').writeFileSync(${JSON.stringify(path.join(f.home, 'prompt.txt'))}, prompt);`,
    "setTimeout(() => out({ event: 'result', result: { response: '好了' } }), prompt.includes('慢') ? 2500 : 0);",
  ].join('\n'), { mode: 0o755 });
  f.config({ gemini: { command: fake } });
  const dispatch = (...args) => f.zk(['gemini', ...args]).match(/工单号：(\S+)/)[1];
  const finished = (id) => until(() => f.C.getJob(id)?.status !== 'running' && f.C.getJob(id)?.status);
  return { ...f, dispatch, finished };
}

test('Gemini 改了和结果不明的报警告和待处理，失败了的只在警告里另起一句', async (t) => {
  const { C, project, dispatch, finished } = await geminiFixture(t);
  const id = dispatch('ask', project, '改文件');
  assert.equal(await finished(id), 'done');
  const { warnings } = C.getJob(id);
  assert.deepEqual(warnings, [
    'Gemini 动了文件（应该只读）。改了：write_to_file：/改了.md；试过改、结果不明：replace_file_content：/不明.md',
    'Gemini 试过改文件，但没改成（应该只读）：命令：rm -rf /失败',
  ]);
  const inbox = C.listInbox();
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].detail, '改了：write_to_file：/改了.md\n结果不明：replace_file_content：/不明.md');
});

test('直接派活落到默认职位，工单、任务图、动态同一个；同一任务的另一单还在跑时不改任务状态', async (t) => {
  const { C, H, project, dispatch, finished } = await geminiFixture(t);
  const task = C.addTask('甲', { title: '改文案' });
  const slow = dispatch('copy', project, '慢慢看', '--task', task.id);
  const fast = dispatch('copy', project, '快速看', '--task', task.id);
  for (const id of [slow, fast]) assert.deepEqual(C.getJob(id).role, { id: 'copywriter', name: '文案高手', desc: C.loadRoles().find((r) => r.id === 'copywriter').desc });
  assert.equal(C.loadTasks('甲').tasks[0].who, 'copywriter');
  assert.deepEqual(H.historyEvents().filter((e) => e.event === 'dispatch').map((e) => e.role), [{ id: 'copywriter', name: '文案高手' }, { id: 'copywriter', name: '文案高手' }]);
  assert.equal(await finished(fast), 'done');
  assert.equal(C.getJob(slow).status, 'running', '慢的那单应当还在跑');
  assert.equal(C.loadTasks('甲').tasks[0].status, 'doing');
  assert.equal(await finished(slow), 'done');
  assert.equal(C.loadTasks('甲').tasks[0].status, 'review');
});

test('续接的提示词也带技能一节，技能库是空的就不加', async (t) => {
  const { C, home, project, dispatch, finished } = await geminiFixture(t);
  C.saveJob({ id: 'gm-old', kind: 'gemini', mode: 'copy', project: '甲', cwd: project, model: 'm', role: { id: 'copywriter', name: '文案高手' },
    status: 'done', sessionId: 'conv-1', started: C.now(), ended: C.now(), warnings: [] });
  const prompt = async (text) => {
    assert.equal(await finished(dispatch('resume', 'gm-old', text)), 'done');
    return fs.readFileSync(path.join(home, 'prompt.txt'), 'utf8');
  };
  assert.equal(await prompt('记下 1'), '记下 1\n\n（规矩同前：只读，不改任何文件；回答格式同前。）');
  fs.mkdirSync(path.join(C.SKILLS, 'a'), { recursive: true });
  fs.writeFileSync(path.join(C.SKILLS, 'a', 'SKILL.md'), '---\nname: 技能甲\ndescription: 写文案\n---\n');
  const roles = C.loadRoles();
  roles.find((r) => r.id === 'copywriter').skills = ['a'];
  C.writeJSON(C.ROLES_FILE, roles);
  const text = await prompt('记下 2');
  assert.ok(text.startsWith('记下 2\n\n（规矩同前：只读，不改任何文件；回答格式同前。）\n\n# 技能\n'));
  assert.ok(text.includes(`- 技能甲：写文案（${path.join(C.SKILLS, 'a', 'SKILL.md')}）`));
});

test('历史接口：调用带任务文字，详情带有没有改动，主控那一轮认会话号前 8 位，没归属项目的事件和技能，看门狗带职位', async (t) => {
  const { C, H, root, project } = await fixture(t);
  const session = 'abcdef12-3456-7890-session';
  const file = path.join(root, 'claude.jsonl');
  fs.writeFileSync(file, lines({ type: 'user', timestamp: 100, message: { content: '用户正文' } },
    { type: 'assistant', timestamp: 120, message: { id: 'a', model: 'm', stop_reason: 'end_turn', content: [] } }));
  C.appendEvent({ event: 'prompt', t: 100, project: '甲', session, transcript: file });
  C.appendEvent({ event: 'stop', t: 130, project: '甲', session, transcript: file });
  C.appendEvent({ event: 'ask', t: 140, title: '没归属项目' });
  const job = { id: 'cx-0101-000000-0001', kind: 'codex', mode: 'review', project: null, cwd: project, started: 200, ended: 300,
    status: 'done', model: 'm', task: '第一行任务' + '长'.repeat(300) + '\n第二行', diffFile: path.join(root, 'x.diff'), askedSkills: ['a'], warnings: [] };
  C.saveJob(job);
  C.saveJob({ ...job, id: 'gm-0101-000000-0002', kind: 'gemini', mode: 'ask', diffFile: undefined, task: '问一句', started: 400 });
  const q = (s) => new URLSearchParams(s);
  const calls = H.callsPage(q('limit=10')).items;
  const review = calls.find((c) => c.id === job.id);
  assert.equal(review.task, ('第一行任务' + '长'.repeat(300)).slice(0, 200));
  assert.equal(calls.find((c) => c.id === 'gm-0101-000000-0002').task, '问一句');
  assert.equal(H.historyDetail('job', job.id).hasDiff, true);
  assert.equal(H.historyDetail('job', 'gm-0101-000000-0002').hasDiff, false);
  const turn = calls.find((c) => c.kind === 'turn');
  assert.equal(turn.id, 'cl-abcdef12-1');
  assert.equal(H.historyDetail('turn', 'abcdef12', '1').call.session, session);
  assert.equal(H.historyDetail('turn', session, '1').call.session, session);
  assert.equal(H.historyDetail('turn', 'abcdef1', '1'), null);
  assert.deepEqual(H.eventPage(q('project=__none__')).events.map((e) => e.event), ['ask']);
  assert.deepEqual(H.skillsPage(q('project=__none__')).uses.map((u) => [u.callId, u.status]).sort(),
    [['cx-0101-000000-0001', 'asked-unused'], ['gm-0101-000000-0002', 'asked-unused']]);
  assert.deepEqual(H.skillsPage(q('project=甲')).uses, []);
  // 看门狗：主控卡住记主控的职位，中断的工单记工单的职位
  C.appendEvent({ event: 'prompt', t: Date.now() - 3600000, project: '甲', session: 'stuck' });
  H.runMainWatchdog();
  C.saveJob({ id: 'lost-job', kind: 'codex', mode: 'read', status: 'running', pid: 2147483647, role: { id: 'research', name: '调研员', desc: '' }, started: new Date().toISOString() });
  C.listJobs();
  const dog = H.historyEvents().filter((e) => e.event === 'watchdog');
  assert.deepEqual(dog.map((e) => [e.session || e.job, e.role]), [['stuck', { id: 'pm', name: '项目经理' }], ['lost-job', { id: 'research', name: '调研员' }]]);
});
