// Mac 通知：用「中控通知」小程序发（通知左边是中控 Mac 软件图标 mac/icon.png，右边附上发送者那个职位的头像小图，点开跳到中控）。
// 小程序的源码在 mac/notifier/，构建出来放 state/notifier/中控通知.app，旁边的 source.hash 记着它是按哪一版源码构建的。
// 没构建或源码变了：这一条先照旧用 osascript 发（没有头像、点开不跳），同时在后台构建一次（building.lock 挡住同时的第二次）。
// 命令行：node lib/notify.mjs send <标题> <正文> [--sender 职位id] [--subtitle 小标题] [--link 中控里的位置]（lib/core.mjs 的 macNotify 用它）；
//         node lib/notify.mjs build（手动构建）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ROLES } from './core.mjs';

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

// 职位现在的头像和圆形头像的裁切，规则和 app/server.mjs 的 roleAvatar 一样（页面上是哪张、怎么裁，这里就是哪张、怎么裁）：
// 选了头像库里的用库里的 face（配了近照 head 的用近照和它的裁切）；上传的图按 cover 加上下位置；没选的用背后那家工具的默认头像。返回 { file, crop, tint } 或 null
// 和 app/server.mjs 的 roleAvatar（页面上的头像）是同一套规则，改一处要两处一起改
export function roleFace(roleId, home = HOME) {
  const list = readJSON(path.join(home, 'roles.json'), null);
  const role = (Array.isArray(list) && list.length ? list : DEFAULT_ROLES).find((r) => r?.id === roleId);
  if (!role) return null;
  const dir = path.join(home, 'avatars');
  const library = readJSON(path.join(dir, 'library.json'), {}) || {};
  const entries = Object.entries(library).filter(([file, v]) => !file.startsWith('_') && v && fs.existsSync(path.join(dir, file)));
  const tint = /^#[0-9a-fA-F]{6}$/.test(role.color || '') ? role.color : '#7b8494';
  const from = ([file, v]) => {
    const head = v.head?.file && fs.existsSync(path.join(dir, path.basename(v.head.file))) ? v.head : null;
    return head
      ? { file: path.join(dir, path.basename(head.file)), crop: head.crop || ['cover', 50, 50], tint }
      : { file: path.join(dir, file), crop: v.face || ['cover', 50, 20], tint };
  };
  if (role.image) {
    const hit = entries.find(([file]) => file === role.image);
    if (hit) return from(hit);
    const own = path.basename(String(role.image));
    if (fs.existsSync(path.join(dir, own))) return { file: path.join(dir, own), crop: ['cover', 50, role.focus ?? 20], tint };
  }
  const d = entries.find(([, v]) => v.engine === role.engine) || entries[0];
  return d ? from(d) : null;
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
export function faceImage(roleId, { home = HOME, make = runMakeIcon } = {}) {
  const f = roleFace(roleId, home);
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
    fs.renameSync(tmp, out);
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

// 发一条通知。sender（职位 id）有头像就在右边附上；subtitle 小标题；link 点开后跳到中控的哪里（格式见 lib/core.mjs 的 pageLink）。
// 返回用了哪种方式：'app'（中控通知小程序）、'app-fallback'（小程序发不出去，比如通知权限被关了，这一条改用 osascript）
// 或 'osascript'（还没构建好）。home、launch、run、face、now 只给测试替换用。
export function notify(title, body, { sender, subtitle, link, home = HOME, launch = launchDetached, run = runApp, face = faceImage, now = Date.now() } = {}) {
  const t = clip(title, MAX.title);
  const b = clip(body, MAX.body);
  const s = clip(subtitle, MAX.subtitle);
  const p = paths(home);
  const hash = sourceHash(home);
  if (!hash) {
    launch(...osascript(t, b, s));
    return 'osascript';
  }
  if (isBuilt(p, hash)) {
    let image = null;
    if (sender) try { image = face(String(sender), { home }); } catch {}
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

// 命令行参数：前两个不带名字的是标题和正文，--sender、--subtitle、--link 各跟一个值
export function parseSend(argv) {
  const named = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(sender|subtitle|link)$/.exec(argv[i]);
    if (m && i + 1 < argv.length) named[m[1]] = argv[++i];
    else pos.push(argv[i]);
  }
  return { title: pos[0], body: pos[1], ...named };
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'send') {
    const { title, body, ...opts } = parseSend(rest);
    notify(title, body, opts);
  } else if (cmd === 'build') process.exitCode = build(HOME, { locked: rest.includes('--locked') }) ? 0 : 1;
  else {
    console.error('用法：node lib/notify.mjs send <标题> <正文> [--sender 职位id] [--subtitle 小标题] [--link 中控里的位置] | build');
    process.exitCode = 1;
  }
}
