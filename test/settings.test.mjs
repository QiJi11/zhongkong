// 页面设置（GET/POST /api/config、state/settings.json 覆盖层）与免打扰时段（notify.quiet、state/quiet.json、时段结束补发一条汇总）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { api, fixture } from './fixture.mjs';

// 隔离本机真实的 Codex 会话记录
process.env.CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);

const REPO = fileURLToPath(new URL('..', import.meta.url));
const at = (y, m, d, h = 0, min = 0) => +new Date(y, m - 1, d, h, min, 0, 0);

test('GET /api/config 按 默认 ← detected ← config.json ← state/settings.json 合并，defaults 仍为内置默认值，无效子路径回 404', async (t) => {
  const f = await fixture(t);
  fs.writeFileSync(
    path.join(f.C.STATE, 'detected.json'),
    JSON.stringify({ watchdog: { mainSilentMin: 45, jobSilentMin: 40 } }, null, 2),
  );
  fs.writeFileSync(
    path.join(f.home, 'config.json'),
    JSON.stringify(
      {
        port: 7788,
        _说明: '用户的说明文字',
        notify: { mac: true, jobs: false },
        failover: { warnAt: 75 },
        projects: { ignore: ['zhongkong222'] },
        watchdog: { jobSilentMin: 25 },
      },
      null,
      2,
    ) + '\n',
  );
  fs.writeFileSync(
    f.C.SETTINGS_FILE,
    JSON.stringify(
      {
        notify: { mac: false },
        failover: { warnAt: 65 },
      },
      null,
      2,
    ) + '\n',
  );

  const request = await api(f);
  const res = await request('/api/config');
  assert.equal(res.code, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['config', 'defaults']);

  const { config, defaults } = res.body;
  // settings.json 盖过 config.json，config.json 盖过 detected.json，detected.json 盖过默认值
  assert.equal(config.notify.mac, false);
  assert.equal(config.notify.jobs, false);
  assert.equal(config.notify.claudeDone, false);
  assert.deepEqual(config.notify.quiet, { enabled: false, from: '22:00', to: '08:00' });
  assert.equal(config.sidebar.enabled, true);
  assert.equal(config.failover.warnAt, 65);
  assert.equal(config.failover.enabled, true);
  assert.equal(config.failover.cooldownMin, 60);
  assert.deepEqual(config.failover.order, ['claude', 'codex', 'gemini']);
  assert.deepEqual(config.failover.writeOrder, ['gemini', 'codex', 'claude']);
  assert.equal(config.pause.threshold, 90);
  assert.deepEqual(config.projects.ignore, ['zhongkong222']);
  assert.ok(config.research.webFetchDomains.includes('github.com'));
  assert.deepEqual(config.research.webFetchDomains, defaults.research.webFetchDomains);
  assert.deepEqual(config.watchdog, { mainSilentMin: 45, jobSilentMin: 25, permissionRemindMin: 10 });
  assert.equal(config.watchdog.freezeIdleMin, undefined, '页面不暴露冻结提醒间隔');

  // defaults 照旧给内置默认值
  assert.equal(defaults.notify.mac, true);
  assert.equal(defaults.notify.jobs, true);
  assert.deepEqual(defaults.notify.quiet, { enabled: false, from: '22:00', to: '08:00' });
  assert.equal(defaults.failover.warnAt, 85);
  assert.equal(defaults.pause.threshold, 90);
  assert.deepEqual(defaults.projects.ignore, []);
  assert.deepEqual(defaults.watchdog, { mainSilentMin: 30, jobSilentMin: 30, permissionRemindMin: 10 });

  const extra = await request('/api/config/extra');
  assert.equal(extra.code, 404);
});

