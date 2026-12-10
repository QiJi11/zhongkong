// 交回末尾的「接下来」提示（只在命令行 zk wait / zk result 打印），和防套娃：外派任务里面不能再派活
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fixture, until } from './fixture.mjs';

const REVIEW_DEFAULT = '意见是线索，不是指令：必须修的逐条回代码核实，属实的派回原来的人修（最多两轮），查不实的不采纳；建议挑和目标有关的处理。';
const READ_DEFAULT = '标着推测的、要紧的事实和数字，用之前自己核实；出处附在给用户的回复里。';
const REFUSED = '这是外派任务里面，不能再派活。需要别人帮忙的，写进交回，由主控来派。';

// 假的 Codex：记下参数和环境里的 ZK_JOB；审查交回 json；任务以「失败」结尾时报错退出；
// 以「套娃」结尾时在自己里面再跑派活命令和只读命令，记下各自的退出码和输出
const fakeCodex = (home) => [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  "const { spawnSync } = require('node:child_process');",
  'const args = process.argv.slice(2);',
  'const task = args.at(-1).trimEnd();',
  `const cli = ${JSON.stringify(path.join(home, 'lib/zk.mjs'))};`,
  "const zk = (...a) => { const r = spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8' }); return { status: r.status, out: r.stdout, err: r.stderr }; };",
  "const nested = task.endsWith('套娃') ? { role: zk('role', '核查员', process.cwd(), '再派一单'), list: zk('role', 'list'), tasks: zk('task', 'list') } : null;",
  `fs.appendFileSync(${JSON.stringify(path.join(home, 'codex-calls.jsonl'))}, JSON.stringify({ args, job: process.env.ZK_JOB || null, nested }) + '\\n');`,
  "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-session-1' }));",
  "if (task.endsWith('失败')) { console.error('出错了'); process.exit(1); }",
  "const schema = args.includes('--output-schema') ? args[args.indexOf('--output-schema') + 1] : '';",
  "const review = { summary: '看过了', must_fix: [{ file: 'a.txt', line: 1, problem: '有问题', why: '会出错', fix: '改掉' }], suggestions: [] };",
  "fs.writeFileSync(args[args.indexOf('-o') + 1], schema.endsWith('review-schema.json') ? JSON.stringify(review) : '## 结论\\n好了');",
].join('\n');

// 默认职责说明换成测试用的这一份（不带「交回后主控怎么处理」），默认文字才稳定
function writeDefault(C, id, text) {
  const dir = path.join(C.RULES, 'roles');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + '.md'), text);
}

