import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { api, fixture, until } from './fixture.mjs';

function writeDefault(C, id, text) {
  const dir = path.join(C.RULES, 'roles');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.md');
  fs.writeFileSync(file, text);
  return { text, custom: false, hasDefault: true, file };
}

function captureClaude(f) {
  const capture = path.join(f.home, 'prompt.txt');
  const fake = path.join(f.home, 'fake-claude');
  fs.writeFileSync(fake, [
    '#!/usr/bin/env node',
    `require('node:fs').writeFileSync(${JSON.stringify(capture)}, process.argv[process.argv.indexOf('-p') + 1]);`,
    `console.log(JSON.stringify({ type: 'result', result: '好了' }));`,
  ].join('\n'), { mode: 0o755 });
  f.config({ claude: { command: fake } });
  return async (id) => {
    assert.equal(await until(() => f.C.getJob(id)?.status !== 'running' && f.C.getJob(id)?.status), 'done');
    return fs.readFileSync(capture, 'utf8');
  };
}

test('默认职责、用户优先、与默认相同和恢复默认', async (t) => {
  const { C, home } = await fixture(t);
  const original = writeDefault(C, 'backend', '# 后端\n\n## 一句话\n按接口实现。\n');
  const file = path.join(home, 'roles/backend.md');
  assert.deepEqual(C.roleDoc(C.findRole('backend')), original);
  const custom = { text: '# 我的说明', custom: true, hasDefault: true, file };
  assert.deepEqual(C.saveRoleDoc('backend', '  # 我的说明\n'), custom);
  assert.deepEqual(C.roleDoc('backend'), custom);
  const previous = path.join(home, '保存前.md');
  fs.linkSync(file, previous);
  assert.equal(C.saveRoleDoc('backend', '下一版说明').text, '下一版说明');
  assert.equal(fs.readFileSync(previous, 'utf8'), custom.text, '原子替换后，旧文件仍保留完整内容');
  assert.deepEqual(C.saveRoleDoc('backend', original.text), original);
  assert.equal(fs.existsSync(file), false);
  assert.equal(C.saveRoleDoc('backend', '').custom, true);
  assert.equal(C.roleDoc('backend').text, '');
  assert.deepEqual(C.resetRoleDoc('backend'), original);
  assert.deepEqual(C.resetRoleDoc('backend'), original);
  assert.equal(fs.existsSync(file), false);
});

test('用户说明读不了时带默认说明派活，两份都读不了时仍能拆任务', async (t) => {
  const f = await fixture(t);
  const { C, home, project, zk } = f;
  const original = writeDefault(C, 'sage', '# 顾问默认分工\n## 什么时候派给我\n需要定架构时');
  const customFile = path.join(home, 'roles/sage.md');
  fs.mkdirSync(customFile, { recursive: true });
  assert.deepEqual(C.roleDoc('sage'), original);
  const prompt = captureClaude(f);
  const id = zk(['role', 'sage', project, '审架构']).match(/工单号：(cc-[\w-]+)/)[1];
  assert.ok((await prompt(id)).includes(original.text));

  fs.unlinkSync(original.file);
  fs.mkdirSync(original.file);
  assert.deepEqual(C.roleDoc('sage'), { text: '', custom: false, hasDefault: false, file: null });
  const request = await api(f);
  // 编辑页读不到它、保存也不许盖掉它
  const edit = await request('/api/roles/sage/doc');
  assert.equal(edit.code, 400);
  assert.match(edit.body.error, /读不了你改过的职责说明/);
  assert.throws(() => C.saveRoleDoc('sage', '新的'), /读不了你改过的职责说明/);
  assert.equal((await request('/api/roles/sage/doc', 'POST', { text: '新的' })).code, 400);
  assert.ok(fs.statSync(customFile).isDirectory());
  const plan = await request('/api/projects/甲/tasks/plan', 'POST', { text: '设计新组件' });
  assert.equal(plan.code, 200);
  const roster = JSON.parse((await prompt(plan.body.job)).match(/^职位表（职责和工具）：(.+)$/m)[1]);
  assert.equal(roster.find((r) => r.id === 'sage').when, '');

  fs.rmdirSync(customFile);
  assert.deepEqual(C.saveRoleDoc('sage', '本机说明'), { text: '本机说明', custom: true, hasDefault: false, file: customFile });
});

test('职责说明按 id 存取，拒绝非法 id、未知职位、错误类型和超长正文', async (t) => {
  const { C, home } = await fixture(t);
  const roles = C.loadRoles();
  // 即便旧职位表里已有不安全的 id，也不能据此访问职位目录以外的文件。
  C.saveRoles([...roles, { id: '../escape', name: '旧职位' }]);
  for (const id of ['../escape', '不存在', 'unknown', 'pm.md', '']) {
    assert.throws(() => C.saveRoleDoc(id, '测试'));
    assert.throws(() => C.resetRoleDoc(id));
  }
  assert.throws(() => C.roleDoc('../escape'));
  assert.equal(fs.existsSync(path.join(home, 'escape.md')), false);
  assert.throws(() => C.saveRoleDoc('pm', 3), /文字/);
  const limit = '甲'.repeat(19999) + '📌';
  assert.equal(C.saveRoleDoc('pm', limit).text, limit);
  assert.throws(() => C.saveRoleDoc('pm', limit + '乙'), /20000/);
  assert.equal(C.roleDoc('pm').text, limit);

  const role = { id: 'QA_1-x', name: '测试员' };
  C.saveRoles([...roles, role]);
  const empty = { text: '', custom: false, hasDefault: false, file: null };
  assert.deepEqual(C.roleDoc('unknown'), empty);
  assert.deepEqual(C.roleDoc(role), empty);
  const custom = C.saveRoleDoc(role.id, '新建职位也能写说明');
  assert.equal(custom.hasDefault, false);
  C.saveRoles([...roles, { ...role, name: '验收员' }]);
  assert.deepEqual(C.roleDoc(C.findRole('验收员')), custom);
  C.saveRoles(roles);
  assert.equal(fs.readFileSync(custom.file, 'utf8'), custom.text);
  assert.deepEqual(C.roleDoc(role.id), custom);
  C.saveRoles([...roles, role]);
  assert.deepEqual(C.resetRoleDoc(role.id), empty);
});

