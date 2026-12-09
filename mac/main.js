'use strict';
// 中控 Mac 软件：一个装着中控网页的窗口。
// 打开时如果中控后台没在跑，就顺手启动它；退出软件时，只停掉由软件启动的那个后台。
// 桌面软件里的 Claude 对话和派出去的活不受影响。
const { app, BrowserWindow, Menu, shell, dialog, screen, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');

// _zhongkong 文件夹在哪：打包时写进 zk-home.json；直接 npx electron . 运行时就是上一层
function zkHome() {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(__dirname, 'zk-home.json'), 'utf8')).home;
    if (p && fs.existsSync(path.join(p, 'app', 'server.mjs'))) return p;
  } catch {}
  return path.resolve(__dirname, '..');
}
const ZK = zkHome();

function readJSON(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// 按与 lib/core.mjs loadConfig 相同的顺序叠加：state/detected.json ← config.json ← state/settings.json
function configLayers() {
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
const PORT = port();
const APP_URL = `http://127.0.0.1:${PORT}/`;

// 侧边栏设置：默认开启（页面设置写入 state/settings.json，优先于 config.json；改完需重开 Mac 软件）
function sidebarEnabled() {
  let enabled = true;
  for (const layer of configLayers()) {
    if (typeof layer?.sidebar?.enabled === 'boolean') enabled = layer.sidebar.enabled;
  }
  return enabled;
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
// 返回 false（没在跑）/ 'old'（在跑但是旧版）/ true（在跑，是新版）
function healthy() {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${PORT}/healthz`, { timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(false);
        let v = null;
        try {
          v = JSON.parse(body).version || null;
        } catch {}
        const want = wantVersion();
        resolve(!want || v === want ? true : 'old');
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

// 停掉更新前还在跑的旧后台（Claude 会话和派出去的活不受影响）
async function stopOldServer() {
  const { execFileSync } = require('child_process');
  try {
    const pids = execFileSync('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${PORT}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    for (const pid of pids) {
      try {
        process.kill(Number(pid), 'SIGTERM');
      } catch {}
    }
  } catch {}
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
  server = spawn('/bin/bash', [path.join(ZK, 'app', 'run-server.sh')], { cwd: path.join(ZK, 'app'), stdio: ['ignore', out, out], env: { ...process.env, ELECTRON_RUN_AS_NODE: '' } });
  server.on('exit', () => (server = null));
  serverLog = logFile;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if ((await healthy()) === true) return true;
    if (!server) break;
  }
  return false;
}

// 液态玻璃：macOS 26 上用 electron-liquid-glass（系统原生的玻璃）；没装上就退回系统的毛玻璃
let liquidGlass = null;
try {
  liquidGlass = require('electron-liquid-glass');
} catch {}

let win = null;
function createWindow() {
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
  const wa = screen.getPrimaryDisplay().workArea;
  const width = expanded ? SIDEBAR_EXPANDED_W : sidebarCollapsed.width;
  const height = expanded ? Math.min(SIDEBAR_EXPANDED_H, Math.max(320, wa.height - 80)) : sidebarCollapsed.height;
  const x = wa.x + wa.width - width;
  const y = Math.round(wa.y + (wa.height - height) / 2);
  return { x, y, width, height };
}

function setSidebarCollapsedSize(raw) {
  const next = collapsedSize(raw);
  if (!next) return;
  if (next.width === sidebarCollapsed.width && next.height === sidebarCollapsed.height) return;
  sidebarCollapsed = next;
  if (!sidebarExpanded && sidebarWin && !sidebarWin.isDestroyed()) {
    sidebarWin.setBounds(sidebarBounds(false), false);
  }
}

function setSidebarExpanded(expanded) {
  sidebarExpanded = !!expanded;
  if (!sidebarWin || sidebarWin.isDestroyed()) return;
  sidebarWin.setBounds(sidebarBounds(sidebarExpanded), false);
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
      const b = sidebarWin.getBounds();
      const pad = 10;
      const inside = pt.x >= b.x - pad && pt.x <= b.x + b.width + pad && pt.y >= b.y - pad && pt.y <= b.y + b.height + pad;
      if (!inside) sidebarWin.webContents.send('sidebar:force-collapse');
    }, 250);
  }
}

function createSidebarWindow() {
  if (!sidebarEnabled() || (sidebarWin && !sidebarWin.isDestroyed())) return;
  const bounds = sidebarBounds(false);
  sidebarWin = new BrowserWindow({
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
    hiddenInMissionControl: true,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'sidebar-preload.js'),
    },
  });
  sidebarWin.setAlwaysOnTop(true, 'floating');
  sidebarWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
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
  });
}

function buildMenu() {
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

// 点 Mac 通知打开中控：「中控通知」小程序打开 zhongkong://open#<位置>，这里把窗口拉到前面、让页面跳到那个位置
// （位置的格式见 lib/core.mjs 的 pageLink，页面在 app/public/app.js 的 followLink 里认）
let pendingLink = null; // 窗口还没建好时先记着，建窗口时带上
function linkOf(url) {
  const s = String(url || '');
  if (!s.startsWith('zhongkong:')) return null;
  const i = s.indexOf('#');
  return i < 0 ? '' : s.slice(i + 1);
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
  app.focus({ steal: true });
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
// 软件还没打开时系统也会发 open-url，要在启动完成之前就接
app.on('open-url', (e, url) => {
  e.preventDefault();
  openLink(url);
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (e, argv) => {
    const url = argv.find((a) => String(a).startsWith('zhongkong:'));
    if (url) return openLink(url);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    } else if (serverReady) {
      createWindow();
    }
  });
  // 认领 zhongkong:// 网址（打包好的软件才登记，直接 npx electron . 运行时不登记）
  if (app.isPackaged) app.setAsDefaultProtocolClient('zhongkong');
  app.whenReady().then(async () => {
    buildMenu();
    const ok = await ensureServer();
    if (!ok) {
      await dialog.showMessageBox({
        type: 'error',
        message: '中控后台没能启动',
        detail: `先双击 _zhongkong 里的「自检.command」看看哪里有问题。\n后台的输出在：${serverLog || '（没有生成）'}\n_zhongkong 位置：${ZK}`,
      });
      app.quit();
      return;
    }
    serverReady = true;
    ipcMain.on('sidebar:expand', () => setSidebarExpanded(true));
    ipcMain.on('sidebar:collapse', () => setSidebarExpanded(false));
    ipcMain.on('sidebar:size', (_, size) => setSidebarCollapsedSize(size));
    ipcMain.on('sidebar:open', (_, link) => openInMain(link));
    const alignSidebar = () => {
      if (sidebarWin && !sidebarWin.isDestroyed()) sidebarWin.setBounds(sidebarBounds(sidebarExpanded), false);
    };
    screen.on('display-metrics-changed', alignSidebar);
    screen.on('display-added', alignSidebar);
    screen.on('display-removed', alignSidebar);
    createWindow();
    createSidebarWindow();
  });
  app.on('activate', () => {
    if (!win && serverReady) createWindow();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    clearInterval(sidebarWatch);
    sidebarWatch = null;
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
