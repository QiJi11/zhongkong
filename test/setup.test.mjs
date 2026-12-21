import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { api, fixture, until, writeCommand } from './fixture.mjs';
import { openUrl, resolveCommand } from '../lib/platform.mjs';

const keys = ['claude', 'codex', 'gemini'];
const states = (setup) => keys.map((e) => setup.engines[e].state);
const all = (value) => keys.map(() => value);
const secret = /private@example\.org|Private Company/;

async function setup(t) {
  const f = await fixture(t);
  const { C, home } = f;
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(home, 'no-codex');
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });
  const lib = (name) => import(pathToFileURL(path.join(home, 'lib', name + '.mjs')));
  const S = await lib('setup');
  const file = path.join(C.STATE, 'setup.json');
  const calls = (key) => C.readText(path.join(home, key + '.log'), '').trim().split('\n').filter(Boolean);
  const commands = {};
  // 每个测试都指定三条绝对路径。没装的也指向临时目录，不能回到本机 PATH。
  for (const key of keys) {
    commands[key] = writeCommand(path.join(home, key + ' test.mjs'), `
      const fs = require('node:fs');
      const key = '${key}';
      const args = process.argv.slice(2);
      const action = args.join(' ');
      const cfg = JSON.parse(fs.readFileSync(__dirname + '/reply.json'));
      const state = cfg[key];
      fs.appendFileSync(__dirname + '/' + key + '.log', action + '\\n');
      if (action === '--version') {
        console.log(key === 'claude' ? '2.1.353 (Claude Code)' : key === 'codex' ? 'codex-cli 0.173.0' : '1.5.22');
      } else if (key === 'claude' && args.includes('-p')) {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'first' }));
        console.log(JSON.stringify({ type: 'result', result: '完成', is_error: false }));
      } else if (action !== { claude: 'auth status', codex: 'login status', gemini: 'usage --json' }[key]) {
        process.exit(2);
      } else if (state === 'slow') {
        setTimeout(() => {}, 30000);
      } else if (state === 'bad') {
        console.error('Authentication service unreachable: login status unknown');
        process.exitCode = 2;
      } else if (state === 'unclear') {
        console.log('Unrecognized response');
      } else {
        const yes = state === 'ready';
        if (key === 'claude') console.log(JSON.stringify({ loggedIn: yes, email: 'private@example.org', orgName: 'Private Company' }));
        if (key === 'codex') console.error(yes ? 'Logged in using ChatGPT' : 'Not logged in');
        if (key === 'gemini') {
          if (yes) console.log(JSON.stringify({ groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', remaining_fraction: 1 }] }] }));
          else console.error('Error: You are not logged in. Please sign in first.');
        }
        if (!yes) process.exitCode = 1;
      }
    `, { promptInArgs: true });
  }
  const set = (opts = {}) => {
    const cfg = { claude: 'ready', codex: 'ready', gemini: 'ready', ...opts };
    C.writeJSON(path.join(home, 'reply.json'), cfg);
    C.writeJSON(path.join(C.STATE, 'detected.json'), Object.fromEntries(keys.map((e) =>
      [e, { command: cfg[e] === 'missing' ? path.join(home, 'absent-' + e + '.mjs') : commands[e] }])));
  };
  set();
  return { ...f, S, file, lib, calls, set, commands };
}

test('三家都可用：检查合并、隐私、状态同步，职位和开关不变', async (t) => {
  const f = await setup(t);
  const { C, calls, file } = f;
  const before = C.rolesSnapshot();
  const request = await api(f);
  const first = request('/api/setup/check', 'POST');
  const again = request('/api/setup/check', 'POST');
  const during = await request('/api/setup/dismiss', 'POST', { dismissed: true });
  assert.deepEqual(states(during.body), all('checking'));
  const [a, b] = await Promise.all([first, again]);
  assert.equal(a.code, 200);
  assert.deepEqual(a, b);
  assert.equal(a.body.dismissed, true);
  assert.deepEqual(states(a.body), all('ready'));
  assert.deepEqual(keys.map((e) => a.body.engines[e].version), ['2.1.353', '0.173.0', '1.5.22']);
  for (const key of keys) {
    assert.equal(a.body.engines[key].fix, null);
    assert.ok(a.body.engines[key].checkedAt > 0);
    assert.equal(calls(key).length, 2);
  }
  const snapshot = (await request('/api/state')).body;
  assert.deepEqual(snapshot.setup, a.body);
  assert.deepEqual((await request('/api/setup')).body, a.body);
  assert.doesNotMatch(C.readText(file) + JSON.stringify(snapshot) + C.readText(C.EVENTS, ''), secret);
  assert.deepEqual(C.rolesSnapshot(), before);
  assert.equal(fs.existsSync(C.ENGINES_OFF_FILE), false);
  assert.equal(fs.existsSync(path.join(C.STATE, 'team-plans.json')), false);
});

