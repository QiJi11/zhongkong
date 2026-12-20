// Windows 版第 4 步：三家命令行调用（标准输入、Codex 沙箱、默认路径兜底、文案与额度、PowerShell 写命令、副本删除重试）与 Mac 参数逐字回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as P from '../lib/platform.mjs';
import * as C from '../lib/core.mjs';
import * as Z from '../lib/zk.mjs';
import * as M from '../lib/meeting.mjs';
import * as MB from '../lib/meeting-brief.mjs';
import * as F from '../lib/finance.mjs';
import * as H from '../lib/history.mjs';
import * as U from '../lib/usage.mjs';
import * as Health from '../lib/health.mjs';
import { fakeGit, fixture, lines, until, writeCommand } from './fixture.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const WIN = 'win32';
const MAC = 'darwin';

function gitInit(dir) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(dir, 'a.txt'), '原始\n');
  git('add', '-A');
  git('commit', '-qm', '起点');
  return git;
}

test('Mac 参数逐字回归：三家在 buildCommand、seatCommand、meeting、meeting-brief、finance 探针下的完整参数与改之前一致', async (t) => {
  const f = await fixture(t);
  const fC = f.C;
  const fZ = await import(pathToFileURL(path.join(f.home, 'lib/zk.mjs')));
  const fM = await import(pathToFileURL(path.join(f.home, 'lib/meeting.mjs')));
  const fMB = await import(pathToFileURL(path.join(f.home, 'lib/meeting-brief.mjs')));
  const fF = await import(pathToFileURL(path.join(f.home, 'lib/finance.mjs')));
  const cfg = fC.loadConfig();

  // 1. Codex 原生 write / review / resume（buildCommand）
  const cxWriteJob = {
    id: 'cx-mac-write', kind: 'codex', mode: 'write', cwd: f.project, repo: f.project,
    model: 'gpt-6.3-astra', effort: 'xhigh', task: '写个功能', source: 'finance',
  };
  const cxWrite = fZ.buildCommand(cxWriteJob, cfg, MAC);
  assert.equal(cxWrite.stdin, null);
  assert.deepEqual(cxWrite.args, [
    'exec', '--json', '--skip-git-repo-check', '-m', 'gpt-6.3-astra',
    '-c', 'model_reasoning_effort="xhigh"', '-c', 'sandbox_mode="workspace-write"',
    '-o', fC.jobLast('cx-mac-write'), '--sandbox', 'workspace-write', '写个功能',
  ]);

  const cxResume = fZ.buildCommand({ ...cxWriteJob, id: 'cx-mac-resume', resumeSession: 'thr-1' }, cfg, MAC);
  assert.equal(cxResume.stdin, null);
  assert.deepEqual(cxResume.args, [
    'exec', 'resume', '--json', '--skip-git-repo-check', '-m', 'gpt-6.3-astra',
    '-c', 'model_reasoning_effort="xhigh"', '-c', 'sandbox_mode="workspace-write"',
    '-o', fC.jobLast('cx-mac-resume'), 'thr-1', '写个功能',
  ]);

  // 2. Claude Code 原生 consult（buildCommand）与写代码（seatCommand）
  const ccConsult = fZ.buildCommand({
    id: 'cc-mac-1', kind: 'claude', mode: 'consult', cwd: f.project,
    model: 'claude-fable-5-2', effort: 'high', task: '给建议', source: 'finance',
  }, cfg, MAC);
  assert.equal(ccConsult.stdin, null);
  assert.deepEqual(ccConsult.args, [
    '-p', '给建议', '--output-format', 'stream-json', '--verbose', '--model', 'claude-fable-5-2',
    '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
    '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read', 'Glob', 'Grep',
    '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell',
    '--effort', 'high',
  ]);

  const ccConsultWeb = fZ.buildCommand({
    id: 'cc-mac-web', kind: 'claude', mode: 'consult', cwd: f.project,
    model: 'claude-fable-5-2', effort: 'high', task: '给建议',
  }, cfg, MAC);
  assert.equal(ccConsultWeb.stdin, null);
  assert.equal(ccConsultWeb.args[0], '-p');
  assert.ok(ccConsultWeb.args[1].includes('给建议'));
  assert.deepEqual(ccConsultWeb.args.slice(2), [
    '--output-format', 'stream-json', '--verbose', '--model', 'claude-fable-5-2',
    '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '--add-dir', fC.ROOT,
    '--tools', 'Read,Glob,Grep,WebSearch,WebFetch',
    '--allowedTools', 'Read', 'Glob', 'Grep', 'WebSearch',
    ...cfg.research.webFetchDomains.map((h) => `WebFetch(domain:${h})`),
    '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell',
    '--effort', 'high',
  ]);

  const ccWrite = fZ.buildCommand({
    id: 'cc-mac-write', kind: 'claude', mode: 'write', cwd: f.project,
    model: 'claude-opus-5-5', task: '改文件', source: 'finance',
  }, cfg, MAC);
  assert.equal(ccWrite.stdin, null);
  assert.deepEqual(ccWrite.args, [
    '-p', '改文件', '--output-format', 'stream-json', '--verbose', '--model', 'claude-opus-5-5',
    '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
    '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Glob,Grep,Edit,Write,MultiEdit',
    '--allowedTools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit',
    '--disallowedTools', 'Bash', 'PowerShell', 'NotebookEdit',
  ]);

  // 3. Antigravity 原生 ask（buildCommand）与写代码（seatCommand）
  const gmAsk = fZ.buildCommand({
    id: 'gm-mac-ask', kind: 'gemini', mode: 'ask', cwd: f.project,
    model: 'gemini-4-neon-high', task: '问一句', source: 'finance',
  }, cfg, MAC);
  assert.equal(gmAsk.stdin, null);
  assert.deepEqual(gmAsk.args, [
    '-p', '问一句', '--mode', 'plan', '--settings', JSON.stringify(cfg.gemini.readSettings),
    '--output-format', 'stream-json', '--model', 'gemini-4-neon-high', '--print-timeout', '30m',
  ]);

  const gmAskGeneral = fZ.buildCommand({
    id: 'gm-mac-ask-gen', kind: 'gemini', mode: 'ask', cwd: f.project,
    model: 'gemini-4-neon-high', task: '问一句',
  }, cfg, MAC);
  assert.equal(gmAskGeneral.stdin, null);
  assert.equal(gmAskGeneral.args[0], '-p');
  assert.ok(gmAskGeneral.args[1].includes('问一句'));
  assert.deepEqual(gmAskGeneral.args.slice(2), [
    '--mode', 'plan', '--settings', JSON.stringify(cfg.gemini.readSettings), '--add-dir', fC.ROOT,
    '--output-format', 'stream-json', '--model', 'gemini-4-neon-high', '--print-timeout', '30m',
  ]);

  const gmWrite = fZ.buildCommand({
    id: 'gm-mac-write', kind: 'gemini', mode: 'write', cwd: f.project,
    model: 'gemini-4-neon-xhigh', task: '改样式', source: 'finance',
  }, cfg, MAC);
  assert.equal(gmWrite.stdin, null);
  assert.deepEqual(gmWrite.args, [
    '-p', '改样式', '--mode', 'accept-edits', '--settings', JSON.stringify(cfg.gemini.writeSettings),
    '--output-format', 'stream-json', '--model', 'gemini-4-neon-xhigh', '--print-timeout', '30m',
  ]);

  // 4. 紧急会议三家 commandFor
  const mClaude = fM.commandFor({ engine: 'claude', model: 'claude-sonnet-5-5' }, { text: '发言', images: [] }, cfg, MAC);
  assert.equal(mClaude.stdin, null);
  assert.deepEqual(mClaude.args, [
    '-p', '发言', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--model', 'claude-sonnet-5-5', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
    '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read', 'Glob', 'Grep',
    '--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell',
  ]);

  const mCodex = fM.commandFor({ engine: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, { text: '发言', images: ['/img.png'] }, cfg, MAC);
  assert.equal(mCodex.stdin, null);
  assert.deepEqual(mCodex.args, [
    'exec', '-i', '/img.png', '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
    '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort="medium"', '发言',
  ]);
  // 带多张图和续接会话时：最后一张图后面紧跟 -- 开头的选项，Mac 正文在最后，Windows "-" 在最后
  for (const [plat, tail] of [[MAC, '发言'], [WIN, '-']]) {
    const withImgs = fM.commandFor(
      { engine: 'codex', model: 'gpt-6.3-astra', effort: 'medium', sessionId: 'thr-img' },
      { text: '发言', images: ['/a.png', '/b.png'] },
      cfg,
      plat,
    );
    const lastImgIdx = withImgs.args.lastIndexOf('/b.png');
    assert.ok(lastImgIdx >= 0);
    assert.ok(withImgs.args[lastImgIdx + 1]?.startsWith('--'), `最后一张图后面应紧跟 -- 选项，实际：${withImgs.args[lastImgIdx + 1]}`);
    assert.equal(withImgs.args.at(-1), tail);
    assert.equal(withImgs.args.at(-2), 'thr-img');
  }

  const mGemini = fM.commandFor({ engine: 'gemini', model: 'gemini-4-neon-medium', sessionId: 'conv-1' }, { text: '发言', images: [] }, cfg, MAC);
  assert.equal(mGemini.stdin, null);
  assert.deepEqual(mGemini.args, [
    '-p', '发言', '--output-format', 'stream-json', '--model', 'gemini-4-neon-medium',
    '--add-dir', fC.ROOT, '--mode', 'plan', '--sandbox',
    '--settings', JSON.stringify(cfg.gemini.readSettings), '--conversation', 'conv-1',
  ]);

  // 5. 会前简报与财务探针
  const brief = fMB.briefCommand('简报材料', cfg, MAC);
  assert.equal(brief.stdin, null);
  assert.deepEqual(brief.args, [
    '-p', '简报材料', '--model', cfg.meeting.brief.model, '--tools', '', '--strict-mcp-config',
    '--settings', '{"disableAllHooks":true}', '--output-format', 'text',
  ]);

  const probe = fF.claudeProbeCommand(cfg, MAC);
  assert.equal(probe.stdin, null);
  assert.deepEqual(probe.args, [
    '-p', '只回答：好', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config',
    '--settings', '{"disableAllHooks":true}', '--output-format', 'stream-json', '--verbose',
  ]);
});

test('Windows 任务走标准输入、参数超 30000 字符报错、子进程提前退出 EPIPE 不崩', async (t) => {
  const prompt = '第一行\n第二行 "引号" %PATH% $env:PATH';

  // 三家纯函数转换
  const cc = P.prepareModelCall('claude', 'claude', ['--output-format', 'stream-json'], prompt, { platform: WIN });
  assert.deepEqual(cc.args, ['-p', '--output-format', 'stream-json']);
  assert.equal(cc.stdin, prompt);

  const cx = P.prepareModelCall('codex', 'codex', ['exec', '--json'], prompt, { platform: WIN });
  assert.deepEqual(cx.args, ['exec', '--json', '-']);
  assert.equal(cx.stdin, prompt);

  const gm = P.prepareModelCall('gemini', 'agy', ['--mode', 'plan', '--output-format', 'stream-json'], prompt, { platform: WIN });
  assert.deepEqual(gm.args, ['--input-format', 'stream-json', '--mode', 'plan', '--output-format', 'stream-json']);
  assert.ok(!gm.args.includes('-p'));
  assert.ok(gm.stdin.endsWith('\n'));
  assert.deepEqual(JSON.parse(gm.stdin), { event: 'user', message: { role: 'user', content: prompt } });

  // 除任务文字外的参数超过 30000 字符：Windows 明确报错，Mac 不拦
  const hugeSettings = JSON.stringify({ pad: 'x'.repeat(30500) });
  assert.throws(
    () => P.prepareModelCall('gemini', 'agy', ['--settings', hugeSettings], '短任务', { platform: WIN }),
    /命令行参数太长.*30000/,
  );
  assert.doesNotThrow(() => P.prepareModelCall('gemini', 'agy', ['--settings', hugeSettings], '短任务', { platform: MAC }));

  // 会议、简报、探针在 Windows 上也全部走标准输入
  const cfg = C.loadConfig();
  const mCc = M.commandFor({ engine: 'claude', model: 'claude-sonnet-5-5' }, { text: '会议发言', images: [] }, cfg, WIN);
  assert.equal(mCc.args[0], '-p');
  assert.equal(mCc.args[1], '--output-format');
  assert.equal(mCc.stdin, '会议发言');

  const mCx = M.commandFor({ engine: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, { text: '会议发言', images: [] }, cfg, WIN);
  assert.equal(mCx.args.at(-1), '-');
  assert.equal(mCx.stdin, '会议发言');
  assert.ok(mCx.args.includes('windows.sandbox="unelevated"'));

  const mGm = M.commandFor({ engine: 'gemini', model: 'gemini-4-neon-medium' }, { text: '会议发言', images: [] }, cfg, WIN);
  assert.deepEqual(mGm.args.slice(0, 2), ['--input-format', 'stream-json']);
  assert.ok(!mGm.args.includes('-p'));
  assert.deepEqual(JSON.parse(mGm.stdin), { event: 'user', message: { role: 'user', content: '会议发言' } });

  const briefWin = MB.briefCommand('简报长文', cfg, WIN);
  assert.equal(briefWin.args[0], '-p');
  assert.equal(briefWin.args[1], '--model');
  assert.equal(briefWin.stdin, '简报长文');

  const probeWin = F.claudeProbeCommand(cfg, WIN);
  assert.equal(probeWin.args[0], '-p');
  assert.equal(probeWin.args[1], '--model');
  assert.equal(probeWin.stdin, '只回答：好');

  // 子进程立刻退出导致写入 stdin 触发 EPIPE：writeChildStdin 吞掉管道错误，不抛未捕获异常
  const earlyExit = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'ignore', 'ignore'] });
  await once(earlyExit, 'close');
  assert.doesNotThrow(() => P.writeChildStdin(earlyExit, '字'.repeat(200000)));
  // 再测并发立刻退出（写大块数据时对方关掉 stdin）
  const raceExit = spawn(process.execPath, ['-e', 'process.stdin.destroy(); process.exit(1);'], { stdio: ['pipe', 'ignore', 'ignore'] });
  P.writeChildStdin(raceExit, '大'.repeat(500000));
  const [code] = await once(raceExit, 'close');
  assert.equal(code, 1);

  // 运行器遇到假命令立刻退出且收到大任务也不崩（能正常收尾标成 failed）
  const f = await fixture(t);
  const fastFail = writeCommand(path.join(f.home, 'fast-fail.mjs'), 'process.exit(1);');
  f.config({ claude: { command: fastFail } });
  const id = f.zk(['role', '大贤者', f.project, '-'], '大'.repeat(120000)).match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => f.C.getJob(id)?.status !== 'running' && f.C.getJob(id)?.status, 8000), 'failed');
});