test('POST /api/config 写入 state/settings.json 且 config.json 字节一字不差；恢复默认可盖过 config.json；等于基准时自动清理', async (t) => {
  const f = await fixture(t);
  fs.mkdirSync(path.join(f.root, '乙'));
  const cfgPath = path.join(f.home, 'config.json');
  // 真实 config.json 风格：包含单行对象与 _说明
  const rawConfigText = [
    '{',
    '  "port": 7788,',
    '  "_说明": "改完保存即可，下次派活生效。各项含义见 README.md",',
    '  "claude": { "model": "claude-opus-5-5", "contextWindow": null },',
    '  "customUserField": { "note": "不要动我", "tags": ["a", "b"] },',
    '  "projects": { "ignore": ["zhongkong222"] },',
    '  "failover": { "warnAt": 70 },',
    '  "watchdog": { "jobSilentMin": 30, "mainSilentMin": 30, "permissionRemindMin": 10, "freezeIdleMin": 10, "freezeQuietMin": 30, "freezeRepeatMin": 120 },',
    '  "notify": { "mac": true, "jobs": true, "claudeDone": false }',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(cfgPath, rawConfigText);
  const cfgBytesBefore = fs.readFileSync(cfgPath);
  const settingsPath = f.C.SETTINGS_FILE;

  const request = await api(f);

  // 1. 点路径提交：只写 state/settings.json，config.json 一个字节都不动
  const r1 = await request('/api/config', 'POST', {
    'failover.warnAt': 60,
    'notify.quiet.enabled': true,
    'notify.quiet.from': '23:00',
    'projects.ignore': ['zhongkong222', '乙'],
    'research.webFetchDomains': [' DOCS.Example.com ', 'docs.example.com'],
  });
  assert.equal(r1.code, 200);
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.config.failover.warnAt, 60);
  assert.deepEqual(r1.body.config.notify.quiet, { enabled: true, from: '23:00', to: '08:00' });
  assert.deepEqual(r1.body.config.projects.ignore, ['zhongkong222', '乙']);
  assert.deepEqual(r1.body.config.research.webFetchDomains, ['docs.example.com']);

  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore, '保存后 config.json 字节必须完全不变');

  const rawSettings1 = fs.readFileSync(settingsPath, 'utf8');
  assert.ok(rawSettings1.startsWith('{\n  "'), 'state/settings.json 使用 2 空格缩进');
  assert.ok(rawSettings1.endsWith('\n'), 'state/settings.json 保留末尾换行');
  assert.deepEqual(
    fs.readdirSync(f.C.STATE).filter((name) => name.includes('.tmp') || name.endsWith('.lock')),
    [],
    '原子写后 state/ 不残留临时文件和锁目录',
  );
  assert.deepEqual(JSON.parse(rawSettings1), {
    failover: { warnAt: 60 },
    notify: { quiet: { enabled: true, from: '23:00' } },
    projects: { ignore: ['zhongkong222', '乙'] },
    research: { webFetchDomains: ['docs.example.com'] },
  });

  // 立即生效：/api/state 反映新的 warnAt，且「乙」已从项目列表隐藏
  const st1 = (await request('/api/state')).body;
  assert.equal(st1.warnAt, 60);
  assert.equal(st1.projects.some((p) => p.name === '乙'), false);

  // 2. 嵌套对象提交：换人顺序、冷却时间、暂停线、侧边栏、提醒间隔
  const r2 = await request('/api/config', 'POST', {
    failover: {
      order: ['gemini', 'claude', 'codex'],
      writeOrder: ['codex', 'gemini', 'claude'],
      cooldownMin: 45,
      enabled: false,
    },
    pause: { threshold: 0 },
    sidebar: { enabled: false },
    watchdog: { mainSilentMin: 20, permissionRemindMin: 5 },
  });
  assert.equal(r2.code, 200);
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore, '嵌套对象保存后 config.json 依然一字不差');
  const loaded2 = f.C.loadConfig();
  assert.deepEqual(loaded2.failover.order, ['gemini', 'claude', 'codex']);
  assert.deepEqual(loaded2.failover.writeOrder, ['codex', 'gemini', 'claude']);
  assert.equal(loaded2.failover.cooldownMin, 45);
  assert.equal(loaded2.failover.enabled, false);
  assert.equal(loaded2.pause.threshold, 0);
  assert.equal(loaded2.sidebar.enabled, false);
  assert.equal(loaded2.watchdog.mainSilentMin, 20);
  assert.equal(loaded2.watchdog.permissionRemindMin, 5);
  assert.equal(loaded2.watchdog.freezeIdleMin, 10, '页面不管的冻结提醒项未被改动');

  // 3. 恢复默认：config.json 里有非默认值（failover.warnAt=70、projects.ignore=['zhongkong222']）时，
  //    settings.json 必须明确存下默认值，其余回到基准值的项则删掉并清理空父对象
  const r3 = await request('/api/config', 'POST', {
    'failover.warnAt': 85,
    'failover.order': ['claude', 'codex', 'gemini'],
    'failover.writeOrder': ['gemini', 'codex', 'claude'],
    'failover.cooldownMin': 60,
    'failover.enabled': true,
    'pause.threshold': 90,
    'sidebar.enabled': true,
    'notify.quiet.enabled': false,
    'notify.quiet.from': '22:00',
    'projects.ignore': [],
    'research.webFetchDomains': r1.body.defaults.research.webFetchDomains,
    'watchdog.mainSilentMin': 30,
    'watchdog.permissionRemindMin': 10,
  });
  assert.equal(r3.code, 200);
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore, '恢复默认后 config.json 依然一字不差');

  const disk3 = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  assert.deepEqual(
    disk3,
    {
      failover: { warnAt: 85 },
      projects: { ignore: [] },
    },
    'config.json 有非默认值时 settings.json 明确存下默认值，其余等于基准的键和空父对象均清理干净',
  );
  const loaded3 = f.C.loadConfig();
  assert.equal(loaded3.failover.warnAt, 85, '恢复默认盖过 config.json 里的 70');
  assert.deepEqual(loaded3.projects.ignore, [], '恢复默认盖过 config.json 里的 zhongkong222');

  // 「乙」立刻回到项目列表，warnAt 变为 85
  const st3 = (await request('/api/state')).body;
  assert.equal(st3.warnAt, 85);
  assert.equal(st3.projects.some((p) => p.name === '乙'), true);

  // 4. 改回等于基准（config.json 的值）时：从 settings.json 删掉并清理空父对象
  const r4 = await request('/api/config', 'POST', {
    'failover.warnAt': 70,
    'projects.ignore': ['zhongkong222'],
  });
  assert.equal(r4.code, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {}, '全部等于基准值后 settings.json 应为空对象');
  assert.equal(f.C.loadConfig().failover.warnAt, 70);
  assert.deepEqual(f.C.loadConfig().projects.ignore, ['zhongkong222']);
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore);

  // 空请求为无操作
  const noop = await request('/api/config', 'POST', {});
  assert.equal(noop.code, 200);
  assert.deepEqual(noop.body.changed, []);
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore);
});

