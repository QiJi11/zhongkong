import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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

test('Antigravity 改文件按每一步最后的状态分：改了、失败了、结果不明', () => {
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

test('Antigravity 动了文件先自己核对：没改成的只记一句，改了、核对后确实变了、跑命令的记需要人工干预并报给你', async (t) => {
  const f = await fixture(t);
  const { C, H, root, project, config, zk } = f;
  const dir = path.join(root, '文件');
  const repo = path.join(root, '仓库');
  fs.mkdirSync(dir);
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  for (const n of ['a.md', 'b.md']) fs.writeFileSync(path.join(repo, n), n);
  git('add', '-A');
  git('commit', '-qm', '起点');
  const old = path.join(dir, '旧.md');
  fs.writeFileSync(old, '旧');
  const hourAgo = new Date(Date.now() - 3600000);
  fs.utimesSync(old, hourAgo, hourAgo);
  for (const n of ['a.md', 'b.md']) fs.utimesSync(path.join(repo, n), hourAgo, hourAgo);
  const steps = [
    step(1, 'ERROR', 'write_to_file', { TargetFile: old }), // 派活前就有、没再改过：没改成
    step(2, 'ACTIVE', 'replace_file_content', { TargetFile: path.join(dir, '没有.md') }), // 文件不在：没改成
    step(3, 'ERROR', 'replace_file_content', { TargetFile: path.join(dir, '新.md') }), // 派活以后改过：交给人看
    step(4, 'ACTIVE', 'write_to_file', { TargetFile: path.join(repo, 'a.md') }), // 改过时间但和提交的一样：没改成
    step(5, 'ERROR', 'write_to_file', { TargetFile: 'b.md' }), // 相对路径，git 里有改动：交给人看
    step(6, 'ERROR', 'run_command', { CommandLine: 'rm -rf 某处' }), // 命令核对不了：交给人看
    step(7, 'DONE', 'write_to_file', { TargetFile: path.join(dir, '完成.md') }), // 它自己说改了
  ];
  const fake = path.join(f.home, 'fake-gemini');
  fs.writeFileSync(fake, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const prompt = process.argv[process.argv.indexOf('-p') + 1];",
    'const out = (o) => console.log(JSON.stringify(o));',
    // 派活单在提示词最后；前面的共享上下文里会出现上一单的「都改」，不能拿它认
    "if (prompt.trimEnd().endsWith('都改')) {",
    `  fs.writeFileSync(${JSON.stringify(path.join(dir, '新.md'))}, '新');`,
    `  fs.writeFileSync(${JSON.stringify(path.join(repo, 'a.md'))}, 'a.md');`,
    `  fs.writeFileSync(${JSON.stringify(path.join(repo, 'b.md'))}, '改了');`,
    `  for (const row of ${JSON.stringify(steps)}) out(row);`,
    "} else for (const row of " + JSON.stringify(steps.slice(0, 2)) + ") out(row);",
    "out({ event: 'result', result: { response: '好了' } });",
  ].join('\n'), { mode: 0o755 });
  config({ gemini: { command: fake } });
  const finished = (id) => until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status);
  const id = zk(['gemini', 'ask', repo, '都改']).match(/工单号：(\S+)/)[1];
  assert.equal(await finished(id), 'done');
  const job = C.getJob(id);
  assert.deepEqual([job.needsHuman, job.statusNote], [true, '需要人工干预']);
  const human = [`改了：write_to_file：${path.join(dir, '完成.md')}`, `报错了但文件在派活以后改过：replace_file_content：${path.join(dir, '新.md')}`,
    '报错了但文件在派活以后改过：write_to_file：b.md', '报错了、没法确认改没改：命令：rm -rf 某处'];
  const sorted = (list) => [...list].sort();
  assert.ok(job.warnings[0].startsWith('Antigravity 动了文件（应该只读），需要人工干预。'));
  assert.deepEqual(sorted(job.warnings[0].split('需要人工干预。')[1].split('；')), sorted(human));
  assert.deepEqual(sorted(job.warnings[1].split('（应该只读）：')[1].split('，')),
    sorted([`write_to_file：${old}`, `replace_file_content：${path.join(dir, '没有.md')}`, `write_to_file：${path.join(repo, 'a.md')}`]));
  const inbox = C.listInbox();
  assert.deepEqual(inbox.map((i) => [i.key, i.title, i.jobId]), [[`gemini-write:${id}`, '外派任务动了文件，需要人工干预', id]]);
  assert.deepEqual(sorted(inbox[0].detail.split('\n')), sorted(human));
  assert.ok(H.callsPage(new URLSearchParams('limit=5')).items.find((c) => c.id === id).problems.includes('needs-human'));
  // 没改成的不报：不记需要人工干预、不放待处理，只在警告里记一句
  C.resolveInbox(inbox[0].id);
  const quiet = zk(['gemini', 'ask', repo, '只试试']).match(/工单号：(\S+)/)[1];
  assert.equal(await finished(quiet), 'done');
  const q = C.getJob(quiet);
  assert.deepEqual([q.needsHuman, q.statusNote, q.warnings.length, C.listInbox().length], [undefined, undefined, 1, 0]);
  assert.ok(!H.callsPage(new URLSearchParams('limit=5')).items.find((c) => c.id === quiet).problems.includes('needs-human'));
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

test('工单结束时任务上没挂着这一单（任务删过又建了同号的）就不改任务状态，记一条警告', async (t) => {
  const { C, project, dispatch, finished } = await geminiFixture(t);
  const task = C.addTask('甲', { title: '旧任务' });
  const id = dispatch('copy', project, '慢慢看', '--task', task.id);
  assert.deepEqual(C.loadTasks('甲').tasks[0].jobs, [id]);
  C.clearTasks('甲');
  const fresh = C.addTask('甲', { title: '同号的新任务' });
  assert.equal(fresh.id, task.id);
  assert.equal(await finished(id), 'done');
  assert.equal(C.loadTasks('甲').tasks[0].status, 'todo');
  assert.ok(C.getJob(id).warnings.includes(`任务图上的 ${task.id} 没挂着这项外派任务（任务删过或换过），没改它的状态。`));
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
  const stuck = path.join(root, 'stuck.jsonl');
  fs.writeFileSync(stuck, '');
  fs.utimesSync(stuck, new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
  C.appendEvent({ event: 'prompt', t: Date.now() - 3600000, project: '甲', session: 'stuck', transcript: stuck });
  H.runMainWatchdog();
  C.saveJob({ id: 'lost-job', kind: 'codex', mode: 'read', status: 'running', pid: 2147483647, role: { id: 'research', name: '调研员', desc: '' }, started: new Date().toISOString() });
  C.listJobs();
  const dog = H.historyEvents().filter((e) => e.event === 'watchdog');
  assert.deepEqual(dog.map((e) => [e.session || e.job, e.role]), [['stuck', { id: 'pm', name: '项目经理' }], ['lost-job', { id: 'research', name: '调研员' }]]);
});
