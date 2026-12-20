// 全局钩子的安装和去掉（~/.claude/settings.json）。只写临时目录里的设置文件，绝不碰真实的 ~/.claude/settings.json
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as G from '../lib/global-hooks.mjs';
import { platformName } from '../lib/platform.mjs';
import { fixture } from './fixture.mjs';

const REAL_SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');

function tempSettings(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'zk-global-hooks-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.claude', 'settings.json');
  assert.notEqual(file, REAL_SETTINGS);
  return { dir, file };
}

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const mineCount = (data) => Object.values(data.hooks || {}).flat().flatMap((m) => m.hooks || []).filter(G.isGlobalHook).length;

const USER_SETTINGS = {
  theme: 'auto',
  env: { FOO: 'bar' },
  permissions: { allow: ['Bash(ls:*)'] },
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'say 完成了' }] }],
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/guard' }] }],
  },
};

test('文件不存在时新建；只注册六种事件、不注册 PostToolUse；命令走全局入口、带固定标记', (t) => {
  const { file } = tempSettings(t);
  const zkHome = '/某处/_zhongkong';
  const res = G.installGlobalHooks({ settingsFile: file, zkHome });
  assert.deepEqual(res, { file, changed: true });
  const data = read(file);
  assert.deepEqual(Object.keys(data.hooks).sort(), ['Notification', 'PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.equal(data.hooks.PostToolUse, undefined);
  assert.deepEqual(data.hooks.Notification.map((m) => m.matcher), ['permission_prompt', 'idle_prompt']);
  const start = data.hooks.SessionStart[0].hooks[0];
  assert.equal(start.type, 'command');
  if (platformName() === 'win') {
    assert.deepEqual(start.args, [path.win32.join(zkHome, 'lib', 'global-hook.mjs'), 'start']);
    assert.equal(start.onFailure, 'continue');
  } else {
    assert.ok(start.command.includes(G.GLOBAL_HOOK_MARK));
    assert.ok(start.command.includes(`node '${path.join(zkHome, 'lib', 'global-hook.mjs')}' start`));
    assert.doesNotMatch(start.command, / hook start/, '不和项目钩子的 zk hook start 混用');
  }
  assert.equal(mineCount(data), 7);
  // 不留临时文件
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
});

test('合并带 BOM 的设置时保留用户设置和别人的钩子；反复写只有一份、内容不变', (t) => {
  const { file } = tempSettings(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(USER_SETTINGS, null, 2));

  assert.equal(G.installGlobalHooks({ settingsFile: file }).changed, true);
  const once = read(file);
  assert.equal(once.theme, 'auto');
  assert.deepEqual(once.env, USER_SETTINGS.env);
  assert.deepEqual(once.permissions, USER_SETTINGS.permissions);
  assert.deepEqual(once.hooks.PreToolUse, USER_SETTINGS.hooks.PreToolUse);
  assert.deepEqual(once.hooks.Stop[0], USER_SETTINGS.hooks.Stop[0], '别人的 Stop 钩子原样在前面');
  assert.equal(once.hooks.Stop.length, 2);
  assert.equal(mineCount(once), 7);

  const text = fs.readFileSync(file, 'utf8');
  const mtime = fs.statSync(file).mtimeMs;
  for (let i = 0; i < 3; i++) assert.equal(G.installGlobalHooks({ settingsFile: file }).changed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), text);
  assert.equal(fs.statSync(file).mtimeMs, mtime, '没变化时不重写文件');

  // 中控目录换了：中控自己的换成最新的，还是只有一份
  G.installGlobalHooks({ settingsFile: file, zkHome: '/新位置/_zhongkong' });
  const moved = read(file);
  assert.equal(mineCount(moved), 7);
  const movedStart = moved.hooks.SessionStart[0].hooks[0];
  if (platformName() === 'win') {
    assert.deepEqual(movedStart.args, [path.win32.join('/新位置/_zhongkong', 'lib', 'global-hook.mjs'), 'start']);
  } else {
    assert.ok(movedStart.command.includes(path.join('/新位置/_zhongkong', 'lib', 'global-hook.mjs')));
  }
  assert.deepEqual(moved.hooks.Stop[0], USER_SETTINGS.hooks.Stop[0]);
});

test('JSON 坏了不覆盖，返回警告；装和去掉都不动它', (t) => {
  const { file } = tempSettings(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bad = '{ "theme": "auto", ';
  fs.writeFileSync(file, bad);
  const res = G.installGlobalHooks({ settingsFile: file });
  assert.equal(res.changed, false);
  assert.match(res.warning, /不是有效的 JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
  assert.match(G.removeGlobalHooks({ settingsFile: file }).warning, /不是有效的 JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), bad);
  // 不是对象、hooks 格式不对的也不动
  fs.writeFileSync(file, '[1, 2]');
  assert.ok(G.installGlobalHooks({ settingsFile: file }).warning);
  assert.equal(fs.readFileSync(file, 'utf8'), '[1, 2]');
  fs.writeFileSync(file, '{"hooks": "坏的"}');
  assert.ok(G.installGlobalHooks({ settingsFile: file }).warning);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"hooks": "坏的"}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json'], '不留临时文件');
});

test('remove 只去掉中控的，用户设置和别人的钩子留着；没有中控钩子时不写文件', (t) => {
  const { file } = tempSettings(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(USER_SETTINGS, null, 2));
  G.installGlobalHooks({ settingsFile: file });
  assert.equal(G.removeGlobalHooks({ settingsFile: file }).changed, true);
  assert.deepEqual(read(file), USER_SETTINGS);
  const mtime = fs.statSync(file).mtimeMs;
  assert.equal(G.removeGlobalHooks({ settingsFile: file }).changed, false);
  assert.equal(fs.statSync(file).mtimeMs, mtime);

  // 原来只有 {"theme":"auto"}：去掉后回到原样，不留空的 hooks
  fs.writeFileSync(file, JSON.stringify({ theme: 'auto' }));
  G.installGlobalHooks({ settingsFile: file });
  G.removeGlobalHooks({ settingsFile: file });
  assert.deepEqual(read(file), { theme: 'auto' });

  // 文件不存在：什么都不做，也不新建
  const missing = path.join(path.dirname(file), 'none.json');
  assert.deepEqual(G.removeGlobalHooks({ settingsFile: missing }), { file: missing, changed: false });
  assert.equal(fs.existsSync(missing), false);
});

test('设置项 enabled: false 时去掉，true 时装上', (t) => {
  const { file } = tempSettings(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: 'auto' }));
  G.syncGlobalHooks({ enabled: true, settingsFile: file });
  assert.equal(mineCount(read(file)), 7);
  G.syncGlobalHooks({ enabled: false, settingsFile: file });
  assert.deepEqual(read(file), { theme: 'auto' });
  G.syncGlobalHooks({ settingsFile: file });
  assert.equal(mineCount(read(file)), 7, '不写 enabled 时默认装上');
});

