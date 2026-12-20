'use strict';
// 中控桌面软件的跨平台纯函数层（不依赖 Electron，可直接用 node --test 测试）。
// 集中处理 Windows 与 macOS 的路径查找、node 定位、PATH 合并、netstat 解析、窗口/胶囊位置计算和协议链接解析。

const fs = require('fs');
const { randomUUID } = require('crypto');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const DEFAULT_WINDOW_SIZE = Object.freeze({
  width: 1440,
  height: 900,
  minWidth: 980,
  minHeight: 620,
});

const SIDEBAR_EXPANDED_W = 324;
const SIDEBAR_EXPANDED_H = 520;

const LIGHT_THEME = Object.freeze({
  backgroundColor: '#e8ecf5',
  // 8 位透明色：背景透出页面的渐变和右栏玻璃圆角，RGB 保持浅色底色以便系统计算悬停对比
  overlayColor: '#e8ecf500',
  symbolColor: '#1d1d1f',
});

const DARK_THEME = Object.freeze({
  backgroundColor: '#12141b',
  overlayColor: '#12141b00',
  symbolColor: '#f2f2f5',
});

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function readJsonFile(file, readFileSync = fs.readFileSync) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

function writeJsonFile(file, data, fsApi = fs) {
  fsApi.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fsApi.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fsApi.renameSync(tmp, file);
  } catch (e) {
    fsApi.rmSync(tmp, { force: true });
    throw e;
  }
}

function saveSidebarEnabled(file, enabled, fsApi = fs) {
  // 空文件没有内容可丢，当成没有
  const empty = !fsApi.lstatSync(file, { throwIfNoEntry: false })?.size;
  const cur = empty ? {} : readJsonFile(file, fsApi.readFileSync);
  if (!cur) return false;
  const sidebar = cur.sidebar && typeof cur.sidebar === 'object' ? cur.sidebar : {};
  writeJsonFile(file, { ...cur, sidebar: { ...sidebar, enabled: !!enabled } }, fsApi);
  return true;
}

function pathApiFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function getEnvCI(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name] ?? '';
  const target = name.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === target) return env[k] ?? '';
  }
  return '';
}

function stripQuotes(s) {
  const t = String(s || '').trim();
  if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

// 校验某个文件夹是不是合法的 _zhongkong（里面必须有 app/server.mjs）
function validateZkHome(dir, { existsSync = fs.existsSync, platform = process.platform } = {}) {
  const cleaned = stripQuotes(dir);
  const p = pathApiFor(platform);
  if (!cleaned) {
    return { ok: false, missing: ['文件夹路径为空'], hint: '请选择中控的 _zhongkong 文件夹。' };
  }
  if (!existsSync(cleaned)) {
    return { ok: false, missing: [cleaned], hint: '找不到这个文件夹，请重新选择。' };
  }
  const serverFile = p.join(cleaned, 'app', 'server.mjs');
  if (!existsSync(serverFile)) {
    const nested = p.join(cleaned, '_zhongkong', 'app', 'server.mjs');
    const rel = platform === 'win32' ? 'app\\server.mjs' : 'app/server.mjs';
    const hint = existsSync(nested)
      ? `这个文件夹里缺少 ${rel}。你选的像是它的上一层文件夹，请点进去选择里面的 _zhongkong。`
      : `这个文件夹里缺少 ${rel}，请确认选的是中控的 _zhongkong 文件夹。`;
    return { ok: false, missing: [rel], hint };
  }
  return { ok: true, home: cleaned };
}

function isValidZkHome(dir, opts) {
  return validateZkHome(dir, opts).ok;
}

function readHomeConfig(file, readFileSync = fs.readFileSync) {
  const obj = readJsonFile(file, readFileSync);
  return obj && typeof obj.home === 'string' && obj.home.trim() ? obj.home.trim() : null;
}

function saveHomeConfig(userDataDir, homeDir, fsApi = fs) {
  const file = path.join(userDataDir, 'home.json');
  writeJsonFile(file, { home: homeDir }, fsApi);
  return file;
}

// 查找 _zhongkong 文件夹：
// - Mac：保持原逻辑，先看 appDir/zk-home.json，找不到退回 appDir 的上一层。
// - Windows：依次查 ZK_HOME -> userData/home.json -> %USERPROFILE%\General\_zhongkong
//            -> %USERPROFILE%\Documents\General\_zhongkong -> appDir/zk-home.json
//            -> （仅非打包开发态兜底 appDir 上一层）；都没有返回 null，由界面弹窗让用户选。
function resolveZkHome({
  platform = process.platform,
  appDir = __dirname,
  userDataDir = '',
  env = process.env,
  homeDir = os.homedir(),
  isPackaged = false,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const p = pathApiFor(platform);
  const check = (dir) => {
    const cleaned = stripQuotes(dir);
    return cleaned && isValidZkHome(cleaned, { existsSync, platform }) ? cleaned : null;
  };

  if (platform === 'darwin') {
    const fromBundle = readHomeConfig(p.join(appDir, 'zk-home.json'), readFileSync);
    if (check(fromBundle)) return stripQuotes(fromBundle);
    return p.resolve(appDir, '..');
  }

  const candidates = [];
  const envHome = getEnvCI(env, 'ZK_HOME');
  if (envHome) candidates.push(envHome);

  if (userDataDir) {
    const fromUserData = readHomeConfig(p.join(userDataDir, 'home.json'), readFileSync);
    if (fromUserData) candidates.push(fromUserData);
  }

  const userProfile = stripQuotes(getEnvCI(env, 'USERPROFILE') || homeDir);
  if (userProfile) {
    candidates.push(p.join(userProfile, 'General', '_zhongkong'));
    candidates.push(p.join(userProfile, 'Documents', 'General', '_zhongkong'));
  }

  const fromAppDir = readHomeConfig(p.join(appDir, 'zk-home.json'), readFileSync);
  if (fromAppDir) candidates.push(fromAppDir);

  if (!isPackaged && appDir) {
    candidates.push(p.resolve(appDir, '..'));
  }

  for (const dir of candidates) {
    const ok = check(dir);
    if (ok) return ok;
  }
  return null;
}

// 展开 Windows 注册表值里的 %VAR%（大小写不敏感查 env）
function expandWinEnvVars(str, env = process.env) {
  return String(str || '').replace(/%([^%]+)%/g, (m, name) => {
    const v = getEnvCI(env, name);
    return v ? String(v) : m;
  });
}

// 解析 reg query "... /v Path" 输出中的 Path 字符串
function parseRegPath(stdout) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/i);
    if (m) return m[1];
  }
  return '';
}

