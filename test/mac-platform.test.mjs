// 中控桌面软件跨平台层（mac/platform.js）的单元测试：
// 找 _zhongkong 的顺序、netstat 解析 PID（含 IPv6 与中文表头）、合并 PATH 与找 node、
// 窗口边界落回屏幕内、侧边胶囊位置计算、协议链接解析、以及 mac/package.json 与 mac/main.js 契约检查。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const REPO = fileURLToPath(new URL('..', import.meta.url));
const P = require('../mac/platform.js');

function makeMockFs(files = {}) {
  const map = new Map(Object.entries(files));
  const existsSync = (p) => {
    if (map.has(p)) return true;
    const prefix = p.endsWith('\\') || p.endsWith('/') ? p : null;
    for (const k of map.keys()) {
      if (prefix ? k.startsWith(prefix) : k.startsWith(p + '\\') || k.startsWith(p + '/')) return true;
    }
    return false;
  };
  const readFileSync = (p) => {
    if (!map.has(p)) throw new Error('ENOENT: ' + p);
    return map.get(p);
  };
  return { existsSync, readFileSync };
}

test('找中控的顺序（Windows）：ZK_HOME > userData/home.json > %USERPROFILE%\\General\\_zhongkong > Documents\\General\\_zhongkong > zk-home.json', () => {
  const dEnv = 'D:\\custom\\_zhongkong';
  const dUserData = 'E:\\saved\\_zhongkong';
  const dGen = 'C:\\Users\\Alice\\General\\_zhongkong';
  const dDoc = 'C:\\Users\\Alice\\Documents\\General\\_zhongkong';
  const dBundle = 'F:\\bundled\\_zhongkong';
  const appDir = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\ZhongKong\\resources\\app.asar';
  const userDataDir = 'C:\\Users\\Alice\\AppData\\Roaming\\中控';
  const env = { USERPROFILE: 'C:\\Users\\Alice', ZK_HOME: dEnv };

  const allFiles = {
    [`${dEnv}\\app\\server.mjs`]: '// env',
    [`${dUserData}\\app\\server.mjs`]: '// userdata',
    [`${dGen}\\app\\server.mjs`]: '// general',
    [`${dDoc}\\app\\server.mjs`]: '// documents',
    [`${dBundle}\\app\\server.mjs`]: '// bundle',
    [`${userDataDir}\\home.json`]: JSON.stringify({ home: dUserData }),
    [`${appDir}\\zk-home.json`]: JSON.stringify({ home: dBundle }),
  };

  // 1. 全部都有：最先用 ZK_HOME
  {
    const mock = makeMockFs(allFiles);
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir, userDataDir, env, isPackaged: true, ...mock }),
      dEnv,
    );
  }

  // 2. ZK_HOME 指向无效目录：顺延到 userData/home.json
  {
    const files = { ...allFiles };
    delete files[`${dEnv}\\app\\server.mjs`];
    const mock = makeMockFs(files);
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir, userDataDir, env, isPackaged: true, ...mock }),
      dUserData,
    );
  }

  // 3. 无 ZK_HOME 且 home.json 指向已删目录：落到 %USERPROFILE%\General\_zhongkong
  {
    const files = { ...allFiles };
    delete files[`${dEnv}\\app\\server.mjs`];
    delete files[`${dUserData}\\app\\server.mjs`];
    const mock = makeMockFs(files);
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir, userDataDir, env: { USERPROFILE: 'C:\\Users\\Alice' }, isPackaged: true, ...mock }),
      dGen,
    );
  }

  // 4. General 下没有，Documents\General 下有：落到 Documents\General\_zhongkong
  {
    const files = { ...allFiles };
    delete files[`${dEnv}\\app\\server.mjs`];
    delete files[`${dUserData}\\app\\server.mjs`];
    delete files[`${dGen}\\app\\server.mjs`];
    const mock = makeMockFs(files);
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir, userDataDir, env: { USERPROFILE: 'C:\\Users\\Alice' }, isPackaged: true, ...mock }),
      dDoc,
    );
  }

  // 5. 前四项都没有，只有 zk-home.json：落到 zk-home.json
  {
    const files = { ...allFiles };
    delete files[`${dEnv}\\app\\server.mjs`];
    delete files[`${dUserData}\\app\\server.mjs`];
    delete files[`${dGen}\\app\\server.mjs`];
    delete files[`${dDoc}\\app\\server.mjs`];
    const mock = makeMockFs(files);
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir, userDataDir, env: { USERPROFILE: 'C:\\Users\\Alice' }, isPackaged: true, ...mock }),
      dBundle,
    );
  }

  // 6. 打包版全都没有：返回 null（交由界面弹窗让用户选文件夹）
  {
    const mock = makeMockFs({});
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir, userDataDir, env: { USERPROFILE: 'C:\\Users\\Alice' }, isPackaged: true, ...mock }),
      null,
    );
  }

  // 7. 未打包开发态（npx electron .）：前面都没有时兜底上一层目录
  {
    const devAppDir = 'C:\\work\\_zhongkong\\mac';
    const mock = makeMockFs({ 'C:\\work\\_zhongkong\\app\\server.mjs': '// dev' });
    assert.equal(
      P.resolveZkHome({ platform: 'win32', appDir: devAppDir, userDataDir, env: { USERPROFILE: 'C:\\Users\\Alice' }, isPackaged: false, ...mock }),
      'C:\\work\\_zhongkong',
    );
  }
});

