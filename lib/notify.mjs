// Mac 通知：用「中控通知」小程序发（通知左边是 AI 娘的图标）。
// 小程序的源码在 mac/notifier/，构建出来放 state/notifier/中控通知.app，旁边的 source.hash 记着它是按哪一版源码构建的。
// 没构建或源码变了：这一条先照旧用 osascript 发，同时在后台构建一次（building.lock 挡住同时的第二次）。
// 命令行：node lib/notify.mjs send <标题> <正文>（lib/core.mjs 的 macNotify 用它）；node lib/notify.mjs build（手动构建）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HOME = path.resolve(path.dirname(SELF), '..');
const FACE = 'ai-claude.webp'; // 用哪张头像当图标
const SOURCES = ['main.swift', 'icon.swift', 'Info.plist', 'build.sh'];
const LOCK_STALE_MS = 5 * 60 * 1000; // 构建标记超过这么久还在，算上次构建失败或中断，可以再来

function paths(home) {
  const src = path.join(home, 'mac', 'notifier');
  const out = path.join(home, 'state', 'notifier');
  const app = path.join(out, '中控通知.app');
  return {
    src, out, app,
    avatars: path.join(home, 'avatars'),
    exe: path.join(app, 'Contents', 'MacOS', 'zhongkong-notify'),
    hash: path.join(out, 'source.hash'),
    lock: path.join(out, 'building.lock'),
    buildLog: path.join(out, 'build.log'),
    errorLog: path.join(out, 'notify-errors.log'),
  };
}

// 源码 + 头像图 + 头像的裁切位置，任何一样变了都要重建
export function sourceHash(home = HOME) {
  const p = paths(home);
  const h = crypto.createHash('sha256');
  try {
    for (const f of SOURCES) h.update(f).update(fs.readFileSync(path.join(p.src, f)));
    h.update(fs.readFileSync(path.join(p.avatars, FACE)));
    const library = JSON.parse(fs.readFileSync(path.join(p.avatars, 'library.json'), 'utf8'));
    h.update(JSON.stringify(library[FACE]?.face ?? null));
  } catch {
    return null;
  }
  return h.digest('hex');
}

function isBuilt(p, home) {
  if (!fs.existsSync(p.exe)) return false;
  let stamp;
  try { stamp = fs.readFileSync(p.hash, 'utf8').trim(); } catch { return false; }
  return stamp === sourceHash(home);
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
const osascript = (t, b) => ['osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', t, b]];

// 发一条通知。返回用了哪种方式：'app'（中控通知小程序）、'app-fallback'（小程序发不出去，比如通知权限被关了，这一条改用 osascript）
// 或 'osascript'（还没构建好）。home、launch、run、now 只给测试替换用。
export function notify(title, body, { home = HOME, launch = launchDetached, run = runApp, now = Date.now() } = {}) {
  const t = String(title ?? '').slice(0, 120);
  const b = String(body ?? '').slice(0, 240);
  const p = paths(home);
  if (isBuilt(p, home)) {
    if (run(p.exe, [t, b], p.errorLog) === 0) return 'app';
    launch(...osascript(t, b));
    return 'app-fallback';
  }
  launch(...osascript(t, b));
  if (takeLock(p, now)) launch(process.execPath, [path.join(home, 'lib', 'notify.mjs'), 'build', '--locked'], p.buildLog);
  return 'osascript';
}

// 构建小程序（同步，要一会儿）。成功才写 source.hash 并去掉构建标记；失败留着标记，过几分钟才会再试。
export function build(home = HOME, { locked = false } = {}) {
  const p = paths(home);
  if (!locked && !takeLock(p, Date.now())) {
    console.error('已经有一次构建在跑，等它做完。');
    return false;
  }
  console.log(`${new Date().toLocaleString('zh-CN')} 开始构建中控通知`);
  const hash = sourceHash(home);
  const r = spawnSync('/bin/bash', [path.join(p.src, 'build.sh'), p.app, p.avatars, FACE], { stdio: 'inherit' });
  if (r.status !== 0 || !hash) {
    console.error(`构建失败${r.error ? '：' + r.error.message : ''}${hash ? '' : '：源码或头像缺了文件'}`);
    return false;
  }
  fs.writeFileSync(p.hash, hash + '\n');
  try { fs.unlinkSync(p.lock); } catch {}
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === 'send') notify(rest[0], rest[1]);
  else if (cmd === 'build') process.exitCode = build(HOME, { locked: rest.includes('--locked') }) ? 0 : 1;
  else {
    console.error('用法：node lib/notify.mjs send <标题> <正文> | build');
    process.exitCode = 1;
  }
}
