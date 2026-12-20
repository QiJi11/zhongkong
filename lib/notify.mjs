// Mac 通知：用「中控通知」小程序发（通知左边是中控 Mac 软件图标 mac/icon.png，右边附上发送者那个职位的头像小图，点开跳到中控）。
// 小程序的源码在 mac/notifier/，构建出来放 state/notifier/中控通知.app，旁边的 source.hash 记着它是按哪一版源码构建的。
// 没构建或源码变了：这一条先照旧用 osascript 发（没有头像、点开不跳），同时在后台构建一次（building.lock 挡住同时的第二次）。
// 命令行：node lib/notify.mjs send <标题> <正文> [--sender 职位id] [--engine 实际工具] [--subtitle 小标题] [--link 中控里的位置]（lib/core.mjs 的 macNotify 用它）；
//         node lib/notify.mjs build（手动构建）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { platformName, powershellArgs, powershellCommand, renameRetry, samePath, spawn, spawnSync } from './platform.mjs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROLES, avatarLibrary, roleImage } from './core.mjs';

const SELF = fileURLToPath(import.meta.url);
const HOME = path.resolve(path.dirname(SELF), '..');
const FACE = 'ai-claude.webp'; // 用哪张头像当小程序的图标
const SOURCES = ['main.swift', 'icon.swift', 'Info.plist', 'build.sh'];
const LOCK_STALE_MS = 5 * 60 * 1000; // 构建标记超过这么久还在，算上次构建失败或中断，可以再来
const MAX = { title: 120, subtitle: 120, body: 4000 }; // 正文给足：长内容整段交给系统，系统通知自己能展开

function paths(home) {
  const src = path.join(home, 'mac', 'notifier');
  const out = path.join(home, 'state', 'notifier');
  const app = path.join(out, '中控通知.app');
  return {
    src, out, app,
    icon: path.join(home, 'mac', 'icon.png'), // 通知左边的小程序图标（中控 Mac 软件自己的图标）
    avatars: path.join(home, 'avatars'),
    exe: path.join(app, 'Contents', 'MacOS', 'zhongkong-notify'),
    makeIcon: path.join(out, 'make-icon'), // 做图标、裁头像小图的工具，和小程序一起构建
    faces: path.join(out, 'faces'), // 头像小图的缓存
    hash: path.join(out, 'source.hash'),
    lock: path.join(out, 'building.lock'),
    buildLog: path.join(out, 'build.log'),
    errorLog: path.join(out, 'notify-errors.log'),
  };
}

const readJSON = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};

// 源码 + 应用图标（mac/icon.png）+ 头像裁切，任何一样变了都要重建
export function sourceHash(home = HOME) {
  const p = paths(home);
  const h = crypto.createHash('sha256');
  try {
    for (const f of SOURCES) h.update(f).update(fs.readFileSync(path.join(p.src, f)));
    const hasIcon = fs.existsSync(p.icon);
    const facePath = path.join(p.avatars, FACE);
    const hasFace = fs.existsSync(facePath);
    if (!hasIcon && !hasFace) return null;
    if (hasIcon) h.update('mac/icon.png').update(fs.readFileSync(p.icon));
    if (hasFace) h.update(fs.readFileSync(facePath));
    const libPath = path.join(p.avatars, 'library.json');
    if (fs.existsSync(libPath)) {
      const library = JSON.parse(fs.readFileSync(libPath, 'utf8'));
      h.update(JSON.stringify(library[FACE]?.face ?? null));
    }
  } catch {
    return null;
  }
  return h.digest('hex');
}

function isBuilt(p, hash) {
  if (!hash || !fs.existsSync(p.exe)) return false;
  let stamp;
  try { stamp = fs.readFileSync(p.hash, 'utf8').trim(); } catch { return false; }
  return stamp === hash;
}

// 与页面共用 roleImage，外派任务按实际工具取图，圆头像优先用近照。
export function roleFace(roleId, home = HOME, engine) {
  const list = readJSON(path.join(home, 'roles.json'), null);
  const roles = Array.isArray(list) && list.length ? list : DEFAULT_ROLES;
  const role = roles.find((r) => r?.id === roleId) || (roleId === 'temp' && engine ? { id: 'temp' } : null);
  if (!role) return null;
  const dir = path.join(home, 'avatars');
  const av = roleImage(role, avatarLibrary(dir), { dir, engine });
  if (!av) return null;
  const tint = /^#[0-9a-fA-F]{6}$/.test(role.color || '') ? role.color : '#7b8494';
  return { file: path.join(dir, av.faceFile), crop: av.crop.face, tint };
}

