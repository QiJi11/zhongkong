// Mac 通知：已构建就用「中控通知」小程序，没构建或过期就退回 osascript 并在后台只构建一次。不真的构建、不弹通知。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, notify, sourceHash, roleFace, faceImage, parseSend } from '../lib/notify.mjs';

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
  const faces = [];
  const send = (title, body, now = Date.now(), opts = {}) => notify(title, body, { home, now, ...opts,
    launch: (cmd, args) => calls.push({ cmd, args }), run: (cmd, args) => (runs.push({ cmd, args }), exit),
    face: (id) => (faces.push(id), id === 'nobody' ? null : `/faces/${id}.png`) });
  const built = () => {
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(out, 'source.hash'), sourceHash(home) + '\n');
  };
  return { home, src, out, exe, calls, runs, faces, send, built, fail: (code) => (exit = code) };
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

test('标题截短；正文整段交给系统（系统通知自己能展开），只挡极端长的；空值不出错', (t) => {
  const s = setup(t);
  s.built();
  s.send('标'.repeat(200), '文'.repeat(300));
  assert.deepEqual(s.runs[0].args.map((a) => a.length), [120, 300]);
  s.send('标', '文'.repeat(5000));
  assert.equal(s.runs[1].args[1].length, 4000);
  s.send(undefined, null);
  assert.deepEqual(s.runs[2].args, ['', '']);
});

test('带上发送者、小标题和链接：小程序收到头像小图、小标题和链接；没有头像的不附图', (t) => {
  const s = setup(t);
  s.built();
  assert.equal(s.send('中控 · 文案高手写完了「报表文案」', '写顺了', undefined, { sender: 'copywriter', subtitle: '小标题', link: 'project=%E4%B8%AD%E6%8E%A7&view=now' }), 'app');
  assert.deepEqual(s.runs[0].args, ['中控 · 文案高手写完了「报表文案」', '写顺了', '--subtitle', '小标题', '--image', '/faces/copywriter.png', '--link', 'project=%E4%B8%AD%E6%8E%A7&view=now']);
  s.send('标题', '正文', undefined, { sender: 'nobody', link: 'job=cx-1' });
  assert.deepEqual(s.runs[1].args, ['标题', '正文', '--link', 'job=cx-1']);
  s.send('标题', '正文');
  assert.deepEqual(s.runs[2].args, ['标题', '正文']);
  assert.deepEqual(s.faces, ['copywriter', 'nobody']);
});

test('退回 osascript 时带上小标题（没有小标题就不写）', (t) => {
  const s = setup(t);
  s.send('标题', '正文', undefined, { subtitle: '中控', sender: 'copywriter', link: 'job=cx-1' });
  const [osa] = s.calls.filter((c) => c.cmd === 'osascript');
  assert.ok(osa.args.join(' ').includes('subtitle (item 3 of argv)'));
  assert.deepEqual(osa.args.slice(-3), ['标题', '正文', '中控']);
  assert.deepEqual(s.faces, [], '还没构建好时不做头像小图');
  s.send('标题', '正文');
  const second = s.calls.filter((c) => c.cmd === 'osascript')[1];
  assert.ok(!second.args.join(' ').includes('subtitle'));
  assert.deepEqual(second.args.slice(-2), ['标题', '正文']);
});

test('命令行：前两个不带名字的是标题和正文，--sender、--engine、--subtitle、--link 各跟一个值', () => {
  assert.deepEqual(parseSend(['标题', '正文', '--sender', 'temp', '--engine', 'gemini']),
    { title: '标题', body: '正文', sender: 'temp', engine: 'gemini' });
  assert.deepEqual(parseSend(['标题', '正文', '--sender', 'copywriter', '--link', 'project=中控&view=now']),
    { title: '标题', body: '正文', sender: 'copywriter', link: 'project=中控&view=now' });
  assert.deepEqual(parseSend(['--subtitle', '小', '标题']), { title: '标题', body: undefined, subtitle: '小' });
  assert.deepEqual(parseSend(['标题']), { title: '标题', body: undefined });
});