test('找中控的顺序（Mac）：保持原逻辑，先看 zk-home.json，找不到退回上一层', () => {
  const appDir = '/Applications/中控.app/Contents/Resources/app.asar';
  const mock1 = makeMockFs({
    [`${appDir}/zk-home.json`]: JSON.stringify({ home: '/Users/me/General/_zhongkong' }),
    '/Users/me/General/_zhongkong/app/server.mjs': '// ok',
    '/tmp/env-zk/app/server.mjs': '// should be ignored on mac',
  });
  assert.equal(
    P.resolveZkHome({ platform: 'darwin', appDir, env: { ZK_HOME: '/tmp/env-zk' }, ...mock1 }),
    '/Users/me/General/_zhongkong',
  );

  // zk-home.json 不存在时直接退回上一层
  const mock2 = makeMockFs({});
  assert.equal(
    P.resolveZkHome({ platform: 'darwin', appDir: '/Users/me/General/_zhongkong/mac', ...mock2 }),
    '/Users/me/General/_zhongkong',
  );
});

test('托盘切换侧边胶囊保留带 BOM 的设置，读取或改名失败时原文件不变', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-tray-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'settings.json');
  assert.equal(P.saveSidebarEnabled(file, false), true);
  assert.deepEqual(P.readJsonFile(file), { sidebar: { enabled: false } });
  fs.writeFileSync(file, '\uFEFF{"port":8888,"sidebar":{"extra":1}}');
  assert.equal(P.saveSidebarEnabled(file, true), true);
  assert.deepEqual(P.readJsonFile(file), { port: 8888, sidebar: { extra: 1, enabled: true } });
  const original = fs.readFileSync(file);
  assert.equal(P.saveSidebarEnabled(file, false, {
    ...fs,
    readFileSync() { throw Object.assign(new Error('拒绝访问'), { code: 'EACCES' }); },
  }), false);
  assert.throws(() => P.saveSidebarEnabled(file, false, {
    ...fs,
    renameSync(from, to) {
      assert.equal(to, file);
      assert.notEqual(from, file);
      assert.equal(P.readJsonFile(from).sidebar.enabled, false);
      assert.deepEqual(fs.readFileSync(file), original);
      throw new Error('改名失败');
    },
  }), /改名失败/);
  assert.deepEqual(fs.readdirSync(tmp), ['settings.json']);
  assert.deepEqual(fs.readFileSync(file), original);
  fs.writeFileSync(file, '');
  assert.equal(P.saveSidebarEnabled(file, false), true);
  assert.deepEqual(P.readJsonFile(file), { sidebar: { enabled: false } });
  for (const text of ['{', '[]', 'null']) {
    fs.writeFileSync(file, text);
    assert.equal(P.saveSidebarEnabled(file, false), false);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('validateZkHome 与 saveHomeConfig/readHomeConfig：校验缺什么并能读写 home.json', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-mac-platform-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const valid = P.validateZkHome('C:\\zk', {
    platform: 'win32',
    existsSync: (p) => p === 'C:\\zk' || p === 'C:\\zk\\app\\server.mjs',
  });
  assert.deepEqual(valid, { ok: true, home: 'C:\\zk' });

  // 选了上一层 General 目录时给出具体引导
  const parentPick = P.validateZkHome('C:\\General', {
    platform: 'win32',
    existsSync: (p) => p === 'C:\\General' || p === 'C:\\General\\_zhongkong\\app\\server.mjs',
  });
  assert.equal(parentPick.ok, false);
  assert.deepEqual(parentPick.missing, ['app\\server.mjs']);
  assert.match(parentPick.hint, /_zhongkong/);

  // 选了无关空目录
  const wrongPick = P.validateZkHome('C:\\Other', {
    platform: 'win32',
    existsSync: (p) => p === 'C:\\Other',
  });
  assert.equal(wrongPick.ok, false);
  assert.deepEqual(wrongPick.missing, ['app\\server.mjs']);

  // 写入与读回 home.json
  const file = P.saveHomeConfig(tmp, 'D:\\General\\_zhongkong');
  assert.equal(P.readHomeConfig(file), 'D:\\General\\_zhongkong');
});