test('POST /api/config 校验不合法的值和换人顺序回 400 并写清原因，不动 config.json 与 settings.json', async (t) => {
  const f = await fixture(t);
  const cfgPath = path.join(f.home, 'config.json');
  const originalConfig = '{ "_说明": "保持不变", "notify": { "mac": true } }\n';
  fs.writeFileSync(cfgPath, originalConfig);
  const settingsPath = f.C.SETTINGS_FILE;
  const originalSettings = JSON.stringify({ failover: { warnAt: 80 } }, null, 2) + '\n';
  fs.writeFileSync(settingsPath, originalSettings);

  const request = await api(f);

  const badCases = [
    [{ 'failover.warnAt': 150 }, 'failover.warnAt', /快用完预警线.*0 到 100/],
    [{ 'failover.warnAt': -1 }, 'failover.warnAt', /0 到 100/],
    [{ 'failover.warnAt': 85.5 }, 'failover.warnAt', /整数/],
    [{ 'failover.warnAt': '85' }, 'failover.warnAt', /0 到 100/],
    [{ 'failover.warnAt': null }, 'failover.warnAt', /0 到 100/],
    [{ pause: { threshold: 101 } }, 'pause.threshold', /暂停派活线.*0 到 100/],
    [{ 'pause.threshold': -5 }, 'pause.threshold', /0 到 100/],
    [{ 'failover.cooldownMin': 4 }, 'failover.cooldownMin', /5 到 600/],
    [{ 'failover.cooldownMin': 601 }, 'failover.cooldownMin', /5 到 600/],
    [{ 'watchdog.mainSilentMin': 0 }, 'watchdog.mainSilentMin', /1 到 1440/],
    [{ 'watchdog.jobSilentMin': -1 }, 'watchdog.jobSilentMin', /1 到 1440/],
    [{ 'watchdog.permissionRemindMin': 1441 }, 'watchdog.permissionRemindMin', /1 到 1440/],
    [{ 'notify.mac': 'yes' }, 'notify.mac', /开关值/],
    [{ 'sidebar.enabled': 1 }, 'sidebar.enabled', /开关值/],
    [{ 'notify.quiet.from': '25:00' }, 'notify.quiet.from', /HH:MM/],
    [{ 'notify.quiet.from': '8:00' }, 'notify.quiet.from', /HH:MM/],
    [{ 'notify.quiet.to': '22:60' }, 'notify.quiet.to', /HH:MM/],
    [{ 'notify.quiet.to': 800 }, 'notify.quiet.to', /HH:MM/],
    [{ notify: { quiet: { enabled: true, from: '22:00', to: '22:00' } } }, 'notify.quiet.to', /不能相同/],
    // 顺序校验：少一家、重复一家、含未知工具、类型不对
    [{ 'failover.order': ['claude', 'codex'] }, 'failover.order', /Claude Code、Codex、Antigravity 各一次/],
    [{ 'failover.order': ['claude', 'claude', 'gemini'] }, 'failover.order', /Claude Code、Codex、Antigravity 各一次/],
    [{ 'failover.writeOrder': ['claude', 'codex', 'openai'] }, 'failover.writeOrder', /Claude Code、Codex、Antigravity 各一次/],
    [{ 'failover.writeOrder': 'gemini,codex,claude' }, 'failover.writeOrder', /Claude Code、Codex、Antigravity 各一次/],
    // 忽略文件夹校验
    [{ 'projects.ignore': 'temp' }, 'projects.ignore', /列表/],
    [{ 'projects.ignore': ['   '] }, 'projects.ignore', /不能为空/],
    [{ 'projects.ignore': ['a\nb'] }, 'projects.ignore', /换行/],
    [{ 'projects.ignore': [123] }, 'projects.ignore', /文字/],
    [{ 'research.webFetchDomains': 'a.com' }, 'research.webFetchDomains', /域名列表/],
    [{ 'research.webFetchDomains': [null] }, 'research.webFetchDomains', /第 1 项必须是文字/],
    [{ 'research.webFetchDomains': [''] }, 'research.webFetchDomains', /第 1 项不能为空/],
    [{ 'research.webFetchDomains': ['a.com:8080'] }, 'research.webFetchDomains', /第 1 项.*端口/],
    // 不允许改的键与重复冲突
    [{ port: 9999 }, 'port', /不支持/],
    [{ 'claude.model': 'claude-other' }, 'claude.model', /不支持/],
    [{ 'watchdog.freezeIdleMin': 5 }, 'watchdog.freezeIdleMin', /不支持/],
    [{ unknownSetting: true }, 'unknownSetting', /不支持/],
    [{ 'notify.mac': true, notify: { mac: false } }, 'notify.mac', /重复传入/],
  ];

  for (const [payload, field, pattern] of badCases) {
    const r = await request('/api/config', 'POST', payload);
    assert.equal(r.code, 400, `期望 400：${JSON.stringify(payload)}，实际 ${r.code}`);
    assert.equal(r.body.field, field, `field 不匹配：${JSON.stringify(payload)}`);
    assert.match(r.body.error, pattern, `错误原因不清晰：${r.body.error}`);
  }

  // 非对象请求体
  const arrRes = await request('/api/config', 'POST', ['bad']);
  assert.equal(arrRes.code, 400);
  assert.throws(() => f.C.updateConfig(null), /JSON 对象/);

  // 两个文件都毫发未损
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), originalConfig);
  assert.equal(fs.readFileSync(settingsPath, 'utf8'), originalSettings);

  // state/settings.json 损坏时拒绝覆盖
  for (const text of ['{ broken json', '\uFEFF{"port":', '[]x']) {
    fs.writeFileSync(settingsPath, text);
    const brokenRes = await request('/api/config', 'POST', { 'failover.warnAt': 75 });
    assert.equal(brokenRes.code, 400);
    assert.match(brokenRes.body.error, /格式有误/);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), text);
  }
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), originalConfig);
});

