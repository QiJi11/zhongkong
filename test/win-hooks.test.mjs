// Windows 钩子、放行规则、PowerShell 工具识别、对话号、开场说明与 bin 命令入口测试（Mac 和 Windows 都能跑）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as P from '../lib/platform.mjs';
import * as C from '../lib/core.mjs';
import * as G from '../lib/global-hooks.mjs';
import * as Z from '../lib/zk.mjs';
import * as H from '../lib/history.mjs';
import { describeToolUse } from '../lib/feed.mjs';
import { commandFor } from '../lib/meeting.mjs';
import { fixture, lines, until, writeCommand } from './fixture.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const WIN = 'win32';
const MAC = 'darwin';

test('Mac 逐字对照：项目设置、全局钩子、writeSessionEnv、missedStartNote 与改之前逐字一致', (t) => {
  const zkHome = '/Users/alice/General/_zhongkong';
  const zkBin = '/Users/alice/General/_zhongkong/bin/zk';
  const expectedProject = {
    language: 'chinese',
    statusLine: { type: 'command', command: `'${zkBin}' statusline` },
    permissions: {
      allow: ['Bash(codex-worker:*)', 'Bash(agy-ask:*)', 'Bash(zk:*)'],
      additionalDirectories: [zkHome],
    },
    hooks: {
      Notification: [
        { hooks: [{ type: 'command', command: `'${zkBin}' hook permission`, timeout: 10 }], matcher: 'permission_prompt' },
        { hooks: [{ type: 'command', command: `'${zkBin}' hook idle`, timeout: 10 }], matcher: 'idle_prompt' },
      ],
      Stop: [{ hooks: [{ type: 'command', command: `'${zkBin}' hook stop`, timeout: 10 }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: `'${zkBin}' hook prompt`, timeout: 10 }] }],
      SessionStart: [{ hooks: [{ type: 'command', command: `'${zkBin}' hook start`, timeout: 10 }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: `'${zkBin}' hook end`, timeout: 10 }] }],
      PreCompact: [{ hooks: [{ type: 'command', command: `'${zkBin}' hook compact`, timeout: 10 }] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: `'${zkBin}' hook tool`, timeout: 5 }] }],
    },
  };
  const actualProject = C.buildProjectSettings({}, { platform: MAC, zkHome });
  assert.equal(JSON.stringify(actualProject, null, 2), JSON.stringify(expectedProject, null, 2));
  // Mac 上已有相同 additionalDirectories 时保持原位置不动
  assert.deepEqual(
    C.buildProjectSettings({ permissions: { additionalDirectories: [zkHome, '/other'] } }, { platform: MAC, zkHome }).permissions.additionalDirectories,
    [zkHome, '/other'],
  );

  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-mac-exact-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projDir = path.join(dir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  C.writeProjectSettings(projDir, { platform: MAC, zkHome });
  assert.equal(fs.readFileSync(path.join(projDir, C.PROJECT_SETTINGS), 'utf8'), JSON.stringify(expectedProject, null, 2));
  const settingsFile = path.join(dir, 'settings.json');
  G.installGlobalHooks({ settingsFile, zkHome, platform: MAC });
  const entry = '/Users/alice/General/_zhongkong/lib/global-hook.mjs';
  const cmd = (arg) => `ZK_GLOBAL_HOOK=1 PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" node '${entry}' ${arg} 2>/dev/null || true`;
  const expectedGlobal = {
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: cmd('start'), timeout: 10 }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: cmd('prompt'), timeout: 10 }] }],
      Stop: [{ hooks: [{ type: 'command', command: cmd('stop'), timeout: 10 }] }],
      SessionEnd: [{ hooks: [{ type: 'command', command: cmd('end'), timeout: 10 }] }],
      Notification: [
        { hooks: [{ type: 'command', command: cmd('permission'), timeout: 10 }], matcher: 'permission_prompt' },
        { hooks: [{ type: 'command', command: cmd('idle'), timeout: 10 }], matcher: 'idle_prompt' },
      ],
      PreCompact: [{ hooks: [{ type: 'command', command: cmd('compact'), timeout: 10 }] }],
    },
  };
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), JSON.stringify(expectedGlobal, null, 2) + '\n');

  const envFile = path.join(dir, 'claude.env');
  Z.writeSessionEnv('sess-mac', { file: envFile, bin: '/Users/alice/General/_zhongkong/bin', platform: MAC });
  assert.equal(
    fs.readFileSync(envFile, 'utf8'),
    `case ":$PATH:" in *:'/Users/alice/General/_zhongkong/bin':*) ;; *) export PATH='/Users/alice/General/_zhongkong/bin':"$PATH" ;; esac\nexport ZK_SESSION=sess-mac\n`,
  );

  const note = Z.missedStartNote('sess-mac', { bin: '/Users/alice/General/_zhongkong/bin', platform: MAC });
  assert.equal(note, [
    '（中控的开场说明这个对话没收到或可能没收到，现在补上，照它做）',
    `中控的命令：zk 是 /Users/alice/General/_zhongkong/bin/zk，codex-worker 是 /Users/alice/General/_zhongkong/bin/codex-worker，agy-ask 是 /Users/alice/General/_zhongkong/bin/agy-ask。这个对话的对话号是 sess-mac。`,
    `在这个对话里跑 zk、codex-worker、agy-ask，一律用完整路径，并在前面加 ZK_SESSION=sess-mac，比如：ZK_SESSION=sess-mac '/Users/alice/General/_zhongkong/bin/zk' task list`,
  ].join('\n'));
});