test('parseNetstatListeningPids：识别 IPv4、IPv6、英文与中文系统表头，不误伤远端端口或相似端口号', () => {
  const enOutput = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:7788         0.0.0.0:0              LISTENING       1234',
    '  TCP    [::1]:7788             [::]:0                 LISTENING       1234',
    '  TCP    [::]:7788              [::]:0                 LISTENING       5678',
    '  TCP    127.0.0.1:77880        0.0.0.0:0              LISTENING       9999',
    '  TCP    127.0.0.1:51234        127.0.0.1:7788         ESTABLISHED     8888',
    '  TCP    127.0.0.1:7788         127.0.0.1:51234        ESTABLISHED     1234',
    '  TCP    127.0.0.1:7788         0.0.0.0:0              TIME_WAIT       0',
    '  TCP    0.0.0.0:7788           0.0.0.0:0              LISTENING       4',
  ].join('\r\n');

  assert.deepEqual(P.parseNetstatListeningPids(enOutput, 7788), [1234, 5678]);
  assert.deepEqual(P.parseNetstatListeningPids(enOutput, 7788, { excludePid: 5678 }), [1234]);

  // 中文系统表头（常见仍是英文 LISTENING，同时也兼容中文 侦听/监听）
  const zhOutput = [
    '',
    '活动连接',
    '',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    127.0.0.1:7788         0.0.0.0:0              LISTENING       2468',
    '  TCP    [::1]:7788             [::]:0                 侦听            3579',
    '  TCP    127.0.0.1:54321        127.0.0.1:7788         ESTABLISHED     7777',
  ].join('\r\n');

  assert.deepEqual(P.parseNetstatListeningPids(zhOutput, 7788), [2468, 3579]);
  assert.deepEqual(P.parseNetstatListeningPids('', 7788), []);
  assert.deepEqual(P.parseNetstatListeningPids(zhOutput, 'bad'), []);
});