test('三家没装、没登录时只停用两家，检查后恢复原职位，动态有原因且不发待处理', async (t) => {
  const f = await setup(t);
  const { C, S, set, file } = f;
  const before = C.loadRoles();
  const request = await api(f);
  for (const state of ['missing', 'signed-out']) {
    set(Object.fromEntries(keys.map((key) => [key, state])));
    const check = (await request('/api/setup/check', 'POST')).body;
    assert.deepEqual(states(check), all(state));
    assert.equal(check.steps.claude, false);
    assert.doesNotMatch(C.readText(file) + JSON.stringify(check), secret);
    for (const key of keys) assert.ok(check.engines[key].fix.command);
    assert.deepEqual(Object.keys(C.enginesOff()).sort(), ['codex', 'gemini']);
    for (const key of ['codex', 'gemini']) assert.equal(C.enginesOff()[key].auto, state);
    assert.ok(C.loadRoles().every((r) => r.engine === 'claude'));
    // 自动停用不往「团队方案」里存东西，侧边栏照实写缺什么
    const { buildSidebar } = await f.lib('sidebar');
    assert.deepEqual(buildSidebar().quotas.filter((q) => q.off).map((q) => q.offText), Array(2).fill(state === 'missing' ? '没装' : '没登录'));
    const health = (await request('/api/state')).body.health.filter((p) => p.id === 'setup');
    assert.equal(health[0].level, 'bad');
    assert.match(health[0].detail, /Claude Code.*Codex.*Antigravity/);
    const H = await f.lib('health');
    H.syncHealthInbox(health, { notify: () => assert.fail('不发通知') });
    await S.checkSetup();
    set();
    assert.deepEqual(states(await S.checkSetup()), all('ready'));
    assert.deepEqual(C.enginesOff(), {});
    assert.deepEqual(C.loadRoles(), before);
    assert.ok(!(await request('/api/state')).body.health.some((p) => p.id === 'setup'));
  }
  const events = C.recentEvents();
  assert.equal(events.length, 8);
  assert.ok(events.every((e) => e.auto && /自动/.test(e.text)));
  assert.match(events[0].text, /还没安装/);
  assert.match(events[2].text, /已登录/);
  assert.match(events[4].text, /还没登录/);
  assert.equal(fs.existsSync(path.join(C.STATE, 'team-plans.json')), false);
  assert.deepEqual(C.listInbox(true), []);
});

test('三家超时、断网、输出不明都记为 unknown，不误用旧额度、不改变开关和职位', async (t) => {
  const { C, S, set, commands } = await setup(t);
  set({ codex: 'missing' });
  await S.checkSetup();
  const off = C.enginesOff();
  const before = C.rolesSnapshot();
  set({ claude: 'bad', codex: 'bad', gemini: 'bad' });
  assert.deepEqual(states(await S.checkSetup()), all('unknown'));
  set({ claude: 'unclear', codex: 'unclear', gemini: 'unclear' });
  assert.deepEqual(states(await S.checkSetup()), all('unknown'));
  set({ claude: 'slow', codex: 'slow', gemini: 'slow' });
  const start = Date.now();
  assert.deepEqual(states(await S.checkSetup({ timeout: 350 })), all('unknown'));
  assert.ok(Date.now() - start < 5000);
  if (process.platform !== 'win32') {
    for (const command of Object.values(commands)) fs.writeFileSync(command, '#!/no/such/interpreter\n');
    assert.deepEqual(states(await S.checkSetup()), all('unknown'));
  }
  assert.deepEqual(C.enginesOff(), off);
  assert.deepEqual(C.rolesSnapshot(), before);
});