test('按完整二级标题取正文，保留子标题，支持最后一节和空节', async (t) => {
  const { C } = await fixture(t);
  const text = '# 测试\r\n## 负责什么\r\n\r\n写接口\r\n### 输入\r\n看派活单\r\n## 提交什么\r\n## 做完的标准\r\n 跑通测试 \r\n';
  assert.equal(C.roleDocSection(text, '负责什么'), '写接口\r\n### 输入\r\n看派活单');
  assert.equal(C.roleDocSection(text, '做完的标准'), '跑通测试');
  for (const title of ['负责', '输入', '提交什么', '不存在']) assert.equal(C.roleDocSection(text, title), '');
});

test('职责说明 API 读取、保存、重新读取、恢复及输入错误', async (t) => {
  const f = await fixture(t);
  const original = writeDefault(f.C, 'pm', '# 项目经理');
  const request = await api(f);
  const url = '/api/roles/pm/doc';
  assert.deepEqual(await request(url), { code: 200, body: original });
  const saved = await request(url, 'POST', { text: '  新的分工 ' });
  assert.deepEqual(saved, { code: 200, body: { text: '新的分工', custom: true, hasDefault: true, file: path.join(f.home, 'roles/pm.md') } });
  assert.deepEqual(await request(url), saved);
  for (const body of [{}, { reset: 'true' }, { text: null }, { text: '字'.repeat(20001) }]) {
    const response = await request(url, 'POST', body);
    assert.equal(response.code, 400);
    assert.ok(response.body.error);
  }
  assert.deepEqual(await request(url), saved);
  for (const id of ['unknown', '..%2Fescape']) {
    const bad = '/api/roles/' + id + '/doc';
    assert.equal((await request(bad)).code, 400);
    assert.equal((await request(bad, 'POST', { text: '说明' })).code, 400);
    assert.equal((await request(bad, 'POST', { reset: true })).code, 400);
  }
  assert.deepEqual(await request(url, 'POST', { reset: true }), { code: 200, body: original });
  assert.deepEqual(await request(url), { code: 200, body: original });
});

test('职位列表给出实际路径，主控切换身份和后台派活带全文，拆任务只按 when 选人', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;
  const original = writeDefault(C, 'sage', '默认的顾问说明');
  const pm = writeDefault(C, 'pm', '# 项目经理\n## 怎么干活\n逐项验收。');
  const baseList = zk(['role', 'list']);
  assert.ok(baseList.includes('职责说明：' + original.file + '\n'));
  const when = '查'.repeat(399) + '📌';
  const doc = C.saveRoleDoc('sage', `# 顾问\n## 什么时候派给我\n${when}超长部分\n## 提交什么\n提交架构草图。`);
  const list = zk(['role', 'list']);
  assert.ok(list.includes('职责说明：' + doc.file + '（用户改过）'));
  assert.ok(!list.includes(original.file));
  assert.ok(zk(['role', 'pm', project, '拆分需求']).includes('直接以项目经理的身份做：' + C.findRole('pm').desc + '\n\n' + pm.text));

  const prompt = captureClaude(f);
  const id = zk(['role', 'sage', project, '审架构']).match(/工单号：(cc-[\w-]+)/)[1];
  assert.ok((await prompt(id)).includes('职责：' + C.findRole('sage').desc + '\n\n## 你的职责说明（主控和你都照这个分工）\n' + doc.text));
  const request = await api(f);
  const plan = await request('/api/projects/甲/tasks/plan', 'POST', { text: '设计新组件' });
  assert.equal(plan.code, 200);
  const planPrompt = await prompt(plan.body.job);
  const roster = JSON.parse(planPrompt.match(/^职位表（职责和工具）：(.+)$/m)[1]);
  assert.equal(roster.find((r) => r.id === 'sage').when, when);
  assert.equal(roster.find((r) => r.id === 'pm').when, '');
  assert.equal(planPrompt, C.getJob(plan.body.job).task);
  assert.ok(!planPrompt.includes(pm.text));
  assert.ok(!planPrompt.includes('提交架构草图。'));
});

test('git 只忽略根目录 roles/ 下的职责说明', () => {
  const out = execFileSync('git', ['check-ignore', '--no-index', 'roles/x.md', 'rules/roles/x.md', 'lib/roles/x.md'],
    { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
  assert.equal(out, 'roles/x.md\n');
});