function readWindowsRegPaths({ execSync = execFileSync, env = process.env } = {}) {
  const keys = [
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
    'HKCU\\Environment',
  ];
  const out = [];
  for (const key of keys) {
    try {
      const stdout = execSync('reg.exe', ['query', key, '/v', 'Path'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
      });
      const val = parseRegPath(stdout);
      if (val) out.push(expandWinEnvVars(val, env));
    } catch {}
  }
  return out;
}

// 合并多段 Windows PATH 字符串与额外目录，去重（忽略大小写与尾部反斜杠）并保持顺序
function mergeWinPath(segments = [], extraDirs = []) {
  const seen = new Set();
  const result = [];
  const addEntry = (raw) => {
    const cleaned = stripQuotes(raw);
    if (!cleaned) return;
    const norm = cleaned.replace(/[\\/]+$/, '').toLowerCase();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    result.push(cleaned);
  };

  for (const seg of segments) {
    if (!seg) continue;
    for (const part of String(seg).split(';')) addEntry(part);
  }
  for (const dir of extraDirs) addEntry(dir);
  return result.join(';');
}

function windowsExtraBinDirs(env = process.env) {
  const dirs = [];
  const userProfile = stripQuotes(getEnvCI(env, 'USERPROFILE'));
  const localAppData = stripQuotes(getEnvCI(env, 'LOCALAPPDATA'));
  const appData = stripQuotes(getEnvCI(env, 'APPDATA'));
  if (userProfile) dirs.push(path.win32.join(userProfile, '.local', 'bin'));
  if (localAppData) dirs.push(path.win32.join(localAppData, 'agy', 'bin'));
  if (appData) dirs.push(path.win32.join(appData, 'npm'));
  return dirs;
}

// 为 Windows 上启动后台准备环境变量：
// 清理大小写重复的 PATH/Path 键，合并当前 PATH、注册表最新 PATH、node 所在目录和三家工具常用目录。
function buildWindowsServerEnv(baseEnv = process.env, { regPaths = [], nodeExe = '' } = {}) {
  const env = {};
  const existingPaths = [];
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (k.toLowerCase() === 'path') {
      if (v) existingPaths.push(String(v));
    } else {
      env[k] = v;
    }
  }
  const extra = windowsExtraBinDirs(baseEnv);
  if (nodeExe) extra.unshift(path.win32.dirname(nodeExe));
  env.Path = mergeWinPath([...existingPaths, ...regPaths], extra);
  env.ELECTRON_RUN_AS_NODE = '';
  return env;
}