test('有成功外派记录的不自动停用，归档动态里的成功记录也算', async (t) => {
  const { C, S, set } = await setup(t);
  C.saveJob({ id: 'cx-old', kind: 'codex', status: 'done', started: '2022-01-01' });
  C.appendEvent({ event: 'return', kind: 'gemini', status: 'done', job: 'gm-old' });
  fs.renameSync(C.EVENTS, C.EVENTS + '.old');
  set({ codex: 'missing', gemini: 'signed-out' });
  assert.deepEqual(states(await S.checkSetup()), ['ready', 'missing', 'signed-out']);
  assert.deepEqual(C.enginesOff(), {});
});

test('手动停用不自动开，手动启用后不再自动关，重启和轮换记录后也记得', async (t) => {
  const f = await setup(t);
  const { C, S, set, zk } = f;
  const request = await api(f);
  await request('/api/engines/off', 'POST', { engine: 'gemini' });
  set({ codex: 'missing' });
  await S.checkSetup();
  assert.equal(C.enginesOff().gemini.auto, undefined);
  assert.ok(C.enginesOff().gemini);
  assert.ok(C.enginesOff().codex.auto);
  const preview = await request('/api/engines/on', 'POST', { engine: 'codex', dryRun: true });
  assert.equal(preview.code, 200);
  assert.ok(C.enginesOff().codex);
  const on = await request('/api/engines/on', 'POST', { engine: 'codex' });
  assert.equal(on.code, 200);
  fs.renameSync(C.EVENTS, path.join(C.STATE, 'events-202611121200.jsonl'));
  zk(['setup', '--check']);
  assert.deepEqual(Object.keys(C.enginesOff()), ['gemini']);
  zk(['engine', 'on', 'gemini']);
  set({ codex: 'signed-out', gemini: 'missing' });
  await S.checkSetup();
  assert.deepEqual(C.enginesOff(), {});
});

test('只有 Claude Code：命令行检查、系统检查只提示、写代码的职位能完成第一单', async (t) => {
  const f = await setup(t);
  const { C, project, zk, set, calls } = f;
  set({ codex: 'missing', gemini: 'missing' });
  const out = zk(['setup', '--check']);
  assert.match(out, /Claude Code 已登录/);
  assert.match(out, /还没装 Codex.*\n  npm install -g @openai\/codex/);
  assert.match(out, /还没装 Antigravity/);
  assert.doesNotMatch(out, secret);
  assert.equal(zk(['setup']), out);
  assert.equal(calls('claude').length, 2);
  const request = await api(f);
  const st = (await request('/api/state')).body;
  assert.ok(st.roles.filter((r) => r.mode === 'write').every((r) => r.engine === 'claude'));
  assert.deepEqual(Object.keys(st.enginesOff).sort(), ['codex', 'gemini']);
  assert.ok(!st.health.some((p) => p.id === 'setup'));
  const checks = (await request('/api/history/health')).body.checks;
  const check = checks.find((c) => c.title === '三家能不能用');
  assert.equal(check.ok, true);
  assert.match(check.detail, /npm install -g @openai\/codex.*antigravity\.google/);
  assert.equal(checks.find((c) => c.key === 'unassigned').ok, true);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project });
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'init');
  const id = zk(['role', '后端大师', project, '写代码']).match(/工单号：(cc-[\w-]+)/)[1];
  assert.ok(await until(() => C.getJob(id)?.status === 'done', 10000));
  const job = C.getJob(id);
  assert.deepEqual([job.kind, job.mode, job.role.id], ['claude', 'write', 'backend']);
  assert.equal(C.readText(C.jobResult(id)).trim(), '完成');
});