test('lib/global-hook.mjs 的 lightConfig 与全局钩子执行均读取 state/settings.json 的 projects.ignore', async (t) => {
  const f = await fixture(t);
  const cfgPath = path.join(f.home, 'config.json');
  const rawConfigText = '{ "notify": { "mac": false, "jobs": false }, "projects": { "ignore": ["甲忽略"] } }\n';
  fs.writeFileSync(cfgPath, rawConfigText);
  const cfgBytesBefore = fs.readFileSync(cfgPath);

  const dirCfgIgnore = path.join(f.root, '甲忽略');
  const dirPageIgnore = path.join(f.root, '页忽略');
  fs.mkdirSync(dirCfgIgnore);
  fs.mkdirSync(dirPageIgnore);

  const GH = await import(pathToFileURL(path.join(f.home, 'lib/global-hook.mjs')).href);
  assert.deepEqual(GH.lightConfig(f.root).projects.ignore, ['甲忽略']);

  const request = await api(f);

  // 通过页面设置把「页忽略」加进忽略名单（写入 state/settings.json，不改 config.json）
  fs.writeFileSync(f.C.SETTINGS_FILE, '\uFEFF{"sidebar":{"enabled":false}}');
  const r1 = await request('/api/config', 'POST', { 'projects.ignore': ['甲忽略', '页忽略'] });
  assert.equal(r1.code, 200);
  assert.equal(f.C.readJSON(f.C.SETTINGS_FILE).sidebar.enabled, false);
  fs.writeFileSync(f.C.SETTINGS_FILE, '\uFEFF' + fs.readFileSync(f.C.SETTINGS_FILE, 'utf8'));
  assert.deepEqual(GH.lightConfig(f.root).projects.ignore, ['甲忽略', '页忽略']);
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore);

  // 实际运行全局钩子：页忽略 仅在 state/settings.json 中，不应被自动接上
  const fireGlobal = (dir, session) =>
    spawnSync(process.execPath, [path.join(f.home, 'lib/global-hook.mjs'), 'start'], {
      cwd: dir,
      env: { ...f.env, CLAUDE_PROJECT_DIR: dir },
      input: JSON.stringify({ session_id: session, cwd: dir }),
      encoding: 'utf8',
    });

  const gSkip = fireGlobal(dirPageIgnore, 'gset-skip');
  assert.equal(gSkip.status, 0);
  assert.equal(gSkip.stderr, '');
  assert.equal(fs.existsSync(path.join(dirPageIgnore, f.C.PROJECT_SETTINGS)), false, 'state/settings.json 忽略的文件夹不应写项目设置');
  assert.equal(f.C.listProjects().some((p) => p.name === '页忽略'), false);

  // 恢复默认（projects.ignore 设为 []，盖过 config.json 里的「甲忽略」）：lightConfig 与全局钩子都按空名单处理
  const r2 = await request('/api/config', 'POST', { 'projects.ignore': [] });
  assert.equal(r2.code, 200);
  assert.deepEqual(GH.lightConfig(f.root).projects.ignore, []);
  assert.deepEqual(fs.readFileSync(cfgPath), cfgBytesBefore);

  const gAllow = fireGlobal(dirCfgIgnore, 'gset-allow');
  assert.equal(gAllow.status, 0);
  assert.equal(gAllow.stderr, '');
  assert.equal(fs.existsSync(path.join(dirCfgIgnore, f.C.PROJECT_SETTINGS)), true, 'settings.json 覆盖清空 ignore 后应自动接上');
  assert.equal(f.C.listProjects().find((p) => p.name === '甲忽略')?.auto, true);
});