// 职位头像：和页面上（app/server.mjs 的 roleAvatar）同一张图、同一个裁切
function avatarHome(t, roles) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-face-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'avatars');
  fs.mkdirSync(dir);
  for (const f of ['ai-claude.webp', 'ai-gemini.webp', 'ai-chatgpt.webp', 'role-r1-1.png']) fs.writeFileSync(path.join(dir, f), f);
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify({
    _说明: '不是图',
    'ai-claude.webp': { engine: 'claude', face: [292, 45, 3] },
    'ai-gemini.webp': { engine: 'gemini', face: [310, 48, 8] },
    'ai-chatgpt.webp': { engine: 'codex' },
    'ai-missing.webp': { face: [1, 2, 3] },
  }));
  fs.mkdirSync(path.join(home, 'mac', 'notifier'), { recursive: true });
  fs.writeFileSync(path.join(home, 'mac', 'notifier', 'icon.swift'), '画法 1');
  if (roles) fs.writeFileSync(path.join(home, 'roles.json'), JSON.stringify(roles));
  return { home, dir };
}

test('职位头像小图用哪张图、怎么裁：选了库里的用库里的 face，上传的按 cover 加上下位置，没选的用那家工具的默认头像', (t) => {
  const { home, dir } = avatarHome(t, [
    { id: 'a', engine: 'gemini', color: '#8a4fd1' },
    { id: 'b', engine: 'claude', image: 'ai-gemini.webp', imagePicked: true, color: 'red' },
    { id: 'c', engine: 'claude', image: 'role-r1-1.png', focus: 35, color: '#123456' },
    { id: 'd', engine: 'codex', image: 'ai-missing.webp' },
    { id: 'e', engine: 'claude', image: 'role-r1-1.png' },
  ]);
  assert.deepEqual(roleFace('a', home), { file: path.join(dir, 'ai-gemini.webp'), crop: [310, 48, 8], tint: '#8a4fd1' });
  assert.deepEqual(roleFace('b', home), { file: path.join(dir, 'ai-gemini.webp'), crop: [310, 48, 8], tint: '#7b8494' });
  assert.deepEqual(roleFace('c', home), { file: path.join(dir, 'role-r1-1.png'), crop: ['cover', 50, 35], tint: '#123456' });
  assert.deepEqual(roleFace('d', home), { file: path.join(dir, 'ai-chatgpt.webp'), crop: ['cover', 50, 20], tint: '#7b8494' }, '选的图不在了：用默认头像');
  assert.deepEqual(roleFace('e', home).crop, ['cover', 50, 20]);
  assert.equal(roleFace('nobody', home), null);
});