test('10 万字任务：三家假命令都能通过标准输入（Windows 格式）和真实派活一字不差收到', async (t) => {
  const f = await fixture(t);
  const bigTask = '十万字测试开头\n' + '中控派活内容0123456789\n'.repeat(7000) + '十万字测试结尾';
  assert.ok(bigTask.length > 100000, `任务长度应超过 10 万字，实际 ${bigTask.length}`);

  // 1. 直接按 Windows stdin 协议起三家真实子进程，验证在 Mac 和 Windows 上都能一字不差收到 10 万字
  const echoScript = writeCommand(path.join(f.home, 'echo-stdin.mjs'), [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const raw = fs.readFileSync(0, 'utf8');",
    "const out = args.includes('--input-format') ? JSON.parse(raw.trim()).message.content : raw;",
    'process.stdout.write(out);',
  ].join('\n'));

  for (const engine of ['claude', 'codex', 'gemini']) {
    const { args, stdin } = P.prepareModelCall(engine, echoScript, ['--dummy'], bigTask, { platform: WIN });
    assert.ok(stdin.length >= bigTask.length);
    assert.ok(P.estimateCommandLength(echoScript, args) < 1000);
    const child = spawn(process.execPath, [echoScript, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    P.writeChildStdin(child, stdin);
    const [code] = await once(child, 'close');
    assert.equal(code, 0, engine);
    assert.equal(stdout, bigTask, `${engine} 收到的 10 万字应一字不差`);
  }

  // 2. 经真实 zk role 派给三家假命令（任务经 - 传入 zk，再经运行器传给各家），三家都一字不差收到完整 10 万字
  const received = (name) => path.join(f.home, `got-${name}.txt`);
  const fakeClaude = writeCommand(path.join(f.home, 'big-claude.mjs'), [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const prompt = process.platform === 'win32' ? fs.readFileSync(0, 'utf8') : args[args.indexOf('-p') + 1];",
    `fs.writeFileSync(${JSON.stringify(received('claude'))}, prompt);`,
    "console.log(JSON.stringify({ type: 'result', result: 'ok', is_error: false }));",
  ].join('\n'));
  const fakeCodex = writeCommand(path.join(f.home, 'big-codex.mjs'), [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const prompt = args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : args.at(-1);",
    `fs.writeFileSync(${JSON.stringify(received('codex'))}, prompt);`,
    "fs.writeFileSync(args[args.indexOf('-o') + 1], 'ok');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-big' }));",
  ].join('\n'));
  const fakeGemini = writeCommand(path.join(f.home, 'big-gemini.mjs'), [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const prompt = args.includes('--input-format') ? JSON.parse(fs.readFileSync(0, 'utf8').trim()).message.content : args[args.indexOf('-p') + 1];",
    `fs.writeFileSync(${JSON.stringify(received('gemini'))}, prompt);`,
    "console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }));",
  ].join('\n'));
  f.config({ claude: { command: fakeClaude }, codex: { command: fakeCodex }, gemini: { command: fakeGemini } });

  for (const [engine, roleName] of [['claude', '大贤者'], ['codex', '调研员'], ['gemini', '点子王']]) {
    const id = f.zk(['role', roleName, f.project, '-'], bigTask).match(/工单号：(\S+)/)[1];
    assert.equal(await until(() => f.C.getJob(id)?.status !== 'running' && f.C.getJob(id)?.status, 15000), 'done', engine);
    const got = fs.readFileSync(received(engine), 'utf8');
    assert.ok(got.includes(bigTask), `${engine} 经运行器收到的 10 万字正文不完整`);
  }
});

test('Codex Windows 沙箱：默认 unelevated，可设 elevated，非法值报错，Mac 绝不带该参数', async (t) => {
  const repoConfig = JSON.parse(fs.readFileSync(path.join(REPO, 'config.json'), 'utf8'));
  assert.equal(repoConfig.codex.windowsSandbox, 'unelevated');
  assert.ok(typeof repoConfig.codex._windowsSandbox说明 === 'string' && repoConfig.codex._windowsSandbox说明.includes('unelevated'));
  assert.equal(C.loadConfig().codex.windowsSandbox, 'unelevated');

  assert.deepEqual(P.codexWindowsSandboxArgs({}, WIN), ['-c', 'windows.sandbox="unelevated"']);
  assert.deepEqual(P.codexWindowsSandboxArgs({ codex: { windowsSandbox: 'elevated' } }, WIN), ['-c', 'windows.sandbox="elevated"']);
  assert.deepEqual(P.codexWindowsSandboxArgs({ codex: { windowsSandbox: 'unelevated' } }, MAC), []);
  assert.deepEqual(P.codexWindowsSandboxArgs({ codex: { windowsSandbox: 'elevated' } }, MAC), []);

  for (const bad of ['mxc', 'off', '', null, 123, true]) {
    assert.throws(() => P.codexWindowsSandbox({ codex: { windowsSandbox: bad } }), /codex\.windowsSandbox.*unelevated.*elevated/, String(bad));
    assert.throws(() => P.codexWindowsSandboxArgs({ codex: { windowsSandbox: bad } }, WIN), /codex\.windowsSandbox/);
  }

  // buildCommand（write / review / read）、seatCommand（plan）、meeting（commandFor）在 Windows 上全部带 windows.sandbox
  const cfg = { ...C.loadConfig(), codex: { ...C.loadConfig().codex, windowsSandbox: 'elevated' } };
  for (const mode of ['write', 'review', 'read', 'plan']) {
    const built = Z.buildCommand({
      id: 'cx-sb-' + mode, kind: 'codex', mode, cwd: REPO, repo: REPO, base: 'HEAD', diffFile: '/tmp/d',
      model: 'gpt-6.3-astra', effort: 'xhigh', task: '测试', source: 'finance',
    }, cfg, WIN);
    assert.ok(built.args.includes('windows.sandbox="elevated"'), mode);
    const macBuilt = Z.buildCommand({
      id: 'cx-sb-' + mode, kind: 'codex', mode, cwd: REPO, repo: REPO, base: 'HEAD', diffFile: '/tmp/d',
      model: 'gpt-6.3-astra', effort: 'xhigh', task: '测试', source: 'finance',
    }, cfg, MAC);
    assert.ok(!macBuilt.args.some((a) => a.includes('windows.sandbox')), 'Mac 不应带 windows.sandbox: ' + mode);
  }
  const meet = M.commandFor({ engine: 'codex', model: 'gpt-6.3-astra', effort: 'medium' }, { text: '开会', images: [] }, cfg, WIN);
  assert.ok(meet.args.includes('windows.sandbox="elevated"'));

  // 非法配置派活时直接拦截，不留工作树
  const f = await fixture(t);
  const git = gitInit(f.project);
  f.config({ codex: { windowsSandbox: 'mxc' } });
  const r = spawnSync(process.execPath, [path.join(f.home, 'lib/zk.mjs'), 'codex', 'write', f.project, '改文件'], {
    cwd: f.project, env: f.env, encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /codex\.windowsSandbox.*unelevated.*elevated/);
  assert.deepEqual(f.C.readJobs(), []);
  assert.equal(fs.existsSync(path.join(f.project, f.C.WORKTREE_DIR)), false);
  assert.equal(git('branch', '--list', 'zk/*'), '');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});

test('Windows 默认命令位置兜底：PATH 为空时找到 claude.exe、agy.exe、%APPDATA%\\npm\\codex.cmd 和 npm prefix -g 下的 codex.cmd', async (t) => {
  const { root } = await fixture(t);
  const profile = path.join(root, 'user-profile');
  const localApp = path.join(root, 'local-app');
  const roaming = path.join(root, 'roaming');
  const customPrefix = path.join(root, 'npm-global');

  const claudeExe = path.join(profile, '.local', 'bin', 'claude.exe');
  const agyExe = path.join(localApp, 'agy', 'bin', 'agy.exe');
  const codexCmd = path.join(roaming, 'npm', 'codex.cmd');
  const codexJs = path.join(roaming, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  const prefixCmd = path.join(customPrefix, 'codex.cmd');
  const prefixJs = path.join(customPrefix, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');

  for (const file of [claudeExe, agyExe, codexJs, prefixJs]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'console.log("ok");');
  }
  const cmdBody = '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  fs.writeFileSync(codexCmd, cmdBody);
  fs.writeFileSync(prefixCmd, cmdBody);

  const emptyPathEnv = { PATH: '', USERPROFILE: profile, LOCALAPPDATA: localApp, APPDATA: roaming };
  assert.deepEqual(P.resolveCommand('claude', ['-p'], { platform: WIN, env: emptyPathEnv }), { file: claudeExe, args: ['-p'] });
  assert.deepEqual(P.resolveCommand('agy', ['usage', '--json'], { platform: WIN, env: emptyPathEnv }), { file: agyExe, args: ['usage', '--json'] });
  assert.deepEqual(P.resolveCommand('codex', ['--version'], { platform: WIN, env: emptyPathEnv }), { file: process.execPath, args: [codexJs, '--version'] });
  assert.equal(P.commandAvailable('claude', root, WIN, { env: emptyPathEnv }), true);
  assert.equal(P.commandAvailable('agy', root, WIN, { env: emptyPathEnv }), true);
  assert.equal(P.commandAvailable('codex', root, WIN, { env: emptyPathEnv }), true);

  // %APPDATA%\npm 下没有 codex.cmd 时，回退查 npm prefix -g 下的 codex.cmd
  const noAppDataEnv = { PATH: '', USERPROFILE: profile, LOCALAPPDATA: localApp, APPDATA: path.join(root, 'empty-roaming') };
  let prefixCalled = 0;
  assert.deepEqual(
    P.resolveCommand('codex', ['debug', 'models'], { platform: WIN, env: noAppDataEnv, runNpmPrefix: () => { prefixCalled++; return customPrefix; } }),
    { file: process.execPath, args: [prefixJs, 'debug', 'models'] },
  );
  assert.equal(prefixCalled, 1);

  // PATH 里已经找到时优先用 PATH，不走兜底
  const pathBin = path.join(root, 'path-bin');
  fs.mkdirSync(pathBin);
  const pathClaude = path.join(pathBin, 'claude.exe');
  fs.writeFileSync(pathClaude, '');
  assert.deepEqual(P.resolveCommand('claude', [], { platform: WIN, env: { ...emptyPathEnv, PATH: pathBin } }), { file: pathClaude, args: [] });

  // 带路径分隔符的显式路径不走兜底
  assert.throws(() => P.resolveCommand(path.join(root, 'missing', 'claude'), [], { platform: WIN, env: emptyPathEnv }), { code: 'ENOENT' });

  // models.mjs 经 platform.mjs execFile 调命令：验证用完整配置与缓存解析
  const f = await fixture(t);
  const fakeModelsCodex = writeCommand(path.join(f.home, 'm-codex.mjs'), [
    "const a = process.argv.slice(2).join(' ');",
    "if (a === '--version') console.log('codex-cli 0.179.0');",
    "else if (a === 'debug models') console.log(JSON.stringify({ models: [{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra' }] }));",
    'else process.exit(1);',
  ].join('\n'));
  const fakeModelsAgy = writeCommand(path.join(f.home, 'm-agy.mjs'), [
    "const a = process.argv.slice(2).join(' ');",
    "if (a === '--version') console.log('1.6.1');",
    "else if (a === 'models') console.log('Fetching...\\ngemini-4-neon-high\\tGemini 4 Neon (High)');",
    'else process.exit(1);',
  ].join('\n'));
  f.config({ codex: { command: fakeModelsCodex }, gemini: { command: fakeModelsAgy } });
  const Mod = await import(pathToFileURL(path.join(f.home, 'lib/models.mjs')));
  const cat = await Mod.modelCatalog({ refresh: true });
  assert.equal(cat.engines.codex.detected, true);
  assert.equal(cat.engines.codex.version, '0.179.0');
  assert.equal(cat.engines.gemini.detected, true);
  assert.equal(cat.engines.gemini.version, '1.6.1');
});

test('Windows 与 Mac 文案和额度路径：升级/登录说法、CODEX_HOME 与 .codex\\sessions', async (t) => {
  assert.deepEqual(P.platformWording(WIN), {
    codexUpdate: 'npm install -g @openai/codex@latest',
    agyLogin: 'agy login',
    agyUpdate: null,
  });
  assert.deepEqual(P.platformWording(MAC), {
    codexUpdate: 'codex update',
    agyLogin: 'agy',
    agyUpdate: 'agy update',
  });

  // health.mjs 按平台给升级命令，页面字段（title/detail/fix）绝不出现命令和模型 id
  assert.equal(Health.codexUpdateCmd(WIN), 'npm install -g @openai/codex@latest');
  assert.equal(Health.codexUpdateCmd(MAC), 'codex update');
  const failedJob = {
    id: 'cx-w1', kind: 'codex', role: { id: 'backend', name: '后端大师' }, model: 'gpt-6.3-astra',
    status: 'failed', ended: new Date().toISOString(),
    firstError: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.",
  };
  const winProb = Health.checkFailedJob(failedJob, {
    platform: WIN,
    roles: [{ id: 'backend', name: '后端大师', engine: 'codex', mode: 'write', model: 'gpt-6.3-astra' }],
    cfg: C.loadConfig(),
    inbox: [],
    readLog: () => '',
  });
  assert.equal(winProb.cmd, 'npm install -g @openai/codex@latest\nzk result cx-w1');
  assert.doesNotMatch(`${winProb.title}\n${winProb.detail}\n${winProb.fix}`, /npm install|codex update|gpt-6\.3-astra/);

  // usage.mjs 的 geminiError 按平台区分登录与升级提示（Windows 页面文案不放长安装命令，Mac 原话一字不变）
  assert.equal(U.geminiError(new Error('not logged in'), 'Please sign in', WIN), 'Antigravity 命令行没登录：在终端运行一次 agy login 登录');
  assert.equal(U.geminiError(new Error('not logged in'), 'Please sign in', MAC), 'Antigravity 命令行没登录：在终端运行一次 agy 登录');
  assert.equal(U.geminiError(null, 'bad', WIN), '读不懂 agy usage 的输出，可能要升级 Antigravity 命令行');
  assert.equal(U.geminiError(null, 'bad', MAC), '读不懂 agy usage 的输出，可能要升级命令行（agy update）');

  // Codex 额度与会话记录路径：支持 CODEX_HOME 与默认 .codex/sessions
  assert.equal(U.codexSessionsDir({ env: { CODEX_HOME: 'D:\\custom-codex' }, home: 'C:\\Users\\a' }), path.join('D:\\custom-codex', 'sessions'));
  assert.equal(U.codexSessionsDir({ env: {}, home: 'C:\\Users\\a' }), path.join('C:\\Users\\a', '.codex', 'sessions'));

  const f = await fixture(t);
  const customCodex = path.join(f.root, 'my-codex-home');
  const sessDir = path.join(customCodex, 'sessions', '2026', '12', '21');
  fs.mkdirSync(sessDir, { recursive: true });
  const rollout = path.join(sessDir, 'rollout-2026-12-21-11111111-2222-3333-4444-555555555555.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), payload: { rate_limits: { primary: { used_percent: 33, window_minutes: 300 } } } }) + '\n');
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = customCodex;
  t.after(() => {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  });
  assert.equal(H.rolloutPath('11111111-2222-3333-4444-555555555555'), rollout);
});

test('PowerShell 写文件命令识别：包着 powershell.exe -Command 的写命令能认出，只读命令不误判', () => {
  // shellBody 剥壳与双引号转义
  assert.equal(
    H.shellBody('  powershell.exe -NoProfile -Command "Set-Content -Path \\"a.txt\\" -Value \\"hi\\""  '),
    'Set-Content -Path "a.txt" -Value "hi"',
  );
  assert.equal(H.shellBody('cmd.exe /c echo hi > a.txt'), 'echo hi > a.txt');

  // 应认成写文件的命令（含嵌套在管道/链条里的 shell -c / -Command / /c）
  for (const cmd of [
    'powershell.exe -NoProfile -Command "Set-Content -Path a.txt -Value hi"',
    'powershell.exe -Command "Get-Content a.txt | Out-File b.txt"',
    'powershell.exe -Command "echo hi > out.txt"',
    'powershell.exe -Command "echo \\"hi\\" >> out.txt"',
    'powershell.exe -Command "& { Add-Content a.txt hi }"',
    '"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "Get-Date > log.txt"',
    'pwsh.exe -c "Remove-Item old.txt -Force"',
    'cmd.exe /c echo hi > a.txt',
    '[System.IO.File]::WriteAllText("x.txt", "1")',
    'cd x && bash -c "echo hi > y"',
    "cat a | sh -c 'tee b'",
    'cd x && powershell.exe -NoProfile -Command "Set-Content a.txt hi"',
    'cd x && "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "echo hi > y.txt"',
    'cd x && cmd.exe /c "echo hi > y.txt"',
    'bash -c "echo hi > y" && echo done',
  ]) {
    assert.equal(Z.isWriteCommand(cmd), true, `应识别为写文件命令：${cmd}`);
  }

  // 只读命令（含引号里的 > / -> / =>、空设备重定向、嵌套只读 shell 和引号里提到 bash -c 的搜索）不能误判成写文件
  for (const cmd of [
    'powershell.exe -NoProfile -Command "Get-Content a.txt"',
    'powershell.exe -Command "Get-Content a.txt | Select-String \'a -> b\'"',
    'powershell.exe -Command "Get-Content a.txt | Select-String \'a; rm b\'"',
    'powershell.exe -Command "Get-Content a.txt | Select-String \\"a => b\\""',
    'powershell.exe -Command "Get-Content a.txt | Where-Object { $_ -gt 1 }"',
    'powershell.exe -Command "Get-Content a.txt >$null"',
    'powershell.exe -Command "Get-ChildItem *>$null 2>&1"',
    'powershell.exe -Command "dir >NUL 2>&1"',
    'node -e "const fn = x => x + 1; console.log(\'a; Set-Content b\', fn(1))"',
    'cd x && bash -c "git status"',
    'cd x && powershell.exe -NoProfile -Command "Get-Content a.txt >$null"',
    'Select-String \'bash -c "rm -rf /"\' lib/zk.mjs',
    'git status',
    'git diff HEAD~1',
    'powershell.exe -EncodedCommand ZQBjAGgAbwAgAGgAaQA=',
  ]) {
    assert.equal(Z.isWriteCommand(cmd), false, `只读命令不应误判成改动：${cmd}`);
  }

  // geminiWrites 集成检查
  const step = (idx, CommandLine) => JSON.stringify({
    event: 'step_update',
    step_update: { step_index: idx, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine } } },
  });
  const writes = Z.geminiWrites(lines(
    step(1, 'powershell.exe -NoProfile -Command "Set-Content a.txt hi"'),
    step(2, 'powershell.exe -Command "Get-Content a.txt | Out-File b.txt"'),
    step(3, 'powershell.exe -Command "echo hi > c.txt"'),
    step(4, 'powershell.exe -Command "Get-Content a.txt | Select-String \'x => y\'"'),
    step(5, 'powershell.exe -Command "dir *>$null 2>&1"'),
  ));
  assert.equal(writes.done.length, 3, JSON.stringify(writes));
});

test('副本删不掉：Windows 登记被删后改用 fs.rmSync 重试、未退登记或目录越界不擅删，Mac 只试一次且不额外 prune', async (t) => {
  // 1. 纯参数验证：
  //    a) 仍登记在 git worktree list 时绝不调 rm，只重试 git（总等待约 5 秒）
  const delays = [];
  let registeredRmCalls = 0;
  const winStillReg = Z.removeWorktree('/repo', '/repo/.zk-worktrees/cx-1', 'zk/cx-1', {
    platform: WIN,
    force: false,
    exists: () => true,
    sleep: (ms) => delays.push(ms),
    rm: () => { registeredRmCalls++; },
    git: (_cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { ok: true, out: 'worktree /repo\n\nworktree /repo/.zk-worktrees/cx-1\n', err: '' };
      return { ok: false, out: '', err: 'contains modified or untracked files' };
    },
  });
  assert.equal(winStillReg.removed, false);
  assert.equal(registeredRmCalls, 0, '还登记着时绝不能自己调 fs.rmSync');
  assert.ok(winStillReg.attempts >= 10, `Windows 应重试多次，实际 ${winStillReg.attempts}`);
  assert.equal(delays.reduce((a, b) => a + b, 0), 5000);
  assert.match(winStillReg.warning, /副本文件夹还被别的程序占着，没删掉：\/repo\/\.zk-worktrees\/cx-1/);

  //    b) 路径不在 <repo>/.zk-worktrees/ 内时，即使登记没了也绝不调 rm
  let outsideRmCalls = 0;
  const winOutside = Z.removeWorktree('/repo', '/repo/other-dir', 'zk/cx-out', {
    platform: WIN,
    exists: () => true,
    sleep: () => {},
    rm: () => { outsideRmCalls++; },
    git: (_cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'list') return { ok: true, out: 'worktree /repo\n', err: '' };
      return { ok: false, out: '', err: 'Permission denied' };
    },
  });
  assert.equal(winOutside.removed, false);
  assert.equal(outsideRmCalls, 0, '不在 .zk-worktrees 内的路径绝不能自己删');

  //    c) Mac：失败时只试一次 git 不调 rm；成功时 prune: false（adopt）不多跑 prune，prune: true（discard）才跑
  const macDelays = [];
  let macRmCalls = 0;
  const macFail = Z.removeWorktree('/repo', '/repo/.zk-worktrees/cx-1', 'zk/cx-1', {
    platform: MAC,
    exists: () => true,
    sleep: (ms) => macDelays.push(ms),
    rm: () => { macRmCalls++; },
    git: () => ({ ok: false, out: '', err: 'Permission denied' }),
  });
  assert.equal(macFail.removed, false);
  assert.equal(macFail.attempts, 1);
  assert.equal(macRmCalls, 0);
  assert.deepEqual(macDelays, []);

  for (const prune of [false, true]) {
    const calls = [];
    const ok = Z.removeWorktree('/repo', '/repo/.zk-worktrees/cx-1', 'zk/cx-1', {
      platform: MAC,
      prune,
      exists: () => true,
      git: (_cwd, args) => { calls.push(args.join(' ')); return { ok: true, out: '', err: '' }; },
    });
    assert.equal(ok.removed, true);
    assert.equal(calls.includes('worktree prune'), prune, `prune=${prune}`);
  }

  // 2. 用 fakeGit 按真实 git 行为测「第三次才删成」：第 1 次 git 失败且已清登记，第 2 次 rm 报 EBUSY，第 3 次 rm 删成
  const f = await fixture(t);
  const git = gitInit(f.project);
  const wt3 = path.join(f.project, '.zk-worktrees', 'cx-try3');
  git('worktree', 'add', '-q', '-b', 'zk/cx-try3', wt3, 'HEAD');
  const countFile = path.join(f.home, 'remove-count.txt');
  const bin3 = path.join(f.home, 'fake-git-try3');
  fs.mkdirSync(bin3, { recursive: true });
  const env3 = fakeGit(bin3, [
    "if (command[0] === 'worktree' && command[1] === 'remove') {",
    `  const f = ${JSON.stringify(countFile)};`,
    "  const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;",
    "  fs.writeFileSync(f, String(n));",
    "  const p = require('node:path');",
    "  const target = command[command.length - 1];",
    "  fs.rmSync(p.join(process.cwd(), '.git', 'worktrees', p.basename(target)), { recursive: true, force: true });",
    "  console.error('fatal: failed to delete: Permission denied');",
    '  process.exit(1);',
    '}',
  ].join('\n'));
  let rmTries = 0;
  const res3 = Z.removeWorktree(f.project, wt3, 'zk/cx-try3', {
    platform: WIN,
    git: (cwd, args) => f.C.git(cwd, args, { env: { ...process.env, ...env3 } }),
    rm: (target, opts) => {
      rmTries++;
      if (rmTries < 2) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      fs.rmSync(target, opts);
    },
  });
  assert.equal(res3.removed, true);
  assert.equal(res3.attempts, 3);
  assert.equal(res3.warning, null);
  assert.equal(Number(fs.readFileSync(countFile, 'utf8')), 1, '登记已被 git 删掉后不应再空转重跑 git worktree remove');
  assert.equal(rmTries, 2);
  assert.equal(fs.existsSync(wt3), false);
  assert.equal(git('branch', '--list', 'zk/cx-try3').trim(), '');

  // 3. 用 fakeGit 按真实 git 行为测「一直删不掉」（Windows 策略）：第 1 次 git 失败且清登记，后续 rm 全报 EBUSY，不报错退出且分支能删掉
  const wtStuck = path.join(f.project, '.zk-worktrees', 'cx-stuck');
  git('worktree', 'add', '-q', '-b', 'zk/cx-stuck', wtStuck, 'HEAD');
  const stuckCountFile = path.join(f.home, 'stuck-count.txt');
  const binStuckUnit = path.join(f.home, 'fake-git-stuck-unit');
  fs.mkdirSync(binStuckUnit, { recursive: true });
  const envStuckUnit = fakeGit(binStuckUnit, [
    "if (command[0] === 'worktree' && command[1] === 'remove') {",
    `  const f = ${JSON.stringify(stuckCountFile)};`,
    "  const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;",
    "  fs.writeFileSync(f, String(n));",
    "  const p = require('node:path');",
    "  const target = command[command.length - 1];",
    "  fs.rmSync(p.join(process.cwd(), '.git', 'worktrees', p.basename(target)), { recursive: true, force: true });",
    "  console.error('fatal: failed to delete: Permission denied');",
    '  process.exit(1);',
    '}',
  ].join('\n'));
  let stuckRmTries = 0;
  const stuckDelays = [];
  const resStuck = Z.removeWorktree(f.project, wtStuck, 'zk/cx-stuck', {
    platform: WIN,
    git: (cwd, args) => f.C.git(cwd, args, { env: { ...process.env, ...envStuckUnit } }),
    sleep: (ms) => stuckDelays.push(ms),
    rm: () => { stuckRmTries++; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
  });
  assert.equal(resStuck.removed, false);
  assert.equal(Number(fs.readFileSync(stuckCountFile, 'utf8')), 1);
  assert.ok(stuckRmTries >= 9, `应重试 fs.rmSync 多次，实际 ${stuckRmTries}`);
  assert.equal(stuckDelays.reduce((a, b) => a + b, 0), 5000);
  assert.match(resStuck.warning, /副本文件夹还被别的程序占着，没删掉：/);
  assert.equal(fs.existsSync(wtStuck), true);
  assert.equal(git('branch', '--list', 'zk/cx-stuck').trim(), '');
  fs.rmSync(wtStuck, { recursive: true, force: true });

  // 4. 端到端 adopt / discard 在副本一直删不掉时：都不报错退出、说实话不写「工作树已清理」、残留目录不影响后续派活和列工单
  const fakeCodex = writeCommand(path.join(f.home, 'wt-codex.mjs'), [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "const prompt = args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : args.at(-1);",
    "const m = prompt.match(/【写 ([^：】]+)：([^】]*)】/);",
    "if (m) fs.writeFileSync(m[1], m[2] + '\\n');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'wt-sess' }));",
  ].join('\n'));
  f.config({ codex: { command: fakeCodex } });

  const idAdopt = f.zk(['codex', 'write', f.project, '【写 a.txt：已合并版】']).match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => f.C.getJob(idAdopt)?.status === 'done', 8000), true);
  const adoptJob = f.C.getJob(idAdopt);

  const idDiscard = f.zk(['codex', 'write', f.project, '【写 b.txt：将放弃版】']).match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => f.C.getJob(idDiscard)?.status === 'done', 8000), true);
  const discardJob = f.C.getJob(idDiscard);

  const gitLogFile = path.join(f.home, 'stuck-git.log');
  const binStuck = path.join(f.home, 'fake-git-stuck');
  fs.mkdirSync(binStuck, { recursive: true });
  const envStuck = fakeGit(binStuck, [
    `fs.appendFileSync(${JSON.stringify(gitLogFile)}, command.join(' ') + '\\n');`,
    "if (command[0] === 'worktree' && command[1] === 'remove') {",
    "  const p = require('node:path');",
    "  const target = command[command.length - 1];",
    "  fs.rmSync(p.join(process.cwd(), '.git', 'worktrees', p.basename(target)), { recursive: true, force: true });",
    "  console.error('fatal: Permission denied');",
    '  process.exit(1);',
    '}',
  ].join('\n'));

  // 在 Windows 上真的起子进程占住这两个目录，避免 removeWorktree 切到 fs.rmSync 后把目录删掉
  const holders = [];
  const releaseHolders = async () => {
    for (const child of holders.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch {}
        await Promise.race([once(child, 'close'), new Promise((r) => setTimeout(r, 3000))]);
      }
    }
  };
  t.after(releaseHolders);
  if (process.platform === 'win32') {
    for (const dir of [adoptJob.worktree, discardJob.worktree]) {
      const h = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 10000);"], {
        cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
      });
      holders.push(h);
      await new Promise((resolve) => h.stdout.once('data', resolve));
    }
  }

  const cli = path.join(f.home, 'lib/zk.mjs');
  const runStuck = (args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: f.project,
    env: { ...f.env, ...envStuck },
    encoding: 'utf8',
  });

  try {
    // adopt：改动合进 main，不报错退出，说实话不写「工作树已清理」
    const adopted = runStuck(['adopt', idAdopt, '合进主分支']);
    assert.equal(adopted.status, 0, adopted.stderr);
    assert.match(adopted.stdout, /已采纳：/);
    assert.match(adopted.stdout, /副本文件夹还被别的程序占着，没删掉：/);
    assert.ok(adopted.stdout.includes(adoptJob.worktree), adopted.stdout);
    assert.doesNotMatch(adopted.stdout, /工作树已清理/);
    assert.equal(fs.readFileSync(path.join(f.project, 'a.txt'), 'utf8'), '已合并版\n');
    assert.equal(f.C.getJob(idAdopt).outcome, 'adopted');
    assert.equal(fs.existsSync(adoptJob.worktree), true, '模拟残留目录仍在磁盘上');

    // discard：不报错退出，说实话不写「工作树已清理」
    const discarded = runStuck(['discard', idDiscard]);
    assert.equal(discarded.status, 0, discarded.stderr);
    assert.match(discarded.stdout, /已放弃工单/);
    assert.match(discarded.stdout, /副本文件夹还被别的程序占着，没删掉：/);
    assert.ok(discarded.stdout.includes(discardJob.worktree), discarded.stdout);
    assert.doesNotMatch(discarded.stdout, /工作树已清理/);
    assert.equal(f.C.getJob(idDiscard).outcome, 'discarded');
    assert.equal(fs.existsSync(discardJob.worktree), true);

    // 确认至少尝试过 worktree prune 和 branch -D
    const gitOps = fs.readFileSync(gitLogFile, 'utf8');
    assert.match(gitOps, /worktree prune/);
    assert.match(gitOps, new RegExp(`branch -D ${adoptJob.branch}`));
    assert.match(gitOps, new RegExp(`branch -D ${discardJob.branch}`));

    // 残留目录存在时：再次 adopt / discard / resume 旧单被拦，列工单、自检和派新活一切正常
    assert.equal(runStuck(['adopt', idAdopt, '重复采纳']).status, 1);
    assert.equal(runStuck(['discard', idDiscard]).status, 1);
    const badResume = spawnSync(process.execPath, [cli, 'codex', 'resume', idAdopt, '继续'], {
      cwd: f.project, env: f.env, encoding: 'utf8',
    });
    assert.equal(badResume.status, 1);
    assert.match(badResume.stderr, /已经采纳或放弃/);

    assert.match(f.zk(['status']), new RegExp(idAdopt));
    assert.equal(f.H.healthChecks({}).checks.find((c) => c.key === 'worktrees').ok, true, '已采纳/放弃的残留目录不算待处理副本');

    const idNext = f.zk(['codex', 'write', f.project, '【写 c.txt：新单】']).match(/工单号：(\S+)/)[1];
    assert.equal(await until(() => f.C.getJob(idNext)?.status === 'done', 8000), true);
    assert.equal(f.C.getJob(idNext).status, 'done');
  } finally {
    await releaseHolders();
  }
});

