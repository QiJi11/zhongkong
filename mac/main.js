'use strict';
// 中控桌面软件（macOS / Windows 共用同一份代码）：一个装着中控网页的窗口，加贴屏幕右边缘的侧边胶囊。
// 打开时如果中控后台没在跑，就顺手启动它；退出软件时，只停掉由软件启动的那个后台。
// 桌面软件里的 Claude 对话和派出去的活不受影响。
const { app, BrowserWindow, Menu, shell, dialog, screen, ipcMain, nativeTheme, Tray, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const P = require('./platform.js');

if (P.IS_WIN) {
  app.setAppUserModelId('local.zhongkong.app');
}

function safeUserDataDir() {
  try {
    return app.getPath('userData');
  } catch {
    return '';
  }
}

function readJSON(file) {
  return P.readJsonFile(file) || {};
}

// _zhongkong 文件夹在哪：
// - Mac：打包时写进 zk-home.json；直接 npx electron . 运行时就是上一层（与原逻辑一致）
// - Windows：按 ZK_HOME -> userData/home.json -> 常用目录 -> zk-home.json 查找；都找不到时启动后弹窗让用户选
let ZK = null;
let PORT = 7788;
let APP_URL = `http://127.0.0.1:${PORT}/`;

// 按与 lib/core.mjs loadConfig 相同的顺序叠加：state/detected.json ← config.json ← state/settings.json
function configLayers() {
  if (!ZK) return [];
  return [
    readJSON(path.join(ZK, 'state', 'detected.json')),
    readJSON(path.join(ZK, 'config.json')),
    readJSON(path.join(ZK, 'state', 'settings.json')),
  ];
}

function port() {
  let p = 7788;
  for (const layer of configLayers()) {
    if (layer.port) p = layer.port;
  }
  return p;
}

function applyZkHome(dir) {
  ZK = dir;
  PORT = port();
  APP_URL = `http://127.0.0.1:${PORT}/`;
}

const initialHome = P.resolveZkHome({
  appDir: __dirname,
  userDataDir: P.IS_WIN ? safeUserDataDir() : '',
  isPackaged: app.isPackaged,
});
if (initialHome) applyZkHome(initialHome);

// Windows 上找不到 _zhongkong 时弹窗引导选择文件夹，选对了记进 userData/home.json，选错了说明缺什么并允许重选
async function ensureZkHome() {
  if (ZK) return true;
  while (!ZK) {
    const pick = await dialog.showMessageBox({
      type: 'info',
      title: '找不到 _zhongkong 文件夹',
      message: '还没找到中控的 _zhongkong 文件夹',
      detail: '请选择中控所在的 _zhongkong 文件夹（里面应包含 app\\server.mjs）。选好后会记住位置，下次不用再选。',
      buttons: ['选择文件夹…', '退出'],
      defaultId: 0,
      cancelId: 1,
    });
    if (pick.response !== 0) return false;

    const chosen = await dialog.showOpenDialog({
      title: '选择 _zhongkong 文件夹',
      properties: ['openDirectory'],
    });
    if (chosen.canceled || !chosen.filePaths?.length) continue;

    const check = P.validateZkHome(chosen.filePaths[0]);
    if (check.ok) {
      try {
        P.saveHomeConfig(app.getPath('userData'), check.home);
      } catch {}
      applyZkHome(check.home);
      return true;
    }

    const retry = await dialog.showMessageBox({
      type: 'warning',
      title: '文件夹不对',
      message: '选中的不是中控的 _zhongkong 文件夹',
      detail: check.hint,
      buttons: ['重新选择', '退出'],
      defaultId: 0,
      cancelId: 1,
    });
    if (retry.response !== 0) return false;
  }
  return true;
}

// 侧边栏设置：默认开启（页面设置写入 state/settings.json，优先于 config.json；Mac 改完需重开软件，Windows 托盘切换即时生效）
function sidebarEnabled() {
  let enabled = true;
  for (const layer of configLayers()) {
    if (typeof layer?.sidebar?.enabled === 'boolean') enabled = layer.sidebar.enabled;
  }
  return enabled;
}

function saveSidebarEnabled(enabled) {
  if (!ZK) return;
  const file = path.join(ZK, 'state', 'settings.json');
  const cur = readJSON(file);
  const next = {
    ...cur,
    sidebar: {
      ...(cur.sidebar && typeof cur.sidebar === 'object' ? cur.sidebar : {}),
      enabled: !!enabled,
    },
  };
  try {
    P.writeJsonFile(file, next);
  } catch {}
}

const { DEFAULT_COLLAPSED_SIZE, collapsedSize } = require('./sidebar-size.js');
const SIDEBAR_EXPANDED_W = 324;
const SIDEBAR_EXPANDED_H = 520;

// 后台的版本号，和 server.mjs 里的 ZK_VERSION 对上才算是新版
function wantVersion() {
  try {
    return fs.readFileSync(path.join(ZK, 'app', 'server.mjs'), 'utf8').match(/^export const ZK_VERSION = '([^']*)'/m)?.[1] || null;
  } catch {
    return null;
  }
}

