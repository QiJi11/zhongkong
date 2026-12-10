// 职位 = 引擎 + 工作方式：三家的工作方式一样；Gemini 写代码；Gemini 只读的单真只读；写代码的位子三家都能接；新默认职位补进已有职位表
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { geminiAbort, splitGeminiExtra, GEMINI_GUARDED, GEMINI_SWITCHES } from '../lib/zk.mjs';
import { commandFor } from '../lib/meeting.mjs';
import * as CORE from '../lib/core.mjs';
import { fixture, until, api } from './fixture.mjs';

// agy 在无人值守时碰到要人点头的权限，整单停下，输出只剩这一行（退出码 0）
const JETSKI = (perm) => `jetski: no output produced — a tool required the "${perm}" permission that headless mode cannot prompt for, so it was auto-denied. Re-run interactively or allow it in --settings.`;

// 派活单在提示词最后；前面的共享上下文里会出现别的单的任务名，不能拿整段认
const fakeAgy = (calls) => [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  "const prompt = args[args.indexOf('-p') + 1];",
  `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
  `if (prompt.trimEnd().endsWith('越界写')) { console.log(${JSON.stringify(JETSKI('write_file'))}); process.exit(0); }`,
  'const out = (o) => console.log(JSON.stringify(o));',
  "out({ event: 'init', conversation_id: 'gm-conversation-1' });",
  // 正常回答里引用了 jetski 那一句（在 json 事件的正文里），不算停了
  `if (prompt.trimEnd().endsWith('引用')) { out({ event: 'result', result: { response: ${JSON.stringify('日志里有这么一句：\n' + JETSKI('write_file'))} } }); process.exit(0); }`,
  "if (args.includes('accept-edits')) {",
  "  fs.appendFileSync('gm.txt', 'Gemini 写的\\n');",
  "  out({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'write_to_file', tool_info: { parameters: { TargetFile: process.cwd() + '/gm.txt' } } } });",
  '}',
  "out({ event: 'result', result: { response: '## 改了什么\\n- gm.txt：写好了\\n## 测试结果\\n没跑，验收时请跑：node --test\\n## 没做完 / 拿不准的地方\\n无' } });",
].join('\n');

// 假的 Codex：任务以「额度」结尾时先在副本里留半成品再报额度用完；能写时在副本里写 cx.txt
const fakeCodex = (calls) => [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
  "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'codex-session-1' }));",
  "const write = args.some((a) => a.includes('workspace-write'));",
  "if (args.at(-1).trimEnd().endsWith('额度')) {",
  "  if (write) fs.writeFileSync('half.txt', 'Codex 写了一半');",
  "  console.log(JSON.stringify({ type: 'error', message: \"You've hit your usage limit. Try again in 2 hours.\" }));",
  '  process.exit(1);',
  '}',
  "if (write) fs.writeFileSync('cx.txt', 'Codex 写的');",
  "fs.writeFileSync(args[args.indexOf('-o') + 1], '## 结论\\n好了');",
].join('\n');

// 假的 Claude：审查时交回 json 代码块
const fakeClaude = (calls) => [
  '#!/usr/bin/env node',
  "const fs = require('node:fs');",
  'const args = process.argv.slice(2);',
  "const prompt = args[args.indexOf('-p') + 1];",
  `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, cwd: process.cwd() }) + '\\n');`,
  "const review = '```json\\n' + JSON.stringify({ summary: '看过了', must_fix: [{ file: 'a.txt', line: 1, problem: '有问题', why: '会出错', fix: '改掉' }], suggestions: [] }) + '\\n```';",
  "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-session' }));",
  "console.log(JSON.stringify({ type: 'result', result: prompt.includes('只交回一个 json 代码块') ? review : '好了', is_error: false }));",
].join('\n');

async function setup(t, more = {}) {
  const f = await fixture(t);
  const { C, home, project } = f;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), '原来的');
  git('add', '-A');
  git('commit', '-qm', '起点');
  const cmd = {};
  for (const [name, make] of [['agy', fakeAgy], ['codex', fakeCodex], ['claude', fakeClaude]]) {
    cmd[name] = path.join(home, 'fake-' + name);
    fs.writeFileSync(cmd[name], make(path.join(home, name + '-calls.jsonl')), { mode: 0o755 });
  }
  f.config({ gemini: { command: cmd.agy }, codex: { command: cmd.codex }, claude: { command: cmd.claude, model: 'claude-test' }, ...more });
  const R = await import(pathToFileURL(path.join(home, 'lib/relay.mjs')));
  const calls = (name) => C.readText(path.join(home, name + '-calls.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const settled = async (id) => {
    assert.ok(await until(() => C.getJob(id) && C.getJob(id).status !== 'running', 8000), '未结束：' + id);
    return C.getJob(id);
  };
  const idOf = (out) => out.match(/工单号：(\S+)/)[1];
  const promptOf = (call) => call.args[call.args.indexOf('-p') + 1];
  const argOf = (call, flag) => call.args[call.args.indexOf(flag) + 1];
  const real = (p) => fs.realpathSync(p);
  return { ...f, git, R, calls, settled, idOf, promptOf, argOf, real };
}

test('三家的工作方式一样（Claude 多一个主控处理），只读按工作方式算，每个组合都有名字', async (t) => {
  const { C } = await fixture(t);
  const { claude, codex, gemini } = C.ENGINES;
  assert.equal(claude.modes[0], 'self');
  assert.deepEqual(claude.modes.slice(1), codex.modes);
  assert.deepEqual(codex.modes, gemini.modes);
  assert.ok(!codex.modes.includes('self'));
  for (const engine of ['claude', 'codex', 'gemini']) {
    for (const mode of C.ENGINES[engine].modes) {
      assert.equal(C.roleReadOnly({ engine, mode }), mode !== 'write' && mode !== 'self', `${engine}:${mode}`);
      if (mode !== 'self') assert.ok(C.JOB_LABEL[`${engine}:${mode}`], `${engine}:${mode} 没有名字`);
    }
  }
  assert.equal(C.JOB_LABEL['gemini:write'], 'Gemini 写代码');
  // 存职位表时新组合都留得住
  C.saveRoles([...C.loadRoles(), { id: 'x1', name: '方案员', engine: 'codex', mode: 'plan' }, { id: 'x2', name: '复审', engine: 'claude', mode: 'review' }]);
  assert.deepEqual([C.findRole('方案员').mode, C.findRole('复审').mode], ['plan', 'review']);
});

test('前端大师（Gemini 写代码）：隔离副本、gm- 单号、挂任务；accept-edits 加权限、不加 --add-dir；续接参数一样；zk wait 有下一步，zk adopt 能合并', async (t) => {
  const { C, zk, project, calls, settled, idOf, promptOf, argOf, real } = await setup(t);
  C.addTask('甲', { title: '写页面', who: '前端大师' });
  assert.equal(C.loadTasks('甲').tasks[0].who, 'frontend', '按名字认得');
  const out = zk(['role', '前端大师', project, '写个页面', '--task', 't1']);
  assert.match(out, /已派出：前端大师（Gemini 写代码）/);
  const id = idOf(out);
  assert.match(id, /^gm-/);
  assert.deepEqual(C.loadTasks('甲').tasks[0].jobs, [id]);
  const job = await settled(id);
  assert.deepEqual([job.kind, job.mode, job.role.id, job.status, job.taskId, job.model, job.effort], ['gemini', 'write', 'frontend', 'done', 't1', 'gemini-4-neon-xhigh', undefined]);
  assert.equal(real(job.worktree), real(path.join(project, '.zk-worktrees', id)));
  assert.deepEqual(job.changes, ['?? gm.txt']);
  // 写代码单在副本里改文件是正常的：不报「动了文件」
  assert.deepEqual([job.needsHuman, job.warnings, C.listInbox()], [undefined, [], []]);
  const task = C.loadTasks('甲').tasks[0];
  assert.deepEqual([task.status, task.who], ['review', 'frontend']);

  const [call] = calls('agy');
  assert.equal(real(call.cwd), real(job.worktree));
  assert.equal(argOf(call, '--mode'), 'accept-edits');
  assert.deepEqual(JSON.parse(argOf(call, '--settings')), { permissions: { allow: ['read_file(*)'], deny: ['command(*)'] } });
  assert.ok(!call.args.includes('--add-dir'), '副本外的文件改不了');
  assert.equal(argOf(call, '--model'), 'gemini-4-neon-xhigh');
  const prompt = promptOf(call);
  for (const s of ['不能跑命令时写代码的规矩', '# 你在团队里的职位：前端大师', '# 本次：写代码\n', '写个页面']) assert.ok(prompt.includes(s), '提示词里没有：' + s);
  assert.ok(!prompt.includes('接替'), '不是接替的，提示词里不写接替');

  const waited = zk(['wait', id]);
  assert.match(waited, /改动文件（1）：\?\? gm\.txt/);
  assert.match(waited, new RegExp(`下一步：读完改动、在工作树里跑测试，合格就 zk adopt ${id}`));
  assert.match(waited, new RegExp(`追加：agy-ask resume ${id}`));

  // 续接：还在原来的副本里，模式和权限一样
  const next = await settled(idOf(zk(['gemini', 'resume', id, '再改一点'])));
  assert.deepEqual([next.kind, next.mode, next.worktree, next.parent, next.status], ['gemini', 'write', job.worktree, id, 'done']);
  const again = calls('agy')[1];
  assert.equal(real(again.cwd), real(job.worktree));
  assert.equal(argOf(again, '--mode'), 'accept-edits');
  assert.equal(argOf(again, '--settings'), argOf(call, '--settings'));
  assert.ok(!again.args.includes('--add-dir'));
  assert.equal(argOf(again, '--conversation'), 'gm-conversation-1');
  assert.equal(promptOf(again), '再改一点\n\n（规矩同前：只改当前工作树，不跑命令，不提交、不推送；交回格式同前。）');

  // agy-ask write 和 zk role 前端大师 一样
  const direct = C.getJob(idOf(zk(['gemini', 'write', project, '另一件'])));
  assert.deepEqual([direct.kind, direct.mode, direct.role.id], ['gemini', 'write', 'frontend']);
  assert.ok(direct.worktree && direct.worktree !== job.worktree);
  await settled(direct.id);

  zk(['adopt', next.id, '前端大师写的页面']);
  assert.equal(fs.readFileSync(path.join(project, 'gm.txt'), 'utf8'), 'Gemini 写的\nGemini 写的\n');
  assert.equal(fs.existsSync(job.worktree), false);
});

test('Gemini 只读的单都带 --mode plan：直接派的、顶别家只读位子的', async (t) => {
  const { C, R, zk, project, calls, settled, idOf, promptOf, argOf } = await setup(t);
  const ask = await settled(idOf(zk(['gemini', 'ask', project, '问一句'])));
  R.setCover('research', { engine: 'gemini', from: 'codex', until: Date.now() + 3600000, reason: '它的5 小时额度已用 90%', by: 'user' });
  const covered = await settled(idOf(zk(['role', '调研员', project, '查一下'])));
  assert.deepEqual([ask.status, covered.status, covered.kind, covered.mode, covered.coveringFor], ['done', 'done', 'gemini', 'read', 'codex']);
  for (const call of calls('agy')) {
    assert.equal(argOf(call, '--mode'), 'plan');
    assert.equal(argOf(call, '--add-dir'), C.ROOT);
    assert.deepEqual(JSON.parse(argOf(call, '--settings')), C.loadConfig().gemini.readSettings, '只读的单带上 readSettings，命令被拒后接着做，不整单停掉');
  }
  const [first, second] = calls('agy');
  assert.ok(promptOf(first).includes('不用写计划文件，也不要问「要不要执行」'));
  assert.ok(promptOf(second).includes('# 本次：只读调研（接替，只读）'));
});

test('写代码的位子三家都能顶：Codex 顶前端大师用 workspace-write、在隔离副本里改；Gemini 顶后端大师不再报错', async (t) => {
  const { C, R, zk, project, calls, settled, idOf, argOf, real } = await setup(t);
  const rec = R.startCover(C.findRole('backend'), 'gemini', { usage: {} });
  assert.deepEqual([rec.engine, rec.from], ['gemini', 'codex']);
  assert.deepEqual(R.chooseCover({ role: 'partner', engine: 'claude', until: Date.now() + 60000, reason: '' }).engine, 'claude');
  R.setCover('frontend', { engine: 'codex', from: 'gemini', until: Date.now() + 3600000, reason: '它的5 小时额度已用 90%', by: 'user' });
  const out = zk(['role', '前端大师', project, '写页面']);
  assert.match(out, /「前端大师」这段时间由 Codex 顶班/);
  const job = await settled(idOf(out));
  const cfg = C.loadConfig();
  // 顶班的单号沿用原来那个位子的前缀：前端大师是 Gemini 的位子，所以是 gm-
  assert.match(job.id, /^gm-/);
  assert.deepEqual([job.kind, job.mode, job.coveringFor, job.model, job.effort, job.status], ['codex', 'write', 'gemini', cfg.codex.write.model, cfg.codex.write.effort, 'done']);
  const [call] = calls('codex');
  assert.equal(real(call.cwd), real(job.worktree));
  assert.equal(argOf(call, '--sandbox'), 'workspace-write');
  assert.ok(call.args.includes('sandbox_mode="workspace-write"'));
  const prompt = call.args.at(-1);
  assert.ok(prompt.includes('# 写代码、审查、调研的规则') && prompt.includes('只有能跑命令的写代码单用这一节') && prompt.includes('# 顶班说明') && prompt.includes('# 本次：写代码（接替）'));
  assert.ok(!/^# .*(Codex|Claude|Gemini)/m.test(prompt.split('\n---\n')[0]), '规矩的标题里不点名哪一家');
  assert.deepEqual(job.changes, ['?? cx.txt']);
});

test('写代码的额度用完：默认先换 Gemini 在同一个副本里接着写；候选按 writeOrder，去掉自己那家和冷却中的', async (t) => {
  const { C, R, zk, project, calls, settled, idOf, promptOf, argOf, real } = await setup(t, { failover: { enabled: true } });
  const later = Date.now() + 60000;
  assert.deepEqual(C.loadConfig().failover.writeOrder, ['gemini', 'codex', 'claude']);
  assert.equal(R.pickSubstitute({ kind: 'gemini', mode: 'write' }, { cool: {} }), 'codex');
  assert.equal(R.pickSubstitute({ kind: 'gemini', mode: 'write' }, { cool: { codex: { until: later } } }), 'claude');
  assert.deepEqual(R.coverCandidates(C.findRole('partner'), { cool: { claude: { until: later } } }), ['codex']);

  const id = idOf(zk(['codex', 'write', project, '做个功能：额度']));
  assert.ok(await until(() => C.getJob(id)?.substitutedBy, 8000), '没换人');
  const orig = C.getJob(id);
  const sub = await settled(orig.substitutedBy);
  assert.match(sub.id, /^gm-/);
  assert.deepEqual([sub.kind, sub.mode, sub.coveringFor, sub.worktree, sub.role.id, sub.status], ['gemini', 'write', 'codex', orig.worktree, 'backend', 'done']);
  assert.deepEqual(sub.changes.sort(), ['?? gm.txt', '?? half.txt']);
  const [call] = calls('agy');
  assert.equal(real(call.cwd), real(orig.worktree));
  assert.equal(argOf(call, '--mode'), 'accept-edits');
  assert.ok(!call.args.includes('--add-dir'));
  for (const s of ['不能跑命令时写代码的规矩', '# 接替说明', '?? half.txt', '# 本次：写代码（接替）']) assert.ok(promptOf(call).includes(s), '提示词里没有：' + s);
  assert.match(zk(['wait', id]), new RegExp(`换 Gemini 接着做`));
});

test('Gemini 碰到被拦下的权限整单停下：标失败、原因是人话，不当成额度用完', async (t) => {
  const { C, R, zk, project, settled, idOf } = await setup(t, { failover: { enabled: true } });
  assert.equal(geminiAbort(JETSKI('command')), '想跑命令被拦下了');
  assert.equal(geminiAbort(JETSKI('write_file')), '想改隔离副本以外的文件，被拦下了，这一单停了；副本里已经改的还在');
  assert.match(geminiAbort(JETSKI('read_file')), /「read_file」权限/);
  assert.equal(geminiAbort('普通的回答'), null);

  const job = await settled(idOf(zk(['role', '前端大师', project, '越界写'])));
  assert.equal(job.status, 'failed');
  assert.ok(job.warnings.includes('想改隔离副本以外的文件，被拦下了，这一单停了；副本里已经改的还在。'), job.warnings.join('\n'));
  assert.deepEqual([job.quota, job.substitutedBy, job.failingOver], [undefined, undefined, undefined]);
  assert.deepEqual(R.cooldowns(), {});
  assert.match(C.readText(C.jobResult(job.id)), /想改隔离副本以外的文件/);
  assert.ok(!C.listInbox().some((i) => i.key === `failover:${job.id}`));
});

test('jetski 那一句只认 CLI 自己打在行首的、而且没有正常结论时：回答里引用了它的照常算做完；只读的单换只读的说法', async (t) => {
  const { C, zk, project, settled, idOf } = await setup(t);
  const quoted = JSON.stringify({ event: 'result', result: { response: '引用一下：' + JETSKI('write_file') } });
  assert.equal(geminiAbort(quoted), null, 'json 事件正文里的引用不算');
  assert.equal(geminiAbort('  ' + JETSKI('write_file')), null, '不在行首的不算');
  assert.equal(geminiAbort(JETSKI('write_file') + '\n' + JSON.stringify({ event: 'result', result: { response: '做完了' } })), null, '有正常结论的不算');
  assert.equal(geminiAbort('# 2026-12-02 运行：agy -p …\n' + JETSKI('write_file')), '想改隔离副本以外的文件，被拦下了，这一单停了；副本里已经改的还在', '运行记录的表头不算正文');
  assert.equal(geminiAbort(JETSKI('write_file'), 'plan'), '想改文件或跑命令被拦下了（这一单只读），这一单停了');
  assert.doesNotMatch(geminiAbort(JETSKI('edit_file'), 'ask'), /副本/);

  // 真实的 agy（1.5.22，stream-json）被拦下时：stdout 有 result 事件但 response 是空的，denied_actions 列着被拒的动作；jetski 那一行在 stderr
  const ev = (o) => JSON.stringify(o);
  const said = ev({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: '我先读一下这个文件。' } });
  const tool = ev({ event: 'step_update', step_update: { step_index: 2, state: 'ERROR', step_type: 'tool', tool_name: 'write_file' } });
  const empty = (denied) => ev({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: denied } });
  const real = [ev({ event: 'init', conversation_id: 'c1' }), said, tool, empty([{ action: 'write_file', display_name: 'WriteFile' }])];
  assert.equal(geminiAbort([...real, JETSKI('write_file')].join('\n')), '想改隔离副本以外的文件，被拦下了，这一单停了；副本里已经改的还在', '停之前说的半句话不算结论');
  assert.equal(geminiAbort([...real, 'Warning: something else on stderr', JETSKI('write_file')].join('\n')), '想改隔离副本以外的文件，被拦下了，这一单停了；副本里已经改的还在', 'stderr 里别的提示不影响');
  assert.equal(geminiAbort(real.join('\n')), '想改隔离副本以外的文件，被拦下了，这一单停了；副本里已经改的还在', '没收到 stderr 那一行时按 denied_actions 认');
  assert.match(geminiAbort([ev({ event: 'init' }), empty([{ action: 'read_file' }]), JETSKI('read_file')].join('\n'), 'plan'), /「read_file」权限/);
  assert.equal(geminiAbort([said, ev({ event: 'result', result: { response: '命令被拒了，其余做完了', denied_actions: [{ action: 'command' }] } })].join('\n')), null, '被拒后接着做完、有结论的不算停');
  assert.equal(geminiAbort(empty([])), null, '回答是空的但没有被拒的动作，不当成被拦下');

  const write = await settled(idOf(zk(['role', '前端大师', project, '把日志里那句引用'])));
  const ask = await settled(idOf(zk(['gemini', 'ask', project, '解释一下这句引用'])));
  for (const job of [write, ask]) {
    assert.equal(job.status, 'done', job.warnings.join('\n'));
    assert.ok(!job.warnings.some((w) => /被拦下了/.test(w)), job.warnings.join('\n'));
    assert.match(C.readText(C.jobResult(job.id)), /日志里有这么一句：/);
  }
  const blocked = await settled(idOf(zk(['gemini', 'ask', project, '越界写'])));
  assert.equal(blocked.status, 'failed');
  assert.ok(blocked.warnings.includes('想改文件或跑命令被拦下了（这一单只读），这一单停了。'), blocked.warnings.join('\n'));
});

test('config 里 gemini.extraArgs 放宽工作区或权限的参数不带上（连同值和 = 写法），普通选项照带，这一单记一句提醒', async (t) => {
  const { C, zk, project, home, config, calls, settled, idOf, argOf } = await setup(t);
  assert.deepEqual(splitGeminiExtra(['--add-dir=/a', '--include-directories', '/b', '/c', '--print-timeout', '30m', '-y', '--sandbox', '--mode', 'auto']),
    { kept: ['--print-timeout', '30m'], dropped: ['--add-dir=/a', '--include-directories /b /c', '-y', '--sandbox', '--mode auto'] });
  // 换运行的地方、换会话、换提示词或输出格式的也不带；--remote-agent、--continue 不带值，后面的普通选项照留
  assert.deepEqual(splitGeminiExtra(['--remote-agent', '--effort', 'high', '--conversation', 'abc', '-p', '别的提示', '--output-format=text', '--continue', '--agent', 'x']),
    { kept: ['--effort', 'high'], dropped: ['--remote-agent', '--conversation abc', '-p 别的提示', '--output-format=text', '--continue', '--agent x'] });
  const extra = ['--add-dir', '/x', '--mode', 'auto', '--settings={"permissions":{"allow":["command(*)"]}}', '--yolo', '--print-timeout', '30m'];
  config({ gemini: { command: path.join(home, 'fake-agy'), extraArgs: extra } });

  const write = await settled(idOf(zk(['role', '前端大师', project, '写个页面'])));
  const ask = await settled(idOf(zk(['gemini', 'ask', project, '问一句'])));
  const fin = path.join(C.STATE, 'finance');
  fs.mkdirSync(fin, { recursive: true });
  zk(['role', '文案高手', fin, '写文字'], undefined, { ZK_FINANCE_JOB: 'gm-1202-150812-abcd' });
  const finance = await settled('gm-1202-150812-abcd');
  assert.deepEqual([write.status, ask.status, finance.status, finance.source], ['done', 'done', 'done', 'finance']);

  const [w, a, fc] = calls('agy');
  const count = (call, flag) => call.args.filter((x) => x === flag || x.startsWith(flag + '=')).length;
  // 写代码：只有自己的 accept-edits 和权限设置，没有 --add-dir
  assert.deepEqual([count(w, '--mode'), argOf(w, '--mode'), count(w, '--settings'), count(w, '--add-dir')], [1, 'accept-edits', 1, 0]);
  assert.deepEqual(JSON.parse(argOf(w, '--settings')), C.loadConfig().gemini.writeSettings);
  // 只读：只有自己的 plan 和 --add-dir C.ROOT
  assert.deepEqual([count(a, '--mode'), argOf(a, '--mode'), count(a, '--add-dir'), argOf(a, '--add-dir'), count(a, '--settings')], [1, 'plan', 1, C.ROOT, 1]);
  assert.deepEqual(JSON.parse(argOf(a, '--settings')), C.loadConfig().gemini.readSettings);
  // 出报表的：plan，没有 --add-dir
  assert.deepEqual([count(fc, '--mode'), argOf(fc, '--mode'), count(fc, '--add-dir'), count(fc, '--settings')], [1, 'plan', 0, 1]);
  assert.deepEqual(JSON.parse(argOf(fc, '--settings')), C.loadConfig().gemini.readSettings);
  for (const call of [w, a, fc]) {
    for (const bad of ['/x', 'auto', '--yolo']) assert.ok(!call.args.includes(bad), `${bad} 被带上了`);
    assert.equal(argOf(call, '--print-timeout'), '30m');
  }
  for (const job of [write, ask, finance]) {
    assert.ok(job.warnings.some((x) => x.includes('「--add-dir /x」') && x.includes('「--mode auto」') && x.includes('「--yolo」') && x.includes('没带上')), job.warnings.join('\n'));
  }
});

test('extraArgs 的单横线长选项也去掉（agy 是 Go 风格解析）：受管名单里每个选项的单横线、双横线、= 写法都不带，普通选项照留', async (t) => {
  const { C, zk, project, home, config, calls, settled, idOf, argOf } = await setup(t);
  const plain = ['-print-timeout', '30m', '--print-timeout=30m', '--effort', 'high'];
  for (const name of GEMINI_GUARDED) {
    for (const dash of ['-', '--']) {
      const flag = dash + name;
      if (GEMINI_SWITCHES.has(name)) {
        assert.deepEqual(splitGeminiExtra([flag, ...plain]), { kept: plain, dropped: [flag] }, flag);
      } else {
        assert.deepEqual(splitGeminiExtra([flag, 'v1', ...plain]), { kept: plain, dropped: [`${flag} v1`] }, flag);
      }
      assert.deepEqual(splitGeminiExtra([`${flag}=v2`, ...plain]), { kept: plain, dropped: [`${flag}=v2`] }, `${flag}=`);
    }
  }
  // - 和 -- 本身不是选项名，照留
  assert.deepEqual(splitGeminiExtra(['--', '-']), { kept: ['--', '-'], dropped: [] });

  config({ gemini: { command: path.join(home, 'fake-agy'), extraArgs: ['-add-dir', '/x', '-mode=auto', '-settings', '{}', '-y', '-print-timeout', '30m'] } });
  const write = await settled(idOf(zk(['role', '前端大师', project, '写个页面'])));
  const ask = await settled(idOf(zk(['gemini', 'ask', project, '问一句'])));
  assert.deepEqual([write.status, ask.status], ['done', 'done']);
  const [w, a] = calls('agy');
  // 按统一后的名字数：不管几条横线、带不带 =
  const named = (call, name) => call.args.filter((x) => /^--?[^-=]/.test(x) && x.replace(/^--?/, '').split('=')[0] === name);
  assert.deepEqual([named(w, 'mode'), argOf(w, '--mode'), named(w, 'settings'), named(w, 'add-dir'), named(w, 'y')], [['--mode'], 'accept-edits', ['--settings'], [], []]);
  assert.deepEqual(JSON.parse(argOf(w, '--settings')), C.loadConfig().gemini.writeSettings);
  assert.deepEqual([named(a, 'mode'), argOf(a, '--mode'), named(a, 'add-dir'), argOf(a, '--add-dir'), named(a, 'settings')], [['--mode'], 'plan', ['--add-dir'], C.ROOT, ['--settings']]);
  assert.deepEqual(JSON.parse(argOf(a, '--settings')), C.loadConfig().gemini.readSettings, '只读单只有中控自己加的 readSettings，配置里的 -settings 没带上');
  for (const call of [w, a]) {
    assert.ok(!call.args.includes('/x') && !call.args.includes('{}'));
    assert.equal(argOf(call, '-print-timeout'), '30m');
  }
  assert.ok(write.warnings.some((x) => x.includes('「-add-dir /x」') && x.includes('「-mode=auto」') && x.includes('「-y」')), write.warnings.join('\n'));
});

test('续接也带上技能一节：Gemini 写代码的单 resume 时加 --skill，实际的提示词里有那个技能的说明', async (t) => {
  const { C, zk, project, calls, settled, idOf, promptOf } = await setup(t);
  fs.mkdirSync(path.join(C.SKILLS, 'demo'), { recursive: true });
  fs.writeFileSync(path.join(C.SKILLS, 'demo', 'SKILL.md'), '---\nname: 演示技能\ndescription: 演示用的技能说明\n---\n');
  const first = await settled(idOf(zk(['role', '前端大师', project, '写个页面'])));
  const next = await settled(idOf(zk(['gemini', 'resume', first.id, '再改一点', '--skill', 'demo'])));
  assert.deepEqual([next.mode, next.askedSkills], ['write', ['demo']]);
  const prompt = promptOf(calls('agy')[1]);
  assert.ok(prompt.startsWith('再改一点\n\n（规矩同前：只改当前工作树，不跑命令，不提交、不推送；交回格式同前。）\n\n'), prompt);
  assert.ok(prompt.includes('演示用的技能说明') && prompt.includes(path.join(C.SKILLS, 'demo', 'SKILL.md')), prompt);
});

test('别的组合也能派：Codex 出方案（只读沙箱）、Claude 审查（只读工具，交回 json）', async (t) => {
  const { C, zk, project, calls, settled, idOf, promptOf, argOf } = await setup(t);
  C.saveRoles([...C.loadRoles(), { id: 'cxplan', name: '方案员', engine: 'codex', mode: 'plan', model: 'cx-plan-model', effort: 'low' },
    { id: 'ccreview', name: '复审', engine: 'claude', mode: 'review', model: 'claude-review' }]);
  const plan = await settled(idOf(zk(['role', '方案员', project, '出个方案'])));
  assert.match(plan.id, /^cx-/);
  assert.deepEqual([plan.kind, plan.mode, plan.model, plan.effort, plan.status, plan.worktree], ['codex', 'plan', 'cx-plan-model', 'low', 'done', undefined]);
  const [cx] = calls('codex');
  assert.equal(argOf(cx, '--sandbox'), 'read-only');
  for (const s of ['# 出方案、看文案、咨询的规则', '# 你在团队里的职位：方案员', '# 本次：独立方案（只读）', '出个方案']) assert.ok(cx.args.at(-1).includes(s), '提示词里没有：' + s);
  assert.ok(!cx.args.at(-1).includes('接替'));

  fs.writeFileSync(path.join(project, 'a.txt'), '改过的');
  const review = await settled(idOf(zk(['role', '复审', project])));
  assert.match(review.id, /^cc-/);
  assert.deepEqual([review.kind, review.mode, review.model, review.status, review.mustFix, review.suggestions], ['claude', 'review', 'claude-review', 'done', 1, 0]);
  const [cl] = calls('claude');
  assert.ok(cl.args.includes('--add-dir') && !cl.args.includes('acceptEdits'));
  // 审查不上网
  assert.equal(argOf(cl, '--tools'), 'Read,Glob,Grep');
  assert.ok(!cl.args.slice(2).some((arg) => /WebSearch|WebFetch/.test(arg)));
  assert.ok(promptOf(cl).includes('# 本次：审查\n') && promptOf(cl).includes('只交回一个 json 代码块'));
  assert.ok(!promptOf(cl).includes('接替'));
});

test('已有职位表的用户补上新加的默认职位一次，原有职位不动，删掉的不再加回来', async (t) => {
  const { C, zk } = await fixture(t);
  const old = C.DEFAULT_ROLES.filter((r) => !C.ADDED_ROLES.includes(r.id)).map((r) => (r.id === 'backend' ? { ...r, name: '老后端', desc: '我自己改过的' } : r));
  C.writeJSON(C.ROLES_FILE, old);
  const roles = C.loadRoles();
  const ids = roles.map((r) => r.id);
  assert.deepEqual(ids.slice(ids.indexOf('backend'), ids.indexOf('backend') + 3), ['backend', 'frontend', 'partner'], '放在后端大师后面');
  assert.deepEqual(roles.filter((r) => !C.ADDED_ROLES.includes(r.id)), old, '原有职位的字段一个都不动');
  assert.deepEqual(C.readJSON(C.ROLES_FILE).filter((r) => !C.ADDED_ROLES.includes(r.id)), old);
  assert.deepEqual([C.findRole('前端大师').engine, C.findRole('前端大师').mode, C.findRole('后端搭档').mode], ['gemini', 'write', 'write']);
  assert.match(zk(['task', 'add', '画页面', '--who', '前端大师']), /（前端大师）/);
  assert.match(zk(['task', 'add', '分担后台', '--who', 'partner']), /（后端搭档）/);

  // 用户删掉后端搭档：之后不管哪个进程读都不加回来
  C.saveRoles(C.loadRoles().filter((r) => r.id !== 'partner'));
  assert.equal(C.findRole('partner'), null);
  const list = zk(['role', 'list']);
  assert.match(list, /前端大师/);
  assert.doesNotMatch(list, /后端搭档/);
  // 手改 roles.json 删掉的也一样
  C.writeJSON(C.ROLES_FILE, C.readJSON(C.ROLES_FILE).filter((r) => r.id !== 'frontend' && r.id !== 'chief-secretary'));
  assert.doesNotMatch(zk(['role', 'list']), /前端大师|后端搭档|总秘书/);
  assert.equal(C.loadRoles().some((r) => C.ADDED_ROLES.includes(r.id)), false);
});

// 另一个进程拿着职位表的锁 ms 毫秒，放锁前把 table 写进 roles.json（模拟一次正在写的保存）
async function holdRolesLock(f, ms, table) {
  const script = path.join(f.home, 'hold-roles-lock.mjs');
  fs.writeFileSync(script, [
    `import * as C from ${JSON.stringify(pathToFileURL(path.join(f.home, 'lib/core.mjs')).href)};`,
    `C.withLock(C.ROLES_FILE, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); C.writeJSON(C.ROLES_FILE, ${JSON.stringify(table)}); });`,
  ].join('\n'));
  const child = spawn(process.execPath, [script], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  assert.ok(await until(() => fs.existsSync(f.C.ROLES_FILE + '.lock'), 5000), '没拿到锁');
  return exited;
}

test('补新职位和保存用同一把锁：别人正在存时补职位会等它写完、在最新的表上补；保存也会等，两边的改动都不丢', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const old = C.DEFAULT_ROLES.filter((r) => !C.ADDED_ROLES.includes(r.id));
  C.writeJSON(C.ROLES_FILE, old);
  const edited = old.map((r) => (r.id === 'sage' ? { ...r, desc: '刚存的' } : r));

  // 存到一半时补职位：等存完，在存好的表上补
  const saving = await holdRolesLock(f, 400, edited);
  const roles = C.loadRoles();
  await saving;
  const file = C.readJSON(C.ROLES_FILE);
  assert.equal(file.find((r) => r.id === 'sage').desc, '刚存的', '刚存的改动被补职位盖掉了');
  assert.deepEqual(file.filter((r) => C.ADDED_ROLES.includes(r.id)).map((r) => r.id), ['frontend', 'partner', 'chief-secretary'], '新职位被保存盖掉了');
  assert.deepEqual(roles.map((r) => r.id), file.map((r) => r.id));

  // 别人拿着锁时保存：等它放锁再写，最后留下的是后存的这一份
  const mine = C.loadRoles().map((r) => (r.id === 'cfo' ? { ...r, desc: '后存的' } : r));
  const other = await holdRolesLock(f, 400, edited);
  C.saveRoles(mine);
  await other;
  const after = C.readJSON(C.ROLES_FILE);
  assert.equal(after.find((r) => r.id === 'cfo').desc, '后存的', '保存没等锁，被前一个写入盖掉了');
  assert.ok(after.some((r) => r.id === 'frontend'));
});

test('页面拿的是旧版本的职位表时保存被拒（「职位表在别处改过了，刷新后再改」），新职位还在，也不会被当成删掉', async (t) => {
  const f = await fixture(t);
  const { C, zk } = f;
  const old = C.DEFAULT_ROLES.filter((r) => !C.ADDED_ROLES.includes(r.id));
  C.writeJSON(C.ROLES_FILE, old);
  const stale = C.rolesVersion(); // 升级前打开的页面拿到的版本
  const request = await api(f);
  const st = (await request('/api/state')).body;
  assert.deepEqual(st.roles.filter((r) => C.ADDED_ROLES.includes(r.id)).map((r) => r.id), ['frontend', 'partner', 'chief-secretary']);
  assert.equal(st.rolesVersion, C.rolesVersion());
  assert.notEqual(st.rolesVersion, stale);

  const oldEdit = old.map((r) => (r.id === 'sage' ? { ...r, desc: '旧页面改的' } : r));
  for (const body of [{ roles: oldEdit, version: stale }, { roles: oldEdit }]) {
    const res = await request('/api/roles', 'POST', body);
    assert.equal(res.code, 409);
    assert.equal(res.body.error, '职位表在别处改过了，刷新后再改');
  }
  assert.ok(!C.readJSON(C.ROLES_FILE).some((r) => r.desc === '旧页面改的'));
  assert.deepEqual(C.loadRoles().filter((r) => C.ADDED_ROLES.includes(r.id)).map((r) => r.id), ['frontend', 'partner', 'chief-secretary']);
  assert.match(zk(['role', 'list']), /前端大师[\s\S]*后端搭档/);

  // 拿最新版本存就行；存完版本变了，再用同一个版本存会被拒
  const fresh = st.roles.map((r) => (r.id === 'sage' ? { ...r, desc: '新页面改的' } : r));
  const ok = await request('/api/roles', 'POST', { roles: fresh, version: st.rolesVersion });
  assert.equal(ok.code, 200);
  assert.equal(ok.body.version, C.rolesVersion());
  assert.equal(C.findRole('sage').desc, '新页面改的');
  assert.ok(C.findRole('frontend') && C.findRole('partner'));
  assert.equal((await request('/api/roles', 'POST', { roles: fresh, version: st.rolesVersion })).code, 409);
});

// 照 app/public/roles.js 的职位弹窗：打开时从同一份状态取职位、整张表和版本，保存、删除都在这份上改、带这份的版本
const clean = ({ readOnly, engineLabel, modeLabel, avatarUrl, faceUrl, crop, customAvatar, ...rest }) => rest;
const openDialog = (st, id) => ({ snap: { roles: st.roles.map(clean), version: st.rolesVersion }, r: { ...clean(st.roles.find((x) => x.id === id)) } });

test('两个窗口：A 先打开职位弹窗，B 改了模型存好，A 只改描述再存被拒（409），B 存的模型还在；删除、换头像也一样', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const request = await api(f);
  // 页面的弹窗保存不能再用 S.rolesVersion 配弹窗里的旧字段
  const page = fs.readFileSync(new URL('../app/public/roles.js', import.meta.url), 'utf8');
  assert.doesNotMatch(page, /saveRoleList\([^)]*S\.rolesVersion/);
  assert.match(page, /saveRoleList\(list, snap\.version\)/);

  const a = openDialog((await request('/api/state')).body, 'sage');
  // B：另一个窗口改模型，存成功
  const b = openDialog((await request('/api/state')).body, 'sage');
  const bList = b.snap.roles.map((x) => (x.id === 'sage' ? { ...b.r, model: 'B 换的模型' } : x));
  const bSaved = await request('/api/roles', 'POST', { roles: bList, version: b.snap.version });
  assert.equal(bSaved.code, 200);
  // A：只改描述，在自己那份表上改、带自己那份的版本
  const aList = a.snap.roles.map((x) => (x.id === 'sage' ? { ...a.r, desc: 'A 改的描述' } : x));
  const aSaved = await request('/api/roles', 'POST', { roles: aList, version: a.snap.version });
  assert.deepEqual([aSaved.code, aSaved.body.error], [409, '职位表在别处改过了，刷新后再改']);
  assert.equal(C.findRole('sage').model, 'B 换的模型');
  assert.notEqual(C.findRole('sage').desc, 'A 改的描述');
  // A 用旧快照删职位、换头像也被拒
  assert.equal((await request('/api/roles', 'POST', { roles: a.snap.roles.filter((x) => x.id !== 'cfo'), version: a.snap.version })).code, 409);
  assert.ok(C.findRole('cfo'));
  assert.equal((await request('/api/roles/sage/avatar', 'POST', { focus: 70, version: a.snap.version })).code, 409);
  assert.equal(C.findRole('sage').focus, undefined);

  // 返回的版本就是这次写进去的内容的版本，表和版本是同一份：拿它接着存（换头像、再存一次）都行
  assert.equal(bSaved.body.version, C.rolesVersion());
  assert.deepEqual(bSaved.body.roles, C.readJSON(C.ROLES_FILE));
  const av = await request('/api/roles/sage/avatar', 'POST', { focus: 70, version: bSaved.body.version });
  assert.equal(av.code, 200);
  assert.equal(av.body.version, C.rolesVersion());
  assert.equal(C.findRole('sage').focus, 70);
  const again = await request('/api/roles', 'POST', { roles: av.body.roles.map((x) => (x.id === 'sage' ? { ...x, desc: 'B 又改的' } : x)), version: av.body.version });
  assert.equal(again.code, 200);
  assert.deepEqual([C.findRole('sage').model, C.findRole('sage').focus, C.findRole('sage').desc], ['B 换的模型', 70, 'B 又改的']);
  // /api/state 的表和版本出自同一次读取
  const st = (await request('/api/state')).body;
  assert.equal(st.rolesVersion, C.rolesVersion());
  assert.deepEqual(st.roles.map(clean).map((r) => r.desc), C.readJSON(C.ROLES_FILE).map((r) => r.desc));
});

test('开会时 Gemini 的席位也带 readSettings：plan 模式下想跑一次命令不会让这次发言整个停掉', () => {
  const cfg = CORE.loadConfig();
  const { args } = commandFor({ engine: 'gemini', model: 'gemini-4-neon-high' }, { text: '发言', images: [] }, cfg);
  const at = (f) => args[args.indexOf(f) + 1];
  assert.equal(at('--mode'), 'plan');
  assert.deepEqual(JSON.parse(at('--settings')), cfg.gemini.readSettings);
  assert.deepEqual(cfg.gemini.readSettings.permissions.deny, ['command(*)', 'read_url(*)', 'execute_url(*)']);
});
