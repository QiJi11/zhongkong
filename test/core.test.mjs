import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { platformName } from '../lib/platform.mjs';
import { fixture } from './fixture.mjs';

test('技能库跳过符号链接指到库外的技能，库外的不能移到废纸篓', async (t) => {
  const { C, root } = await fixture(t);
  const outside = path.join(root, '库外');
  fs.mkdirSync(path.join(outside, 'x'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'x', 'SKILL.md'), '---\nname: 库外技能\n---\n');
  // 合集里的 skills 文件夹是指到库外的符号链接；合集里还有一个真的技能
  const coll = path.join(C.SKILLS, '合集');
  fs.mkdirSync(path.join(coll, 'y'), { recursive: true });
  fs.writeFileSync(path.join(coll, 'y', 'SKILL.md'), '---\nname: 库内技能\n---\n');
  fs.symlinkSync(outside, path.join(coll, 'skills'), 'dir');
  // 只有符号链接、没有真技能的合集算「缺 SKILL.md」
  fs.mkdirSync(path.join(C.SKILLS, '空合集'));
  fs.symlinkSync(outside, path.join(C.SKILLS, '空合集', 'skills'), 'dir');
  const lib = C.skillLibrary();
  assert.deepEqual(lib.skills.map((s) => s.id), [path.join('合集', 'y')]);
  assert.deepEqual(lib.missing, ['空合集']);
  assert.throws(() => C.trashSkill(path.join('合集', 'skills', 'x')), /技能库里没有这个技能/);
  assert.ok(fs.existsSync(path.join(outside, 'x', 'SKILL.md')));
});

test('归档的恢复和删除只认归档列表里名字完全一样的文件夹', async (t) => {
  const { C, root } = await fixture(t);
  fs.mkdirSync(path.join(C.ARCHIVE, '乙'), { recursive: true });
  C.writeJSON(path.join(C.ARCHIVE, '乙', C.PROJECT_META), { archived: { from: '乙', at: C.now() } });
  for (const bad of ['', '.', '..', '../甲', '乙/..', '乙/../..', '不存在', path.join(root, '甲'), undefined]) {
    assert.throws(() => C.restoreArchived(bad), /归档里没有这个项目/, String(bad));
    assert.throws(() => C.trashProject(bad, true), /归档里没有这个项目/, String(bad));
  }
  // 什么都没被挪走
  assert.ok(fs.existsSync(path.join(C.ARCHIVE, '乙')) && fs.existsSync(path.join(root, '甲')));
  assert.equal(C.restoreArchived('乙'), '乙');
  assert.ok(fs.existsSync(path.join(root, '乙')));
  assert.equal(C.readJSON(path.join(root, '乙', C.PROJECT_META)).archived, undefined);
});