function fetchHealthz() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/healthz`, { timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, json: null });
        let json = null;
        try {
          json = JSON.parse(body);
        } catch {}
        resolve({ ok: true, json });
      });
    });
    req.on('error', () => resolve({ ok: false, json: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, json: null });
    });
  });
}

// 返回 false（没在跑）/ 'old'（在跑但是旧版）/ true（在跑，是新版）
async function healthy() {
  const res = await fetchHealthz();
  if (!res.ok) return false;
  const v = res.json?.version || null;
  const want = wantVersion();
  return !want || v === want ? true : 'old';
}

// Windows 停旧后台前确认 /healthz 确实是中控返回，避免误杀占用了同端口的其他程序
async function isZhongkongHealthz() {
  const res = await fetchHealthz();
  return !!(res.ok && res.json && res.json.ok === true && typeof res.json.version === 'string');
}

// 停掉更新前还在跑的旧后台（Claude 会话和派出去的活不受影响）
async function stopOldServer() {
  if (P.IS_WIN) {
    if (!(await isZhongkongHealthz())) return;
    try {
      const out = execFileSync('netstat.exe', ['-ano', '-p', 'tcp'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000,
      });
      const pids = P.parseNetstatListeningPids(out, PORT, { excludePid: process.pid });
      for (const pid of pids) {
        try {
          // 绝不带 /T：派出去的活是后台的子进程，不能跟着停
          execFileSync('taskkill.exe', ['/PID', String(pid), '/F'], {
            windowsHide: true,
            timeout: 5000,
          });
        } catch {}
      }
    } catch {}
  } else {
    try {
      const pids = execFileSync('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
      for (const pid of pids) {
        try {
          process.kill(Number(pid), 'SIGTERM');
        } catch {}
      }
    } catch {}
  }
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (!(await healthy())) return;
  }
}

let server = null;
let serverLog = '';
async function ensureServer() {
  const st = await healthy();
  if (st === true) return true;
  if (st === 'old') await stopOldServer();
  const logFile = path.join(ZK, 'state', 'app-server.log');
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
  } catch {}
  const out = fs.openSync(logFile, 'a');
  if (P.IS_WIN) {
    const regPaths = P.readWindowsRegPaths();
    const nodeExe = P.findWindowsNode({ readRegPaths: () => regPaths });
    if (!nodeExe) {
      try {
        fs.closeSync(out);
      } catch {}
      return 'no-node';
    }
    const env = P.buildWindowsServerEnv(process.env, { regPaths, nodeExe });
    server = spawn(nodeExe, ['server.mjs'], {
      cwd: path.join(ZK, 'app'),
      stdio: ['ignore', out, out],
      env,
      windowsHide: true,
    });
    try {
      fs.closeSync(out);
    } catch {}
  } else {
    server = spawn('/bin/bash', [path.join(ZK, 'app', 'run-server.sh')], {
      cwd: path.join(ZK, 'app'),
      stdio: ['ignore', out, out],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    });
  }
  server.on('exit', () => (server = null));
  serverLog = logFile;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if ((await healthy()) === true) return true;
    if (!server) break;
  }
  return false;
}

// 液态玻璃：仅 macOS 26 上用 electron-liquid-glass（系统原生的玻璃）；没装上就退回系统的毛玻璃
let liquidGlass = null;
if (!P.IS_WIN) {
  try {
    liquidGlass = require('electron-liquid-glass');
  } catch {}
}

// ---------- Windows 主窗口状态持久化与主题同步 ----------
function windowStatePath() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function appPrefsPath() {
  return path.join(app.getPath('userData'), 'app-prefs.json');
}

function appIconPath() {
  return path.join(__dirname, 'icon.png');
}

let savedWinBounds = null;
let saveWinTimer = null;

function readSavedWindowBounds() {
  const saved = P.readJsonFile(windowStatePath());
  const displays = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay().workArea;
  const clamped = P.clampWindowBounds(saved, displays, primary);
  savedWinBounds = { x: clamped.x, y: clamped.y, width: clamped.width, height: clamped.height, maximized: clamped.maximized };
  return clamped;
}

function writeWindowStateNow() {
  if (!P.IS_WIN || !win || win.isDestroyed()) return;
  clearTimeout(saveWinTimer);
  saveWinTimer = null;
  const maximized = win.isMaximized();
  if (!maximized && !win.isMinimized() && !win.isFullScreen()) {
    const b = win.getBounds();
    savedWinBounds = { x: b.x, y: b.y, width: b.width, height: b.height, maximized: false };
  } else if (savedWinBounds) {
    savedWinBounds = { ...savedWinBounds, maximized };
  }
  if (savedWinBounds) {
    try {
      P.writeJsonFile(windowStatePath(), savedWinBounds);
    } catch {}
  }
}

function scheduleSaveWindowState() {
  if (!P.IS_WIN) return;
  clearTimeout(saveWinTimer);
  saveWinTimer = setTimeout(writeWindowStateNow, 300);
}

function syncWinTheme() {
  if (!P.IS_WIN || !win || win.isDestroyed()) return;
  const dark = nativeTheme.shouldUseDarkColors;
  try {
    win.setBackgroundColor(P.windowBgForTheme(dark));
  } catch {}
  if (typeof win.setTitleBarOverlay === 'function') {
    try {
      win.setTitleBarOverlay(P.titleBarOverlayForTheme(dark));
    } catch {}
  }
}

function clampMainWindowToScreens() {
  if (!P.IS_WIN || !win || win.isDestroyed() || win.isMaximized() || win.isMinimized() || win.isFullScreen()) return;
  const cur = win.getBounds();
  const next = P.clampWindowBounds(cur, screen.getAllDisplays(), screen.getPrimaryDisplay().workArea);
  if (next.x !== cur.x || next.y !== cur.y || next.width !== cur.width || next.height !== cur.height) {
    win.setBounds({ x: next.x, y: next.y, width: next.width, height: next.height });
  }
}

let win = null;
let isQuitting = false;
let tray = null;

function showTrayHintOnce() {
  if (!P.IS_WIN || !tray || tray.isDestroyed()) return;
  const file = appPrefsPath();
  const prefs = P.readJsonFile(file) || {};
  if (prefs.trayHintShown) return;
  try {
    P.writeJsonFile(file, { ...prefs, trayHintShown: true });
  } catch {}
  if (typeof tray.displayBalloon === 'function') {
    try {
      tray.displayBalloon({
        title: '中控还在后台运行',
        content: '点一下右下角托盘图标可重新打开，右键可退出中控。',
      });
    } catch {}
  }
}

function showMainWindow() {
  if (!win || win.isDestroyed()) {
    if (app.isReady() && serverReady) createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  if (P.IS_WIN) {
    const bounds = readSavedWindowBounds();
    const dark = nativeTheme.shouldUseDarkColors;
    win = new BrowserWindow({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      minWidth: 980,
      minHeight: 620,
      title: '中控',
      icon: appIconPath(),
      titleBarStyle: 'hidden',
      titleBarOverlay: P.titleBarOverlayForTheme(dark),
      backgroundColor: P.windowBgForTheme(dark),
      autoHideMenuBar: true,
      show: false,
      webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false },
    });
    win.setMenuBarVisibility(false);
    win.loadURL(APP_URL + (pendingLink ? '#' + pendingLink : ''));
    pendingLink = null;
    win.once('ready-to-show', () => {
      if (!win || win.isDestroyed()) return;
      if (bounds.maximized) win.maximize();
      win.show();
    });
    win.on('resize', scheduleSaveWindowState);
    win.on('move', scheduleSaveWindowState);
    win.on('maximize', scheduleSaveWindowState);
    win.on('unmaximize', scheduleSaveWindowState);
    win.on('close', (e) => {
      writeWindowStateNow();
      if (!isQuitting) {
        e.preventDefault();
        win.hide();
        showTrayHintOnce();
      }
    });
  } else {
    win = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 980,
      minHeight: 620,
      title: '中控',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 22, y: 22 },
      transparent: true,
      backgroundColor: '#00000000',
      ...(liquidGlass ? {} : { vibrancy: 'under-window', visualEffectState: 'active' }),
      show: false,
      webPreferences: { contextIsolation: true, sandbox: true, spellcheck: false },
    });
    win.loadURL(APP_URL + (pendingLink ? '#' + pendingLink : ''));
    pendingLink = null;
    win.once('ready-to-show', () => win.show());
    win.webContents.once('did-finish-load', () => {
      if (!liquidGlass) return;
      try {
        liquidGlass.addView(win.getNativeWindowHandle(), { cornerRadius: 14 });
      } catch {
        win.setVibrancy('under-window');
      }
    });
  }
  // 网页里的外部链接用浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_URL)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  win.on('closed', () => (win = null));
}

// ---------- 右侧屏幕边缘侧边栏 ----------
// 无边框、透明、置顶、不进任务切换，贴屏幕右边缘竖直居中；收起按胶囊大小自动调整（默认 44×96），鼠标碰到扩到 324px，离开收回
let sidebarWin = null;
let sidebarExpanded = false;
let sidebarCollapsed = { ...DEFAULT_COLLAPSED_SIZE };
let sidebarWatch = null;
let serverReady = false;

function sidebarBounds(expanded) {
  return P.computeSidebarBounds(screen.getPrimaryDisplay().workArea, {
    expanded,
    collapsedSize: sidebarCollapsed,
    expandedWidth: SIDEBAR_EXPANDED_W,
    expandedHeight: SIDEBAR_EXPANDED_H,
  });
}

function applySidebarBounds(bounds) {
  if (!sidebarWin || sidebarWin.isDestroyed()) return;
  if (P.IS_WIN) {
    // Windows 非整数 DPI 缩放（125%、150%）下，不可调整大小的无边框窗口反复 setBounds 容易漂移变大：
    // 每次用重新算好的固定值设置，临时打开 resizable 并设最小尺寸为 1×1，设完再锁回。
    sidebarWin.setResizable(true);
    sidebarWin.setMinimumSize(1, 1);
    sidebarWin.setBounds(bounds, false);
    sidebarWin.setResizable(false);
  } else {
    sidebarWin.setBounds(bounds, false);
  }
}

function setSidebarCollapsedSize(raw) {
  const next = collapsedSize(raw);
  if (!next) return;
  if (next.width === sidebarCollapsed.width && next.height === sidebarCollapsed.height) return;
  sidebarCollapsed = next;
  if (!sidebarExpanded && sidebarWin && !sidebarWin.isDestroyed()) {
    applySidebarBounds(sidebarBounds(false));
  }
}

function setSidebarExpanded(expanded) {
  sidebarExpanded = !!expanded;
  if (!sidebarWin || sidebarWin.isDestroyed()) return;
  if (P.IS_WIN) {
    sidebarWin.setIgnoreMouseEvents(!sidebarExpanded, !sidebarExpanded ? { forward: true } : undefined);
  }
  applySidebarBounds(sidebarBounds(sidebarExpanded));
  clearInterval(sidebarWatch);
  sidebarWatch = null;
  if (sidebarExpanded) {
    // 兜底：无边框透明窗口在鼠标快速移出时可能收不到页面 mouseleave，定时核对光标位置
    sidebarWatch = setInterval(() => {
      if (!sidebarWin || sidebarWin.isDestroyed() || !sidebarExpanded) {
        clearInterval(sidebarWatch);
        sidebarWatch = null;
        return;
      }
      const pt = screen.getCursorScreenPoint();
      const b = P.IS_WIN ? sidebarBounds(true) : sidebarWin.getBounds();
      const pad = 10;
      const inside = pt.x >= b.x - pad && pt.x <= b.x + b.width + pad && pt.y >= b.y - pad && pt.y <= b.y + b.height + pad;
      if (!inside) sidebarWin.webContents.send('sidebar:force-collapse');
    }, 250);
  }
}

function createSidebarWindow() {
  if (!sidebarEnabled() || (sidebarWin && !sidebarWin.isDestroyed())) return;
  const bounds = sidebarBounds(false);
  const winOpts = {
    ...bounds,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'sidebar-preload.js'),
    },
  };
  if (P.IS_WIN) {
    winOpts.thickFrame = false;
    winOpts.minWidth = 1;
    winOpts.minHeight = 1;
  } else {
    winOpts.hiddenInMissionControl = true;
    winOpts.acceptFirstMouse = true;
  }
  sidebarWin = new BrowserWindow(winOpts);
  if (P.IS_WIN) {
    // Windows 上不用 screen-saver 级别也不设 visibleOnFullScreen，避免盖住全屏视频、游戏或幻灯片；
    // 初始开启透明区域点击穿透（带 forward 接收 mousemove），碰到胶囊再由 preload 临时关闭穿透。
    sidebarWin.setIgnoreMouseEvents(true, { forward: true });
  } else {
    sidebarWin.setAlwaysOnTop(true, 'floating');
    sidebarWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  sidebarWin.loadURL(APP_URL + 'sidebar.html');
  sidebarWin.once('ready-to-show', () => {
    if (sidebarWin && !sidebarWin.isDestroyed()) sidebarWin.showInactive();
  });
  sidebarWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  sidebarWin.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_URL)) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) shell.openExternal(url);
    }
  });
  sidebarWin.on('closed', () => {
    clearInterval(sidebarWatch);
    sidebarWatch = null;
    sidebarExpanded = false;
    sidebarWin = null;
    if (P.IS_WIN) refreshTrayMenu();
  });
  if (P.IS_WIN) refreshTrayMenu();
}

// ---------- Windows 托盘（Mac 上不创建） ----------
function getAutoLaunch() {
  if (!P.IS_WIN) return false;
  try {
    return !!app.getLoginItemSettings().openAtLogin;
  } catch {
    return false;
  }
}

function setAutoLaunch(enabled) {
  if (!P.IS_WIN) return;
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled });
  } catch {}
}

function toggleSidebarFromTray() {
  const shown = !!(sidebarWin && !sidebarWin.isDestroyed());
  if (shown) {
    saveSidebarEnabled(false);
    clearInterval(sidebarWatch);
    sidebarWatch = null;
    sidebarExpanded = false;
    try {
      sidebarWin.destroy();
    } catch {}
    sidebarWin = null;
  } else {
    saveSidebarEnabled(true);
    createSidebarWindow();
  }
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!P.IS_WIN || !tray || tray.isDestroyed()) return;
  const sidebarShown = !!(sidebarWin && !sidebarWin.isDestroyed());
  const autoLaunch = getAutoLaunch();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开中控', click: () => showMainWindow() },
      {
        label: '显示侧边胶囊',
        type: 'checkbox',
        checked: sidebarShown,
        click: () => toggleSidebarFromTray(),
      },
      {
        label: '开机时自动打开',
        type: 'checkbox',
        checked: autoLaunch,
        click: (item) => {
          setAutoLaunch(item.checked);
          refreshTrayMenu();
        },
      },
      { type: 'separator' },
      {
        label: '退出中控',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray() {
  if (!P.IS_WIN || (tray && !tray.isDestroyed())) return;
  const img = nativeImage.createFromPath(appIconPath());
  tray = new Tray(img);
  tray.setToolTip('中控');
  tray.on('click', () => showMainWindow());
  refreshTrayMenu();
}

function buildMenu() {
  if (P.IS_WIN) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        {
          label: '中控',
          submenu: [
            { label: '在文件资源管理器中打开 _zhongkong', click: () => shell.openPath(ZK) },
            { type: 'separator' },
            {
              label: '退出中控',
              accelerator: 'CmdOrCtrl+Q',
              click: () => {
                isQuitting = true;
                app.quit();
              },
            },
          ],
        },
        {
          label: '编辑',
          submenu: [
            { role: 'undo', label: '撤销' },
            { role: 'redo', label: '重做' },
            { type: 'separator' },
            { role: 'cut', label: '剪切' },
            { role: 'copy', label: '复制' },
            { role: 'paste', label: '粘贴' },
            { role: 'selectAll', label: '全选' },
          ],
        },
        {
          label: '显示',
          submenu: [
            { role: 'reload', label: '重新载入' },
            { label: '刷新', accelerator: 'F5', visible: false, click: (_, w) => w?.reload() },
            { role: 'toggleDevTools', label: '开发者工具' },
            { label: '开发者工具（F12）', accelerator: 'F12', visible: false, click: (_, w) => w?.webContents?.toggleDevTools() },
            { type: 'separator' },
            { role: 'resetZoom', label: '实际大小' },
            { role: 'zoomIn', label: '放大' },
            { role: 'zoomOut', label: '缩小' },
            { type: 'separator' },
            { role: 'togglefullscreen', label: '全屏' },
          ],
        },
      ]),
    );
    return;
  }

  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: '中控',
        submenu: [
          { role: 'about', label: '关于中控' },
          { type: 'separator' },
          { label: '在访达中显示 _zhongkong', click: () => shell.openPath(ZK) },
          { type: 'separator' },
          { role: 'hide', label: '隐藏中控' },
          { role: 'hideOthers', label: '隐藏其他' },
          { role: 'unhide', label: '全部显示' },
          { type: 'separator' },
          { role: 'quit', label: '退出中控' },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo', label: '撤销' },
          { role: 'redo', label: '重做' },
          { type: 'separator' },
          { role: 'cut', label: '剪切' },
          { role: 'copy', label: '拷贝' },
          { role: 'paste', label: '粘贴' },
          { role: 'selectAll', label: '全选' },
        ],
      },
      {
        label: '显示',
        submenu: [
          { role: 'reload', label: '重新载入' },
          { role: 'toggleDevTools', label: '开发者工具' },
          { type: 'separator' },
          { role: 'resetZoom', label: '实际大小' },
          { role: 'zoomIn', label: '放大' },
          { role: 'zoomOut', label: '缩小' },
          { type: 'separator' },
          { role: 'togglefullscreen', label: '全屏' },
        ],
      },
      { role: 'windowMenu', label: '窗口' },
    ]),
  );
}

// 点系统通知打开中控：打开 zhongkong://open#<位置>，这里把窗口拉到前面、让页面跳到那个位置
// （位置的格式见 lib/core.mjs 的 pageLink，页面在 app/public/app.js 的 followLink 里认）
let pendingLink = null; // 窗口还没建好时先记着，建窗口时带上
function linkOf(url) {
  return P.linkOf(url);
}
function openInMain(rawLink) {
  const link = String(rawLink || '').replace(/^#/, '');
  if (!win) {
    pendingLink = link || null;
    if (app.isReady() && serverReady) createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (!P.IS_WIN) app.focus({ steal: true });
  if (!link) return;
  const hash = '#' + link;
  const go = () =>
    win?.webContents
      .executeJavaScript(`if (location.hash === ${JSON.stringify(hash)}) window.followLink?.(); else location.hash = ${JSON.stringify(hash)};`)
      .catch(() => {});
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', go);
  else go();
}
function openLink(url) {
  const link = linkOf(url);
  if (link == null) return;
  openInMain(link);
}
// 软件还没打开时系统也会发 open-url（macOS），要在启动完成之前就接
app.on('open-url', (e, url) => {
  e.preventDefault();
  openLink(url);
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  if (P.IS_WIN) {
    const initialUrl = P.findProtocolUrl(process.argv);
    if (initialUrl) openLink(initialUrl);
  }
  app.on('second-instance', (e, argv) => {
    const url = P.findProtocolUrl(argv);
    if (url) return openLink(url);
    if (win) {
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.show();
      win.focus();
    } else if (serverReady) {
      createWindow();
    }
  });
  // 认领 zhongkong:// 网址（打包好的软件才登记，直接 npx electron . 运行时不登记）
  if (app.isPackaged) app.setAsDefaultProtocolClient('zhongkong');
  app.whenReady().then(async () => {
    if (P.IS_WIN) {
      const hasHome = await ensureZkHome();
      if (!hasHome) {
        isQuitting = true;
        app.quit();
        return;
      }
    }
    buildMenu();
    const ok = await ensureServer();
    if (ok === 'no-node') {
      await dialog.showMessageBox({
        type: 'error',
        message: '没找到 Node.js',
        detail: '先双击「安装.cmd」装好运行环境，再重新打开中控。',
      });
      isQuitting = true;
      app.quit();
      return;
    }
    if (!ok) {
      await dialog.showMessageBox({
        type: 'error',
        message: '中控后台没能启动',
        detail: `先双击 _zhongkong 里的「${P.selfCheckScriptName()}」看看哪里有问题。\n后台的输出在：${serverLog || '（没有生成）'}\n_zhongkong 位置：${ZK}`,
      });
      isQuitting = true;
      app.quit();
      return;
    }
    serverReady = true;
    ipcMain.on('sidebar:expand', () => setSidebarExpanded(true));
    ipcMain.on('sidebar:collapse', () => setSidebarExpanded(false));
    ipcMain.on('sidebar:size', (_, size) => setSidebarCollapsedSize(size));
    ipcMain.on('sidebar:open', (_, link) => openInMain(link));
    if (P.IS_WIN) {
      ipcMain.on('sidebar:ignore-mouse', (_, ignore) => {
        if (!sidebarWin || sidebarWin.isDestroyed()) return;
        sidebarWin.setIgnoreMouseEvents(!!ignore, ignore ? { forward: true } : undefined);
      });
      nativeTheme.on('updated', syncWinTheme);
    }
    const alignDisplays = () => {
      if (sidebarWin && !sidebarWin.isDestroyed()) applySidebarBounds(sidebarBounds(sidebarExpanded));
      if (P.IS_WIN) clampMainWindowToScreens();
    };
    screen.on('display-metrics-changed', alignDisplays);
    screen.on('display-added', alignDisplays);
    screen.on('display-removed', alignDisplays);
    createWindow();
    if (P.IS_WIN) createTray();
    createSidebarWindow();
  });
  app.on('activate', () => {
    if (!win && serverReady) createWindow();
  });
  app.on('window-all-closed', () => {
    if (!P.IS_WIN || isQuitting) app.quit();
  });
  app.on('before-quit', () => {
    isQuitting = true;
    if (P.IS_WIN) writeWindowStateNow();
    clearInterval(sidebarWatch);
    sidebarWatch = null;
    if (tray && !tray.isDestroyed()) {
      try {
        tray.destroy();
      } catch {}
    }
    tray = null;
    if (sidebarWin && !sidebarWin.isDestroyed()) {
      try {
        sidebarWin.destroy();
      } catch {}
    }
    if (server) {
      try {
        server.kill('SIGTERM');
      } catch {}
    }
  });
}
