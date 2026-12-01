// Mac 通知：已构建就用「中控通知」小程序，没构建或过期就退回 osascript 并在后台只构建一次。不真的构建、不弹通知。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { notify, sourceHash } from '../lib/notify.mjs';

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-notify-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const src = path.join(home, 'mac', 'notifier');
  fs.mkdirSync(src, { recursive: true });
  for (const f of ['main.swift', 'icon.swift', 'Info.plist', 'build.sh']) fs.writeFileSync(path.join(src, f), f);
  fs.mkdirSync(path.join(home, 'avatars'));
  fs.writeFileSync(path.join(home, 'avatars', 'ai-claude.webp'), 'image');
  fs.writeFileSync(path.join(home, 'avatars', 'library.json'), JSON.stringify({ 'ai-claude.webp': { face: [292, 45, 3] } }));
  const out = path.join(home, 'state', 'notifier');
  const exe = path.join(out, '中控通知.app', 'Contents', 'MacOS', 'zhongkong-notify');
  const calls = [];
  const runs = [];
  let exit = 0;
  const send = (title, body, now = Date.now()) => notify(title, body, { home, now, launch: (cmd, args) => calls.push({ cmd, args }), run: (cmd, args) => (runs.push({ cmd, args }), exit) });
  const built = () => {
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(out, 'source.hash'), sourceHash(home) + '\n');
  };
  return { home, src, out, exe, calls, runs, send, built, fail: (code) => (exit = code) };
}

const isBuild = (c) => c.cmd === process.execPath && c.args.includes('build');

test('已构建而且和源码对得上：直接启动小程序，不构建', (t) => {
  const s = setup(t);
  s.built();
  assert.equal(s.send('中控', '做完了'), 'app');
  assert.deepEqual(s.runs, [{ cmd: s.exe, args: ['中控', '做完了'] }]);
  assert.deepEqual(s.calls, []);
});

test('小程序发不出去（比如通知权限被关了）：这一条改用 osascript，不丢', (t) => {
  const s = setup(t);
  s.built();
  s.fail(3);
  assert.equal(s.send('中控', '做完了'), 'app-fallback');
  assert.equal(s.runs.length, 1);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].cmd, 'osascript');
  assert.deepEqual(s.calls[0].args.slice(-2), ['中控', '做完了']);
});

test('没构建：这一条用 osascript 发，同时只启动一次构建', (t) => {
  const s = setup(t);
  assert.equal(s.send('一', '甲'), 'osascript');
  assert.equal(s.send('二', '乙'), 'osascript');
  const osa = s.calls.filter((c) => c.cmd === 'osascript');
  assert.equal(osa.length, 2);
  assert.deepEqual(osa[0].args.slice(-2), ['一', '甲']);
  const builds = s.calls.filter(isBuild);
  assert.equal(builds.length, 1);
  assert.deepEqual(builds[0].args, [path.join(s.home, 'lib', 'notify.mjs'), 'build', '--locked']);
  assert.ok(fs.existsSync(path.join(s.out, 'building.lock')));
});

test('源码或头像变了算过期：退回 osascript 并重建', (t) => {
  const s = setup(t);
  s.built();
  fs.writeFileSync(path.join(s.src, 'main.swift'), '改过了');
  assert.equal(s.send('中控', '一'), 'osascript');
  assert.equal(s.calls.filter(isBuild).length, 1);

  const s2 = setup(t);
  s2.built();
  fs.writeFileSync(path.join(s2.home, 'avatars', 'library.json'), JSON.stringify({ 'ai-claude.webp': { face: [300, 45, 3] } }));
  assert.equal(s2.send('中控', '一'), 'osascript');
});

test('构建标记超过几分钟算失效，可以再构建一次', (t) => {
  const s = setup(t);
  const start = Date.now();
  s.send('一', '', start);
  s.send('二', '', start + 60 * 1000);
  assert.equal(s.calls.filter(isBuild).length, 1);
  s.send('三', '', start + 6 * 60 * 1000);
  assert.equal(s.calls.filter(isBuild).length, 2);
});

test('标题和正文截短，空值不出错', (t) => {
  const s = setup(t);
  s.built();
  s.send('标'.repeat(200), '文'.repeat(300));
  assert.deepEqual(s.runs[0].args.map((a) => a.length), [120, 240]);
  s.send(undefined, null);
  assert.deepEqual(s.runs[1].args, ['', '']);
});