// 在 Windows 上找 node.exe：
// 1. 当前 PATH
// 2. 注册表里最新的系统和用户 PATH（刚装完 Node 还没重登时）
// 3. %ProgramFiles%\nodejs\node.exe
function findWindowsNode({
  env = process.env,
  existsSync = fs.existsSync,
  readRegPaths = () => readWindowsRegPaths({ env }),
} = {}) {
  const searchPathString = (pathStr) => {
    for (const raw of String(pathStr || '').split(';')) {
      const dir = stripQuotes(raw);
      if (!dir) continue;
      const candidate = path.win32.join(dir, 'node.exe');
      if (existsSync(candidate)) return candidate;
    }
    return null;
  };

  // 1. 当前 PATH
  const currentPath = getEnvCI(env, 'Path');
  const fromCurrent = searchPathString(currentPath);
  if (fromCurrent) return fromCurrent;

  // 2. 注册表里最新的系统和用户 PATH
  const regPaths = readRegPaths() || [];
  for (const seg of regPaths) {
    const fromReg = searchPathString(seg);
    if (fromReg) return fromReg;
  }

  // 3. %ProgramFiles%\nodejs\node.exe
  const programFiles = stripQuotes(getEnvCI(env, 'ProgramFiles')) || 'C:\\Program Files';
  const fallback = path.win32.join(programFiles, 'nodejs', 'node.exe');
  if (existsSync(fallback)) return fallback;

  return null;
}

// 从 `netstat -ano -p tcp` 输出里找出正在监听指定端口的 PID 列表：
// 兼容英文与中文系统表头、IPv4 (127.0.0.1:7788 / 0.0.0.0:7788) 与 IPv6 ([::1]:7788 / [::]:7788)。
// 只匹配本地地址端口且状态为 LISTENING（或中文 侦听/监听），不误伤远端端口匹配的客户端连接。
function parseNetstatListeningPids(stdout, port, { excludePid = null } = {}) {
  const targetPort = String(Number(port));
  if (!/^\d+$/.test(targetPort)) return [];
  const pids = new Set();
  const lines = String(stdout || '').split(/\r?\n/);

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 5) continue;
    const [proto, localAddr, , state, pidStr] = cols;
    if (proto.toUpperCase() !== 'TCP') continue;
    const st = state.toUpperCase();
    if (st !== 'LISTENING' && state !== '侦听' && state !== '监听') continue;
    const colon = localAddr.lastIndexOf(':');
    if (colon < 0) continue;
    if (localAddr.slice(colon + 1) !== targetPort) continue;
    if (!/^\d+$/.test(pidStr)) continue;
    const pid = Number(pidStr);
    if (pid <= 4) continue;
    if (excludePid != null && pid === Number(excludePid)) continue;
    pids.add(pid);
  }
  return [...pids];
}

function titleBarOverlayForTheme(isDark) {
  const t = isDark ? DARK_THEME : LIGHT_THEME;
  return {
    color: t.overlayColor,
    symbolColor: t.symbolColor,
    height: 40,
  };
}

function windowBgForTheme(isDark) {
  return isDark ? DARK_THEME.backgroundColor : LIGHT_THEME.backgroundColor;
}