test('免打扰跨午夜与当天时段判断（22:00–08:00 时 23:30 和 07:59 算在内，08:00 不算）', async (t) => {
  const f = await fixture(t);
  const { isQuietTime } = f.C;

  const overnight = { enabled: true, from: '22:00', to: '08:00' };
  assert.equal(isQuietTime(overnight, at(2026, 12, 8, 21, 59)), false);
  assert.equal(isQuietTime(overnight, at(2026, 12, 8, 22, 0)), true);
  assert.equal(isQuietTime(overnight, at(2026, 12, 8, 23, 30)), true);
  assert.equal(isQuietTime(overnight, at(2026, 12, 9, 0, 0)), true);
  assert.equal(isQuietTime(overnight, at(2026, 12, 9, 7, 59)), true);
  assert.equal(isQuietTime(overnight, at(2026, 12, 9, 8, 0)), false);
  assert.equal(isQuietTime(overnight, at(2026, 12, 9, 15, 0)), false);

  const daytime = { enabled: true, from: '12:00', to: '14:00' };
  assert.equal(isQuietTime(daytime, at(2026, 12, 8, 11, 59)), false);
  assert.equal(isQuietTime(daytime, at(2026, 12, 8, 12, 0)), true);
  assert.equal(isQuietTime(daytime, at(2026, 12, 8, 13, 59)), true);
  assert.equal(isQuietTime(daytime, at(2026, 12, 8, 14, 0)), false);

  assert.equal(isQuietTime({ enabled: false, from: '22:00', to: '08:00' }, at(2026, 12, 8, 23, 30)), false);
  assert.equal(isQuietTime({ enabled: true, from: '22:00', to: '22:00' }, at(2026, 12, 8, 22, 0)), false);
  assert.equal(isQuietTime(null, at(2026, 12, 8, 23, 30)), false);
});

