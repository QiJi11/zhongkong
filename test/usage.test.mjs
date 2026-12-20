// Gemini 的额度：后台跑 agy usage --json 写 state/usage-gemini.json，平时只读这个文件；读失败写明原因、不盖掉旧数
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { platformName } from '../lib/platform.mjs';
import { api, fixture, writeCommand } from './fixture.mjs';

// 这台机器上真实的 Codex 会话记录不能影响测试
process.env.CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);

// agy 1.5.22 真实输出的样子：Gemini 一组，另有 agy 自己的第三方模型一组（要忽略）
const agyOutput = ({ short = 0.7882, long = 0.7966, shortReset = '2026-12-02T18:25:00Z', longReset = '2026-12-08T06:12:13Z' } = {}) => ({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        { name: 'Gemini Models', buckets: [
          { id: 'gemini-weekly', window: 'weekly', remaining_fraction: long, reset_time: longReset },
          { id: 'gemini-5h', window: '5h', remaining_fraction: short, reset_time: shortReset },
        ] },
        { name: 'Claude and GPT models', buckets: [
          { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.074, reset_time: '1970-01-01T00:00:00Z' },
          { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        ] },
      ],
    },
  },
});

// 假的 agy：body 是 node 代码；只认 usage --json 这两个参数
function fakeAgy(f, name, body) {
  const file = path.join(f.home, `fake-agy-${name}.mjs`);
  writeCommand(file, [
    "if (process.argv[2] !== 'usage' || process.argv[3] !== '--json') { console.error('wrong args: ' + process.argv.slice(2).join(' ')); process.exit(2); }",
    body,
  ].join('\n'));
  f.config({ gemini: { command: file } });
  return file;
}
const printJSON = (o) => `process.stdout.write(${JSON.stringify(JSON.stringify(o))});`;

async function load(f) {
  return import(pathToFileURL(path.join(f.home, 'lib/usage.mjs')));
}

test('读到 Antigravity 的额度：只认 Gemini 那一组，用量 = 1 - 剩余，engineUsage 和 /api/state 都有', async (t) => {
  const f = await fixture(t);
  const U = await load(f);
  assert.equal(U.geminiUsage(), null, '还没读过时是 null');
  fakeAgy(f, 'ok', printJSON(agyOutput()));
  const before = Date.now();
  await U.refreshGeminiUsage();
  const g = U.geminiUsage();
  assert.ok(g.updated >= before);
  assert.ok(Math.abs(g.short.used - 21.18) < 0.01, `5 小时用量 ${g.short.used}`);
  assert.ok(Math.abs(g.long.used - 20.34) < 0.01, `7 天用量 ${g.long.used}`);
  assert.equal(g.short.resetsAt, Date.parse('2026-12-02T18:25:00Z'));
  assert.equal(g.long.resetsAt, Date.parse('2026-12-08T06:12:13Z'));
  assert.equal(g.shortLabel, '5 小时');
  assert.equal(g.longLabel, '7 天');
  assert.equal(g.error, undefined);
  assert.ok(fs.existsSync(path.join(f.home, 'state/usage-gemini.json')));
  assert.deepEqual(U.engineUsage().gemini, g);

  const request = await api(f);
  const state = await request('/api/state');
  assert.equal(state.code, 200);
  assert.ok(Math.abs(state.body.usage.gemini.short.used - 21.18) < 0.01);
});

test('Antigravity 用到 90%：lowQuota 认得出来', async (t) => {
  const f = await fixture(t);
  const U = await load(f);
  fakeAgy(f, 'low', printJSON(agyOutput({ short: 0.1, shortReset: '2099-01-01T00:00:00Z' })));
  await U.refreshGeminiUsage();
  const low = U.lowQuota('gemini');
  assert.equal(low?.engine, 'gemini');
  assert.equal(low.used, 90);
  assert.equal(low.label, '5 小时');
  assert.equal(low.resetsAt, Date.parse('2099-01-01T00:00:00Z'));
});

test('恢复时间是 1970 年或读不出来时当没有', async (t) => {
  const f = await fixture(t);
  const U = await load(f);
  fakeAgy(f, 'epoch', printJSON(agyOutput({ shortReset: '1970-01-01T00:00:00Z', longReset: 'not a time' })));
  await U.refreshGeminiUsage();
  const g = U.geminiUsage();
  assert.equal(g.short.resetsAt, null);
  assert.equal(g.long.resetsAt, null);
  assert.ok(g.short.used > 21);
});