function runMakeIcon(exe, args, log) {
  if (!fs.existsSync(exe)) return false;
  let fd = 'ignore';
  try { if (log) fd = fs.openSync(log, 'a'); } catch {}
  let ok = false;
  try { ok = spawnSync(exe, args, { stdio: ['ignore', 'ignore', fd], timeout: 15000 }).status === 0; } catch {}
  if (typeof fd === 'number') fs.closeSync(fd);
  return ok;
}

// 这个职位的圆形头像小图（256×256 透明底的 png，底色和页面上的圆形头像一样）。按图、裁切、底色和画法算哈希当文件名，
// 都没变就用缓存。做不出来返回 null（照样发通知，只是不附图）。make 只给测试替换用
export function faceImage(roleId, { home = HOME, engine, make = runMakeIcon } = {}) {
  const f = roleFace(roleId, home, engine);
  if (!f) return null;
  const p = paths(home);
  let key;
  try {
    key = crypto.createHash('sha256').update(fs.readFileSync(f.file)).update(JSON.stringify([f.crop, f.tint]))
      .update(fs.readFileSync(path.join(p.src, 'icon.swift'))).digest('hex').slice(0, 24);
  } catch {
    return null;
  }
  const out = path.join(p.faces, key + '.png');
  if (fs.existsSync(out)) return out;
  try {
    fs.mkdirSync(p.faces, { recursive: true });
    const tmp = path.join(p.faces, `.${key}-${process.pid}.png`);
    if (!make(p.makeIcon, ['face', f.file, ...f.crop.map(String), f.tint, tmp], p.errorLog) || !fs.existsSync(tmp)) {
      fs.rmSync(tmp, { force: true });
      return null;
    }
    renameRetry(tmp, out);
    return out;
  } catch {
    return null;
  }
}

// 抢构建标记：抢到返回真；别人正在构建（标记还新）返回假
function takeLock(p, now) {
  fs.mkdirSync(p.out, { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(p.lock, String(now), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') return false;
      let since = 0;
      try { since = Number(fs.readFileSync(p.lock, 'utf8')) || fs.statSync(p.lock).mtimeMs; } catch {}
      if (now - since < LOCK_STALE_MS) return false;
      try { fs.unlinkSync(p.lock); } catch {}
    }
  }
  return false;
}

// 后台启动，不等它；log 有值就把输出追加进去
function launchDetached(cmd, args, log) {
  let fd = 'ignore';
  try { if (log) fd = fs.openSync(log, 'a'); } catch {}
  try { spawn(cmd, args, { stdio: ['ignore', fd, fd], detached: true }).unref(); } catch {}
  if (typeof fd === 'number') fs.closeSync(fd);
}

// 等小程序发完，返回它的退出码（发不出去时它往 errorLog 写原因）。不设时限：第一次要权限时它在等用户点，杀掉它系统会当成「不允许」
function runApp(exe, args, log) {
  let fd = 'ignore';
  try { if (log) fd = fs.openSync(log, 'a'); } catch {}
  let status = 1;
  try { status = spawnSync(exe, args, { stdio: ['ignore', 'ignore', fd] }).status ?? 1; } catch {}
  if (typeof fd === 'number') fs.closeSync(fd);
  return status;
}
const osascript = (t, b, s) => ['osascript', ['-e', 'on run argv', '-e',
  `display notification (item 2 of argv) with title (item 1 of argv)${s ? ' subtitle (item 3 of argv)' : ''}`, '-e', 'end run', t, b, ...(s ? [s] : [])]];

const clip = (v, n) => String(v ?? '').slice(0, n);

const isValidPort = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
};