test('免打扰时段内 macNotify 不发通知且累记 state/quiet.json，待处理照常进；结束后补发一条汇总（点开进总览）并清零', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  f.config({
    notify: {
      mac: true,
      jobs: true,
      claudeDone: false,
      quiet: { enabled: true, from: '22:00', to: '08:00' },
    },
  });

  const sent = [];
  const send = (title, body, opts) => sent.push({ title, body, opts });

  // 时段内：待处理照常入箱，但 Mac 通知被压下、计数加一
  const inboxItem = C.addInbox({ project: '甲', title: '深夜需要你拍板的事' });
  assert.ok(inboxItem);
  assert.ok(C.listInbox().some((i) => i.id === inboxItem.id), '免打扰期间待处理照常进入列表');

  const t1 = at(2026, 12, 8, 23, 30);
  const t2 = at(2026, 12, 9, 1, 15);
  const t3 = at(2026, 12, 9, 7, 59);
  assert.deepEqual(C.macNotify('通知一', '正文一', { now: t1, send }), { status: 'quiet', count: 1 });
  assert.deepEqual(C.macNotify('通知二', '正文二', { now: t2, send }), { status: 'quiet', count: 2 });
  assert.equal(sent.length, 0);

  // 仍在免打扰时段内调补发：什么都不发，计数保留
  assert.equal(C.flushQuietSummary({ now: at(2026, 12, 9, 2, 0), send }), null);
  assert.equal(sent.length, 0);
  assert.equal(C.readQuietState().count, 2);

  // 07:59 仍在时段内：计数加到 3
  assert.deepEqual(C.macNotify('通知三', '正文三', { now: t3, send }), { status: 'quiet', count: 3 });
  assert.equal(sent.length, 0);
  const savedQuiet = JSON.parse(fs.readFileSync(path.join(C.STATE, 'quiet.json'), 'utf8'));
  assert.deepEqual(savedQuiet, { count: 3, since: t1, lastAt: t3 });

  // 08:00 时段结束：补发一条汇总通知，点开进总览，并把计数清零
  const flushed = C.flushQuietSummary({ now: at(2026, 12, 9, 8, 0), send });
  assert.ok(flushed);
  assert.equal(flushed.count, 3);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /免打扰结束/);
  assert.equal(sent[0].body, '免打扰期间有 3 条通知没弹出来，点开看总览。');
  assert.equal(sent[0].opts.link, 'overview=1&flash=1');
  assert.equal(sent[0].opts.sender, 'pm');
  assert.equal(C.readQuietState().count, 0);

  // 再次定时检查：没有新压下的通知，不再重复发
  assert.equal(C.flushQuietSummary({ now: at(2026, 12, 9, 8, 1), send }), null);
  assert.equal(sent.length, 1);

  // 时段外正常弹出通知
  assert.deepEqual(C.macNotify('白天提醒', '正常发送', { now: at(2026, 12, 9, 9, 0), send }), { status: 'sent' });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].title, '白天提醒');

  // 系统通知总开关关闭时：不发也不累记免打扰计数
  f.config({ notify: { mac: false, quiet: { enabled: true, from: '22:00', to: '08:00' } } });
  assert.deepEqual(C.macNotify('已关闭总开关', '不计数', { now: at(2026, 12, 9, 23, 30), send }), { status: 'off' });
  assert.equal(sent.length, 2);
  assert.equal(C.readQuietState().count, 0);
});