test('合并 PATH 与找 node.exe：去重、保留顺序、清理大小写重复键、按顺序查找', () => {
  const merged = P.mergeWinPath(
    ['C:\\Windows\\System32;"C:\\Program Files\\nodejs\\";', 'c:\\windows\\system32\\;C:\\Tools'],
    ['C:\\Users\\Bob\\.local\\bin', 'C:\\Program Files\\nodejs'],
  );
  assert.equal(merged, 'C:\\Windows\\System32;C:\\Program Files\\nodejs\\;C:\\Tools;C:\\Users\\Bob\\.local\\bin');

  // 合并进后台环境：不留 PATH 和 Path 两个重复键，且补齐三个常用目录
  const env = P.buildWindowsServerEnv(
    {
      PATH: 'C:\\Windows\\System32',
      Path: 'C:\\Tools',
      USERPROFILE: 'C:\\Users\\Bob',
      LOCALAPPDATA: 'C:\\Users\\Bob\\AppData\\Local',
      APPDATA: 'C:\\Users\\Bob\\AppData\\Roaming',
      ELECTRON_RUN_AS_NODE: '1',
    },
    {
      regPaths: ['C:\\Program Files\\nodejs'],
      nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
    },
  );
  assert.equal(Object.keys(env).filter((k) => k.toLowerCase() === 'path').length, 1);
  assert.equal(env.ELECTRON_RUN_AS_NODE, '');
  const parts = env.Path.split(';');
  assert.ok(parts.includes('C:\\Users\\Bob\\.local\\bin'));
  assert.ok(parts.includes('C:\\Users\\Bob\\AppData\\Local\\agy\\bin'));
  assert.ok(parts.includes('C:\\Users\\Bob\\AppData\\Roaming\\npm'));
  assert.ok(parts.includes('C:\\Program Files\\nodejs'));

  // 解析 reg query 输出并展开 %VAR%
  const regOut = [
    '',
    'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    '    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;%ProgramFiles%\\nodejs',
    '',
  ].join('\r\n');
  const rawReg = P.parseRegPath(regOut);
  assert.equal(rawReg, '%SystemRoot%\\system32;%ProgramFiles%\\nodejs');
  assert.equal(
    P.expandWinEnvVars(rawReg, { SystemRoot: 'C:\\Windows', programfiles: 'C:\\Program Files' }),
    'C:\\Windows\\system32;C:\\Program Files\\nodejs',
  );

  // findWindowsNode 优先级：当前 PATH > 注册表 PATH > %ProgramFiles%\nodejs\node.exe
  assert.equal(
    P.findWindowsNode({
      env: { Path: 'C:\\nvm\\v24', ProgramFiles: 'C:\\Program Files' },
      readRegPaths: () => ['D:\\reg-node'],
      existsSync: (p) => p === 'C:\\nvm\\v24\\node.exe' || p === 'D:\\reg-node\\node.exe',
    }),
    'C:\\nvm\\v24\\node.exe',
  );
  assert.equal(
    P.findWindowsNode({
      env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' },
      readRegPaths: () => ['D:\\reg-node'],
      existsSync: (p) => p === 'D:\\reg-node\\node.exe' || p === 'C:\\Program Files\\nodejs\\node.exe',
    }),
    'D:\\reg-node\\node.exe',
  );
  assert.equal(
    P.findWindowsNode({
      env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' },
      readRegPaths: () => [],
      existsSync: (p) => p === 'C:\\Program Files\\nodejs\\node.exe',
    }),
    'C:\\Program Files\\nodejs\\node.exe',
  );
  assert.equal(
    P.findWindowsNode({
      env: { Path: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' },
      readRegPaths: () => [],
      existsSync: () => false,
    }),
    null,
  );
});

test('clampWindowBounds：记住窗口位置与大小，屏幕变化后不落到屏幕外面', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1040 };
  const secondary = { x: 1920, y: 0, width: 1920, height: 1040 };

  // 1. 首次打开没有保存记录：居中且用默认尺寸
  assert.deepEqual(
    P.clampWindowBounds(null, [{ workArea: primary }], primary),
    { x: 240, y: 70, width: 1440, height: 900, maximized: false },
  );

  // 2. 小屏幕（1280×720）：默认尺寸不超过工作区
  const small = { x: 0, y: 0, width: 1280, height: 680 };
  assert.deepEqual(
    P.clampWindowBounds(null, [{ workArea: small }], small),
    { x: 0, y: 0, width: 1280, height: 680, maximized: false },
  );

  // 3. 原来在副屏，副屏还在：留在副屏并保留 maximized
  assert.deepEqual(
    P.clampWindowBounds(
      { x: 2100, y: 100, width: 1200, height: 800, maximized: true },
      [{ workArea: primary }, { workArea: secondary }],
      primary,
    ),
    { x: 2100, y: 100, width: 1200, height: 800, maximized: true },
  );

  // 4. 副屏拔掉后：不能留在 x=2100 屏幕外面，必须落回主屏内
  const pulledBack = P.clampWindowBounds(
    { x: 2100, y: 100, width: 1200, height: 800, maximized: false },
    [{ workArea: primary }],
    primary,
  );
  assert.ok(pulledBack.x >= primary.x && pulledBack.x + pulledBack.width <= primary.x + primary.width);
  assert.ok(pulledBack.y >= primary.y && pulledBack.y + pulledBack.height <= primary.y + primary.height);
  assert.deepEqual(pulledBack, { x: 720, y: 100, width: 1200, height: 800, maximized: false });

  // 5. 窗口拖到左上角屏幕外或超出屏幕大小：拉回并裁进工作区
  assert.deepEqual(
    P.clampWindowBounds(
      { x: -300, y: -100, width: 2500, height: 1500, maximized: false },
      [{ workArea: small }],
      small,
    ),
    { x: 0, y: 0, width: 1280, height: 680, maximized: false },
  );
});

