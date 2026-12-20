import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import * as P from '../lib/platform.mjs';
import { validateProjectName } from '../lib/core.mjs';
import { api, fixture, until, writeCommand } from './fixture.mjs';

const win = 'win32';

test('Mac、Linux 原样传递参数，Windows 隐藏窗口并区分运行器和模型', () => {
  const args = ['-p', '第一行\n第二行 %PATH% & "中文"'];
  for (const [platform, label] of [['darwin', 'mac'], ['linux', 'linux'], [win, 'win']]) {
    assert.equal(P.platformName(platform), label);
    const env = { PATH: 'tools' };
    if (label === 'win') {
      assert.deepEqual(P.runnerOptions({ cwd: 'x' }, platform), { cwd: 'x', detached: true, windowsHide: true });
      assert.deepEqual(P.modelOptions({}, platform), { detached: false, windowsHide: true });
      assert.equal(P.spawnOptions({ windowsHide: false }, platform).windowsHide, true);
      assert.deepEqual(P.gitArgs(['status'], platform), ['-c', 'core.longpaths=true', 'status']);
      assert.deepEqual(P.modelEnv(env, platform), env);
    } else {
      assert.deepEqual(P.resolveCommand('工具', args, { platform }), { file: '工具', args });
      assert.deepEqual(P.gitArgs(['status'], platform), ['status']);
      assert.deepEqual(P.runnerOptions({}, platform), { detached: true });
      assert.deepEqual(P.modelOptions({}, platform), { detached: true });
      assert.equal(P.modelEnv(env, platform).PATH.split(path.delimiter).at(-1), 'tools');
    }
  }
  assert.equal(P.userHome(), os.homedir());
});

test('Windows 按 PATH、PATHEXT 顺序找 exe、js、mjs，支持中文和空格', async (t) => {
  const { root } = await fixture(t);
  const bin = path.join(root, '一 号');
  fs.mkdirSync(bin);
  const env = { Path: '"' + bin + '";' + root, PathExt: '.EXE;.CMD;.JS;.MJS' };
  const args = ['--flag', '原样\n%USERPROFILE% " & |'];
  const resolve = (cmd) => P.resolveCommand(cmd, args, { platform: win, env, cwd: bin });
  const exe = path.join(bin, '程序.exe');
  fs.writeFileSync(exe, '');
  fs.writeFileSync(path.join(bin, '程序.cmd'), 'echo 不是 npm');
  assert.deepEqual(resolve('程序'), { file: exe, args });
  assert.deepEqual(resolve(exe), { file: exe, args });
  assert.deepEqual(P.resolveCommand('程序', args, { platform: win, env: { PATH: '"";"' + bin + '"', PATHEXT: '.EXE' }, cwd: root }), { file: exe, args });
  const dotExe = path.join(bin, '工具-1.0.exe');
  fs.writeFileSync(dotExe, '');
  assert.deepEqual(resolve('工具-1.0'), { file: dotExe, args });
  for (const ext of ['js', 'mjs', 'cjs']) {
    const file = path.join(bin, '入口.' + ext);
    fs.writeFileSync(file, '');
    assert.deepEqual(resolve(file), { file: process.execPath, args: [file, ...args] });
    assert.deepEqual(resolve('./入口.' + ext), resolve(file));
    assert.equal(P.commandAvailable(file, bin, win), true);
  }
  fs.writeFileSync(path.join(root, '入口.exe'), '');
  assert.equal(resolve('入口').args[0], path.join(bin, '入口.js'));
  env.PathExt = '.CMD;.EXE';
  assert.deepEqual(resolve('程序'), { file: exe, args });
  assert.throws(() => resolve('没装'), { code: 'ENOENT', message: /没装.*\.exe.*npm.*PATH/ });
  fs.writeFileSync(path.join(bin, '坏.cmd'), '@node "%~dp0\\missing.js" %*');
  assert.throws(() => resolve('坏'), /坏\.cmd.*官方安装脚本/);
});