test('Windows 项目钩子、状态栏、放行规则：args 写法、fnm_multishells 改写 node、新旧换位去重、移出中控清干净', () => {
  assert.equal(P.hookNodeCommand('C:\\Program Files\\nodejs\\node.exe'), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(P.hookNodeCommand('C:\\Users\\alice\\AppData\\Local\\fnm_multishells\\1234_5678\\node.exe'), 'node');
  assert.equal(P.hookNodeCommand('/tmp/fnm_multishells/999_111/bin/node'), 'node');
  assert.equal(P.hookNodeCommand(''), 'node');

  const zkHome = 'C:\\Users\\我的 目录\\_zhongkong';
  const zkMjs = 'C:\\Users\\我的 目录\\_zhongkong\\lib\\zk.mjs';
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe';

  // 先塞进旧字符串写法 + 旧位置 args 写法 + 用户自己的钩子和权限
  const existing = {
    statusLine: { type: 'command', command: 'node "D:/旧位置/_zhongkong/lib/zk.mjs" statusline' },
    permissions: { allow: ['Bash(ls:*)', 'Bash(zk:*)'], additionalDirectories: ['C:\\other', 'c:/users/我的 目录/_zhongkong'] },
    hooks: {
      Stop: [
        { hooks: [{ type: 'command', command: 'echo 用户的' }] },
        { hooks: [{ type: 'command', command: "'/旧位置/_zhongkong/bin/zk' hook stop", timeout: 10 }] },
        { hooks: [{ type: 'command', command: 'node', args: ['D:\\旧位置\\_zhongkong\\lib\\zk.mjs', 'hook', 'stop'], timeout: 10, onFailure: 'continue' }] },
      ],
      SessionStart: [
        { hooks: [{ type: 'command', command: 'C:\\旧\\node.exe', args: ['D:\\旧\\_zk\\lib\\zk.mjs', 'hook', 'start'], timeout: 10, onFailure: 'continue' }] },
      ],
    },
  };

  const built = C.buildProjectSettings(existing, { platform: WIN, nodePath, zkHome });
  assert.equal(built.statusLine.command, 'node "C:/Users/我的 目录/_zhongkong/lib/zk.mjs" statusline');
  assert.deepEqual(built.permissions.allow, [
    'Bash(ls:*)', 'Bash(zk:*)', 'Bash(codex-worker:*)', 'Bash(agy-ask:*)',
    'PowerShell(codex-worker *)', 'PowerShell(agy-ask *)', 'PowerShell(zk *)',
  ]);
  assert.deepEqual(built.permissions.additionalDirectories, ['C:\\other', zkHome], 'Windows 等价路径应去重');
  // 用户钩子保留，中控旧写法和旧位置都被替换，只剩 1 份最新
  assert.equal(built.hooks.Stop.length, 2);
  assert.deepEqual(built.hooks.Stop[0], { hooks: [{ type: 'command', command: 'echo 用户的' }] });
  assert.deepEqual(built.hooks.Stop[1], {
    hooks: [{ type: 'command', command: nodePath, args: [zkMjs, 'hook', 'stop'], timeout: 10, onFailure: 'continue' }],
  });
  assert.equal(built.hooks.SessionStart.length, 1);
  assert.deepEqual(built.hooks.SessionStart[0], {
    hooks: [{ type: 'command', command: nodePath, args: [zkMjs, 'hook', 'start'], timeout: 10, onFailure: 'continue' }],
  });
  assert.deepEqual(built.hooks.PostToolUse[0], {
    hooks: [{ type: 'command', command: nodePath, args: [zkMjs, 'hook', 'tool'], timeout: 5, onFailure: 'continue' }],
  });

  // fnm_multishells 路径改写 node
  const fnmBuilt = C.buildProjectSettings(built, {
    platform: WIN,
    nodePath: 'C:\\Users\\alice\\AppData\\Local\\Temp\\fnm_multishells\\42_99\\node.exe',
    zkHome,
  });
  assert.equal(fnmBuilt.hooks.SessionStart.length, 1);
  assert.equal(fnmBuilt.hooks.SessionStart[0].hooks[0].command, 'node');

  // 移出中控：中控的钩子、状态栏、6 条放行规则和目录一起去掉，用户的全留着
  const stripped = C.stripProjectSettings(built, { platform: WIN, zkHome });
  assert.equal(stripped.statusLine, undefined);
  assert.deepEqual(stripped.permissions, { allow: ['Bash(ls:*)'], additionalDirectories: ['C:\\other'] });
  assert.deepEqual(stripped.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'echo 用户的' }] }] });

  // 从 Windows 换回 Mac 写法也不会留两份
  const backMac = C.buildProjectSettings(built, { platform: MAC, zkHome: '/Users/alice/_zk' });
  assert.equal(backMac.hooks.Stop.length, 2);
  assert.equal(backMac.hooks.SessionStart.length, 1);
  assert.equal(backMac.hooks.SessionStart[0].hooks[0].args, undefined);
});

