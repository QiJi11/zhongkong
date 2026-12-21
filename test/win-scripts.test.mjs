// Windows 安装、启动、自检脚本静态检查（在 Mac 和 Windows 上都能跑）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ZK_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CMD_FILES = [
  ['安装.cmd', 'install.ps1'],
  ['启动中控.cmd', 'start.ps1'],
  ['自检.cmd', 'selfcheck.ps1'],
];

const PS1_FILES = [
  'win/common.ps1',
  'win/install.ps1',
  'win/start.ps1',
  'win/selfcheck.ps1',
];

function assertCrlfOnly(buf, label) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) {
      assert.fail(`${label} 包含单独的 LF 行尾（要求全部存成 CRLF）`);
    }
    if (buf[i] === 0x0d && (i + 1 >= buf.length || buf[i + 1] !== 0x0a)) {
      assert.fail(`${label} 包含单独的 CR 行尾（要求全部存成 CRLF）`);
    }
  }
}

test('.cmd 启动器只含英文 ASCII 字符、无 BOM、CRLF 行尾，且正确调用对应 ps1', () => {
  for (const [cmdName, ps1Name] of CMD_FILES) {
    const file = path.join(ZK_HOME, cmdName);
    assert.ok(fs.existsSync(file), `缺少 ${cmdName}`);
    const buf = fs.readFileSync(file);
    assert.ok(buf.length > 0, `${cmdName} 为空`);
    assert.ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${cmdName} 不能带 UTF-8 BOM`);
    for (let i = 0; i < buf.length; i++) {
      assert.ok(buf[i] <= 0x7f, `${cmdName} 第 ${i} 字节（0x${buf[i].toString(16)}）不是英文 ASCII 字符`);
    }
    assertCrlfOnly(buf, cmdName);
    const text = buf.toString('ascii');
    assert.ok(
      text.includes(`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win\\${ps1Name}" %*`),
      `${cmdName} 必须通过 powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0win\\${ps1Name}" %* 调用`,
    );
  }
});