test('Windows 的 Claude Code npm 入口直接启动 exe，跳过 PATH 里无法识别的文件', async (t) => {
  const { root } = await fixture(t);
  const bin = path.join(root, 'npm 中文');
  const relative = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  const exe = path.join(bin, ...relative.split('\\'));
  const fallback = path.join(root, '.local', 'bin', 'claude.exe');
  for (const file of [exe, fallback]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  fs.writeFileSync(path.join(root, 'claude.cmd'), '@echo 无效');
  const env = { PATH: root + ';' + bin, USERPROFILE: root, PATHEXT: '.CMD;.EXE' };
  const args = ['--version', '原样 "%PATH%" & 中文'];
  const resolve = () => P.resolveCommand('claude', args, { platform: win, env });
  const shim = path.join(bin, 'claude.cmd');
  for (const source of [
    ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start',
      'SETLOCAL', 'CALL :find_dp0', '"%dp0%\\' + relative + '"   %*'],
    ['@ECHO off', '"%~dp0' + relative + '"   %*'],
  ]) {
    fs.writeFileSync(shim, source.join('\r\n') + '\r\n');
    assert.deepEqual(resolve(), { file: exe, args });
    assert.deepEqual(P.resolveCommand(shim, args, { platform: win, env }), { file: exe, args });
  }
  fs.writeFileSync(shim, '@echo "%~dp0' + relative + '" %*');
  assert.deepEqual(resolve(), { file: fallback, args });
  assert.throws(() => P.resolveCommand(shim, args, { platform: win, env }), /claude\.cmd.*官方安装脚本/);
});

