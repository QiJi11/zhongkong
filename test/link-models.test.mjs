// 新建项目时用已有的文件夹；职位页的模型下拉框（各家能用哪些模型）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitBashPath, platformName } from '../lib/platform.mjs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixture, api, writeCommand } from './fixture.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));

// 不走访达（会真的进废纸篓）：删除时挪进 General/_已删除
function noFinder(t) {
  if (platformName() !== 'mac') return;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
}

// General 外面的一个已有项目：git 仓库，有自己的 .gitignore 和 Claude 设置
function outsideFolder(t, name = '旧项目', baseDir = repo) {
  const base = fs.mkdtempSync(path.join(baseDir, '.link-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'main.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(dir, '.claude', 'settings.local.json'), JSON.stringify({
    permissions: { allow: ['Bash(ls:*)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] },
  }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return fs.realpathSync.native(dir);
}

test('关联坏设置的已有文件夹时提示具体项目，保留原文件且不留下关联记录', async (t) => {
  const f = await fixture(t);
  const request = await api(f);
  const folder = outsideFolder(t);
  const file = path.join(folder, f.C.PROJECT_SETTINGS);
  const bytes = Buffer.from('{"我的设置":');
  fs.writeFileSync(file, bytes);
  const res = await request('/api/projects', 'POST', { folder, name: '待关联' });
  assert.equal(res.code, 400);
  assert.match(res.body.error, /待关联.*settings\.local\.json.*格式有误/);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.equal(fs.existsSync(path.join(f.root, '待关联')), false);
});

test('用已有的文件夹建项目：不搬文件夹，接上中控；归档、移出中控都不动它', async (t) => {
  const f = await fixture(t);
  const { C, root, home } = f;
  noFinder(t);
  const request = await api(f);
  const ext = outsideFolder(t);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '团队总规则：主控先分工再派活');

  // 选不了的文件夹，原因直接给页面
  for (const [folder, why] of [
    ['相对/路径', /完整的文件夹路径/],
    [path.join(ext, '没有这个'), /找不到这个文件夹/],
    [path.join(ext, 'main.js'), /不是一个文件夹/],
    [root, /General 本身/],
    [path.join(root, '甲'), /已经是项目「甲」了/],
    [path.dirname(root), /把 General 也包在里面/],
  ]) {
    const r = await request('/api/projects', 'POST', { folder });
    assert.equal(r.code, 400, folder);
    assert.match(r.body.error, why, folder);
  }

  // 名字不填用文件夹名；想法存在 General 里的小文件夹，主控对话开始时带上
  const made = await request('/api/projects', 'POST', { folder: ext + '/', idea: '以前做的记账软件\n接着做' });
  assert.equal(made.code, 200);
  assert.deepEqual([made.body.name, made.body.dir, made.body.linked], ['旧项目', ext, true]);
  assert.deepEqual(made.body.warnings, []);
  const p = C.listProjects().find((x) => x.name === '旧项目');
  assert.deepEqual([p.dir, p.home, p.linked, p.desc], [ext, path.join(root, '旧项目'), true, '以前做的记账软件']);
  assert.deepEqual(fs.readdirSync(p.home), ['.zhongkong.json']);
  assert.equal((await request('/api/projects', 'POST', { folder: ext })).body.error, '这个文件夹已经是项目「旧项目」了');

  // 文件夹里：用户自己的设置留着，加上中控的钩子；.gitignore 不改，只在本机忽略
  const settings = C.readJSON(path.join(ext, '.claude', 'settings.local.json'));
  assert.ok(settings.permissions.allow.includes('Bash(ls:*)') && settings.permissions.allow.includes('Bash(zk:*)'));
  const startHook = settings.hooks.SessionStart[0].hooks[0];
  if (platformName() === 'win') {
    assert.deepEqual(startHook.args, [path.join(home, 'lib', 'zk.mjs'), 'hook', 'start']);
    assert.ok(settings.permissions.allow.includes('PowerShell(zk *)'));
  } else {
    assert.ok(startHook.command.includes(path.join(home, 'bin', 'zk')));
  }
  assert.equal(settings.hooks.Stop.length, 2);
  assert.equal(fs.readFileSync(path.join(ext, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.ok(fs.readFileSync(path.join(ext, '.git', 'info', 'exclude'), 'utf8').split('\n').includes('.claude/settings.local.json'));
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: ext, encoding: 'utf8' }).includes('settings.local.json'), false);

  // 在文件夹里（和它的子文件夹里）开的对话、派的活都算这个项目；General 里的项目照旧
  fs.mkdirSync(path.join(ext, 'src'));
  assert.equal(C.projectOf(path.join(ext, 'src')), '旧项目');
  assert.equal(C.projectOf(path.join(root, '甲')), '甲');
  assert.equal(C.projectOf(path.dirname(ext)), null);
  assert.equal(C.projectDir('旧项目'), ext);

  const env = { ...process.env, HOME: root, USERPROFILE: root };
  for (const k of ['ZK_PROJECT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'ZK_SESSION', 'CLAUDE_CODE_SESSION_ID', 'ZK_MEETING', 'ZK_BACKGROUND']) delete env[k];
  const hook = (event) => execFileSync(process.execPath, [path.join(home, 'lib/zk.mjs'), 'hook', event],
    { cwd: ext, env, input: JSON.stringify({ session_id: 'old', cwd: ext }), encoding: 'utf8' });
  const brief = JSON.parse(hook('start')).hookSpecificOutput.additionalContext;
  assert.match(brief, /团队总规则：主控先分工再派活/);
  assert.match(brief, /以前做的记账软件\n接着做/);
  assert.equal(C.readSessionState('old').project, '旧项目');

  // 页面上的状态带着 linked 和真正的文件夹
  const state = (await request('/api/state')).body;
  const sp = state.projects.find((x) => x.name === '旧项目');
  assert.deepEqual([sp.dir, sp.linked], [ext, true]);

  // 归档：只移 General 里的小文件夹，用户的文件夹原地不动；恢复回来照旧
  assert.equal((await request('/api/projects/旧项目/archive', 'POST')).code, 200);
  assert.ok(fs.existsSync(path.join(ext, 'main.js')));
  assert.equal(C.listProjects().some((x) => x.name === '旧项目'), false);
  assert.equal(C.projectOf(ext), null);
  const archived = C.listArchived().find((a) => a.name === '旧项目');
  assert.equal(archived.link, ext);
  assert.equal((await request(`/api/archived/${encodeURIComponent(archived.folder)}/restore`, 'POST')).code, 200);
  assert.equal(C.projectOf(ext), '旧项目');

  // 移出中控：用户的文件夹和 .gitignore 不动，只去掉中控写进去的设置，用户自己的留着
  const gone = await request('/api/projects/旧项目/delete', 'POST');
  assert.equal(gone.code, 200);
  assert.equal(gone.body.linked, true);
  assert.ok(fs.existsSync(path.join(ext, 'main.js')));
  assert.equal(fs.existsSync(path.join(root, '旧项目')), false);
  assert.deepEqual(C.readJSON(path.join(ext, '.claude', 'settings.local.json')), {
    language: 'chinese',
    permissions: { allow: ['Bash(ls:*)'] },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] },
  });

  // 非 Mac/Windows 上不能弹出选文件夹窗口（临时切到 linux，在 Mac、Windows、Linux 上都走这一分支）
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    assert.match((await request('/api/pick-folder', 'POST')).body.error, /当前系统不支持弹出选择窗口/);
  } finally {
    Object.defineProperty(process, 'platform', origPlatform);
  }
});

test('命令行 zk new --folder 用已有的文件夹建项目，名字可以另起；不是 git 仓库时提醒', async (t) => {
  const f = await fixture(t);
  const ext = outsideFolder(t, 'plain', os.tmpdir()); // 不能在仓库里面，不然 git 会认到外面这个仓库
  fs.rmSync(path.join(ext, '.git'), { recursive: true });
  const out = f.zk(['new', '老账本', '--folder', ext, '--desc', '接着做']);
  assert.match(out, /已把文件夹加成项目「老账本」/);
  assert.match(out, /还不是 git 仓库/);
  const p = f.C.listProjects().find((x) => x.name === '老账本');
  assert.equal(p.dir, ext);
  // 没有 git 时不写 .git/info/exclude，也不改 .gitignore
  assert.equal(fs.readFileSync(path.join(ext, '.gitignore'), 'utf8'), 'node_modules/\n');
});

test('模型列表：Codex、Antigravity 问它们自己，Claude Code 用固定的；查不到时用设置里的默认模型兜底', async (t) => {
  const f = await fixture(t);
  const M = await import(pathToFileURL(path.join(f.home, 'lib/models.mjs')));
  const codexJson = { models: [
    { slug: 'codex-auto-review', display_name: 'Auto', visibility: 'hide', priority: 0 },
    { slug: 'gpt-5.6-terra', display_name: 'GPT-5.6-Terra', visibility: 'list', priority: 3,
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }, { effort: 'ultra' }] },
    { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol', visibility: 'list', priority: 1, supported_reasoning_levels: [] },
  ] };
  assert.deepEqual(M.parseCodexModels(codexJson), [
    { id: 'gpt-5.6-sol', label: 'GPT-5.6-Sol', efforts: ['medium', 'high', 'xhigh', 'ultra'] },
    { id: 'gpt-5.6-terra', label: 'GPT-5.6-Terra', efforts: ['low', 'xhigh', 'ultra'] },
  ]);
  const agyText = 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n';
  assert.deepEqual(M.parseAgyModels(agyText), [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon（High）' }]);

  // 假的 codex、agy：照真的格式打印
  const bin = path.join(f.root, '_bin');
  fs.mkdirSync(bin);
  const script = (name, body) => writeCommand(path.join(bin, name + '.mjs'), body);
  const codex = script('codex', "if (process.argv.slice(2).join(' ') === 'debug models') console.log(" + JSON.stringify(JSON.stringify(codexJson)) + ");");
  const agy = script('agy', "if (process.argv[2] === 'models') console.log(" + JSON.stringify(agyText) + ");");
  f.config({ codex: { command: codex }, gemini: { command: agy } });
  const request = await api(f);
  const cat = (await request('/api/models')).body;
  assert.deepEqual(cat.engines.codex.models.map((m) => m.id), ['gpt-5.6-sol', 'gpt-5.6-terra']);
  assert.equal(cat.engines.codex.detected, true);
  assert.deepEqual(cat.engines.gemini.models.map((m) => m.id), ['gemini-4-neon-high']);
  assert.equal(cat.engines.claude.fixed, true);
  assert.ok(cat.engines.claude.models.some((m) => m.id === 'claude-opus-5-5'));
  // 页面上显示模型的名字（只读缓存）
  assert.equal((await request('/api/state')).body.modelLabels['gpt-5.6-terra'], 'GPT-5.6-Terra');

  // 查不到（命令报错）：用设置里的默认模型，带上原因；没加 refresh 时用 12 小时内的缓存
  const broken = script('codex-broken', 'console.error("Not logged in"); process.exit(1);');
  f.config({ codex: { command: broken, write: { model: 'w-model' }, review: { model: 'r-model' } }, gemini: { command: agy } });
  assert.equal((await request('/api/models')).body.engines.codex.detected, true);
  const again = (await request('/api/models?refresh=1')).body.engines.codex;
  assert.deepEqual([again.detected, again.error, again.models.map((m) => m.id)], [false, 'Not logged in', ['w-model', 'r-model']]);
});

// 假命令从文件读版本和目录，逐次记录调用，方便区分查版本和查模型。
async function modelFixture(t) {
  const f = await fixture(t);
  const M = await import(pathToFileURL(path.join(f.home, 'lib/models.mjs')));
  const file = path.join(f.C.STATE, 'models.json');
  const command = (name, version, args, models) => {
    const cmd = writeCommand(path.join(f.root, name + '.mjs'), [
      "const fs = require('node:fs'), file = process.argv[1], cmd = process.argv.slice(2).join(' ');",
      "fs.appendFileSync(file + '.calls', cmd + '\\n');",
      "if (cmd === '--version') process.stdout.write(fs.readFileSync(file + '.version'));",
      "else if (cmd === " + JSON.stringify(args) + ") process.stdout.write(fs.readFileSync(file + '.models'));",
      'else process.exit(1);',
    ].join('\n'));
    fs.writeFileSync(cmd + '.version', version);
    fs.writeFileSync(cmd + '.models', models);
    return cmd;
  };
  const codex = command('codex', 'codex-cli 0.177.4', 'debug models', JSON.stringify({
    models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra' }, { slug: 'gpt-6.2-sol' }],
  }));
  const agy = command('agy', '1.5.21', 'models', 'gemini-4-neon-high\tGemini 4 Neon (High)\n');
  f.config({ codex: { command: codex }, gemini: { command: agy } });
  const calls = (cmd) => fs.readFileSync(cmd + '.calls', 'utf8').trim().split('\n');
  return { f, M, file, codex, agy, calls };
}

test('模型列表：Codex 从 0.173.0 升到 0.177.4，刷新未满 12 小时的旧目录，页面和自查共用版本检查', async (t) => {
  const { f, M, file, codex, agy, calls } = await modelFixture(t);
  assert.equal(M.parseVersion('codex-cli 0.173.0\n'), '0.173.0');
  assert.equal(M.parseVersion('1.5.21\n'), '1.5.21');
  assert.equal(M.parseVersion(''), null);
  f.C.writeJSON(file, {
    at: Date.now(), versions: { codex: '0.173.0', gemini: '1.5.21' },
    codex: [{ id: 'gpt-6.2-sol' }], gemini: [{ id: 'gemini-4-neon-high' }],
  });
  const cat = await M.ensureFreshModels();
  assert.deepEqual(cat, f.C.readJSON(file));
  assert.equal(cat.versions.codex, '0.177.4');
  assert.deepEqual(cat.codex.map((m) => m.id), ['gpt-6.3-astra', 'gpt-6.2-sol']);
  assert.equal(M.modelLabels()['gpt-6.3-astra'], 'GPT-6.3 Astra');
  const request = await api(f);
  const { engines } = (await request('/api/models')).body;
  assert.deepEqual([engines.codex.cli, engines.codex.version, engines.gemini.cli, engines.gemini.version], ['codex.mjs', '0.177.4', 'agy.mjs', '1.5.21']);
  assert.deepEqual(calls(codex), ['--version', 'debug models']);
  assert.deepEqual(calls(agy), ['--version', 'models']);
});

test('模型列表：新目录和版本都没变时不重查目录，5 分钟内并发和重复调用只查一次版本，agy 升级或强制刷新会重查', async (t) => {
  const { f, M, file, codex, agy, calls } = await modelFixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const cat = { at: now, versions: { codex: '0.177.4', gemini: '1.5.21' }, codex: [{ id: 'gpt-6.2-sol' }], gemini: [{ id: 'gemini-old' }] };
  f.C.writeJSON(file, cat);
  const request = await api(f);
  await Promise.all([M.ensureFreshModels(), M.ensureFreshModels()]);
  now += 5 * 60000 - 1;
  assert.deepEqual(await M.ensureFreshModels(), cat);
  assert.deepEqual(calls(codex), ['--version']);
  assert.deepEqual(calls(agy), ['--version']);

  fs.writeFileSync(agy + '.version', '1.5.22');
  now += 1;
  const { engines } = (await request('/api/models')).body;
  assert.equal(engines.gemini.version, '1.5.22');
  assert.equal(engines.gemini.models[0].id, 'gemini-4-neon-high');
  // 刷新时版本和目录是同时查的，先后顺序不固定：只比每种命令各跑了几次
  assert.deepEqual(calls(agy).sort(), ['--version', '--version', 'models']);
  fs.writeFileSync(codex + '.version', 'codex-cli 0.177.5');
  const forced = (await request('/api/models?refresh=1')).body;
  assert.equal(forced.engines.codex.version, '0.177.5');
  assert.deepEqual(calls(codex).sort(), ['--version', '--version', '--version', 'debug models', 'debug models']);

  now += 12 * 3600000;
  assert.equal((await M.ensureFreshModels()).at, now, '满 12 小时后即使版本没变也重查');
});

test('模型列表：两家都查不到时不以空目录覆盖可用的旧缓存，也不更新旧版本和时间', async (t) => {
  const { f, M, file, codex, agy } = await modelFixture(t);
  const before = await M.ensureFreshModels();
  assert.ok(before.codex.length && before.gemini.length);
  fs.writeFileSync(codex + '.version', 'codex-cli 0.177.5');
  for (const cmd of [codex, agy]) fs.writeFileSync(cmd + '.models', '');
  const failed = await M.modelCatalog({ refresh: true });
  assert.equal(failed.engines.codex.detected, false);
  assert.equal(failed.engines.gemini.detected, false);
  assert.deepEqual(f.C.readJSON(file), before);
  assert.equal(M.isModelListCurrent(before, 'codex', f.C.loadConfig()), false);
});

test('General 里 _ 开头的文件夹（比如中控自己的 _zhongkong）可以当项目加进来；项目文件夹、归档里的不行', async (t) => {
  const f = await fixture(t);
  const { C, root, home } = f;
  const request = await api(f);
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), '团队总规则');
  const tool = path.join(root, '_tool');
  fs.mkdirSync(path.join(tool, 'src'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: tool });
  fs.mkdirSync(path.join(root, '_归档', '旧'), { recursive: true });
  fs.mkdirSync(path.join(root, '甲', 'sub'));

  for (const [folder, why] of [
    [path.join(root, '甲'), /已经是项目「甲」了/],
    [path.join(root, '甲', 'sub'), /在项目「甲」里面/],
    [path.join(root, '_归档', '旧'), /归档和已删除里的文件夹不能直接用/],
  ]) assert.match((await request('/api/projects', 'POST', { folder })).body.error, why, folder);
  // 新建文件夹时填了已经有的 _ 开头的名字：告诉用户改用「用已有的文件夹」
  assert.match((await request('/api/projects', 'POST', { name: '_tool' })).body.error, /切到「用已有的文件夹」/);

  // 默认名字去掉开头的 _
  const made = await request('/api/projects', 'POST', { folder: tool });
  assert.equal(made.code, 200);
  assert.deepEqual([made.body.name, made.body.dir], ['tool', fs.realpathSync.native(tool)]);
  assert.equal(C.projectOf(path.join(tool, 'src')), 'tool');
  assert.equal(C.projectOf(path.join(root, '甲')), '甲');

  // 在 General 里面，Claude 自己会读 General/CLAUDE.md：对话开始时不再重复带
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  for (const k of ['ZK_PROJECT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'ZK_SESSION', 'CLAUDE_CODE_SESSION_ID', 'ZK_MEETING', 'ZK_BACKGROUND']) delete env[k];
  const out = execFileSync(process.execPath, [path.join(home, 'lib/zk.mjs'), 'hook', 'start'],
    { cwd: tool, env, input: JSON.stringify({ session_id: 'tool', cwd: tool }), encoding: 'utf8' });
  assert.equal(out.includes('团队总规则'), false);
  assert.equal(C.readSessionState('tool').project, 'tool');
  assert.equal(C.defaultProjectName('/a/b/_zhongkong/'), 'zhongkong');
});

// 错过开场的对话用的环境：General 外面一个用已有文件夹建的项目「旧项目」，General 里有团队总规则
async function missedStartSetup(t) {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, 'CLAUDE.md'), '团队总规则：主控先分工再派活');
  const ext = outsideFolder(t);
  assert.equal(f.C.linkProject(ext, { idea: '以前做的记账软件\n接着做' }).name, '旧项目');
  // entry 是 zk.mjs（项目钩子，跑 zk hook <事件>）或 global-hook.mjs（全局钩子，跑 global-hook.mjs <事件>）
  const run = (entry, event, session, { input = {}, env = {}, cwd = ext } = {}) => {
    const args = entry === 'global' ? [path.join(f.home, 'lib/global-hook.mjs'), event] : [path.join(f.home, 'lib/zk.mjs'), 'hook', event];
    return execFileSync(process.execPath, args,
      { cwd, env: { ...f.env, ...env }, input: JSON.stringify({ session_id: session, cwd, ...input }), encoding: 'utf8' });
  };
  const context = (out) => (out ? JSON.parse(out).hookSpecificOutput?.additionalContext || '' : '');
  const hook = (event, session, opts) => context(run('zk', event, session, opts));
  const mark = (session) => path.join(f.C.STATE, 'start-brief', `${session}.txt`);
  return { ...f, ext, run, context, hook, mark, zkPath: path.join(f.home, 'bin', 'zk') };
}

test('错过开场的对话（文件夹接进中控之前就开着）：在 General 外面的，下一条消息补带一次总规则、命令完整路径和对话号；正常开场的和 General 里的不多带', async (t) => {
  const { C, root, home, hook, mark, zkPath, project } = await missedStartSetup(t);
  // 技能库里有技能：补带的说明要排在技能清单前面
  fs.mkdirSync(path.join(C.SKILLS, 'a'), { recursive: true });
  fs.writeFileSync(path.join(C.SKILLS, 'a', 'SKILL.md'), '---\nname: 技能甲\n---\n');

  // 1. 对话没 start 直接说话：补带说明、总规则、加进来时写的想法、zk 的完整路径和对话号；prompt 钩子里有 CLAUDE_ENV_FILE 时也写上 PATH 和 ZK_SESSION
  const envFile = path.join(root, 'missed-env');
  const missed = hook('prompt', 'missed-1', { env: { CLAUDE_ENV_FILE: envFile } });
  assert.ok(missed.startsWith('（中控的开场说明这个对话没收到或可能没收到，现在补上，照它做）'), missed);
  assert.match(missed, /团队总规则：主控先分工再派活/);
  assert.match(missed, /以前做的记账软件\n接着做/);
  if (platformName() === 'win') {
    assert.ok(missed.includes(path.join(home, 'bin', 'zk.ps1')), missed);
    assert.ok(missed.includes(gitBashPath(zkPath)), missed);
    assert.doesNotMatch(missed, /ZK_SESSION=missed-1/);
    assert.match(missed, /PowerShell/);
    assert.match(missed, /Git Bash/);
  } else {
    assert.ok(missed.includes(zkPath), missed);
    assert.ok(missed.includes(path.join(home, 'bin', 'codex-worker')) && missed.includes(path.join(home, 'bin', 'agy-ask')));
    assert.match(missed, /对话号是 missed-1/);
    assert.match(missed, /在这个对话里跑 zk、codex-worker、agy-ask，一律用完整路径，并在前面加 ZK_SESSION=missed-1/);
    assert.ok(missed.includes(`ZK_SESSION=missed-1 '${zkPath}' task list`));
  }
  assert.ok(missed.indexOf('开场说明这个对话没收到') < missed.indexOf('团队总规则：'), '说明在总规则前面');
  assert.ok(missed.includes('技能甲') && missed.indexOf('开场说明这个对话没收到') < missed.indexOf('技能甲'), '说明在技能清单前面');
  assert.ok(fs.existsSync(mark('missed-1')));
  const envText = fs.readFileSync(envFile, 'utf8');
  assert.ok(envText.split('\n').includes('export ZK_SESSION=missed-1'));
  assert.ok(envText.includes(platformName() === 'win' ? gitBashPath(path.join(home, 'bin')) : path.join(home, 'bin')));
  // 同一个对话再说话：不再带，环境文件也不再写
  const again = hook('prompt', 'missed-1', { env: { CLAUDE_ENV_FILE: envFile } });
  assert.doesNotMatch(again, /团队总规则|开场说明这个对话没收到|以前做的记账软件/);
  assert.equal(fs.readFileSync(envFile, 'utf8'), envText);
  assert.equal(C.readSessionState('missed-1').project, '旧项目');

  // 2. 正常开场的对话：start 带总规则（不带补上的说明），之后说话不带，也不在 prompt 时写环境文件
  const started = hook('start', 'normal-1');
  assert.match(started, /团队总规则：主控先分工再派活/);
  assert.match(started, /以前做的记账软件\n接着做/);
  assert.doesNotMatch(started, /开场说明这个对话没收到/);
  assert.ok(fs.existsSync(mark('normal-1')));
  const normalEnv = path.join(root, 'normal-env');
  assert.doesNotMatch(hook('prompt', 'normal-1', { env: { CLAUDE_ENV_FILE: normalEnv } }), /团队总规则|开场说明这个对话没收到/);
  assert.equal(fs.existsSync(normalEnv), false);

  // 3. 压缩、恢复、清空后的 SessionStart 也记标记：之后说话不补
  for (const source of ['compact', 'resume', 'clear']) {
    const s = `${source}-1`;
    hook('start', s, { input: { source } });
    assert.ok(fs.existsSync(mark(s)), source);
    assert.doesNotMatch(hook('prompt', s), /团队总规则|开场说明这个对话没收到/, source);
  }

  // 4. General 里面的项目（甲）：没 start 直接说话也不补（Claude 自己会读 General/CLAUDE.md），只写上标记
  const inside = hook('prompt', 'inside-1', { cwd: project });
  assert.doesNotMatch(inside, /团队总规则|开场说明这个对话没收到/);
  assert.equal(C.readSessionState('inside-1').project, '甲');
  assert.ok(fs.existsSync(mark('inside-1')));
});

test('错过开场的对话由全局钩子接着管（autolinked）：全局钩子补带一次，项目钩子见到它直接退出，不补两遍、不记两遍', async (t) => {
  const { C, ext, run, context, mark } = await missedStartSetup(t);
  // 全局钩子接上过的对话，没有 start-brief 标记
  fs.mkdirSync(C.AUTOLINKED, { recursive: true });
  fs.writeFileSync(path.join(C.AUTOLINKED, 'gmissed1'), String(Date.now()));
  const env = { CLAUDE_PROJECT_DIR: ext };

  const out = context(run('global', 'prompt', 'gmissed1', { env }));
  assert.equal(out.split('开场说明这个对话没收到').length - 1, 1, out);
  assert.equal(out.split('团队总规则：主控先分工再派活').length - 1, 1, out);
  if (platformName() === 'win') assert.doesNotMatch(out, /ZK_SESSION=gmissed1/);
  else assert.match(out, /对话号是 gmissed1/);
  assert.ok(fs.existsSync(mark('gmissed1')));

  // 项目钩子跑同一个对话：什么都不输出，事件只有全局钩子记的那一条
  assert.equal(run('zk', 'prompt', 'gmissed1', { env }), '');
  assert.deepEqual(C.recentEvents().filter((e) => e.session === 'gmissed1').map((e) => e.event), ['prompt']);
  // 全局钩子再收到这个对话的消息：不再补
  assert.doesNotMatch(context(run('global', 'prompt', 'gmissed1', { env })), /开场说明这个对话没收到|团队总规则/);
});