test('Windows 实测：被子进程占用的真实副本在释放后重试删掉，一直占着时如实提示且不抛错', {
  skip: process.platform !== 'win32' ? '仅 Windows 会锁住被子进程作为当前目录的工作树，Mac/Linux 不锁目录' : false,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-win-wt-'));
  const holders = [];
  const killHolders = async () => {
    for (const child of holders.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch {}
        await Promise.race([once(child, 'close'), new Promise((r) => setTimeout(r, 3000))]);
      }
    }
  };
  t.after(async () => {
    await killHolders();
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = gitInit(repo);

  // 1. 当前目录在副本里的子进程约 1.5 秒后退出：removeWorktree 重试后真的把文件夹删掉
  const wt1 = path.join(repo, C.WORKTREE_DIR, 'cx-hold-1');
  git('worktree', 'add', '-q', '-b', 'zk/cx-hold-1', wt1, 'HEAD');
  const h1 = spawn(process.execPath, ['-e', "console.log('ready'); setTimeout(() => process.exit(0), 1500);"], {
    cwd: wt1, stdio: ['ignore', 'pipe', 'ignore'],
  });
  holders.push(h1);
  await new Promise((resolve) => h1.stdout.once('data', resolve));
  const res1 = Z.removeWorktree(repo, wt1, 'zk/cx-hold-1', { force: true, maxWaitMs: 5000 });
  assert.equal(res1.removed, true, res1.error);
  assert.ok(res1.attempts >= 2, `占用期间应至少重试一次，实际 ${res1.attempts}`);
  assert.equal(res1.warning, null);
  assert.equal(fs.existsSync(wt1), false);
  assert.equal(git('branch', '--list', 'zk/cx-hold-1').trim(), '');

  // 2. 一直不退：超过 maxWaitMs 后返回 warning、不抛错，随后杀掉子进程释放
  const wt2 = path.join(repo, C.WORKTREE_DIR, 'cx-hold-2');
  git('worktree', 'add', '-q', '-b', 'zk/cx-hold-2', wt2, 'HEAD');
  const h2 = spawn(process.execPath, ['-e', "console.log('ready'); setInterval(() => {}, 10000);"], {
    cwd: wt2, stdio: ['ignore', 'pipe', 'ignore'],
  });
  holders.push(h2);
  await new Promise((resolve) => h2.stdout.once('data', resolve));
  const res2 = Z.removeWorktree(repo, wt2, 'zk/cx-hold-2', { force: true, maxWaitMs: 800 });
  assert.equal(res2.removed, false);
  assert.ok(res2.attempts >= 2);
  assert.match(res2.warning, /副本文件夹还被别的程序占着，没删掉：/);
  assert.ok(res2.warning.includes(wt2));
  assert.equal(fs.existsSync(wt2), true);
  assert.equal(git('branch', '--list', 'zk/cx-hold-2').trim(), '');

  await killHolders();
});