test('npm 新旧 cmd 只提取入口，用 Node 直接传递多行、引号和命令字符', async (t) => {
  const { root } = await fixture(t);
  const bin = path.join(root, '中文 目录');
  const file = path.join(bin, 'node_modules', '有 空格', 'bin.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const args = ['第一行\r\n第二行\n%PATH% & echo "危险" | < > ^', '', '末尾\\'];
  for (const invocation of [
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\有 空格\\bin.js" %*',
    '  "%~dp0\\node.exe" "%~dp0\\node_modules\\有 空格\\bin.js" %*',
    '@node "%~dp0node_modules\\有 空格\\bin.js" %*',
  ]) {
    fs.writeFileSync(path.join(bin, '工具.cmd'), '@ECHO off\r\n' + invocation + '\r\n');
    const got = P.resolveCommand('工具', args, { platform: win, env: { PATH: bin, PATHEXT: '.CMD' } });
    assert.deepEqual(got, { file: process.execPath, args: [file, ...args] });
    assert.deepEqual(JSON.parse(execFileSync(got.file, got.args, P.spawnOptions({ encoding: 'utf8' }))), args);
  }
  const cjs = path.join(bin, 'node_modules', '有 空格', 'bin.cjs');
  fs.writeFileSync(cjs, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  fs.writeFileSync(path.join(bin, '工具cjs.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\有 空格\\bin.cjs" %*\r\n');
  assert.deepEqual(P.resolveCommand('工具cjs', args, { platform: win, env: { PATH: bin, PATHEXT: '.CMD' } }), { file: process.execPath, args: [cjs, ...args] });
});

test('Windows 路径忽略大小写和分隔符，跨盘、相邻目录、父目录本身都不算在里面', () => {
  assert.ok(P.samePath('C:\\General\\甲\\', 'c:/general/甲', win));
  assert.ok(P.samePath('\\\\server\\share\\甲', '//SERVER/share/甲', win));
  assert.ok(P.insidePath('C:\\GENERAL\\甲/文 件', 'c:/general/甲', win));
  assert.ok(P.insidePath('D:/文件', 'd:\\', win));
  for (const file of ['D:/General/甲/乙', 'C:/General/甲乙', 'c:/general/甲', 'C:/General/甲/../乙']) {
    assert.equal(P.insidePath(file, 'C:\\General\\甲', win), false, file);
  }
  assert.ok(!P.samePath('/Users/ABC', '/Users/abc', 'mac'));
  assert.ok(!P.insidePath('/Users/ABC/a', '/Users/abc', 'mac'));
  assert.ok(P.insidePath('/Users/abc/a', '/Users/abc', 'mac'));
  for (const [child, parent] of [['', 'C:\\General'], ['C:\\General\\甲', ''], [null, 'C:\\General'], ['C:\\General\\甲', undefined]]) {
    assert.equal(P.insidePath(child, parent, win), false);
    assert.equal(P.insidePath(child, parent, 'mac'), false);
  }
});

test('isTooBroadDir：Mac/Linux 拒根目录下一层，Windows 只拒盘根、主目录及其上级和系统目录，允许盘根下项目目录', () => {
  const winEnv = {
    SystemRoot: 'E:\\Windows',
    ProgramFiles: 'E:\\Program Files',
    'ProgramFiles(x86)': 'E:\\Program Files (x86)',
    ProgramData: 'E:\\ProgramData',
  };
  const winOpts = { platform: win, env: winEnv, home: 'D:\\Users\\Alice' };
  for (const dir of [
    'C:\\', 'D:/', '\\\\server\\share\\',
    'D:\\Users\\Alice', 'd:/users/alice/',
    'D:\\Users', 'd:/users/',
    'E:\\Windows', 'e:/windows/',
    'E:\\Program Files', 'E:\\Program Files (x86)', 'E:\\ProgramData',
  ]) {
    assert.equal(P.isTooBroadDir(dir, winOpts), true, dir);
  }
  for (const dir of ['D:\\我的项目', 'C:\\code', 'D:\\Users\\Alice\\proj', 'E:\\Program Files\\MyApp', 'E:\\Windows\\Temp']) {
    assert.equal(P.isTooBroadDir(dir, winOpts), false, dir);
  }
  for (const platform of ['darwin', 'linux']) {
    const opts = { platform, home: '/Users/alice' };
    for (const dir of ['/', '/Users', '/Applications', '/home', '/Users/alice', '/Users/alice/']) {
      assert.equal(P.isTooBroadDir(dir, opts), true, platform + ':' + dir);
    }
    for (const dir of ['/Users/alice/code', '/var/tmp/proj']) {
      assert.equal(P.isTooBroadDir(dir, opts), false, platform + ':' + dir);
    }
  }
});

test('realPath：Windows 走 realpathSync.native 展开短路径，Mac、Linux 保持 realpathSync', (t) => {
  const dir = os.tmpdir();
  assert.equal(P.realPath(dir), P.platformName() === 'win' ? fs.realpathSync.native(dir) : fs.realpathSync(dir));
  const nativeMock = t.mock.method(fs.realpathSync, 'native', (p) => 'NATIVE:' + p);
  assert.equal(P.realPath('C:\\Users\\RUNNER~1', win), 'NATIVE:C:\\Users\\RUNNER~1');
  assert.equal(nativeMock.mock.callCount(), 1);
  assert.equal(P.realPath(dir, 'mac'), fs.realpathSync(dir));
  assert.equal(P.realPath(dir, 'linux'), fs.realpathSync(dir));
  assert.equal(nativeMock.mock.callCount(), 1);
});

test('killTree 只给 taskkill 传有效 PID 和整棵树参数，打开目录不以 Explorer 退出码判失败', () => {
  const calls = [];
  const run = (...args) => { calls.push(args); return { status: 0 }; };
  assert.equal(P.killTree(-1, { platform: win, run }), false);
  assert.ok(P.killTree(123, { platform: win, run }));
  assert.deepEqual(calls, [['taskkill.exe', ['/PID', '123', '/T', '/F'], { stdio: 'ignore', windowsHide: true }]]);
  for (const [platform, cmd] of [['darwin', 'open'], [win, 'explorer.exe'], ['linux', 'xdg-open']]) {
    let released = false;
    P.openPath('a & b', platform, (file, args, options) => {
      assert.equal(file, cmd);
      assert.deepEqual(args, ['a & b']);
      assert.deepEqual(options, { detached: true, stdio: 'ignore' });
      return { exitCode: 1, unref() { released = true; } };
    });
    assert.ok(released);
  }
});

test('Windows rename 遇占用才重试，等待不超过两秒，删除中的锁仍按已占用处理', () => {
  const delays = [];
  const sleep = (ms) => delays.push(ms);
  const codes = ['EPERM', 'EACCES', 'EBUSY'];
  const rename = (from, to) => {
    assert.deepEqual([from, to], ['a', 'b']);
    if (codes.length) throw Object.assign(new Error(), { code: codes.shift() });
  };
  P.renameRetry('a', 'b', { platform: win, rename, sleep });
  assert.equal(delays.length, 3);
  assert.ok(delays[0] > 0 && delays[0] < delays[1]);
  for (const [platform, code] of [[win, 'ENOENT'], ['mac', 'EPERM'], [win, 'EBUSY']]) {
    delays.length = 0;
    const error = Object.assign(new Error('被占用'), { code });
    assert.throws(() => P.renameRetry('a', 'b', { platform, sleep, rename() { throw error; } }), (e) => e === error);
    const total = delays.reduce((a, b) => a + b, 0);
    if (code === 'EBUSY') assert.ok(total > 0 && total <= 2000);
    else assert.equal(total, 0);
  }
  assert.equal(P.lockPending('EPERM', win), true);
  assert.equal(P.lockPending('EPERM', 'mac'), false);
  assert.equal(P.lockPending('EEXIST', 'mac'), true);
  assert.equal(P.lockPending('EACCES', win), false);
});

test('Windows 停止文件从清残留、发送、收尾到清理，卡住八秒才强停', async (t) => {
  const { C } = await fixture(t);
  const id = 'cx-0001';
  const file = C.jobStop(id);
  const platform = win;
  fs.writeFileSync(file, '旧请求');
  P.clearStop(file, platform);
  assert.equal(fs.existsSync(file), false);
  let running = true;
  const alive = () => running;
  const forced = [];
  const force = (pid, opts) => { forced.push([pid, opts.force]); return true; };
  C.saveJob({ id, status: 'running' });
  const unwatch = P.watchStop(file, () => {
    C.updateJob(id, { status: 'stopped', stopRequested: true });
    running = false;
  }, platform);
  t.after(unwatch);
  assert.ok(P.requestStop(123, file, { platform, alive, force }));
  assert.equal(fs.readFileSync(file, 'utf8'), '123');
  assert.ok(await until(() => !fs.existsSync(file)));
  assert.equal(C.getJob(id).status, 'stopped');
  assert.deepEqual(forced, []);
  assert.equal(P.requestStop(123, file, { platform, alive, force }), false);
  running = true;
  let time = 0;
  const queried = [];
  const getCommandLine = (pid) => {
    queried.push(pid);
    return '"C:\\Program Files\\node.exe" "C:\\我的 目录\\lib\\zk.mjs" _run ' + id;
  };
  assert.ok(P.requestStop(456, file, { platform, jobId: id, alive, force, now: () => time, getCommandLine }));
  time = 7999;
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(queried, []);
  assert.deepEqual(forced, []);
  time++;
  assert.ok(await until(() => !fs.existsSync(file)));
  assert.deepEqual(forced, [[456, true]]);
  assert.deepEqual(queried, [456]);
  running = true;
  time = 0;
  let forceCalls = 0;
  assert.ok(P.requestStop(789, file, {
    platform,
    jobId: id,
    getCommandLine,
    alive,
    force: () => { forceCalls++; running = false; return false; },
    now: () => time,
  }));
  time = 8000;
  assert.ok(await until(() => !fs.existsSync(file)));
  assert.equal(forceCalls, 1);
});

test('Windows 强停前核对运行器和完整单号，查不到或不相符时保留进程并按中断处理', async (t) => {
  const { C } = await fixture(t);
  const id = 'cx-123';
  const file = C.jobStop(id);
  const pid = process.pid;
  let forced = 0;
  for (const line of ['node another.js', 'other.exe zk.mjs _run cx-123', 'node not-zk.mjs _run cx-123', 'node zk.mjs other cx-123',
    'node zk.mjs _run cx-1234', null, new Error('超时')]) {
    C.saveJob({ id, status: 'running', pid, stopRequested: true, project: '甲' });
    let time = 0;
    let queries = 0;
    assert.ok(P.requestStop(pid, file, {
      platform: win, jobId: id, alive: C.isAlive, now: () => time,
      force: () => { forced++; return true; },
      getCommandLine() {
        queries++;
        if (line instanceof Error) throw line;
        return line;
      },
      onUnverified: (reason) => C.markLostJob(id, { pid, reason }),
    }));
    time = 8000;
    assert.ok(await until(() => !fs.existsSync(file)));
    assert.equal(queries, 1);
    assert.equal(forced, 0);
    assert.equal(C.getJob(id).status, 'lost');
    assert.match(C.getJob(id).statusNote, typeof line === 'string' ? /不匹配/ : /查不到/);
  }
  assert.deepEqual(C.listInbox().map((it) => it.key), ['lost:' + id]);
  assert.match(C.listInbox()[0].detail, /没有强制结束/);
  C.updateJob(id, { status: 'done' });
  assert.equal(C.markLostJob(id, { pid, reason: '超时' }).status, 'done');
});

test('真 Windows 停单：普通 node 进程占用了旧 PID 时，查命令行后不杀它', { skip: P.platformName() !== 'win' }, async (t) => {
  const f = await fixture(t);
  const request = await api(f);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], P.spawnOptions({ stdio: 'ignore' }));
  t.after(() => { if (child.exitCode == null) child.kill(); });
  const id = 'cx-reused';
  f.C.saveJob({ id, status: 'running', pid: child.pid, project: '甲' });
  const res = await request('/api/jobs/' + id + '/stop', 'POST');
  assert.equal(res.body.ok, false);
  assert.match(res.body.out, /不匹配/);
  assert.ok(f.C.isAlive(child.pid));
  assert.equal(fs.existsSync(f.C.jobStop(id)), false);
  assert.equal(f.C.getJob(id).status, 'lost');
  assert.match(f.C.listInbox()[0].detail, /不匹配/);
});

test('实际运行器读取 CRLF、停止模型、归还任务并清理停止请求', async (t) => {
  const { C, config, home, project, zk } = await fixture(t);
  const command = writeCommand(path.join(home, '慢 模型.mjs'), [
    "process.stdout.write('普通一行\\r\\n');",
    "process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'ready-123' }) + '\\r\\n');",
    "require('node:fs').writeFileSync('模型.pid', String(process.pid));",
    'setTimeout(() => {}, 30000);',
  ].join('\n'));
  config({ codex: { command } });
  const task = C.addTask('甲', { title: '停下来' });
  const id = zk(['role', 'research', project, '等待', '--task', task.id]).match(/工单号：(\S+)/)[1];
  const pidFile = path.join(project, '模型.pid');
  assert.ok(await until(() => C.getJob(id)?.sessionId === 'ready-123' && fs.existsSync(pidFile)));
  const model = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(C.isAlive(model));
  zk(['stop', id]);
  assert.ok(await until(() => C.getJob(id)?.status === 'stopped' && !C.isAlive(model) && !C.isAlive(C.getJob(id).pid)));
  assert.equal(C.loadTasks('甲').tasks[0].status, 'todo');
  assert.ok(C.recentEvents().some((e) => e.event === 'return' && e.job === id && e.status === 'stopped'));
  assert.ok(C.readText(C.jobLog(id)).includes('普通一行\n'));
  assert.equal(fs.existsSync(C.jobStop(id)), false);
});

test('运行器收尾时再收到 SIGTERM，仍然记下结果和终态', { skip: P.platformName() === 'win' }, async (t) => {
  const { C, config, home, project, zk } = await fixture(t);
  const command = writeCommand(path.join(home, '模型.mjs'), [
    "require('node:fs').writeFileSync(process.argv[process.argv.indexOf('-o') + 1], '已经写好的内容');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'ready-456' }));",
    'setTimeout(() => {}, 30000);',
  ].join('\n'));
  config({ codex: { command } });
  const task = C.addTask('甲', { title: '停止并收尾' });
  const id = zk(['role', 'research', project, '等待', '--task', task.id]).match(/工单号：(\S+)/)[1];
  assert.ok(await until(() => C.getJob(id)?.sessionId === 'ready-456'));
  const pid = C.getJob(id).pid;
  // 让收尾停在任务图结算处，此时结果已写入、终态还没写入。
  const lock = C.tasksFile('甲') + '.lock';
  fs.mkdirSync(lock);
  try {
    process.kill(pid, 'SIGTERM');
    assert.ok(await until(() => fs.existsSync(C.jobResult(id))));
    assert.equal(C.getJob(id).status, 'running');
    process.kill(pid, 'SIGTERM');
  } finally {
    fs.rmdirSync(lock);
  }
  assert.ok(await until(() => C.getJob(id).status === 'stopped'));
  assert.equal(C.getJob(id).summary, '已经写好的内容');
  assert.equal(C.loadTasks('甲').tasks[0].status, 'todo');
  assert.equal(C.recentEvents().filter((e) => e.job === id && e.event === 'return').length, 1);
});

test('网页停止等待子进程退出，等待中可响应其他请求，失败保留原因', async (t) => {
  const f = await fixture(t);
  const request = await api(f);
  f.C.saveJob({ id: 'cx-stop', status: 'running' });
  // 临时后台已加载，给它启动的独立 CLI 换上可控的退出条件。
  const ready = path.join(f.home, 'ready');
  const release = path.join(f.home, 'release');
  fs.writeFileSync(path.join(f.home, 'lib/zk.mjs'), [
    "import fs from 'node:fs';",
    "fs.writeFileSync(" + JSON.stringify(ready) + ", process.argv.slice(2).join(' '));",
    "setInterval(() => { if (fs.existsSync(" + JSON.stringify(release) + ")) { console.error('停单失败原因'); process.exit(1); } }, 20);",
    "setTimeout(() => process.exit(2), 5000);",
  ].join('\n'));
  let replied = false;
  const stop = request('/api/jobs/cx-stop/stop', 'POST').then((r) => { replied = true; return r; });
  assert.ok(await until(() => fs.existsSync(ready)));
  assert.equal(fs.readFileSync(ready, 'utf8'), 'stop cx-stop');
  assert.equal((await request('/healthz')).body.ok, true);
  assert.equal(replied, false);
  fs.writeFileSync(release, '');
  assert.deepEqual((await stop).body, { ok: false, out: '停单失败原因' });
});

test('Windows 项目名报明原因，内部键安全且不同名，旧文件仍能读', async (t) => {
  const { root, C } = await fixture(t);
  for (const name of ['CON', 'nul.TXT', 'aUx', 'prn', 'com9.log', 'LPT¹', '尾.', '换\n行',
    ...[...'< >:"/\\|?*'.replace(' ', '')].map((ch) => '甲' + ch + '乙')]) {
    assert.throws(() => validateProjectName(name, win), /Windows/, name);
    const safe = P.statePath(root, name, '.json', win);
    assert.equal(path.dirname(safe), root);
    assert.equal(P.filenameProblem(path.basename(safe), win), null);
  }
  assert.match(P.filenameProblem('尾 ', win), /Windows/);
  assert.equal(P.filenameProblem(path.basename(P.statePath(root, '尾 ', '.json', win)), win), null);
  assert.equal(validateProjectName(' 尾 ', win), '尾');
  assert.equal(validateProjectName('COM10 项目', win), 'COM10 项目');
  assert.equal(validateProjectName('CON', 'mac'), 'CON');
  assert.equal(validateProjectName('尾 ', 'mac'), '尾');
  assert.notEqual(P.statePath(root, 'a:b'), P.statePath(root, 'a?b'));
  if (P.platformName() !== 'win') {
    const old = path.join(C.JOBS, 'old:1.json');
    C.writeJSON(old, { id: 'old:1' });
    assert.equal(C.getJob('old:1').id, 'old:1');
  }
  C.writeSessionState({ session: 'CON', project: '甲', t: Date.now() });
  assert.equal(C.readSessionState('CON').project, '甲');
  assert.ok(!P.filenameProblem(path.basename(C.sessionStateFile('CON')), win));
});

test('首页和侧栏都替换平台及同一个口令', async (t) => {
  const f = await fixture(t);
  const request = await api(f);
  const html = '<html data-platform="__ZK_PLATFORM__">__ZK_TOKEN__</html>';
  for (const name of ['index.html', 'sidebar.html']) fs.writeFileSync(path.join(f.home, 'app/public', name), html);
  const home = (await request('/')).body;
  assert.ok(home.startsWith('<html data-platform="' + P.platformName() + '">'));
  assert.ok(!home.includes('__ZK_TOKEN__'));
  assert.equal((await request('/sidebar')).body, home);
  assert.equal((await request('/sidebar.html')).body, home);
  assert.equal((await request('/index.html')).body, home);
});