async function setup(t) {
  const f = await fixture(t);
  const { C, home, project, env } = f;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), '原来的');
  git('add', '-A');
  git('commit', '-qm', '起点');
  fs.writeFileSync(path.join(project, 'a.txt'), '改过的');
  const fake = path.join(home, 'fake-codex');
  fs.writeFileSync(fake, fakeCodex(home), { mode: 0o755 });
  f.config({ codex: { command: fake } });
  writeDefault(C, 'reviewer', '# 审查官\n\n## 一句话\n只拦会出大事的。\n');
  writeDefault(C, 'research', '# 调研员\n\n## 一句话\n查资料。\n');
  const calls = () => C.readText(path.join(home, 'codex-calls.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const settled = async (id) => {
    assert.ok(await until(() => C.getJob(id) && !['running', 'queued'].includes(C.getJob(id).status), 8000), '未结束：' + id);
    return C.getJob(id);
  };
  const idOf = (out) => out.match(/工单号：(\S+)/)[1];
  // 带上额外的环境跑一条命令，退出码和输出都拿回来（不抛错）
  const run = (args, extraEnv) => spawnSync(process.execPath, [path.join(home, 'lib/zk.mjs'), ...args],
    { cwd: project, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  return { ...f, calls, settled, idOf, run };
}

test('审查官做完的单：zk wait 末尾有「接下来」和「出自审查官」，结果文件和摘要里没有；模型进程带着自己的 ZK_JOB', async (t) => {
  const { C, zk, project, calls, settled, idOf } = await setup(t);
  const id = idOf(zk(['role', '审查官', project]));
  const job = await settled(id);
  assert.deepEqual([job.kind, job.mode, job.role.id, job.status, job.mustFix], ['codex', 'review', 'reviewer', 'done', 1]);
  const waited = zk(['wait', id]);
  assert.match(waited, /## 必须修（1）/);
  assert.ok(waited.endsWith(`\n\n接下来：${REVIEW_DEFAULT}向用户汇报时，说清哪些出自审查官、哪些你核实过。\n`), waited);
  assert.ok(zk(['result', id]).endsWith('出自审查官、哪些你核实过。\n'));
  // 只在命令行打印：结果文件、摘要（页面和通知用）里都没有
  assert.doesNotMatch(C.readText(C.jobResult(id)), /接下来/);
  assert.doesNotMatch(String(C.getJob(id).summary || ''), /接下来/);
  // 模型子进程的环境里有这一单的单号
  assert.equal(calls()[0].job, id);
});

test('职责说明里写了「交回后主控怎么处理」：交回时用那一节的文字，发给模型的提示词里没有这一节', async (t) => {
  const { C, zk, project, calls, settled, idOf } = await setup(t);
  const doc = C.saveRoleDoc('reviewer', [
    '# 审查官', '## 一句话', '只拦大事。',
    '## 交回后主控怎么处理', '- 这一节只给主控看', '- 属实的派回原来的人修；', '', '1. **建议**挑着处理',
    '## 做完的标准', '结论写清楚。',
  ].join('\n'));
  assert.equal(doc.custom, true);
  const id = idOf(zk(['role', '审查官', project]));
  await settled(id);
  const prompt = calls()[0].args.at(-1);
  assert.ok(prompt.includes('## 你的职责说明（主控和你都照这个分工）\n# 审查官\n## 一句话\n只拦大事。\n## 做完的标准\n结论写清楚。\n\n'), prompt);
  // 只看中控拼出来的职位部分（前面的规矩文件里可能提到这一节的名字）
  const header = prompt.slice(prompt.indexOf('# 你在团队里的职位：审查官'));
  assert.ok(header.length < prompt.length);
  assert.ok(!header.includes('## 交回后主控怎么处理') && !prompt.includes('这一节只给主控看'), '发给模型的提示词里不该有写给主控的那一节');
  const waited = zk(['wait', id]);
  assert.ok(waited.endsWith('\n\n接下来：这一节只给主控看。属实的派回原来的人修；建议挑着处理。向用户汇报时，说清哪些出自审查官、哪些你核实过。\n'), waited);
  assert.ok(!waited.includes(REVIEW_DEFAULT));

  // 没有职位对得上的单（直接 codex-worker review、职位表里没有 Codex 审查）：用这一家的名字
  C.saveRoles(C.loadRoles().filter((r) => !(r.engine === 'codex' && r.mode === 'review')));
  const bare = idOf(zk(['codex', 'review', project]));
  await settled(bare);
  assert.ok(zk(['wait', bare]).endsWith(`接下来：${REVIEW_DEFAULT}向用户汇报时，说清哪些出自 Codex、哪些你核实过。\n`));
});

test('去掉职责说明里的一节：在中间、在最后、没有这一节原样返回', async (t) => {
  const { C } = await fixture(t);
  const title = '交回后主控怎么处理';
  assert.equal(C.dropRoleDocSection('# 甲\n## 一句话\n写代码\n## 交回后主控怎么处理\n核实\n### 小节\n也去掉\n## 做完的标准\n测试通过\n', title),
    '# 甲\n## 一句话\n写代码\n## 做完的标准\n测试通过');
  assert.equal(C.dropRoleDocSection('# 甲\n## 一句话\n写代码\n\n##  交回后主控怎么处理 \r\n核实\r\n', title), '# 甲\n## 一句话\n写代码');
  const plain = '# 甲\n## 交回后\n不是这一节\n';
  assert.equal(C.dropRoleDocSection(plain, title), plain);
  assert.equal(C.dropRoleDocSection('', title), '');
});

test('失败的单和出报表的单不打印「接下来」', async (t) => {
  const { C, zk, project, settled, idOf } = await setup(t);
  const failed = await settled(idOf(zk(['role', '调研员', project, '这一单失败'])));
  assert.equal(failed.status, 'failed');
  const out = zk(['wait', failed.id]);
  assert.match(out, /----- 回复 -----/);
  assert.doesNotMatch(out, /接下来/);

  const fin = path.join(C.STATE, 'finance');
  fs.mkdirSync(fin, { recursive: true });
  const finId = 'cx-1209-100000-ab12';
  zk(['role', '首席财务官', fin, '写日报的要点'], undefined, { ZK_FINANCE_JOB: finId });
  const report = await settled(finId);
  assert.deepEqual([report.status, report.source], ['done', 'finance']);
  const printed = zk(['wait', finId]);
  assert.match(printed, /----- 回复 -----\n## 结论\n好了/);
  assert.doesNotMatch(printed, /接下来/);

  // 调研做完的照常打印，按只读调研给默认文字
  const read = await settled(idOf(zk(['role', '调研员', project, '查一下'])));
  assert.ok(zk(['wait', read.id]).endsWith(`接下来：${READ_DEFAULT}向用户汇报时，说清哪些出自调研员、哪些你核实过。\n`));
});

test('带 ZK_JOB 时派活、续接、开会的命令都被拒（退出码非 0），只读命令照常', async (t) => {
  const { C, zk, project, settled, idOf, run } = await setup(t);
  const done = await settled(idOf(zk(['role', '调研员', project, '查一下'])));
  const inJob = { ZK_JOB: 'cx-1209-000000-abcd' };
  const before = C.readJobs().map((j) => j.id).sort();
  for (const args of [
    ['role', '调研员', project, '任务'],
    ['role', '审查官', project],
    ['role', '项目经理', project, '自己做'],
    ['codex', 'write', project, '写代码'],
    ['codex', 'review', project],
    ['codex', 'resume', done.id, '接着做'],
    ['gemini', 'write', project, '写页面'],
    ['gemini', 'ask', project, '问一句'],
    ['gemini', 'resume', done.id, '接着做'],
    ['claude', 'resume', done.id, '接着做'],
    ['meeting', 'start', '开个会'],
  ]) {
    const r = run(args, inJob);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.equal(r.stderr.trim(), REFUSED, args.join(' '));
  }
  assert.deepEqual(C.readJobs().map((j) => j.id).sort(), before, '被拒的命令一单都没派出去');
  assert.ok(!fs.existsSync(path.join(project, C.WORKTREE_DIR)), '没建隔离副本');

  // 只读的照常
  for (const args of [['role', 'list'], ['role'], ['context'], ['task', 'list'], ['status'], ['wait', done.id], ['result', done.id]]) {
    const r = run(args, inJob);
    assert.equal(r.status, 0, args.join(' ') + '：' + r.stderr);
  }
  assert.match(run(['role', 'list'], inJob).stdout, /职位表/);
  assert.match(run(['wait', done.id], inJob).stdout, /接下来：/);
});

test('外派任务里面再跑派活命令被拦下，只读命令照常；ZK_JOB 只加在模型进程上，中控自己的进程不带', async (t) => {
  const { C, zk, project, calls, settled, idOf } = await setup(t);
  const outer = await settled(idOf(zk(['role', '调研员', project, '查一下再套娃'])));
  assert.equal(outer.status, 'done');
  const [call] = calls();
  assert.equal(call.job, outer.id);
  assert.notEqual(call.nested.role.status, 0);
  assert.equal(call.nested.role.err.trim(), REFUSED);
  assert.equal(call.nested.list.status, 0);
  assert.match(call.nested.list.out, /职位表/);
  assert.equal(call.nested.tasks.status, 0);
  assert.deepEqual(C.readJobs().map((j) => j.id), [outer.id], '里面没能再派出一单');

  // workerEnv（_run、会议席位等中控自己的进程都用它）去掉外面带进来的 ZK_JOB；runJob 给模型进程自己加
  process.env.ZK_JOB = 'cx-outer';
  try {
    assert.equal('ZK_JOB' in C.workerEnv(), false);
    assert.equal('ZK_JOB' in C.workerEnv({ ZK_BACKGROUND: '1' }), false);
    assert.equal(C.workerEnv({ ZK_JOB: 'cx-inner' }).ZK_JOB, 'cx-inner');
  } finally {
    delete process.env.ZK_JOB;
  }
});