test('读失败写明原因，之前读到的数不被盖掉；再读成功就清掉原因', async (t) => {
  const f = await fixture(t);
  const U = await load(f);

  // 一次也没读到过：只有原因
  f.config({ gemini: { command: path.join(f.home, 'no-such-agy') } });
  await U.refreshGeminiUsage();
  let g = U.geminiUsage();
  assert.equal(g.error, '没装 Antigravity 命令行（agy）');
  assert.equal(g.short, null);
  assert.equal(g.updated, null);
  assert.ok(g.errorAt > 0);
  assert.equal(U.lowQuota('gemini'), null);

  fakeAgy(f, 'ok', printJSON(agyOutput()));
  await U.refreshGeminiUsage();
  const good = U.geminiUsage();
  assert.equal(good.error, undefined);

  const isWin = platformName() === 'win';
  const loginErr = isWin ? 'Antigravity 命令行没登录：在终端运行一次 agy login 登录' : 'Antigravity 命令行没登录：在终端运行一次 agy 登录';
  const parseErr = isWin
    ? '读不懂 agy usage 的输出，可能要升级 Antigravity 命令行'
    : '读不懂 agy usage 的输出，可能要升级命令行（agy update）';
  const cases = [
    ['missing', null, '没装 Antigravity 命令行（agy）'],
    ['login', "console.error('Error: you are not logged in. Please sign in first.'); process.exit(1);", loginErr],
    ['garbage', "console.log('hello, this is not json');", parseErr],
    ['nogroup', printJSON({ status: 'SUCCESS', command: { data: { groups: [{ name: 'Claude and GPT models', buckets: [] }] } } }), parseErr],
    ['boom', "console.error('boom: something broke'); process.exit(3);", '读额度失败：boom: something broke'],
  ];
  for (const [name, body, error] of cases) {
    if (body == null) f.config({ gemini: { command: path.join(f.home, 'no-such-agy') } });
    else fakeAgy(f, name, body);
    await U.refreshGeminiUsage();
    g = U.geminiUsage();
    assert.equal(g.error, error, name);
    assert.deepEqual(g.short, good.short, `${name}：旧数还在`);
    assert.deepEqual(g.long, good.long, `${name}：旧数还在`);
    assert.equal(g.updated, good.updated, `${name}：数据时间还是上次成功的`);
  }

  // 超时：假脚本一直不退出，用短超时测
  fakeAgy(f, 'slow', 'setTimeout(() => {}, 60000);');
  const t0 = Date.now();
  await U.refreshGeminiUsage({ timeout: 300 });
  assert.ok(Date.now() - t0 < 10000);
  g = U.geminiUsage();
  assert.equal(g.error, '读额度超时，稍后自动重试');
  assert.deepEqual(g.short, good.short);

  fakeAgy(f, 'ok2', printJSON(agyOutput({ short: 0.5 })));
  await U.refreshGeminiUsage();
  g = U.geminiUsage();
  assert.equal(g.error, undefined);
  assert.equal(g.errorAt, undefined);
  assert.equal(g.short.used, 50);
});

test('同一时间只跑一个刷新', async (t) => {
  const f = await fixture(t);
  const U = await load(f);
  const count = path.join(f.home, 'runs.txt');
  fakeAgy(f, 'count', `require('node:fs').appendFileSync(${JSON.stringify(count)}, 'x'); setTimeout(() => { ${printJSON(agyOutput())} }, 200);`);
  const a = U.refreshGeminiUsage();
  const b = U.refreshGeminiUsage();
  assert.equal(a, b);
  await Promise.all([a, b]);
  assert.equal(fs.readFileSync(count, 'utf8'), 'x');
});

test('命令拉起的子进程一直占着输出管道：照样按时收尾报超时，之后还能再读', async (t) => {
  const f = await fixture(t);
  const U = await load(f);
  // 拉起一个继承输出管道的后台子进程，自己也不退出（超时后杀掉它；管道由 execFile 关掉，另有 timeout + 5 秒的兜底定时器）
  fakeAgy(f, 'stuck', [
    "const { spawn } = require('node:child_process');",
    "const kid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });",
    "require('node:fs').writeFileSync(process.argv[1] + '.pid', String(kid.pid));",
    'kid.unref();',
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  t.after(() => {
    try {
      process.kill(Number(fs.readFileSync(path.join(f.home, 'fake-agy-stuck.mjs.pid'), 'utf8')), 'SIGKILL');
    } catch {}
  });
  const started = Date.now();
  const g = await U.refreshGeminiUsage({ timeout: 200 });
  assert.equal(g.error, '读额度超时，稍后自动重试');
  assert.ok(Date.now() - started < 8000, `用了 ${Date.now() - started} 毫秒`);
  // 收尾以后能再跑下一次
  fakeAgy(f, 'ok', printJSON(agyOutput()));
  assert.equal((await U.refreshGeminiUsage()).error, undefined);
});