test('新用户三步依次完成，删掉项目、清掉旧对话也不会重置 done', async (t) => {
  const f = await setup(t);
  const { C, project, file } = f;
  fs.rmdirSync(project);
  const request = await api(f);
  const read = async () => (await request('/api/setup')).body;
  const empty = await read();
  assert.deepEqual(empty.steps, { claude: false, project: false, talk: false });
  assert.equal(empty.done, false);
  const first = (await request('/api/setup/check', 'POST')).body;
  assert.deepEqual(first.steps, { claude: true, project: false, talk: false });
  fs.mkdirSync(project);
  const second = await read();
  assert.deepEqual(second.steps, { claude: true, project: true, talk: false });
  assert.equal(second.done, false);
  C.appendEvent({ project: '甲', event: 'dispatch', kind: 'claude', session: 'worker' });
  C.writeSessionState({ session: 'no-project', event: 'start', project: null });
  assert.equal((await read()).done, false);
  C.writeSessionState({ session: 'main', event: 'prompt', project: '甲', t: Date.now() });
  const third = (await request('/api/state')).body.setup;
  assert.deepEqual(third.steps, { claude: true, project: true, talk: true });
  assert.equal(third.done, true);
  assert.equal(C.readJSON(file).done, true);
  fs.unlinkSync(C.sessionStateFile('main'));
  fs.rmdirSync(project);
  const after = await read();
  assert.equal(after.steps.project, false);
  assert.equal(after.done, true);
});

test('老用户首次读取就已完成，包括七天以前的会话和归档项目的历史事件', async (t) => {
  const f = await setup(t);
  f.C.writeSessionState({ session: 'old', event: 'end', project: '甲', t: 1 });
  fs.utimesSync(f.C.sessionStateFile('old'), 1, 1);
  assert.equal((await (await api(f))('/api/setup')).body.done, true);
  const other = await setup(t);
  other.C.appendEvent({ event: 'prompt', project: '甲', session: 'archived', t: 1 });
  fs.renameSync(other.C.EVENTS, path.join(other.C.STATE, 'events-202501011200.jsonl'));
  other.C.archiveProject('甲');
  assert.equal(other.C.listProjects().length, 0);
  const request = await api(other);
  assert.equal((await request('/api/state')).body.setup.done, true);
  assert.equal(other.C.readJSON(other.file).done, true);
});

test('引导的收起、展开、提示去重和重置，拒绝非法参数，最多记 50 条', async (t) => {
  const f = await setup(t);
  const request = await api(f);
  const dismiss = (dismissed) => request('/api/setup/dismiss', 'POST', { dismissed });
  const tips = (data) => request('/api/setup/tips', 'POST', data);
  assert.equal((await dismiss('false')).code, 400);
  assert.equal((await dismiss(true)).body.dismissed, true);
  assert.equal((await request('/api/state')).body.setup.dismissed, true);
  assert.equal((await dismiss(false)).body.dismissed, false);
  for (const id of ['', 'Flow', 'x y', 'x_y', 'x\n', 'x'.repeat(200), 23, null, ['a']]) {
    assert.equal((await tips({ id })).code, 400);
  }
  await tips({ id: 'flow' });
  assert.deepEqual((await tips({ id: 'flow' })).body.tips, ['flow']);
  for (let i = 1; i < 50; i++) assert.equal((await tips({ id: 'tip-' + i })).code, 200);
  assert.equal((await tips({ id: 'extra' })).code, 400);
  assert.equal((await request('/api/setup')).body.tips.length, 50);
  assert.deepEqual((await tips({ reset: true })).body.tips, []);
  assert.deepEqual(f.C.readJSON(f.file).tips, []);
  fs.writeFileSync(f.file, 'null');
  assert.deepEqual(states((await request('/api/setup')).body), all('unknown'));
  assert.equal((await tips({ id: 'flow' })).code, 200);
  assert.deepEqual((await request('/api/setup')).body.tips, ['flow']);
});

test('打开页面只在有未就绪工具且超过十分钟后重查，轮询不触发', async (t) => {
  const f = await setup(t);
  const { C, S, set, file, calls } = f;
  const request = await api(f);
  const ready = await S.checkSetup();
  const tenMinutes = 600000;
  assert.equal(S.setupCheckDue(Date.now() + 2 * tenMinutes), false);
  set({ gemini: 'signed-out' });
  const last = await S.checkSetup();
  const at = Math.max(...keys.map((e) => last.engines[e].checkedAt));
  assert.equal(S.setupCheckDue(at + tenMinutes), false);
  assert.equal(S.setupCheckDue(at + tenMinutes + 1), true);
  await request('/');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual((await request('/api/setup')).body, last);
  const data = C.readJSON(file);
  for (const item of Object.values(data.engines)) item.checkedAt -= 2 * tenMinutes;
  C.writeJSON(file, data);
  set();
  await request('/api/state');
  await request('/api/setup');
  assert.equal(S.setupCheckDue(), true);
  assert.equal(calls('claude').length, 4);
  await request('/index.html');
  assert.ok(await until(() => C.readJSON(file).engines.gemini.state === 'ready', 10000));
  assert.deepEqual(states((await request('/api/setup')).body), states(ready));
  assert.equal(calls('claude').length, 6);
});