test('系统通知总开关关着且不在免打扰时段内时，flushQuietSummary 清零 quiet.json 且不发通知', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  f.config({
    notify: {
      mac: true,
      jobs: true,
      claudeDone: false,
      quiet: { enabled: true, from: '22:00', to: '08:00' },
    },
  });

  const sent = [];
  const send = (title, body, opts) => sent.push({ title, body, opts });

  // 免打扰时段内累记 2 条
  assert.deepEqual(C.macNotify('深夜一', '正文', { now: at(2026, 12, 8, 23, 10), send }), { status: 'quiet', count: 1 });
  assert.deepEqual(C.macNotify('深夜二', '正文', { now: at(2026, 12, 9, 0, 20), send }), { status: 'quiet', count: 2 });
  assert.equal(C.readQuietState().count, 2);

  // 用户关闭 系统通知总开关
  f.config({
    notify: {
      mac: false,
      jobs: true,
      claudeDone: false,
      quiet: { enabled: true, from: '22:00', to: '08:00' },
    },
  });

  // 仍在免打扰时段内时暂不清零也不发
  assert.equal(C.flushQuietSummary({ now: at(2026, 12, 9, 7, 30), send }), null);
  assert.equal(sent.length, 0);
  assert.equal(C.readQuietState().count, 2);

  // 08:00 离开免打扰时段，总开关仍关着：清零 quiet.json，但不发通知
  assert.equal(C.flushQuietSummary({ now: at(2026, 12, 9, 8, 0), send }), null);
  assert.equal(sent.length, 0);
  assert.deepEqual(C.readQuietState(), { count: 0, since: null, lastAt: null });

  // 之后重新打开总开关，也不应补发过时的汇总
  f.config({
    notify: {
      mac: true,
      jobs: true,
      claudeDone: false,
      quiet: { enabled: true, from: '22:00', to: '08:00' },
    },
  });
  assert.equal(C.flushQuietSummary({ now: at(2026, 12, 9, 9, 0), send }), null);
  assert.equal(sent.length, 0);
});

test('设置页面接线、用词统一、安全规范、Mac 侧边栏读 settings.json 与总览通知跳转', () => {
  const indexHtml = fs.readFileSync(path.join(REPO, 'app/public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO, 'app/public/app.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(REPO, 'app/public/settings.js'), 'utf8');
  const settingsCss = fs.readFileSync(path.join(REPO, 'app/public/settings.css'), 'utf8');
  const serverMjs = fs.readFileSync(path.join(REPO, 'app/server.mjs'), 'utf8');
  const macMainJs = fs.readFileSync(path.join(REPO, 'mac/main.js'), 'utf8');

  assert.match(indexHtml, /href="\/settings\.css"/);
  assert.match(indexHtml, /src="\/settings\.js"/);
  assert.match(indexHtml, /id="settingsDlg"/);
  assert.match(indexHtml, /id="settingsBody"/);

  assert.doesNotMatch(settingsJs, /\.innerHTML\b/, '设置页不得使用 innerHTML');
  assert.doesNotMatch(settingsJs, /项目经理/, '设置窗口统一叫「主控」，不再混写「项目经理」');
  assert.match(settingsJs, /\/api\/config/);
  assert.match(settingsJs, /\/api\/pick-folder/);
  assert.match(settingsJs, /buildListSection\('research\.webFetchDomains'/);
  assert.match(settingsJs, /调研能打开的网站/);
  assert.match(settingsJs, /恢复默认/);
  assert.match(settingsJs, /默认模型（只读）/);
  assert.match(settingsCss, /prefers-reduced-motion:\s*reduce/);

  assert.match(appJs, /target\.overview/);
  assert.match(appJs, /q\.has\('overview'\)/);
  assert.match(serverMjs, /quietTick\(\)/);
  assert.match(macMainJs, /settings\.json/, 'Mac 软件应叠读 state/settings.json');
  assert.match(macMainJs, /sidebar\?\.enabled/);
});