test('.ps1 脚本全部带单个 UTF-8 BOM、CRLF 行尾，且不含 PowerShell 5.1 禁区写法', () => {
  for (const rel of PS1_FILES) {
    const file = path.join(ZK_HOME, rel);
    assert.ok(fs.existsSync(file), `缺少 ${rel}`);
    const buf = fs.readFileSync(file);
    assert.ok(buf.length >= 3, `${rel} 太短`);
    assert.equal(buf[0], 0xef, `${rel} 缺少 UTF-8 BOM（第 1 字节）`);
    assert.equal(buf[1], 0xbb, `${rel} 缺少 UTF-8 BOM（第 2 字节）`);
    assert.equal(buf[2], 0xbf, `${rel} 缺少 UTF-8 BOM（第 3 字节）`);
    assertCrlfOnly(buf, rel);

    const text = buf.subarray(3).toString('utf8');
    assert.ok(!text.includes('\uFEFF'), `${rel} 不应有重复 BOM`);
    assert.ok(!/[\u2018\u2019\u201C\u201D]/.test(text), `${rel} 不能含中文弯引号（PowerShell 会当成字符串定界符）`);

    const codeLines = text.split('\r\n').filter((line) => !/^\s*#/.test(line));
    const code = codeLines.join('\n');
    assert.ok(!/\?\?/.test(code), `${rel} 不能使用 PowerShell 7 专有的 ?? 运算符`);
    assert.ok(!/(?:^|\s)&&(?:\s|$)/.test(code), `${rel} 不能使用 PowerShell 7 专有的 && 链式运算符`);
    assert.ok(!/(?:^|\s)\|\|(?:\s|$)/.test(code), `${rel} 不能使用 PowerShell 7 专有的 || 链式运算符`);
    assert.ok(!/\bsetx\b/i.test(code), `${rel} 不能使用会截断 PATH 的 setx`);
  }
});

test('install.ps1、start.ps1、selfcheck.ps1 包含派活单要求的参数与关键逻辑', () => {
  const readPs1 = (rel) => fs.readFileSync(path.join(ZK_HOME, rel)).subarray(3).toString('utf8');

  const common = readPs1('win/common.ps1');
  assert.ok(common.includes('[Console]::OutputEncoding'), 'common.ps1 应设置控制台 UTF-8 编码');
  assert.ok(common.includes('Get-NetTCPConnection'), 'common.ps1 应使用 Get-NetTCPConnection 按端口找进程');
  assert.ok(common.includes('taskkill.exe /PID') && common.includes('/T /F'), 'common.ps1 超时应调用 taskkill 杀整棵进程树');
  assert.ok(common.includes('pathToFileURL'), 'common.ps1 加载 core.mjs 时必须用 pathToFileURL');
  assert.ok(common.includes('$global:ZkLastExitCode'), 'common.ps1 的 Invoke-ZkPassthrough 应通过 $global:ZkLastExitCode 传递退出码');

  const install = readPs1('win/install.ps1');
  for (const [folder, filter] of [['win', '*.ps1'], ['bin', '*.ps1'], ['bin', '*.cmd'], ['lib\\win', '*.ps1']]) {
    assert.ok(install.includes("Dir = (Join-Path $zkHome '" + folder + "'); Filter = '" + filter + "'"), folder + '\\' + filter);
  }
  for (const token of [
    '[switch]$Yes',
    '[switch]$NoPause',
    '[switch]$SkipTools',
    '17763',
    'OneDrive',
    '-gt 80',
    'Unblock-File',
    'OpenJS.NodeJS.LTS',
    'Git.Git',
    'core.longpaths',
    'https://claude.ai/install.ps1',
    '@openai/codex',
    'https://antigravity.google/cli/install.ps1',
    'DoNotExpandEnvironmentNames',
    'ExpandString',
    '7. 在终端里直接用 zk',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_API_KEY',
    'model_provider',
    'danger-full-access',
    'detected.json',
    'setup-report.txt',
  ]) {
    assert.ok(install.includes(token), `win/install.ps1 缺少关键逻辑：${token}`);
  }
  assert.ok(!install.includes('agy login'), 'win/install.ps1 登录提示不应写未核实的 agy login');
  const optional = install.slice(install.indexOf('# ---------- 4. Codex'), install.indexOf('# ---------- 6. 记下找到'));
  assert.match(optional, /可以以后再装，现在只用 Claude Code 也能开始/);
  assert.doesNotMatch(optional, /Write-Bad|\$missingTools = \$true|Finish-Install 1/);
  const next = install.slice(install.indexOf('# ---------- 下一步'));
  assert.match(next, /if \(\$claudeBin\).*在终端运行 claude/);
  assert.match(next, /if \(\$codexBin\).*在终端运行 codex login/);
  assert.match(next, /if \(\$agyBin\).*在终端运行 agy/);

  const start = readPs1('win/start.ps1');
  for (const token of ['[switch]$NoBrowser', '[switch]$NoPause', '/healthz', 'ZK_VERSION', 'Get-ZkListeningPids', 'server.mjs']) {
    assert.ok(start.includes(token), `win/start.ps1 缺少关键逻辑：${token}`);
  }
  assert.ok(!/taskkill\.exe[^\r\n]*\/T\b/i.test(start), 'win/start.ps1 停旧后台时不能带 /T，避免停掉外派任务子进程');

  const selfcheck = readPs1('win/selfcheck.ps1');
  for (const token of ['[switch]$NoPause', 'selfcheck-report.txt', '只回复两个字：收到', 'exec', 'models', 'Invoke-ZkProcess']) {
    assert.ok(selfcheck.includes(token), `win/selfcheck.ps1 缺少关键逻辑：${token}`);
  }
});

test('.github/workflows/win-scripts.yml 权限、触发条件与矩阵符合要求', () => {
  const wf = fs.readFileSync(path.join(ZK_HOME, '.github/workflows/win-scripts.yml'), 'utf8');
  assert.ok(wf.includes('branches: [win]'), 'workflow 只能触发在 win 分支');
  assert.ok(wf.includes('contents: read'), 'workflow 权限必须为 contents: read');
  assert.ok(!/write\b/.test(wf.match(/permissions:[\s\S]*?(?=\njobs:)/)?.[0] || ''), 'workflow 不能申请写权限');
  assert.ok(!wf.includes('secrets.'), 'workflow 不能使用任何密钥');
  assert.ok(wf.includes('ps: [powershell, pwsh]'), 'workflow 必须覆盖 Windows PowerShell 5.1 和 PowerShell 7');
  assert.ok(wf.includes("'win/**'") && wf.includes("'*.cmd'") && wf.includes("'.github/workflows/win-scripts.yml'"), 'workflow paths 过滤不完整');
});