test('打开 Claude 桌面软件只认登记项目，拒绝无口令的所有 POST 和不存在的项目', async (t) => {
  const f = await setup(t);
  const { project, calls } = f;
  const request = await api(f);
  const url = '/api/projects/' + encodeURIComponent('甲') + '/open-claude';
  for (const route of [url, '/api/setup/check', '/api/setup/tips', '/api/setup/dismiss']) {
    assert.equal((await request(route, 'POST', { dismissed: true, id: 'flow' }, { withToken: false })).code, 403);
  }
  assert.equal((await request('/api/projects/unknown/open-claude', 'POST', { dir: project })).code, 404);
  assert.equal((await request('/api/projects/..%2F_zk/open-claude', 'POST', { dir: project })).code, 404);
  assert.deepEqual(calls('claude'), []);
});

test('打开 Claude 桌面软件走官方链接：带对文件夹和第一句话，特殊字符不外露，太长就不带话', async (t) => {
  const { S, home } = await setup(t);
  const dir = path.join(home, "我的 项目 & 100%('a')");
  fs.mkdirSync(dir);
  const opened = [];
  const open = async (url) => { opened.push(url); return true; };
  const prompt = "做一个记账小网页 & 看 50%（'先问我'）";
  assert.deepEqual(await S.openClaude({ dir }, { prompt: ` ${prompt}\n`, open }), { ok: true });
  assert.deepEqual(await S.openClaude({ dir }, { prompt: { bad: 1 }, open }), { ok: true });
  assert.deepEqual(await S.openClaude({ dir }, { prompt: '长'.repeat(500), open }), { ok: true });
  for (const url of opened) {
    assert.match(url, /^claude:\/\/code\/new\?folder=[\w.~%-]+(?:&q=[\w.~%-]+)?$/);
    assert.equal(new URL(url).searchParams.get('folder'), dir);
  }
  assert.deepEqual(opened.map((url) => new URL(url).searchParams.get('q')), [prompt, null, null]);

  // 没装桌面软件、文件夹没了：说清原因，带上路径，页面据此给手动步骤
  assert.deepEqual(await S.openClaude({ dir }, { open: async () => false }),
    { error: '没找到 Claude 桌面软件，先下载安装', url: 'https://claude.ai/download', dir });
  for (const p of [{ dir, missing: true }, { dir: path.join(home, '没有') }]) {
    assert.deepEqual(await S.openClaude(p, { open: () => assert.fail('不该打开') }), { error: '找不到项目文件夹', dir: p.dir });
  }
});

test('打开链接：三个系统各用自己的办法，Windows 不经过 cmd，打不开返回 false', async () => {
  const url = 'claude://code/new?folder=%2Fa&q=%E5%A5%BD';
  const run = async (platform, code) => {
    let seen;
    const ok = await openUrl(url, platform, (cmd, args) => {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      seen = [cmd, args];
      setImmediate(() => (code === 'error' ? child.emit('error', new Error('ENOENT')) : child.emit('exit', code)));
      return child;
    });
    return [ok, ...seen];
  };
  assert.deepEqual(await run('darwin', 0), [true, 'open', [url]]);
  assert.deepEqual(await run('win32', 0), [true, 'rundll32.exe', ['url.dll,FileProtocolHandler', url]]);
  assert.deepEqual(await run('linux', 0), [true, 'xdg-open', [url]]);
  assert.equal((await run('darwin', 1))[0], false);
  assert.equal((await run('linux', 'error'))[0], false);
});