test('computeSidebarBounds：贴主屏工作区右边缘竖直居中，非整数 DPI 下反复展开收起尺寸恒定不漂移', () => {
  // 1920×1080 100%，底部 40px 任务栏 -> workArea 1920×1040
  const wa100 = { x: 0, y: 0, width: 1920, height: 1040 };
  assert.deepEqual(
    P.computeSidebarBounds(wa100, { expanded: false, collapsedSize: { width: 44, height: 96 } }),
    { x: 1876, y: 472, width: 44, height: 96 },
  );
  assert.deepEqual(
    P.computeSidebarBounds(wa100, { expanded: true, collapsedSize: { width: 44, height: 96 } }),
    { x: 1596, y: 260, width: 324, height: 520 },
  );

  // 1920×1080 125% 缩放（逻辑工作区 1536×824，任务栏在顶部 y=32）
  const wa125 = { x: 0, y: 32, width: 1536, height: 824 };
  const collapsed = P.computeSidebarBounds(wa125, { expanded: false, collapsedSize: { width: 44, height: 96 } });
  const expanded = P.computeSidebarBounds(wa125, { expanded: true, collapsedSize: { width: 44, height: 96 } });
  assert.deepEqual(collapsed, { x: 1492, y: 396, width: 44, height: 96 });
  assert.deepEqual(expanded, { x: 1212, y: 184, width: 324, height: 520 });

  // 1920×1080 150% 缩放（逻辑工作区 1280×680，任务栏在右侧 -> 仍贴工作区右边缘不盖任务栏）
  const wa150RightTaskbar = { x: 0, y: 0, width: 1220, height: 720 };
  for (let i = 0; i < 10; i++) {
    assert.deepEqual(
      P.computeSidebarBounds(wa150RightTaskbar, { expanded: true, collapsedSize: { width: 50, height: 104 } }),
      { x: 896, y: 100, width: 324, height: 520 },
    );
    assert.deepEqual(
      P.computeSidebarBounds(wa150RightTaskbar, { expanded: false, collapsedSize: { width: 50, height: 104 } }),
      { x: 1170, y: 308, width: 50, height: 104 },
    );
  }

  // 矮屏幕（工作区高 480）：展开高度收进 wa.height - 80 = 400
  const waShort = { x: 0, y: 0, width: 1280, height: 480 };
  assert.deepEqual(
    P.computeSidebarBounds(waShort, { expanded: true, collapsedSize: { width: 44, height: 96 } }),
    { x: 956, y: 40, width: 324, height: 400 },
  );
});