test('Windows 全局钩子：args 写法带 onFailure: continue，新旧写法和换位置都不留两份，remove 全清', (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-win-global-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'settings.json');
  const userStop = { hooks: [{ type: 'command', command: 'echo user' }] };
  // 先写 Mac 旧写法 + 用户钩子
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', hooks: { Stop: [userStop] } }));
  G.installGlobalHooks({ settingsFile: file, zkHome: '/old/_zk', platform: MAC });
  assert.equal(Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).hooks).flat().flatMap((m) => m.hooks).filter(G.isGlobalHook).length, 7);

  // 换成 Windows args 写法 + 换位置
  const zkHome = 'C:\\我的 目录\\_zhongkong';
  const nodePath = 'C:\\Program Files\\nodejs\\node.exe';
  assert.equal(G.installGlobalHooks({ settingsFile: file, zkHome, platform: WIN, nodePath }).changed, true);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const mine = Object.values(data.hooks).flat().flatMap((m) => m.hooks).filter(G.isGlobalHook);
  assert.equal(mine.length, 7, '新旧切换后不能留两份');
  assert.deepEqual(data.hooks.Stop[0], userStop);
  assert.deepEqual(data.hooks.SessionStart[0].hooks[0], {
    type: 'command',
    command: nodePath,
    args: ['C:\\我的 目录\\_zhongkong\\lib\\global-hook.mjs', 'start'],
    timeout: 10,
    onFailure: 'continue',
  });
  // 幂等：重复装不改文件
  assert.equal(G.installGlobalHooks({ settingsFile: file, zkHome, platform: WIN, nodePath }).changed, false);

  // fnm_multishells 改写 node 且搬目录不留两份
  G.installGlobalHooks({
    settingsFile: file,
    zkHome: 'D:\\新 目录\\_zhongkong',
    platform: WIN,
    nodePath: 'C:\\Users\\a\\AppData\\Local\\fnm_multishells\\123\\node.exe',
  });
  const moved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.values(moved.hooks).flat().flatMap((m) => m.hooks).filter(G.isGlobalHook).length, 7);
  assert.equal(moved.hooks.SessionStart[0].hooks[0].command, 'node');
  assert.deepEqual(moved.hooks.SessionStart[0].hooks[0].args, ['D:\\新 目录\\_zhongkong\\lib\\global-hook.mjs', 'start']);

  // removeGlobalHooks 去掉全部中控全局钩子，保留用户设置和别人钩子
  assert.equal(G.removeGlobalHooks({ settingsFile: file }).changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { theme: 'dark', hooks: { Stop: [userStop] } });
});