test('打开桌面软件的接口把第一句话交给系统打开', { skip: process.platform === 'win32' && '要用假的 open 命令' }, async (t) => {
  const f = await setup(t);
  const bin = path.join(f.home, 'fake-bin');
  const log = path.join(f.home, 'opened.txt');
  fs.mkdirSync(bin);
  for (const name of ['open', 'xdg-open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf %s "$1" > '${log}'\n`, { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = bin + path.delimiter + prevPath;
  t.after(() => { process.env.PATH = prevPath; });
  const request = await api(f);
  const res = await request('/api/projects/' + encodeURIComponent('甲') + '/open-claude', 'POST', { dir: f.home, prompt: '开始吧' });
  assert.deepEqual(res, { code: 200, body: { ok: true } });
  const { searchParams } = new URL(f.C.readText(log));
  assert.deepEqual([searchParams.get('folder'), searchParams.get('q')], [f.project, '开始吧']);
});

test('Mac 和 Windows 的安装、登录命令及 Windows 默认目录和 npm 入口', async (t) => {
  const { S, home } = await setup(t);
  for (const [key, base] of [['claude', 'https://claude.ai/install'], ['gemini', 'https://antigravity.google/cli/install']]) {
    assert.equal(S.setupFix(key, 'missing', 'mac').command, 'curl -fsSL ' + base + '.sh | bash');
    assert.equal(S.setupFix(key, 'missing', 'win32').command, "Invoke-RestMethod -Uri '" + base + ".ps1' -ErrorAction Stop | Invoke-Expression");
  }
  assert.equal(S.setupFix('codex', 'missing', 'win').command, 'npm install -g @openai/codex');
  assert.equal(S.setupFix('codex', 'signed-out', 'win').command, 'codex login');
  assert.equal(S.setupFix('gemini', 'signed-out', 'win').command, 'agy login');
  assert.equal(S.setupFix('gemini', 'signed-out', 'mac').command, 'agy');
  const profile = path.join(home, 'Win 用户');
  const opts = { platform: 'win', cwd: home, env: { PATH: '', USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile } };
  const claude = path.join(profile, '.local', 'bin', 'claude.exe');
  const agy = path.join(profile, 'agy', 'bin', 'agy.exe');
  const entry = path.join(profile, 'npm', 'codex.js');
  for (const file of [claude, agy, entry]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  fs.writeFileSync(path.join(profile, 'npm', 'codex.cmd'), '@node "%~dp0\\codex.js" %*\r\n');
  assert.deepEqual(resolveCommand('claude', ['--desktop'], opts), { file: claude, args: ['--desktop'] });
  assert.deepEqual(resolveCommand('agy', ['usage', '--json'], opts), { file: agy, args: ['usage', '--json'] });
  assert.deepEqual(resolveCommand('codex', ['login', 'status'], opts), { file: process.execPath, args: [entry, 'login', 'status'] });
});

test('自动停用原因随检查更新：missing → signed-out 不改职位、不增动态，就绪后仍自动启用换回', async (t) => {
  const f = await setup(t);
  const { C, S, set } = f;
  const before = C.loadRoles();
  const { buildSidebar } = await f.lib('sidebar');
  const T = await f.lib('team-switch');

  set({ codex: 'missing' });
  await S.checkSetup();
  assert.equal(C.enginesOff().codex.auto, 'missing');
  assert.equal(buildSidebar().quotas.find((q) => q.engine === 'codex').offText, '没装');
  const rolesAfterOff = C.rolesSnapshot();
  const eventsCount = C.recentEvents().length;

  set({ codex: 'signed-out' });
  await S.checkSetup();
  assert.equal(C.enginesOff().codex.auto, 'signed-out');
  assert.equal(buildSidebar().quotas.find((q) => q.engine === 'codex').offText, '没登录');
  assert.deepEqual(C.rolesSnapshot(), rolesAfterOff);
  assert.equal(C.recentEvents().length, eventsCount);

  set({ codex: 'ready' });
  await S.checkSetup();
  assert.deepEqual(C.enginesOff(), {});
  assert.deepEqual(C.loadRoles(), before);

  // 手动停用（无 auto）或已启用的，更新自动停用原因时不动
  assert.equal(T.updateAutoOffReason('codex', 'missing'), false);
  T.engineOff('gemini');
  set({ gemini: 'missing' });
  await S.checkSetup();
  assert.equal(C.enginesOff().gemini.auto, undefined);
  assert.equal(T.updateAutoOffReason('gemini', 'signed-out'), false);
});

test('没聊过时连续调 getSetup() 不重复读事件文件，写进带项目的会话事件或轮换后马上变 done', async (t) => {
  const { C, S } = await setup(t);
  C.appendEvent({ event: 'dispatch', project: '甲', job: 'cc-1' });
  const isEventsFile = (p) => /(?:^|[\\/])events(?:-\d{12}(?:-\d+)?)?\.jsonl(?:\.old)?$/.test(String(p));
  let reads = 0;
  const origRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (...args) => {
    if (isEventsFile(args[0])) reads++;
    return origRead.apply(fs, args);
  });

  assert.equal(S.getSetup().done, false);
  assert.equal(reads, 1);
  assert.equal(S.getSetup().done, false);
  assert.equal(S.getSetup().done, false);
  assert.equal(reads, 1);

  // 轮换事件文件后再次检查，仍未聊过且之后继续命中缓存
  fs.renameSync(C.EVENTS, path.join(C.STATE, 'events-202612210900.jsonl'));
  assert.equal(S.getSetup().done, false);
  assert.equal(reads, 2);
  assert.equal(S.getSetup().done, false);
  assert.equal(reads, 2);

  // 清掉旧事件再写入带项目的会话事件，马上识别为 done，此后不再读事件文件
  fs.unlinkSync(path.join(C.STATE, 'events-202612210900.jsonl'));
  assert.equal(S.getSetup().done, false);
  assert.equal(reads, 2);
  C.appendEvent({ event: 'prompt', project: '甲', session: 'sess-first' });
  const doneSetup = S.getSetup();
  assert.equal(doneSetup.done, true);
  assert.equal(doneSetup.steps.talk, true);
  assert.equal(reads, 3);
  assert.equal(S.getSetup().done, true);
  assert.equal(reads, 3);
});

test('setup.json 缺 fix、state 乱写、version 是对象时，getSetup()、/api/state、/api/history/health 都正常返回', async (t) => {
  const f = await setup(t);
  const { S, file } = f;
  const request = await api(f);
  f.C.writeJSON(file, {
    engines: {
      claude: { state: 'missing', version: { bad: 1 }, checkedAt: 'nope' },
      codex: { state: 'bogus', version: 123, checkedAt: 1000, fix: { text: '旧文案', command: 'old' } },
      gemini: { state: 'checking', version: '1.5.22', checkedAt: 2000 },
    },
    tips: 'not-an-array',
  });

  const got = S.getSetup();
  assert.deepEqual(states(got), ['missing', 'unknown', 'unknown']);
  assert.deepEqual(got.engines.claude, { state: 'missing', version: '', checkedAt: 0, fix: S.setupFix('claude', 'missing') });
  assert.deepEqual(got.engines.codex, { state: 'unknown', version: '', checkedAt: 1000, fix: S.setupFix('codex', 'unknown') });
  assert.deepEqual(got.engines.gemini, { state: 'unknown', version: '1.5.22', checkedAt: 2000, fix: S.setupFix('gemini', 'unknown') });
  assert.deepEqual(got.tips, []);

  const st = await request('/api/state');
  assert.equal(st.code, 200);
  assert.deepEqual(st.body.setup, got);
  assert.ok(st.body.health.some((p) => p.id === 'setup' && p.level === 'bad'));

  const healthBad = await request('/api/history/health');
  assert.equal(healthBad.code, 200);
  assert.ok(Array.isArray(healthBad.body.checks));

  // claude 就绪、codex 缺 fix、gemini 坏对象时，/api/history/health 里的三家检查也正常返回
  f.C.writeJSON(file, {
    engines: {
      claude: { state: 'ready', version: '2.1.353', checkedAt: 3000, fix: { text: '脏数据', command: 'bad' } },
      codex: { state: 'signed-out', checkedAt: 3000 },
      gemini: null,
    },
  });
  assert.equal(S.getSetup().engines.claude.fix, null);
  const healthOk = await request('/api/history/health');
  assert.equal(healthOk.code, 200);
  const setupCheck = healthOk.body.checks.find((c) => c.key === 'setup');
  assert.equal(setupCheck.ok, true);
  assert.match(setupCheck.detail, /Claude Code 已登录.*还没登录 Codex.*codex login.*Antigravity 尚未检查/);
});