function intersectionArea(a, b) {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

// 计算并限制窗口边界，保证屏幕增删或分辨率变化后窗口不会落到屏幕外面。
// displays: [{ workArea: { x, y, width, height } }, ...]
function clampWindowBounds(saved, displays, primaryWorkArea, defaults = DEFAULT_WINDOW_SIZE) {
  const areas = (Array.isArray(displays) ? displays : [])
    .map((d) => d && (d.workArea || d))
    .filter((wa) => wa && isFiniteNum(wa.x) && isFiniteNum(wa.y) && isFiniteNum(wa.width) && isFiniteNum(wa.height) && wa.width > 0 && wa.height > 0);
  const primary =
    primaryWorkArea && isFiniteNum(primaryWorkArea.width) && primaryWorkArea.width > 0
      ? primaryWorkArea
      : areas[0] || { x: 0, y: 0, width: defaults.width, height: defaults.height };
  if (!areas.length) areas.push(primary);

  const minW = defaults.minWidth || DEFAULT_WINDOW_SIZE.minWidth;
  const minH = defaults.minHeight || DEFAULT_WINDOW_SIZE.minHeight;
  const defW = defaults.width || DEFAULT_WINDOW_SIZE.width;
  const defH = defaults.height || DEFAULT_WINDOW_SIZE.height;

  const hasSavedSize = saved && isFiniteNum(saved.width) && saved.width > 0 && isFiniteNum(saved.height) && saved.height > 0;
  const hasSavedPos = saved && isFiniteNum(saved.x) && isFiniteNum(saved.y);

  if (!hasSavedSize) {
    const width = Math.round(Math.min(defW, primary.width));
    const height = Math.round(Math.min(defH, primary.height));
    const x = Math.round(primary.x + (primary.width - width) / 2);
    const y = Math.round(primary.y + (primary.height - height) / 2);
    return { x, y, width, height, maximized: false };
  }

  let target = primary;
  if (hasSavedPos) {
    const rect = { x: saved.x, y: saved.y, width: saved.width, height: saved.height };
    let bestArea = 0;
    for (const wa of areas) {
      const area = intersectionArea(rect, wa);
      if (area > bestArea) {
        bestArea = area;
        target = wa;
      }
    }
  }

  const effMinW = Math.min(minW, target.width);
  const effMinH = Math.min(minH, target.height);
  const width = Math.round(Math.min(Math.max(saved.width, effMinW), target.width));
  const height = Math.round(Math.min(Math.max(saved.height, effMinH), target.height));

  let x;
  let y;
  if (hasSavedPos) {
    x = Math.round(Math.max(target.x, Math.min(saved.x, target.x + target.width - width)));
    y = Math.round(Math.max(target.y, Math.min(saved.y, target.y + target.height - height)));
  } else {
    x = Math.round(target.x + (target.width - width) / 2);
    y = Math.round(target.y + (target.height - height) / 2);
  }

  return { x, y, width, height, maximized: saved.maximized === true };
}

// 计算侧边胶囊位置与尺寸：始终根据 workArea 和固定尺寸重算，避免非整数 DPI 缩放下拿 getBounds() 加减导致的漂移
function computeSidebarBounds(
  workArea,
  { expanded = false, collapsedSize = { width: 44, height: 96 }, expandedWidth = SIDEBAR_EXPANDED_W, expandedHeight = SIDEBAR_EXPANDED_H } = {},
) {
  const wa =
    workArea && isFiniteNum(workArea.width) && isFiniteNum(workArea.height)
      ? workArea
      : { x: 0, y: 0, width: 1440, height: 900 };
  const width = Math.round(expanded ? expandedWidth : collapsedSize.width);
  const height = Math.round(
    expanded ? Math.min(expandedHeight, Math.max(320, wa.height - 80)) : collapsedSize.height,
  );
  const x = Math.round(wa.x + wa.width - width);
  const y = Math.round(wa.y + (wa.height - height) / 2);
  return { x, y, width, height };
}

function linkOf(url) {
  const s = stripQuotes(url);
  if (!/^zhongkong:/i.test(s)) return null;
  const i = s.indexOf('#');
  return i < 0 ? '' : s.slice(i + 1);
}

function findProtocolUrl(argv) {
  if (!Array.isArray(argv)) return null;
  for (const arg of argv) {
    const s = stripQuotes(arg);
    if (/^zhongkong:/i.test(s)) return s;
  }
  return null;
}

function selfCheckScriptName(platform = process.platform) {
  return platform === 'win32' ? '自检.cmd' : '自检.command';
}

module.exports = {
  IS_WIN,
  IS_MAC,
  DEFAULT_WINDOW_SIZE,
  SIDEBAR_EXPANDED_W,
  SIDEBAR_EXPANDED_H,
  readJsonFile,
  writeJsonFile,
  saveSidebarEnabled,
  validateZkHome,
  isValidZkHome,
  readHomeConfig,
  saveHomeConfig,
  resolveZkHome,
  expandWinEnvVars,
  parseRegPath,
  readWindowsRegPaths,
  mergeWinPath,
  windowsExtraBinDirs,
  buildWindowsServerEnv,
  findWindowsNode,
  parseNetstatListeningPids,
  titleBarOverlayForTheme,
  windowBgForTheme,
  clampWindowBounds,
  computeSidebarBounds,
  linkOf,
  findProtocolUrl,
  selfCheckScriptName,
};