test('global-hook.mjs 顶部不静态导入中控模块，且 global-hook 与 core 都认 Windows args 项目钩子', async (t) => {
  const src = fs.readFileSync(path.join(REPO, 'lib', 'global-hook.mjs'), 'utf8');
  const staticImports = [...src.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(staticImports.every((spec) => spec.startsWith('node:')), 'global-hook.mjs 顶部只能静态导入 node: 内置模块：' + staticImports.join(', '));

  const { C: fC, root, home, env } = await fixture(t);
  const proj = path.join(root, '有Windows钩子');
  fs.mkdirSync(path.join(proj, '.claude'), { recursive: true });
  // 写入 Windows args 写法的项目设置
  fC.writeJSON(path.join(proj, fC.PROJECT_SETTINGS), fC.buildProjectSettings({}, {
    platform: WIN,
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    zkHome: 'C:\\我的 目录\\_zhongkong',
  }));
  // 全局钩子见到已装 Windows 项目钩子的目录：不重复注册
  const r = spawnSync(process.execPath, [path.join(home, 'lib/global-hook.mjs'), 'start'], {
    cwd: proj,
    env: { ...env, CLAUDE_PROJECT_DIR: proj },
    input: JSON.stringify({ session_id: 'win-linked-1', cwd: proj }),
    encoding: 'utf8',
  });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
  assert.equal(fC.recentEvents().filter((e) => e.event === 'project' && e.action === 'register').length, 0);
  // core.autoRegisterProject 同样认得（projectInUse 返回 true）
  assert.equal(fC.autoRegisterProject(proj).registered, false);
});

test('只读单和禁命令写代码单全部禁用 Bash 和 PowerShell（zk.mjs + meeting.mjs）', async (t) => {
  const deniedOf = (args) => {
    const idx = args.indexOf('--disallowedTools');
    assert.ok(idx >= 0, '缺少 --disallowedTools');
    const rest = args.slice(idx + 1);
    const end = rest.findIndex((a) => a.startsWith('--'));
    return end < 0 ? rest : rest.slice(0, end);
  };
  const READ_DENY = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell'];

  // 1. 会议室 Claude 席位
  const cfg = C.loadConfig();
  const meet = commandFor({ engine: 'claude', model: 'claude-sonnet-5-5' }, { text: '讨论', images: [] }, cfg);
  assert.deepEqual(deniedOf(meet.args), READ_DENY);

  // 2. 外派 Claude 单：只读顾问（buildCommand）、只读调研（seatCommand）、写代码（seatCommand）
  const f = await fixture(t);
  const callsFile = path.join(f.home, 'claude-calls.jsonl');
  const fakeClaude = path.join(f.home, 'fake-claude.mjs');
  writeCommand(fakeClaude, [
    "const fs = require('node:fs');",
    `fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ job: process.env.ZK_JOB, args: process.argv.slice(2) }) + '\\n');`,
    "console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }));",
    "console.log(JSON.stringify({ type: 'result', result: '好了', is_error: false }));",
  ].join('\n'));
  f.config({ claude: { command: fakeClaude, model: 'claude-test' } });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: f.project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(f.project, 'a.txt'), 'init');
  git('add', '-A');
  git('commit', '-qm', 'init');

  const dispatch = (args) => {
    const out = f.zk(args);
    return out.match(/工单号：(\S+)/)[1];
  };
  const sageId = dispatch(['role', '大贤者', f.project, '给建议']);
  const researchId = dispatch(['role', '调研员', f.project, '查资料', '--engine', 'claude']);
  const writeId = dispatch(['role', '后端大师', f.project, '改代码', '--engine', 'claude']);
  for (const id of [sageId, researchId, writeId]) {
    assert.ok(await until(() => f.C.getJob(id)?.status === 'done', 8000), id);
  }
  const byJob = new Map(f.C.readText(callsFile).trim().split('\n').map((l) => JSON.parse(l)).map((c) => [c.job, c.args]));
  assert.equal(byJob.size, 3);
  assert.deepEqual(deniedOf(byJob.get(sageId)), READ_DENY, '大贤者只读顾问');
  assert.deepEqual(deniedOf(byJob.get(researchId)), READ_DENY, '调研员只读调研');
  assert.deepEqual(deniedOf(byJob.get(writeId)), ['Bash', 'PowerShell', 'NotebookEdit'], '后端大师写代码');
});