// 与 core.mjs 的 loadConfig 层级一致：state/detected.json ← config.json ← state/settings.json ← ZK_PORT
export function winNotifyPort(home = HOME, env = process.env) {
  const fromEnv = isValidPort(env?.ZK_PORT);
  if (fromEnv) return fromEnv;
  let port = 7788;
  for (const file of [
    path.join(home, 'state', 'detected.json'),
    path.join(home, 'config.json'),
    path.join(home, 'state', 'settings.json'),
  ]) {
    const p = isValidPort(readJSON(file, null)?.port);
    if (p) port = p;
  }
  return port;
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function isAllowedNotifyUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  if (/^zhongkong:\/\/open(?:#[^\s<>"'\x00-\x1f]*)?$/.test(url)) return true;
  const m = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/(?:#[^\s<>"'\x00-\x1f]*)?$/.exec(url);
  if (!m) return false;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function encodeFragment(raw) {
  const s = String(raw ?? '').replace(/^#/, '').replace(/[\r\n\x00-\x1f]/g, '');
  if (!s) return '';
  return s.replace(/%[0-9A-Fa-f]{2}|[\uD800-\uDBFF][\uDC00-\uDFFF]|[^A-Za-z0-9\-_.~&=+!*,;:@/?()]/g, (m) => {
    if (m.length === 3 && m[0] === '%') return m;
    return encodeURIComponent(m).replace(/'/g, '%27');
  });
}

export function resolveWinNotifyUrl(link, { appInstalled = false, port = 7788 } = {}) {
  const validPort = isValidPort(port) || 7788;
  const fragment = encodeFragment(link);
  const hash = fragment ? `#${fragment}` : '';
  const candidate = appInstalled ? `zhongkong://open${hash}` : `http://127.0.0.1:${validPort}/${hash}`;
  return isAllowedNotifyUrl(candidate) ? candidate : `http://127.0.0.1:${validPort}/`;
}

export function buildToastXml({ title = '', body = '', subtitle = '', url = '', iconPath = '' } = {}) {
  const escTitle = escapeXml(title);
  const escSubtitle = escapeXml(subtitle);
  const escBody = escapeXml(body);
  let textNodes = `<text>${escTitle}</text>`;
  if (escSubtitle) textNodes += `<text>${escSubtitle}</text>`;
  if (escBody) textNodes += `<text>${escBody}</text>`;
  const imageNode = iconPath ? `<image placement="appLogoOverride" src="${escapeXml(iconPath)}" />` : '';
  const toastAttrs = url && isAllowedNotifyUrl(url) ? ` activationType="protocol" launch="${escapeXml(url)}"` : '';
  return `<toast${toastAttrs}><visual><binding template="ToastGeneric">${textNodes}${imageNode}</binding></visual></toast>`;
}

export function parseToastResult(status, stdout, stderr) {
  const cleanOut = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  const cleanErr = String(stderr ?? '').replace(/^\uFEFF/, '').trim();
  let data = null;
  if (cleanOut) {
    try {
      const parsed = JSON.parse(cleanOut);
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch {}
  }
  if (status === 0 && data?.ok === true) {
    return { ok: true, status: 'toast', url: typeof data.url === 'string' ? data.url : '' };
  }
  const reason = (typeof data?.reason === 'string' && data.reason.trim()) || cleanErr || `通知发送失败（退出码 ${status ?? '未知'}）`;
  if (data?.status === 'disabled' || status === 2) {
    return { ok: false, status: 'toast-disabled', reason };
  }
  return { ok: false, status: 'toast-failed', reason };
}

function appendErrorLog(log, title, reason) {
  if (!log) return;
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    fs.appendFileSync(log, `${stamp} 「${title}」没发出去：${reason}\n`);
  } catch {}
}

function runWinToast(payload, home, log, onError) {
  const script = path.join(home, 'lib', 'win', 'toast.ps1');
  if (!fs.existsSync(script)) {
    const reason = `找不到 Windows 通知脚本：${script}`;
    appendErrorLog(log, payload.title, reason);
    onError?.(reason);
    return { ok: false, status: 'toast-failed', reason };
  }
  let res;
  try {
    res = spawnSync(powershellCommand(), powershellArgs(script), {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 15000,
    });
  } catch (e) {
    const reason = `启动 PowerShell 失败：${e.message}`;
    appendErrorLog(log, payload.title, reason);
    onError?.(reason);
    return { ok: false, status: 'toast-failed', reason };
  }
  const stderr = res.error ? res.error.message : res.stderr;
  const parsed = parseToastResult(res.status, res.stdout, stderr);
  if (!parsed.ok) {
    appendErrorLog(log, payload.title, parsed.reason);
    onError?.(parsed.reason);
  }
  return parsed;
}

// 发一条通知。sender（职位 id）有头像就在右边附上；subtitle 小标题；link 点开后跳到中控的哪里（格式见 lib/core.mjs 的 pageLink）。
// Mac 返回 'app'（中控通知小程序）、'app-fallback'（小程序发不出去，改用 osascript）或 'osascript'（还没构建好）；
// Windows 返回 'toast'、'toast-disabled'（系统设置里关了通知）或 'toast-failed'。
// home、launch、run、face、now、platform、runWin、onError 只给测试/CLI 用。
export function notify(title, body, { sender, engine, subtitle, link, home = HOME, launch = launchDetached, run = runApp, face = faceImage, now = Date.now(), platform = platformName(), runWin = runWinToast, onError } = {}) {
  const t = clip(title, MAX.title);
  const b = clip(body, MAX.body);
  const s = clip(subtitle, MAX.subtitle);
  const p = paths(home);
  if (platform === 'win') {
    const payload = {
      title: t,
      body: b,
      subtitle: s,
      link: link ? String(link) : '',
      port: winNotifyPort(home),
      icon: fs.existsSync(p.icon) ? p.icon : '',
    };
    const res = runWin(payload, home, p.errorLog, onError);
    if (res && typeof res === 'object') {
      if (!res.ok && res.reason && runWin !== runWinToast) {
        appendErrorLog(p.errorLog, t, res.reason);
        onError?.(res.reason);
      }
      return res.status || (res.ok ? 'toast' : 'toast-failed');
    }
    return res === 0 ? 'toast' : 'toast-failed';
  }
  const hash = sourceHash(home);
  if (!hash) {
    launch(...osascript(t, b, s));
    return 'osascript';
  }
  if (isBuilt(p, hash)) {
    let image = null;
    if (sender) try { image = face(String(sender), { home, engine }); } catch {}
    const args = [t, b];
    if (s) args.push('--subtitle', s);
    if (image) args.push('--image', image);
    if (link) args.push('--link', String(link));
    if (run(p.exe, args, p.errorLog) === 0) return 'app';
    launch(...osascript(t, b, s));
    return 'app-fallback';
  }
  launch(...osascript(t, b, s));
  if (takeLock(p, now)) launch(process.execPath, [path.join(home, 'lib', 'notify.mjs'), 'build', '--locked'], p.buildLog);
  return 'osascript';
}

// 构建小程序（同步，要一会儿）。成功才写 source.hash 并去掉构建标记；失败留着标记，过几分钟才会再试。
export function build(home = HOME, { locked = false } = {}) {
  const p = paths(home);
  const hash = sourceHash(home);
  if (!hash) {
    console.error('构建失败：源码、应用图标或头像缺了文件');
    if (locked) try { fs.unlinkSync(p.lock); } catch {}
    return false;
  }
  if (!locked && !takeLock(p, Date.now())) {
    console.error('已经有一次构建在跑，等它做完。');
    return false;
  }
  console.log(`${new Date().toLocaleString('zh-CN')} 开始构建中控通知`);
  const r = spawnSync('/bin/bash', [path.join(p.src, 'build.sh'), p.app, p.icon], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`构建失败${r.error ? '：' + r.error.message : ''}`);
    return false;
  }
  fs.writeFileSync(p.hash, hash + '\n');
  try { fs.unlinkSync(p.lock); } catch {}
  return true;
}

// 命令行参数：前两个不带名字的是标题和正文，--sender、--engine、--subtitle、--link 各跟一个值
export function parseSend(argv) {
  const named = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(sender|engine|subtitle|link)$/.exec(argv[i]);
    if (m && i + 1 < argv.length) named[m[1]] = argv[++i];
    else pos.push(argv[i]);
  }
  return { title: pos[0], body: pos[1], ...named };
}

if (process.argv[1] && samePath(path.resolve(process.argv[1]), SELF)) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'send') {
    const { title, body, ...opts } = parseSend(rest);
    const res = notify(title, body, { ...opts, onError: (msg) => console.error(msg) });
    if (res === 'toast-disabled') process.exitCode = 2;
    else if (res === 'toast-failed') process.exitCode = 1;
  } else if (cmd === 'build') process.exitCode = build(HOME, { locked: rest.includes('--locked') }) ? 0 : 1;
  else {
    console.error('用法：node lib/notify.mjs send <标题> <正文> [--sender 职位id] [--engine 实际工具] [--subtitle 小标题] [--link 中控里的位置] | build');
    process.exitCode = 1;
  }
}