test('库里的图配了近照（head）：小图用近照和它的裁切；近照文件不在了就退回原图和 face', (t) => {
  const { home, dir } = avatarHome(t, [
    { id: 'a', engine: 'claude', image: 'ai-claude.webp' },
    { id: 'b', engine: 'gemini', image: 'ai-gemini.webp' },
  ]);
  const lib = JSON.parse(fs.readFileSync(path.join(dir, 'library.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'ai-claude-head.webp'), 'head');
  lib['ai-claude.webp'].head = { file: 'ai-claude-head.webp', crop: [100, 50, 40] };
  lib['ai-gemini.webp'].head = { file: 'ai-gemini-head.webp', crop: [100, 50, 40] };
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(lib));
  assert.deepEqual(roleFace('a', home), { file: path.join(dir, 'ai-claude-head.webp'), crop: [100, 50, 40], tint: '#7b8494' });
  assert.deepEqual(roleFace('b', home), { file: path.join(dir, 'ai-gemini.webp'), crop: [310, 48, 8], tint: '#7b8494' });
});

test('没有职位表时按默认职位表找', (t) => {
  const { home } = avatarHome(t);
  assert.equal(roleFace('copywriter', home).file.endsWith('ai-gemini.webp'), true);
  assert.equal(roleFace('copywriter', home).tint, '#8a4fd1');
});

test('头像小图按图和裁切缓存：没变不重做，换了头像或裁切就重做；做不出来不附图', (t) => {
  const roles = [{ id: 'a', engine: 'gemini', color: '#8a4fd1' }];
  const { home, dir } = avatarHome(t, roles);
  const made = [];
  const make = (exe, args) => {
    made.push(args);
    fs.writeFileSync(args.at(-1), 'png');
    return true;
  };
  const first = faceImage('a', { home, make });
  assert.ok(first.startsWith(path.join(home, 'state', 'notifier', 'faces')));
  assert.ok(fs.existsSync(first));
  assert.equal(made.length, 1);
  assert.equal(made[0][0], 'face');
  assert.deepEqual(made[0].slice(1, 6), [path.join(dir, 'ai-gemini.webp'), '310', '48', '8', '#8a4fd1']);
  assert.equal(faceImage('a', { home, make }), first);
  assert.equal(made.length, 1, '没变不重做');

  fs.writeFileSync(path.join(home, 'roles.json'), JSON.stringify([{ ...roles[0], image: 'role-r1-1.png', focus: 40 }]));
  const second = faceImage('a', { home, make });
  assert.notEqual(second, first);
  assert.deepEqual(made[1].slice(1, 6), [path.join(dir, 'role-r1-1.png'), 'cover', '50', '40', '#8a4fd1']);

  fs.writeFileSync(path.join(home, 'roles.json'), JSON.stringify([{ ...roles[0], color: '#000000' }]));
  assert.equal(faceImage('a', { home, make: () => false }), null);
  assert.deepEqual(fs.readdirSync(path.join(home, 'state', 'notifier', 'faces')).filter((f) => f.startsWith('.')), [], '做失败的临时文件不留');
  assert.equal(faceImage('nobody', { home, make }), null);
});

test('通知小程序打包脚本引用 mac/icon.png 生成 AppIcon.icns，Info.plist 配好图标且换图会触发重建', (t) => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const buildSh = fs.readFileSync(path.join(repo, 'mac', 'notifier', 'build.sh'), 'utf8');
  const plist = fs.readFileSync(path.join(repo, 'mac', 'notifier', 'Info.plist'), 'utf8');
  const iconSwift = fs.readFileSync(path.join(repo, 'mac', 'notifier', 'icon.swift'), 'utf8');

  assert.ok(fs.existsSync(path.join(repo, 'mac', 'icon.png')), 'mac/icon.png 存在');
  assert.match(buildSh, /mac\/icon\.png/, 'build.sh 应引用 mac/icon.png');
  assert.match(buildSh, /iconutil\s+-c\s+icns[\s\S]*AppIcon\.icns/, 'build.sh 应生成 AppIcon.icns');
  assert.match(plist, /<key>CFBundleIconFile<\/key>\s*<string>AppIcon<\/string>/, 'Info.plist 应指向 AppIcon');
  assert.match(iconSwift, /args\[1\] == "app"/, 'icon.swift 应支持从应用图标 png 生成 1024 图标');

  // 替换 mac/icon.png 内容会使 sourceHash 变化并触发重建
  const s = setup(t);
  fs.writeFileSync(path.join(s.home, 'mac', 'icon.png'), 'icon-v1');
  s.built();
  assert.equal(s.send('中控', '版本一'), 'app');
  fs.writeFileSync(path.join(s.home, 'mac', 'icon.png'), 'icon-v2');
  assert.equal(s.send('中控', '版本二'), 'osascript');
  assert.equal(s.calls.filter(isBuild).length, 1);
});

test('sourceHash 为 null（图标和头像都不在，或缺少源码）时：直接用 osascript 发通知，不抢锁不构建，build() 提前返回不跑 build.sh', (t) => {
  const s = setup(t);
  const marker = path.join(s.home, 'build-sh-ran');
  fs.writeFileSync(path.join(s.src, 'build.sh'), `#!/bin/bash\ntouch ${JSON.stringify(marker)}\nexit 0\n`);
  // 去掉默认头像，且没有 mac/icon.png
  fs.rmSync(path.join(s.home, 'avatars', 'ai-claude.webp'));
  assert.equal(sourceHash(s.home), null);

  assert.equal(s.send('中控', '无图通知'), 'osascript');
  assert.equal(s.calls.filter((c) => c.cmd === 'osascript').length, 1);
  assert.equal(s.calls.filter(isBuild).length, 0, 'sourceHash 为 null 时不应拉起构建');
  assert.equal(fs.existsSync(path.join(s.out, 'building.lock')), false, 'sourceHash 为 null 时不应抢构建锁');

  assert.equal(build(s.home), false, 'build() 遇到 null hash 应提前返回 false');
  assert.equal(fs.existsSync(marker), false, 'build() 遇到 null hash 不应执行 build.sh');
  assert.equal(fs.existsSync(path.join(s.out, 'building.lock')), false, 'build() 遇到 null hash 不应创建锁文件');

  // 源码缺文件时同样不抢锁、不构建
  const s2 = setup(t);
  const marker2 = path.join(s2.home, 'build-sh-ran-2');
  fs.writeFileSync(path.join(s2.src, 'build.sh'), `#!/bin/bash\ntouch ${JSON.stringify(marker2)}\nexit 0\n`);
  fs.rmSync(path.join(s2.src, 'main.swift'));
  assert.equal(sourceHash(s2.home), null);
  assert.equal(s2.send('中控', '缺源码'), 'osascript');
  assert.equal(s2.calls.filter(isBuild).length, 0);
  assert.equal(fs.existsSync(path.join(s2.out, 'building.lock')), false);
  assert.equal(build(s2.home), false);
  assert.equal(fs.existsSync(marker2), false);
});