test('设置文件是符号链接时写到它指向的文件，链接保留', (t) => {
  const { dir, file } = tempSettings(t);
  const real = path.join(dir, 'dotfiles', 'claude-settings.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(real, JSON.stringify({ theme: 'dark' }));
  fs.symlinkSync(real, file);
  G.installGlobalHooks({ settingsFile: file });
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.equal(read(real).theme, 'dark');
  assert.equal(mineCount(read(real)), 7);
});

test('autolinked 记录超过 7 天的清掉，新的留着', (t) => {
  const { dir } = tempSettings(t);
  const zkHome = path.join(dir, '_zk');
  const d = G.autolinkedDir(zkHome);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'old'), '1');
  fs.writeFileSync(path.join(d, 'new'), '1');
  const old = new Date(Date.now() - 8 * 86400000);
  fs.utimesSync(path.join(d, 'old'), old, old);
  assert.equal(G.pruneAutolinked({ zkHome }), 1);
  assert.deepEqual(fs.readdirSync(d), ['new']);
  assert.equal(G.autolinkedFile('a/../b', zkHome), path.join(d, 'ab'));
  assert.equal(G.pruneAutolinked({ zkHome: path.join(dir, '不存在') }), 0);
});

test('隔离副本里 zk hooks install-global 被拒绝、不写设置；remove-global 不拦', async (t) => {
  const { root, home, env } = await fixture(t);
  assert.equal(G.isWorktreeHome('/x/_zhongkong/.zk-worktrees/cx-1203-000000-aaaa'), true);
  assert.equal(G.isWorktreeHome('/x/_zhongkong'), false);
  assert.equal(G.isWorktreeHome('/x/.zk-worktrees/cx-1/.history-test-ab/_zk'), false, '副本里跑测试时的临时中控不算副本');
  assert.equal(G.isWorktreeHome(home), false);

  const wt = path.join(root, '.zk-worktrees', 'cx-1203-000000-test');
  for (const d of ['lib', 'rules', 'templates']) fs.cpSync(path.join(home, d), path.join(wt, d), { recursive: true });
  const file = path.join(root, '.claude', 'settings.json');
  assert.notEqual(file, REAL_SETTINGS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: 'auto' }));
  const run = (sub) => spawnSync(process.execPath, [path.join(wt, 'lib/zk.mjs'), 'hooks', sub], { cwd: root, env, encoding: 'utf8' });

  const inst = run('install-global');
  assert.equal(inst.status, 1);
  assert.match(inst.stderr, /这是隔离副本，不能装全局钩子/);
  assert.deepEqual(read(file), { theme: 'auto' }, '设置没被改');

  // 先在设置里放一份中控的全局钩子，副本里也能去掉
  G.installGlobalHooks({ settingsFile: file, zkHome: home });
  const rm = run('remove-global');
  assert.equal(rm.status, 0, rm.stderr);
  assert.match(rm.stdout, /你自己的设置都留着/);
  assert.deepEqual(read(file), { theme: 'auto' });
});

test('zk hooks install-global / remove-global：写的是 HOME 下的设置，用户设置保留', async (t) => {
  const { root, zk } = await fixture(t);
  const file = path.join(root, '.claude', 'settings.json');
  assert.notEqual(file, REAL_SETTINGS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: 'auto' }));
  assert.match(zk(['hooks', 'install-global']), /已把中控的全局钩子装进/);
  assert.equal(mineCount(read(file)), 7);
  assert.equal(read(file).theme, 'auto');
  assert.match(zk(['hooks', 'install-global']), /已经是最新的/);
  assert.equal(mineCount(read(file)), 7);
  assert.match(zk(['hooks', 'remove-global']), /你自己的设置都留着/);
  assert.deepEqual(read(file), { theme: 'auto' });
  assert.match(zk(['hooks', 'remove-global']), /没有中控的全局钩子/);
});