test('协议链接解析、主题标题栏配置与脚本名称', () => {
  assert.equal(P.linkOf('zhongkong://open#job=cx-1&flash=1'), 'job=cx-1&flash=1');
  assert.equal(P.linkOf('ZhongKong://open#overview&flash=1'), 'overview&flash=1');
  assert.equal(P.linkOf('zhongkong://open'), '');
  assert.equal(P.linkOf('https://example.com/#foo'), null);

  assert.equal(
    P.findProtocolUrl(['C:\\Program Files\\中控\\中控.exe', '--flag', '"zhongkong://open#inbox=in-1&flash=1"']),
    'zhongkong://open#inbox=in-1&flash=1',
  );
  assert.equal(P.findProtocolUrl(['中控.exe', '--allow-file-access']), null);

  const light = P.titleBarOverlayForTheme(false);
  const dark = P.titleBarOverlayForTheme(true);
  assert.equal(light.height, 40);
  assert.equal(dark.height, 40);
  assert.notEqual(light.symbolColor, dark.symbolColor);
  assert.notEqual(P.windowBgForTheme(false), P.windowBgForTheme(true));

  assert.equal(P.selfCheckScriptName('win32'), '自检.cmd');
  assert.equal(P.selfCheckScriptName('darwin'), '自检.command');
});

test('mac/package.json 与 mac/main.js 打包及平台隔离契约检查', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'mac/package.json'), 'utf8'));
  const mainJs = fs.readFileSync(path.join(REPO, 'mac/main.js'), 'utf8');

  // Mac 脚本与配置保持原样
  assert.equal(pkg.scripts.build, 'electron-builder --mac --dir');
  assert.equal(pkg.scripts['build:win'], 'electron-builder --win nsis');
  assert.equal(pkg.build.mac.target, 'dir');
  assert.equal(pkg.build.mac.icon, 'icon.png');
  assert.equal(pkg.build.mac.darkModeSupport, true);

  // files 包含新增文件与托盘图标
  assert.ok(pkg.build.files.includes('platform.js'));
  assert.ok(pkg.build.files.includes('icon.png'));
  assert.ok(pkg.build.files.includes('sidebar-preload.js'));
  assert.ok(pkg.build.files.includes('sidebar-size.js'));

  // Windows NSIS 选项：不需管理员、可选目录、简体中文、英文文件名、卸载不删用户数据
  assert.equal(pkg.build.win.icon, 'icon.png');
  assert.equal(pkg.build.win.artifactName, 'ZhongKong-Setup-${version}.exe');
  assert.equal(pkg.build.nsis.oneClick, false);
  assert.equal(pkg.build.nsis.perMachine, false);
  assert.equal(pkg.build.nsis.allowToChangeInstallationDirectory, true);
  assert.equal(pkg.build.nsis.createDesktopShortcut, true);
  assert.equal(pkg.build.nsis.createStartMenuShortcut, true);
  assert.deepEqual(pkg.build.nsis.installerLanguages, ['zh_CN']);
  assert.equal(pkg.build.nsis.language, '2052');
  assert.equal(pkg.build.nsis.deleteAppDataOnUninstall, false);
  assert.equal(pkg.build.nsis.artifactName, 'ZhongKong-Setup-${version}.exe');

  // main.js 里不直接写 process.platform，全部走 platform.js
  assert.doesNotMatch(mainJs, /\bprocess\.platform\b/);
  assert.match(mainJs, /setAppUserModelId\('local\.zhongkong\.app'\)/);
  assert.match(mainJs, /taskkill\.exe/);
  assert.doesNotMatch(mainJs, /taskkill\.exe[^;\n]*\/T\b/i, 'taskkill 绝不能带 /T，避免误杀外派子进程');
});