test('新建项目时名字和想法按字面写进 CLAUDE.md，$$ 和占位符原样保留', async (t) => {
  const { C, root } = await fixture(t);
  const idea = '公式用 $$x$$ 包起来，$& 和 $1 也别动；{{项目名}} 是字面';
  const p = C.createProject('价格$$表', null, idea);
  const text = fs.readFileSync(path.join(root, '价格$$表', 'CLAUDE.md'), 'utf8');
  assert.match(text, /^# 价格\$\$表\n/);
  assert.ok(text.includes('\n' + idea + '\n'));
  assert.equal(p.desc, idea);
});

test('项目设置挂上用完工具的钩子；只清旧版生成的 PATH', async (t) => {
  const { C, project } = await fixture(t);
  const file = path.join(project, C.PROJECT_SETTINGS);
  const write = (env) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    C.writeJSON(file, { env, hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo 别人的' }] }] } });
    C.writeProjectSettings(project);
    return C.readJSON(file);
  };
  const old = write({ PATH: C.BIN + (platformName() === 'win' ? ';C:\\Windows' : ':/usr/bin:/bin'), OTHER: '1' });
  assert.deepEqual(old.env, { OTHER: '1' });
  const tool = old.hooks.PostToolUse;
  assert.deepEqual(tool[0], { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo 别人的' }] });
  assert.equal(tool.length, 2);
  assert.equal(tool[1].matcher, undefined);
  assert.equal(tool[1].hooks[0].timeout, 5);
  if (platformName() === 'win') {
    assert.deepEqual(tool[1].hooks[0].args?.slice(-2), ['hook', 'tool']);
    assert.equal(tool[1].hooks[0].onFailure, 'continue');
  } else {
    assert.match(tool[1].hooks[0].command, / hook tool$/);
  }
  assert.equal(old.hooks.Stop[0].hooks[0].timeout, 10);
  // 用户自己写的、只是包含中控目录的 PATH 不动
  const mine = '/my/tools:' + C.BIN + ':/usr/bin';
  assert.equal(write({ PATH: mine }).env.PATH, mine);
});

test('项目设置带 BOM 时合并和移除保留用户内容，坏文件逐字节不动', async (t) => {
  const { C, project } = await fixture(t);
  const file = path.join(project, C.PROJECT_SETTINGS);
  fs.mkdirSync(path.dirname(file));
  const user = { env: { MY_SETTING: '中文' }, permissions: { allow: ['Bash(ls:*)'] } };
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(user));
  assert.deepEqual(C.readJSON(file), user);
  assert.equal(C.writeProjectSettings(project), true);
  const merged = C.readJSON(file);
  assert.deepEqual(merged.env, user.env);
  assert.ok(merged.permissions.allow.includes('Bash(ls:*)'));
  assert.ok(merged.hooks.SessionStart);
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(merged));
  assert.equal(C.removeProjectSettings(project), true);
  assert.deepEqual(C.readJSON(file).permissions, user.permissions);
  assert.deepEqual(C.readJSON(file).env, user.env);
  for (const text of ['', '\uFEFF\r\n']) {
    fs.writeFileSync(file, text);
    assert.equal(C.writeProjectSettings(project), true);
    assert.ok(C.readJSON(file).hooks.SessionStart);
  }
  for (const text of ['\uFEFF{\r\n  "用户": "值",\r\n}', 'null', '[]', '123', '"文字"']) {
    const original = Buffer.from(text);
    fs.writeFileSync(file, original);
    assert.equal(C.writeProjectSettings(project), null);
    assert.equal(C.removeProjectSettings(project), null);
    assert.deepEqual(fs.readFileSync(file), original);
  }
  fs.renameSync(file, file + '.bak');
  fs.mkdirSync(file);
  assert.equal(C.writeProjectSettings(project), null);
  assert.equal(C.removeProjectSettings(project), null);
  assert.ok(fs.statSync(file).isDirectory());
});

test('职位表读出来的颜色统一成 #RRGGBB', async (t) => {
  const { C } = await fixture(t);
  C.writeJSON(C.ROLES_FILE, [
    { id: 'a', name: '甲', engine: 'claude', mode: 'self', color: '#12abEF', main: true },
    { id: 'b', name: '乙', engine: 'codex', mode: 'write', color: 'red"><script>' },
    { id: 'c', name: '丙', engine: 'gemini', mode: 'ask' },
    { id: 'd', name: '丁', engine: 'gemini', mode: 'ask', color: ['#123456'] },
  ]);
  // 新加的默认职位会补进已有的职位表（seats.test.mjs 里测），这里只看原来那几个
  assert.deepEqual(C.loadRoles().filter((r) => !C.ADDED_ROLES.includes(r.id)).map((r) => r.color), ['#12abEF', '#7b8494', '#7b8494', '#7b8494']);
  assert.equal(C.ENGINES.gemini.label, 'Antigravity');
});

test('挪进 _已删除 的名字带秒和随机串，同名不撞，返回实际位置', async (t) => {
  const { C, root } = await fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  // 不走访达（会真的进废纸篓），只测挪进 General/_已删除
  if (platformName() === 'mac') Object.defineProperty(process, 'platform', { value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const made = [];
  for (const n of [1, 2]) {
    const dir = path.join(root, '同名', String(n), '技能');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '记号'), String(n));
    made.push(C.trashPath(dir));
  }
  assert.notEqual(made[0].path, made[1].path);
  for (const [i, r] of made.entries()) {
    assert.equal(r.where, 'General/_已删除');
    assert.equal(path.dirname(r.path), path.join(root, '_已删除'));
    assert.match(path.basename(r.path), /^技能-\d{8}-\d{6}-[0-9a-f]{6}$/);
    assert.equal(fs.readFileSync(path.join(r.path, '记号'), 'utf8'), String(i + 1));
  }
});

test('已有项目的归档和删除按列表里的原名精确匹配，不会因为去掉空格挪错项目', async (t) => {
  const { C, root } = await fixture(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platformName() === 'mac') Object.defineProperty(process, 'platform', { value: 'linux' }); // 不走访达，只测挪进 General/_已删除
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const spaced = platformName() === 'win' ? '  乙' : ' 乙 ';
  for (const name of [' 甲', '乙', spaced]) fs.mkdirSync(path.join(root, name));
  for (const bad of ['甲 ', ' 乙', '不存在', '', undefined, '../甲']) {
    assert.throws(() => C.archiveProject(bad), /没有这个项目/, String(bad));
    assert.throws(() => C.trashProject(bad), /没有这个项目/, String(bad));
  }
  assert.equal(C.archiveProject(' 甲'), path.join(C.ARCHIVE, ' 甲'));
  assert.ok(fs.existsSync(path.join(root, '甲')) && !fs.existsSync(path.join(root, ' 甲')));
  const r = C.trashProject(spaced);
  assert.equal(path.dirname(r.path), path.join(root, '_已删除'));
  assert.ok(fs.existsSync(path.join(root, '乙')) && !fs.existsSync(path.join(root, spaced)));
});

test('技能扫描不顺着库里的符号链接找，同一个真实文件夹只算一次', async (t) => {
  const { C } = await fixture(t);
  const skill = (dir, name) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n`);
  };
  skill(path.join(C.SKILLS, '合集乙', 'x'), '乙里的 x');
  // 合集甲的 skills 是指到库里合集乙的符号链接
  skill(path.join(C.SKILLS, '合集甲', 'y'), '甲里的 y');
  fs.symlinkSync(path.join(C.SKILLS, '合集乙'), path.join(C.SKILLS, '合集甲', 'skills'), 'dir');
  const lib = C.skillLibrary();
  assert.deepEqual(lib.skills.map((s) => s.id).sort(), [path.join('合集乙', 'x'), path.join('合集甲', 'y')].sort());
  assert.deepEqual(lib.missing, []);
  assert.throws(() => C.trashSkill(path.join('合集甲', 'skills', 'x')), /技能库里没有这个技能/);
});

test('职位表按给的顺序存，分组名去掉首尾空格、最多 12 个字，空分组不存；默认职位里有大贤者和首席财务官', async (t) => {
  const { C } = await fixture(t);
  const roles = C.loadRoles();
  assert.ok(roles.some((r) => r.id === 'sage' && r.engine === 'claude' && r.mode === 'consult' && r.model === 'claude-fable-5-2'));
  assert.ok(roles.some((r) => r.id === 'cfo' && r.engine === 'codex' && r.mode === 'read' && r.model === 'gpt-6.3-astra'));
  const moved = [roles[2], { ...roles[0], group: '  主力  ' }, { ...roles[1], group: '这是一个特别特别长的分组名字' }, ...roles.slice(3).map((r) => ({ ...r, group: ' ' }))];
  const saved = C.saveRoles(moved);
  assert.deepEqual(saved.map((r) => r.id), moved.map((r) => r.id));
  assert.equal(saved[1].group, '主力');
  assert.equal(saved[2].group, '这是一个特别特别长的分组');
  assert.ok(saved.slice(3).every((r) => !('group' in r)));
  assert.deepEqual(C.loadRoles().map((r) => r.id), moved.map((r) => r.id));
});

test('整理成员只改顺序和分组：挪到某人前后、挪进分组、改名、解散，别的字段不动', async (t) => {
  const { C } = await fixture(t);
  const ids = () => C.loadRoles().map((r) => r.id + (r.group ? ':' + r.group : ''));
  C.saveRoles(C.loadRoles().map((r) => (r.id === 'cfo' ? { ...r, skills: ['某技能'] } : r)));
  C.arrangeRoles({ kind: 'move', id: 'cfo', group: '管钱', target: null });
  assert.equal(ids().at(-1), 'cfo:管钱');
  C.arrangeRoles({ kind: 'move', id: 'sage', group: '管钱', target: 'cfo', after: false });
  assert.deepEqual(ids().slice(-2), ['sage:管钱', 'cfo:管钱']);
  C.arrangeRoles({ kind: 'rename', from: '管钱', to: '  财务  ' });
  assert.deepEqual(ids().slice(-2), ['sage:财务', 'cfo:财务']);
  C.arrangeRoles({ kind: 'dissolve', name: '财务' });
  assert.deepEqual(ids().slice(-2), ['sage', 'cfo']);
  const cfo = C.loadRoles().find((r) => r.id === 'cfo');
  assert.deepEqual([cfo.model, cfo.skills, cfo.desc.length > 0], ['gpt-6.3-astra', ['某技能'], true]);
  assert.throws(() => C.arrangeRoles({ kind: 'move', id: '没有', group: '' }), /没有这个职位/);
});

test('主控可以是三家任意「主控处理」职位：把主控改成后台顾问时换成第一个主控处理的职位，其余 self 职位跟着主控走', async (t) => {
  const { C } = await fixture(t);
  const roles = C.loadRoles().map((r) => (r.main ? { ...r, mode: 'consult' } : r));
  const saved = C.saveRoles([roles.find((r) => r.id === 'sage'), ...roles.filter((r) => r.id !== 'sage')]);
  const main = saved.find((r) => r.main);
  assert.equal(main.mode, 'self');
  assert.equal(main.engine, 'claude');
  assert.equal(saved.filter((r) => r.main).length, 1);
  // 主控换到 Antigravity，其他 self 职位工具一起跟过去，模型空着按各自那家默认取
  const moved = C.saveRoles(saved.map((r) => (r.id === main.id ? { ...r, engine: 'gemini', model: '' } : r.mode === 'self' ? { ...r, model: '' } : r)));
  const gMain = moved.find((r) => r.main);
  assert.equal(gMain.engine, 'gemini');
  assert.equal(gMain.model, 'gemini-4-neon-high');
  assert.ok(moved.filter((r) => r.mode === 'self').every((r) => r.engine === 'gemini' && r.model === 'gemini-4-neon-high'));
  assert.throws(() => C.saveRoles(moved.map((r) => (r.mode === 'self' ? { ...r, mode: 'consult', main: false } : r))), /主控处理/);
});

test('改任务的事件记下真改了哪些：拉线只记 after，改状态才记 status，没改动不记', async (t) => {
  const { C } = await fixture(t);
  const a = C.addTask('甲', { title: '前一步', by: 'user' });
  const b = C.addTask('甲', { title: '后一步', by: 'user' });
  const events = () => C.recentEvents().filter((e) => e.event === 'task' && e.action === 'update');
  C.updateTask('甲', b.id, { after: [a.id] }, 'user');
  C.updateTask('甲', b.id, { after: [a.id] }, 'user'); // 没改动
  C.updateTask('甲', b.id, { status: 'doing' }, 'user');
  assert.deepEqual(events().map((e) => [e.fields, e.after]), [[['after'], [a.id]], [['status'], undefined]]);
});