test('PowerShell 写文件命令、历史派活、技能读取和活动描述全部识别', () => {
  const step = (idx, tool_name, parameters) => JSON.stringify({
    event: 'step_update',
    step_update: { step_index: idx, state: 'DONE', step_type: 'tool', tool_name, tool_info: { parameters } },
  });
  const writeLog = lines(
    step(1, 'run_command', { CommandLine: 'Set-Content -Path a.txt -Value hi' }),
    step(2, 'PowerShell', { command: 'Remove-Item old.txt -Force' }),
    step(3, 'run_command', { CommandLine: '[System.IO.File]::WriteAllText("x.txt", "1")' }),
    step(4, 'run_command', { CommandLine: 'Get-Content a.txt >$null' }),
    step(5, 'run_command', { CommandLine: 'dir >NUL 2>&1' }),
    step(6, 'run_command', { CommandLine: 'Get-Content C:\\proj\\README.md' }),
  );
  const writes = Z.geminiWrites(writeLog);
  assert.equal(writes.done.length, 3, JSON.stringify(writes));

  // history.mjs：PowerShell 工具派活和读 SKILL.md
  const skillsRoot = path.resolve('/team/skills');
  const skillFile = path.join(skillsRoot, 'a', 'SKILL.md');
  const transcript = lines(
    { type: 'user', timestamp: 100, message: { content: '在 Windows 上派活' } },
    {
      type: 'assistant',
      timestamp: 200,
      message: {
        id: 'm1',
        model: 'claude-opus',
        content: [
          { type: 'tool_use', id: 'p1', name: 'PowerShell', input: { command: `Get-Content ${skillFile}` } },
          { type: 'tool_use', id: 'p2', name: 'PowerShell', input: { command: 'zk role 后端大师 . -' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: 250,
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'p1', content: '技能内容' },
          { type: 'tool_result', tool_use_id: 'p2', content: '已派出：后端大师\r\n工单号：cx-1220-111111-abcd\r\n' },
        ],
      },
    },
  );
  const turns = H.parseClaude(transcript);
  assert.deepEqual(turns[0].dispatched, ['cx-1220-111111-abcd']);
  assert.equal(turns[0].steps[0].text, `运行 Get-Content ${skillFile}`);
  const uses = H.skillUses(turns[0].steps, {
    library: [{ id: 'a', name: '技能a', file: skillFile }],
    root: skillsRoot,
    assigned: ['a'],
    asked: [],
    t: 100,
  });
  assert.equal(uses[0]?.status, 'used-assigned');

  // shellBody：带空格加引号的 PowerShell 路径、带值选项（如 -ExecutionPolicy Bypass）都能剥壳
  assert.equal(
    H.shellBody(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'Get-Content ${skillFile}'`),
    `Get-Content ${skillFile}`,
  );
  assert.equal(
    H.shellBody(`"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -Command "Get-Content '${skillFile}'"`),
    `Get-Content '${skillFile}'`,
  );
  assert.equal(
    H.shellBody(`powershell.exe -NoLogo -ExecutionPolicy Bypass -WindowStyle Hidden -c 'zk status'`),
    'zk status',
  );
  const codexLog = lines(
    {
      type: 'item.completed',
      timestamp: 300,
      item: {
        id: 'c1',
        type: 'command_execution',
        command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -Command 'Get-Content ${skillFile}'`,
        exit_code: 0,
      },
    },
  );
  const codexUses = H.skillUses(H.parseCodex(codexLog).steps, {
    library: [{ id: 'a', name: '技能a', file: skillFile }],
    root: skillsRoot,
    assigned: ['a'],
    asked: [],
    t: 300,
  });
  assert.equal(codexUses[0]?.status, 'used-assigned');

  // feed.mjs：describeToolUse 识别 PowerShell
  assert.equal(describeToolUse({ name: 'PowerShell', input: { description: '运行测试', command: 'node --test' } }), '运行测试');
  assert.equal(describeToolUse({ name: 'PowerShell', input: { description: 'Run tests', command: 'node --test' } }), '运行命令');
  assert.equal(describeToolUse({ name: 'PowerShell', input: { command: 'zk status' } }), 'zk status');
});

test('对话号与环境清理：Windows 无 ZK_SESSION 时用 CLAUDE_CODE_SESSION_ID，外派与后台都清掉它', () => {
  assert.equal(C.currentSession({ CLAUDE_CODE_SESSION_ID: 'cc-win-123' }, WIN), 'cc-win-123');
  assert.equal(C.currentSession({ ZK_SESSION: 'zk-1', CLAUDE_CODE_SESSION_ID: 'cc-win-123' }, WIN), 'zk-1');
  assert.equal(C.currentSession({ CLAUDE_CODE_SESSION_ID: 'cc-mac-123' }, MAC), null);
  assert.equal(C.currentSession({ ZK_SESSION: 'zk-mac' }, MAC), 'zk-mac');

  const prevZk = process.env.ZK_SESSION;
  const prevCc = process.env.CLAUDE_CODE_SESSION_ID;
  try {
    process.env.ZK_SESSION = 's1';
    process.env.CLAUDE_CODE_SESSION_ID = 's2';
    const env = C.workerEnv({ EXTRA: '1' });
    assert.equal(env.ZK_SESSION, undefined);
    assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined);
    assert.equal(env.EXTRA, '1');
  } finally {
    if (prevZk === undefined) delete process.env.ZK_SESSION; else process.env.ZK_SESSION = prevZk;
    if (prevCc === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = prevCc;
  }

  const serverSrc = fs.readFileSync(path.join(REPO, 'app', 'server.mjs'), 'utf8');
  assert.match(serverSrc, /delete process\.env\.CLAUDE_CODE_SESSION_ID;/);
});

test('Windows writeSessionEnv 写 Git Bash 路径不重复；missedStartNote 与 startBrief 给完整路径、双 shell 例子与标准输入说明', (t) => {
  assert.equal(P.gitBashPath('C:\\Users\\我\\_zhongkong\\bin'), '/c/Users/我/_zhongkong/bin');
  assert.equal(P.gitBashPath('D:/work/bin'), '/d/work/bin');
  assert.equal(P.gitBashPath('\\\\server\\share\\bin'), '//server/share/bin');

  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-win-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, 'claude.env');
  const winBin = 'C:\\Users\\我的 目录\\_zhongkong\\bin';
  Z.writeSessionEnv('win-sess-1', { file: envFile, bin: winBin, platform: WIN });
  Z.writeSessionEnv('win-sess-1', { file: envFile, bin: winBin, platform: WIN });
  const text = fs.readFileSync(envFile, 'utf8');
  const linesOut = text.trimEnd().split('\n');
  assert.equal(linesOut.length, 2, '重复调用不重复写');
  assert.ok(linesOut[0].includes("'/c/Users/我的 目录/_zhongkong/bin'"), linesOut[0]);
  assert.equal(linesOut[1], 'export ZK_SESSION=win-sess-1');

  const note = Z.missedStartNote('win-sess-1', { bin: winBin, platform: WIN });
  assert.match(note, /直接用 zk、codex-worker、agy-ask/);
  assert.ok(note.includes('zk task list'), note);
  assert.match(note, /@'[\s\S]*'@ \| zk role 后端大师 \. -/);
  assert.match(note, /zk role 后端大师 \. - <<'EOF'/);
  assert.match(note, /提示找不到命令时，才用完整路径/);
  assert.ok(note.includes("& 'C:\\Users\\我的 目录\\_zhongkong\\bin\\zk.ps1' task list"), note);
  assert.ok(note.includes("'/c/Users/我的 目录/_zhongkong/bin/zk' task list"), note);
  assert.doesNotMatch(note, /ZK_SESSION=win-sess-1/, 'Windows 不再要求在前面加 ZK_SESSION=');
  assert.match(note, /标准输入/);

  // startBrief 在 Windows 正常开场也带上提示，在 Mac 上不带
  const winBrief = Z.startBrief('不存在的项目', null, { platform: WIN, bin: winBin }).join('\n');
  assert.match(winBrief, /直接用 zk[\s\S]*标准输入[\s\S]*提示找不到命令时，才用完整路径/);
  const macBrief = Z.startBrief('不存在的项目', null, { platform: MAC, bin: '/x/bin' }).join('\n');
  assert.doesNotMatch(macBrief, /zk\.ps1|Git Bash/);
});

test('bin/ 下的 .cmd 和 .ps1 入口格式正确：.ps1 单 UTF-8 BOM 且全 CRLF，.cmd 纯 ASCII 且全 CRLF', () => {
  const names = ['zk', 'codex-worker', 'agy-ask'];
  for (const name of names) {
    const cmdFile = path.join(REPO, 'bin', name + '.cmd');
    const ps1File = path.join(REPO, 'bin', name + '.ps1');
    assert.ok(fs.existsSync(cmdFile), '缺少 ' + cmdFile);
    assert.ok(fs.existsSync(ps1File), '缺少 ' + ps1File);

    const cmdBuf = fs.readFileSync(cmdFile);
    assert.ok(cmdBuf.every((b) => b < 0x80), `${name}.cmd 只能写英文（纯 ASCII）`);
    const cmdText = cmdBuf.toString('utf8');
    assert.ok(cmdText.includes('\r\n'), `${name}.cmd 必须是 CRLF`);
    assert.equal(cmdText.replace(/\r\n/g, '').includes('\n'), false, `${name}.cmd 不能混有裸 LF`);
    assert.match(cmdText, /%~dp0\.\.\\lib\\zk\.mjs/);
    assert.match(cmdText, /exit \/b %ERRORLEVEL%/i);

    const psBuf = fs.readFileSync(ps1File);
    assert.deepEqual([...psBuf.subarray(0, 3)], [0xEF, 0xBB, 0xBF], `${name}.ps1 必须以 UTF-8 BOM 开头`);
    assert.notDeepEqual([...psBuf.subarray(3, 6)], [0xEF, 0xBB, 0xBF], `${name}.ps1 不能有两个 BOM`);
    const psText = psBuf.subarray(3).toString('utf8');
    assert.ok(psText.includes('\r\n'), `${name}.ps1 必须是 CRLF`);
    assert.equal(psText.replace(/\r\n/g, '').includes('\n'), false, `${name}.ps1 不能混有裸 LF`);
    assert.match(psText, /\$a -is \[array\][\s\S]*-join ','/);
    assert.match(psText, /\[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
    assert.match(psText, /ExpectingInput/);
    assert.match(psText, /\$LASTEXITCODE/);
    assert.doesNotMatch(psText, /^\s*function\s+/m, '不要把 & node 放进函数返回值里');
  }
});
