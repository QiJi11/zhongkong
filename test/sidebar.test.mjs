// 侧边栏数据、接口与通知直达链接：额度颜色分级、消耗速度、待处理时间与链接、接替显示小时工、pageLink 带 flash=1；
// 额度小字的说法（burn-rate.js）、后台重启后自动重新载入（reload-guard.js），以及在 vm 里跑真的侧边栏页面：403 重载、草稿放回、连不上时的旧数据
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { api, fixture, lines, until } from './fixture.mjs';
import { burnRate, extractQuotaPoints, quotaLevel, waitTimeText } from '../lib/sidebar.mjs';
import { pageLink } from '../lib/core.mjs';

// 隔离本机真实的 Codex 会话记录
process.env.CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);

const REPO = fileURLToPath(new URL('..', import.meta.url));
const NOW = 1_760_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

test('额度颜色分级：69 绿、70 黄、89 黄、90 红、读不到灰', () => {
  assert.equal(quotaLevel(0), 'green');
  assert.equal(quotaLevel(69), 'green');
  assert.equal(quotaLevel(69.9), 'green');
  assert.equal(quotaLevel(70), 'yellow');
  assert.equal(quotaLevel(89), 'yellow');
  assert.equal(quotaLevel(89.9), 'yellow');
  assert.equal(quotaLevel(90), 'red');
  assert.equal(quotaLevel(100), 'red');
  assert.equal(quotaLevel(null), 'gray');
  assert.equal(quotaLevel(undefined), 'gray');
  assert.equal(quotaLevel(NaN), 'gray');
  assert.equal(quotaLevel(''), 'gray');
});

test('消耗速度：用最近 1 小时记录计算每小时消耗百分比；记录不够或跨重置后不足时不显示', () => {
  // 刚好 1 小时涨 15% → 15%/小时
  assert.equal(burnRate([{ t: NOW - HOUR, used: 20 }, { t: NOW, used: 35 }], { now: NOW }), 15);
  // 30 分钟涨 12% → 24%/小时
  assert.equal(burnRate([{ t: NOW - 30 * MIN, used: 20 }, { t: NOW, used: 32 }], { now: NOW }), 24);
  // 40 分钟涨 10% → 15%/小时（多条记录按最早与最晚算）
  assert.equal(
    burnRate(
      [{ t: NOW - 40 * MIN, used: 10 }, { t: NOW - 20 * MIN, used: 14 }, { t: NOW, used: 20 }],
      { now: NOW },
    ),
    15,
  );
  // 没有增长 → 0
  assert.equal(burnRate([{ t: NOW - 30 * MIN, used: 40 }, { t: NOW, used: 40 }], { now: NOW }), 0);

  // 记录不够：空、只有 1 条、超出 1 小时窗口、间隔太短（< 1 分钟）→ null
  assert.equal(burnRate([], { now: NOW }), null);
  assert.equal(burnRate([{ t: NOW, used: 20 }], { now: NOW }), null);
  assert.equal(burnRate([{ t: NOW - 2 * HOUR, used: 10 }, { t: NOW, used: 50 }], { now: NOW }), null);
  assert.equal(burnRate([{ t: NOW - 30_000, used: 20 }, { t: NOW, used: 21 }], { now: NOW }), null);

  // 中途窗口重置：只按重置后的新周期算；重置后只有 1 条就不显示
  assert.equal(
    burnRate(
      [
        { t: NOW - 45 * MIN, used: 85, resetsAt: NOW - 30 * MIN },
        { t: NOW - 20 * MIN, used: 5, resetsAt: NOW + 4 * HOUR },
        { t: NOW, used: 15, resetsAt: NOW + 4 * HOUR },
      ],
      { now: NOW },
    ),
    30,
  );
  assert.equal(
    burnRate(
      [
        { t: NOW - 40 * MIN, used: 85, resetsAt: NOW - 10 * MIN },
        { t: NOW, used: 5, resetsAt: NOW + 5 * HOUR },
      ],
      { now: NOW },
    ),
    null,
  );

  // extractQuotaPoints 兼容 quota.jsonl 和 sidebar-quota.jsonl 两种格式
  const rows = [
    { t: NOW - 30 * MIN, claude: { five: 30, seven: 10 }, codex: { at: NOW - 35 * MIN, short: 20 } },
    { t: NOW, engine: 'gemini', used: 45 },
  ];
  assert.deepEqual(extractQuotaPoints(rows, 'claude').map((p) => [p.t, p.used]), [[NOW - 30 * MIN, 30]]);
  assert.deepEqual(extractQuotaPoints(rows, 'codex').map((p) => [p.t, p.used]), [[NOW - 35 * MIN, 20]]);
  assert.deepEqual(extractQuotaPoints(rows, 'gemini').map((p) => [p.t, p.used]), [[NOW, 45]]);
});

test('pageLink 生成的链接默认带上 flash=1，且不重复添加', () => {
  for (const where of [
    { job: 'cx-1' },
    { inbox: 'in-1' },
    { project: '中控', view: 'flow' },
    { report: 'daily/2026-12-02' },
    { meeting: 'mt-1' },
  ]) {
    const q = new URLSearchParams(pageLink(where));
    assert.equal(q.get('flash'), '1', JSON.stringify(where));
    for (const [k, v] of Object.entries(where)) assert.equal(q.get(k), v);
  }
  assert.equal(pageLink({ job: 'cx-1', flash: '1' }), 'job=cx-1&flash=1');
  assert.equal(new URLSearchParams(pageLink({ job: 'cx-1', flash: '1' })).getAll('flash').length, 1);
});

test('待处理带等待时间文案和直达链接；接替的外派任务显示成小时工；只列在干活的职位', async (t) => {
  const f = await fixture(t);
  const { C, home } = f;
  const { buildSidebar } = await import(pathToFileURL(path.join(home, 'lib/sidebar.mjs')));

  assert.equal(waitTimeText(NOW - 20_000, NOW), '刚刚到你这');
  assert.equal(waitTimeText(NOW - 5 * MIN, NOW), '5 分钟前到你这');
  assert.equal(waitTimeText(NOW - 80 * MIN, NOW), '1 小时 20 分钟前到你这');

  C.addTask('甲', { title: '修侧边栏接口', who: 'backend' });
  const data = buildSidebar({
    now: NOW,
    usage: {
      claude: { updated: NOW, short: { used: 69, resetsAt: NOW + 2 * HOUR }, shortLabel: '5 小时' },
      codex: { updated: NOW, short: { used: 70, resetsAt: NOW + 2 * HOUR }, shortLabel: '5 小时' },
      gemini: { updated: NOW, short: { used: 90, resetsAt: NOW + 2 * HOUR }, shortLabel: '5 小时' },
    },
    samples: [
      { t: NOW - 30 * MIN, claude: { five: 60 }, codex: { at: NOW - 30 * MIN, short: 55 } },
    ],
    jobs: [
      // 正在跑、由 Claude 小时工接替后端大师
      {
        id: 'cc-sub-1',
        kind: 'claude',
        mode: 'write',
        coveringFor: 'codex',
        role: { id: 'backend', name: '后端大师' },
        project: '甲',
        taskId: 't1',
        task: '修侧边栏接口',
        status: 'running',
        started: new Date(NOW - 3 * MIN).toISOString(),
      },
      // 正在跑、由 Gemini 小时工接替审查官
      {
        id: 'gm-sub-2',
        kind: 'gemini',
        mode: 'review',
        coveringFor: 'codex',
        role: { id: 'reviewer', name: '审查官' },
        project: '甲',
        task: '审查代码改动',
        status: 'running',
        started: new Date(NOW - 2 * MIN).toISOString(),
      },
      // 正在跑、正常前端大师
      {
        id: 'gm-ok-3',
        kind: 'gemini',
        mode: 'write',
        role: { id: 'frontend', name: '前端大师' },
        project: '甲',
        task: '写侧边栏样式',
        status: 'running',
        started: new Date(NOW - 1 * MIN).toISOString(),
      },
      // 已完成的不应列出
      {
        id: 'cx-done-4',
        kind: 'codex',
        mode: 'write',
        role: { id: 'backend', name: '后端大师' },
        project: '甲',
        task: '已结束的活',
        status: 'done',
        started: new Date(NOW - 20 * MIN).toISOString(),
      },
    ],
    projects: [{ name: '甲' }],
    sessions: [
      { session: 'sess-work', project: '甲', event: 'prompt', t: NOW - 4 * MIN, transcript: null },
      { session: 'sess-idle', project: '甲', event: 'stop', t: NOW - 1 * MIN, transcript: null },
    ],
    inbox: [
      { id: 'in-1', project: '甲', title: '确认侧边栏配色', created: new Date(NOW - 12 * MIN).toISOString(), status: 'open' },
      { id: 'in-2', project: null, title: '已经处理完的', created: new Date(NOW - 30 * MIN).toISOString(), status: 'resolved' },
    ],
  });

  // 三家额度颜色与消耗速度
  assert.deepEqual(
    data.quotas.map((q) => [q.engine, q.used, q.level, q.burnRate]),
    [
      ['claude', 69, 'green', 18],
      ['codex', 70, 'yellow', 30],
      ['gemini', 90, 'red', null], // Antigravity 只有当前 1 条点，记录不够不显示
    ],
  );

  // 在干活的：只含 3 个运行中外派任务 + 1 个工作中的主控对话，不含已完成与空闲的
  assert.equal(data.working.length, 4);
  const sub1 = data.working.find((x) => x.id === 'cc-sub-1');
  const sub2 = data.working.find((x) => x.id === 'gm-sub-2');
  const fe = data.working.find((x) => x.id === 'gm-ok-3');
  const pm = data.working.find((x) => x.kind === 'session');
  assert.equal(sub1.who, '小时工接替后端大师');
  assert.equal(sub1.covering, true);
  assert.equal(sub1.title, '修侧边栏接口');
  assert.equal(sub1.link, 'job=cc-sub-1&flash=1');
  assert.equal(sub2.who, '小时工（Antigravity）接替审查官');
  assert.doesNotMatch(sub2.who, /^(Claude Code|Codex|Antigravity) ?接替/);
  assert.equal(fe.who, '前端大师');
  assert.equal(fe.covering, false);
  assert.equal(pm.who, '项目经理');
  assert.equal(pm.link, 'project=%E7%94%B2&view=now&flash=1');
  assert.equal(data.working.some((x) => x.id === 'cx-done-4'), false);

  // 待处理：只列未处理的，带时间和带 flash=1 的直达链接
  assert.equal(data.waitingCount, 1);
  assert.equal(data.waiting.length, 1);
  assert.deepEqual(
    {
      id: data.waiting[0].id,
      title: data.waiting[0].title,
      minutes: data.waiting[0].minutes,
      waitText: data.waiting[0].waitText,
      link: data.waiting[0].link,
    },
    {
      id: 'in-1',
      title: '确认侧边栏配色',
      minutes: 12,
      waitText: '12 分钟前到你这',
      link: 'inbox=in-1&flash=1',
    },
  );
});

test('sidebar.enabled 默认 true，可在 config.json 关闭；GET /api/sidebar 与 /sidebar.html 正常工作', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  assert.equal(C.loadConfig().sidebar.enabled, true);

  const now = Date.now();
  C.writeJSON(path.join(C.STATE, 'usage-claude.json'), {
    updated: now,
    rate_limits: { five_hour: { used_percentage: 42, resets_at: Math.floor((now + 2 * HOUR) / 1000) } },
  });
  const finDir = path.join(C.STATE, 'finance');
  fs.mkdirSync(finDir, { recursive: true });
  fs.writeFileSync(path.join(finDir, 'quota.jsonl'), lines({ t: now - 30 * MIN, claude: { five: 32 }, codex: null }) + '\n');

  const item = C.addInbox({ project: '甲', title: '等你点确认' });
  C.saveJob({
    id: 'cc-cover-1',
    kind: 'claude',
    mode: 'write',
    coveringFor: 'codex',
    role: { id: 'backend', name: '后端大师' },
    project: '甲',
    task: '补接口',
    status: 'running',
    started: new Date(now - 2 * MIN).toISOString(),
  });

  const request = await api(f);
  const htmlRes = await request('/sidebar.html');
  assert.equal(htmlRes.code, 200);
  assert.ok(!htmlRes.body.includes('__ZK_TOKEN__'), '/sidebar.html 应注入页面口令');

  const res = await request('/api/sidebar');
  assert.equal(res.code, 200);
  assert.equal(res.body.enabled, true);
  assert.deepEqual(res.body.quotas.map((q) => q.engine), ['claude', 'codex', 'gemini']);
  const claude = res.body.quotas[0];
  assert.equal(claude.used, 42);
  assert.equal(claude.level, 'green');
  assert.equal(claude.burnRate, 20);
  assert.equal(res.body.quotas[1].level, 'gray');
  assert.equal(res.body.quotas[2].level, 'gray');
  assert.equal(res.body.working.find((w) => w.id === 'cc-cover-1')?.who, '小时工接替后端大师');
  assert.equal(res.body.waitingCount, 1);
  assert.equal(res.body.waiting[0].id, item.id);
  assert.equal(res.body.waiting[0].link, `inbox=${item.id}&flash=1`);
  assert.ok(res.body.waiting[0].waitText.endsWith('到你这'));

  f.config({ sidebar: { enabled: false } });
  assert.equal(C.loadConfig().sidebar.enabled, false);
  const disabled = await request('/api/sidebar');
  assert.equal(disabled.body.enabled, false);
});

test('侧边栏样式、闪烁样式和 Electron 配置符合无障碍与安全规范', () => {
  const sidebarCss = fs.readFileSync(path.join(REPO, 'app/public/sidebar.css'), 'utf8');
  const flashCss = fs.readFileSync(path.join(REPO, 'app/public/flash.css'), 'utf8');
  const sidebarJs = fs.readFileSync(path.join(REPO, 'app/public/sidebar.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(REPO, 'app/public/index.html'), 'utf8');
  const macMain = fs.readFileSync(path.join(REPO, 'mac/main.js'), 'utf8');
  const macPkg = JSON.parse(fs.readFileSync(path.join(REPO, 'mac/package.json'), 'utf8'));

  assert.match(sidebarCss, /prefers-reduced-motion:\s*reduce/);
  assert.match(flashCss, /prefers-reduced-motion:\s*reduce/);
  assert.match(indexHtml, /href="\/flash\.css"/);
  assert.match(sidebarJs, /REFRESH_MS\s*=\s*15000/);
  assert.doesNotMatch(sidebarJs, /\.innerHTML\b/);
  assert.match(macMain, /sidebar\.enabled/);
  assert.match(macMain, /skipTaskbar:\s*true/);
  assert.match(macMain, /alwaysOnTop:\s*true/);
  assert.ok(macPkg.build.files.includes('sidebar-preload.js'));
});

test('GET /api/sidebar 为运行中外派任务补上 face，顶层带 mainFace，职位找不到时 face 为 null 且不报错', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const now = Date.now();

  const avDir = path.join(f.home, 'avatars');
  fs.mkdirSync(avDir, { recursive: true });
  for (const file of [
    'ai-claude-pm.webp',
    'ai-claude-pm-head.webp',
    'ai-chatgpt-backend.webp',
    'ai-chatgpt-backend-head.webp',
    'ai-gemini.webp',
  ]) {
    fs.writeFileSync(path.join(avDir, file), 'stub');
  }
  C.writeJSON(path.join(avDir, 'library.json'), {
    'ai-claude-pm.webp': {
      name: '项目经理',
      engine: 'claude',
      face: [274, 50.5, 13],
      head: { file: 'ai-claude-pm-head.webp', crop: [106, 50, 50] },
    },
    'ai-chatgpt-backend.webp': {
      name: '后端大师',
      engine: 'codex',
      face: [313, 49.5, 9.8],
      head: { file: 'ai-chatgpt-backend-head.webp', crop: [106, 50, 50] },
    },
    'ai-gemini.webp': {
      name: 'Antigravity',
      engine: 'gemini',
      face: [310, 48, 8],
    },
  });

  C.saveJob({
    id: 'cx-face-1',
    kind: 'codex',
    mode: 'write',
    role: { id: 'backend', name: '后端大师' },
    project: '甲',
    task: '补侧边栏头像',
    status: 'running',
    started: new Date(now - 2 * MIN).toISOString(),
  });
  C.saveJob({
    id: 'xx-missing-2',
    kind: 'unknown',
    mode: 'write',
    role: { id: 'ghost-role', name: '已删职位' },
    project: '甲',
    task: '找不到职位的任务',
    status: 'running',
    started: new Date(now - 5 * MIN).toISOString(),
  });

  const request = await api(f);
  const res = await request('/api/sidebar');
  assert.equal(res.code, 200);
  assert.equal(res.body.working.length, 2);

  // 最新开始的 cx-face-1 排在 working[0]
  const first = res.body.working[0];
  assert.equal(first.id, 'cx-face-1');
  assert.ok(first.face, '正常职位应带 face');
  assert.ok(first.face.url.startsWith('/avatars/'), 'face.url 应以 /avatars/ 开头');
  assert.equal(first.face.url, '/avatars/ai-chatgpt-backend-head.webp');
  assert.ok(Array.isArray(first.face.crop) && first.face.crop.length === 3, 'crop 应为三项数组');
  assert.deepEqual(first.face.crop, [106, 50, 50]);

  // 找不到职位时 face 为 null 且接口不报错
  const missing = res.body.working.find((w) => w.id === 'xx-missing-2');
  assert.ok(missing);
  assert.equal(missing.roleId, 'ghost-role');
  assert.equal(missing.face, null);

  // 顶层 mainFace 带主控头像、名称和颜色
  assert.ok(res.body.mainFace, '顶层应带 mainFace');
  assert.ok(res.body.mainFace.url.startsWith('/avatars/'), 'mainFace.url 应以 /avatars/ 开头');
  assert.equal(res.body.mainFace.url, '/avatars/ai-claude-pm-head.webp');
  assert.ok(Array.isArray(res.body.mainFace.crop) && res.body.mainFace.crop.length === 3);
  assert.equal(res.body.mainFace.name, '项目经理');
  assert.match(res.body.mainFace.color, /^#[0-9a-fA-F]{6}$/);
});

test('B 胶囊页面与 Mac 侧边栏源码检查：纯 transform 旋转、无 @property、有 sidebar:size 与宽高上下限', () => {
  const sidebarHtml = fs.readFileSync(path.join(REPO, 'app/public/sidebar.html'), 'utf8');
  const sidebarCss = fs.readFileSync(path.join(REPO, 'app/public/sidebar.css'), 'utf8');
  const sidebarJs = fs.readFileSync(path.join(REPO, 'app/public/sidebar.js'), 'utf8');
  const sidebarStateJs = fs.readFileSync(path.join(REPO, 'app/public/sidebar-state.js'), 'utf8');
  const preloadJs = fs.readFileSync(path.join(REPO, 'mac/sidebar-preload.js'), 'utf8');
  const macMain = fs.readFileSync(path.join(REPO, 'mac/main.js'), 'utf8');
  const sizeJs = fs.readFileSync(path.join(REPO, 'mac/sidebar-size.js'), 'utf8');
  const macPkg = JSON.parse(fs.readFileSync(path.join(REPO, 'mac/package.json'), 'utf8'));

  assert.match(sidebarHtml, /src="\/sidebar-state\.js"/);
  assert.match(sidebarCss, /transform:\s*rotate\(/, '胶囊与头像转动动画应使用 transform: rotate');
  assert.doesNotMatch(sidebarCss, /@property\b/, '不得使用 @property 动画渐变角度');
  assert.doesNotMatch(sidebarCss, /backdrop-filter\s*:/, '透明 Electron 窗口不使用无效果的 backdrop-filter');
  assert.match(sidebarCss, /\.sb-root\.legacy\b/, '应包含旧 Mac 软件 18×120 收起窗口的兼容样式');
  assert.match(sidebarCss, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(sidebarJs, /\.innerHTML\b/);
  assert.doesNotMatch(sidebarStateJs, /\.innerHTML\b/);
  assert.match(sidebarJs, /['"]legacy['"]/, '无 zkSidebar.size 时应给 #sbRoot 加 legacy 类');
  assert.match(sidebarJs, /startsWith\(['"]\/avatars\/['"]\)/, '头像地址应校验以 /avatars/ 开头');
  assert.match(preloadJs, /sidebar:size/);
  assert.match(macMain, /sidebar:size/);
  assert.match(macMain, /collapsedSize\(/);
  assert.match(macMain, /SIDEBAR_EXPANDED_W\s*=\s*324/);
  assert.match(sizeJs, /MIN_W\s*=\s*24/);
  assert.match(sizeJs, /MAX_W\s*=\s*60/);
  assert.match(sizeJs, /MIN_H\s*=\s*40/);
  assert.match(sizeJs, /MAX_H\s*=\s*160/);
  assert.ok(macPkg.build.files.includes('sidebar-size.js'));
});

test('侧边栏收起状态机：收起中收到 force-collapse、已收起自愈、收起中划过又移开都能正确发出 collapse', async () => {
  await import('../app/public/sidebar-state.js');
  const { createSidebarState } = globalThis.zkSidebarState;

  function makeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    return {
      setTimer(fn, ms) {
        const id = nextId++;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimer(id) {
        timers.delete(id);
      },
      advance(ms) {
        const target = now + ms;
        for (;;) {
          let pick = null;
          for (const [id, t] of timers) {
            if (t.at <= target && (!pick || t.at < pick.at || (t.at === pick.at && id < pick.id))) {
              pick = { id, ...t };
            }
          }
          if (!pick) break;
          timers.delete(pick.id);
          now = pick.at;
          pick.fn();
        }
        now = target;
      },
    };
  }

  // 1. 收起中收到 force-collapse，最后仍然发出一次 collapse
  {
    const clk = makeClock();
    let collapses = 0;
    const sm = createSidebarState({
      peekDelayMs: 120,
      leaveDelayMs: 180,
      collapseAnimMs: 260,
      onCollapseEnd: () => collapses++,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
    });
    sm.expand();
    sm.collapseNow();
    assert.equal(sm.isExpanded(), false);
    assert.equal(sm.isCollapsing(), true);
    clk.advance(250);
    sm.forceCollapse(); // 主进程 250ms 轮询在收起动画结束前到达，不能清掉原定时器
    assert.equal(collapses, 0);
    assert.equal(sm.isCollapsing(), true);
    clk.advance(10);
    assert.equal(collapses, 1);
    assert.equal(sm.isCollapsing(), false);
    clk.advance(500);
    assert.equal(collapses, 1);
  }

  // 2. 已收起时收到 force-collapse，会再发一次 collapse 自愈
  {
    const clk = makeClock();
    let collapses = 0;
    const sm = createSidebarState({
      onCollapseEnd: () => collapses++,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
    });
    assert.equal(sm.isExpanded(), false);
    assert.equal(sm.isCollapsing(), false);
    sm.forceCollapse();
    assert.equal(collapses, 1);
  }

  // 3. 收起中鼠标划过触发区又在 120ms 内移开，最后仍然发出 collapse
  {
    const clk = makeClock();
    let collapses = 0;
    const sm = createSidebarState({
      peekDelayMs: 120,
      collapseAnimMs: 260,
      onCollapseEnd: () => collapses++,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
    });
    sm.expand();
    sm.collapseNow();
    clk.advance(50);
    sm.rootEnter(); // 仅挂探出，不清 collapseTimer
    assert.equal(sm.isPeeking(), true);
    assert.equal(sm.isCollapsing(), true);
    clk.advance(50);
    sm.rootLeave(); // 120ms 内移开，取消探出但保留收起定时器
    assert.equal(sm.isPeeking(), false);
    assert.equal(sm.isCollapsing(), true);
    clk.advance(160);
    assert.equal(collapses, 1);
    assert.equal(sm.isExpanded(), false);
    assert.equal(sm.isCollapsing(), false);
  }

  // 4. 收起中鼠标移入并停留满 120ms，真正展开并取消之前的收起定时器
  {
    const clk = makeClock();
    let expands = 0;
    let collapses = 0;
    const sm = createSidebarState({
      peekDelayMs: 120,
      collapseAnimMs: 260,
      onExpand: () => expands++,
      onCollapseEnd: () => collapses++,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
    });
    sm.expand();
    assert.equal(expands, 1);
    sm.collapseNow();
    clk.advance(50);
    sm.rootEnter();
    clk.advance(120);
    assert.equal(expands, 2);
    assert.equal(sm.isExpanded(), true);
    assert.equal(sm.isCollapsing(), false);
    clk.advance(300);
    assert.equal(collapses, 0);
    assert.equal(sm.isExpanded(), true);
  }

  // 5. 正在回复框打字时收到 force-collapse 保持展开不收起
  {
    const clk = makeClock();
    let collapses = 0;
    const sm = createSidebarState({
      isTyping: () => true,
      onCollapseEnd: () => collapses++,
      setTimer: clk.setTimer,
      clearTimer: clk.clearTimer,
    });
    sm.expand();
    sm.forceCollapse();
    clk.advance(500);
    assert.equal(sm.isExpanded(), true);
    assert.equal(collapses, 0);
  }
});

test('mac/sidebar-size.js 的 collapsedSize：正常值、超上限、低于下限、非数字', () => {
  const require = createRequire(import.meta.url);
  const { collapsedSize, DEFAULT_COLLAPSED_SIZE } = require('../mac/sidebar-size.js');

  assert.deepEqual(DEFAULT_COLLAPSED_SIZE, { width: 44, height: 96 });

  // 正常值：宽 = 胶囊宽 + 4 + 14，高 = 胶囊高 + 14 * 2
  assert.deepEqual(collapsedSize({ width: 26, height: 64 }), { width: 44, height: 92 });
  assert.deepEqual(collapsedSize({ width: 33, height: 79 }), { width: 51, height: 107 });
  assert.deepEqual(collapsedSize({ width: 26.2, height: 42.1 }), { width: 45, height: 71 });

  // 超上限：限制在宽 60、高 160
  assert.deepEqual(collapsedSize({ width: 100, height: 300 }), { width: 60, height: 160 });
  assert.deepEqual(collapsedSize({ width: 43, height: 133 }), { width: 60, height: 160 });

  // 低于下限：限制在宽 24、高 40
  assert.deepEqual(collapsedSize({ width: 2, height: 5 }), { width: 24, height: 40 });
  assert.deepEqual(collapsedSize({ width: 0, height: 0 }), { width: 24, height: 40 });
  assert.deepEqual(collapsedSize({ width: -10, height: -20 }), { width: 24, height: 40 });

  // 非数字一律忽略（返回 null）
  for (const bad of [
    null,
    undefined,
    '26x64',
    {},
    { width: '26', height: 64 },
    { width: 26, height: '64' },
    { width: NaN, height: 64 },
    { width: 26, height: Infinity },
    { width: -Infinity, height: 64 },
    { width: null, height: 64 },
    { width: 26, height: undefined },
  ]) {
    assert.equal(collapsedSize(bad), null, `应忽略非法输入：${String(bad)}`);
  }
});

test('额度小字：照这速度在重置前会用完写「照这速度约 N 分钟用完」，撑得到重置照旧「每小时约 X%」，速度 0 或没有数据不显示', async () => {
  await import('../app/public/burn-rate.js');
  const { burnRateText } = globalThis.zkBurnRate;
  const text = (q) => burnRateText(q, NOW).text;

  // 剩 29%、每小时 231.2%：约 7.5 分钟用完，取整 8，重置还有 2 小时
  assert.equal(text({ used: 71, burnRate: 231.2, resetsAt: NOW + 2 * HOUR }), '照这速度约 8 分钟用完');
  // 剩 55%、每小时 10%：要 5.5 小时，1 小时后就重置了，照旧
  assert.equal(text({ used: 45, burnRate: 10, resetsAt: NOW + HOUR }), '每小时约 10%');
  // 速度 0 或没有数据：不显示
  assert.equal(text({ used: 45, burnRate: 0, resetsAt: NOW + HOUR }), '');
  assert.equal(text({ used: 45, burnRate: null, resetsAt: NOW + HOUR }), '');
  assert.equal(text({ used: 45, resetsAt: NOW + HOUR }), '');
  // 原始数字留在悬停提示里
  assert.equal(burnRateText({ used: 71, burnRate: 231.2, resetsAt: NOW + 2 * HOUR }, NOW).tip, '最近 1 小时每小时约用掉 231.2%');
  assert.equal(burnRateText({ used: 45, burnRate: 10, resetsAt: NOW + HOUR }, NOW).tip, '最近 1 小时每小时约用掉 10%');
  assert.deepEqual(burnRateText({ used: 45, burnRate: 0 }, NOW), { text: '', tip: '' });

  // 正好 90 分钟还写分钟；超过 90 分钟写小时，保留到半小时
  assert.equal(text({ used: 55, burnRate: 30, resetsAt: NOW + 2 * HOUR }), '照这速度约 90 分钟用完');
  assert.equal(text({ used: 50, burnRate: 30, resetsAt: NOW + 5 * HOUR }), '照这速度约 1.5 小时用完');
  assert.equal(text({ used: 10, burnRate: 30, resetsAt: NOW + 4 * HOUR }), '照这速度约 3 小时用完');
  // 没有重置时间：速度到每小时 100% 及以上也写多久用完，低于 100% 照旧
  assert.equal(text({ used: 20, burnRate: 120 }), '照这速度约 40 分钟用完');
  assert.equal(text({ used: 20, burnRate: 50 }), '每小时约 50%');
  // 速度到每小时 100% 及以上、但 5 分钟后就重置（撑得到）：不写「每小时约 231.2%」，原始数字只留在悬停提示里
  assert.deepEqual(burnRateText({ used: 71, burnRate: 231.2, resetsAt: NOW + 5 * MIN }, NOW), { text: '', tip: '最近 1 小时每小时约用掉 231.2%' });
  // 不知道用了多少（窗口刚重置、读不到）：不显示
  assert.equal(text({ used: null, burnRate: 40, resetsAt: NOW + HOUR }), '');
});

test('通行码过期自动重新载入：403 后 /healthz 活着才重载，30 秒内不重复，几处同时 403 只问一次，有没保存的字先不重载', async () => {
  await import('../app/public/reload-guard.js');
  const { createReloadGuard } = globalThis.zkReloadGuard;
  const storage = memoryStorage();
  let now = NOW;
  let alive = true;
  let pings = 0;
  let reloads = 0;
  let saves = 0;
  const guard = (more = {}) =>
    createReloadGuard({
      key: 'zk.test.reloadAt',
      storage,
      now: () => now,
      ping: async () => {
        pings++;
        return alive;
      },
      reload: () => reloads++,
      beforeReload: () => saves++,
      setTimer: () => 0,
      ...more,
    });

  // 后台活着：先存草稿，记下时间和连续次数，重新载入
  const page1 = guard();
  assert.equal(await page1.onForbidden(), 'reload');
  assert.deepEqual([pings, reloads, saves], [1, 1, 1]);
  assert.equal(storage.getItem('zk.test.reloadAt'), String(NOW));
  assert.equal(storage.getItem('zk.test.reloadAt.count'), '1');
  // 载入途中别的请求也 403：不再问、不再重载
  assert.equal(await page1.onForbidden(), 'reload');
  assert.deepEqual([pings, reloads], [1, 1]);

  // 重新载入后的页面 10 秒后还是 403：30 秒内不再重载，先等一等（页面写「中控刚重启过，正在重新连接…」）
  now = NOW + 10_000;
  const page2 = guard();
  assert.equal(await page2.onForbidden(), 'wait');
  assert.equal(reloads, 1);
  // 后台停了：照旧算未连接
  alive = false;
  assert.equal(await page2.onForbidden(), 'offline');
  assert.equal(reloads, 1);
  // 过了 30 秒、后台又起来了：再试一次
  alive = true;
  now = NOW + 31_000;
  assert.equal(await page2.onForbidden(), 'reload');
  assert.equal(reloads, 2);
  // 载入成功（拿到数据）：时间和次数清零，下次后台重启照常马上重载
  page2.ok();
  assert.equal(storage.getItem('zk.test.reloadAt'), null);
  assert.equal(storage.getItem('zk.test.reloadAt.count'), null);

  // 几处请求同时 403：只问一次 /healthz、只重载一次
  pings = 0;
  reloads = 0;
  const page3 = guard();
  assert.deepEqual(await Promise.all([page3.onForbidden(), page3.onForbidden(), page3.onForbidden()]), ['reload', 'reload', 'reload']);
  assert.deepEqual([pings, reloads], [1, 1]);

  // 页面上有没保存的字：先不重载，用户自己点了才重载
  page3.ok();
  reloads = 0;
  const page4 = guard({ canReload: () => false });
  assert.equal(await page4.onForbidden(), 'hold');
  assert.equal(reloads, 0);
  assert.equal(await page4.reloadNow(), true);
  assert.equal(reloads, 1);

  // /healthz 请求本身失败也算连不上
  const page5 = guard({
    ping: async () => {
      throw new Error('连不上');
    },
  });
  assert.equal(await page5.onForbidden(), 'offline');
});

test('通行码一直过期：连续自动载入 2 次还是 403 就不再自动载入，只留「重试」；拿到数据后清零', async () => {
  await import('../app/public/reload-guard.js');
  const { createReloadGuard } = globalThis.zkReloadGuard;
  const storage = memoryStorage();
  let now = NOW;
  let reloads = 0;
  const guard = () =>
    createReloadGuard({ key: 'zk.test.stuck', storage, now: () => now, ping: async () => true, reload: () => reloads++, setTimer: () => 0 });

  // 第 1 次自动载入
  assert.equal(await guard().onForbidden(), 'reload');
  // 载入后还是 403（第 1 次过期）：30 秒内先等一等
  now += 5_000;
  const second = guard();
  assert.equal(await second.onForbidden(), 'wait');
  // 过了 30 秒：再自动载入一次（第 2 次）
  now += 30_000;
  assert.equal(await second.onForbidden(), 'reload');
  assert.equal(reloads, 2);

  // 第 2 次载入后还是 403：不再自动载入，过多久都一样
  now += 5_000;
  const third = guard();
  assert.equal(await third.onForbidden(), 'expired');
  now += 10 * MIN;
  assert.equal(await third.onForbidden(), 'expired');
  assert.equal(reloads, 2, '连续第 2 次过期后不再自动重载');

  // 用户自己点「重试」照样能载入
  assert.equal(await third.reloadNow(), true);
  assert.equal(reloads, 3);
  // 载入后拿到数据了：次数清零，下次后台重启照常自动载入
  const fourth = guard();
  fourth.ok();
  assert.equal(await fourth.onForbidden(), 'reload');
  assert.equal(reloads, 4);
});

test('用户点「点这里刷新」「重试」：/healthz 不通时不重新载入（免得主窗口载入失败变成一片空白）', async () => {
  await import('../app/public/reload-guard.js');
  const { createReloadGuard } = globalThis.zkReloadGuard;
  let alive = false;
  let reloads = 0;
  let saves = 0;
  const guard = createReloadGuard({
    key: 'zk.test.manual',
    storage: memoryStorage(),
    ping: async () => alive,
    reload: () => reloads++,
    beforeReload: () => saves++,
    setTimer: () => 0,
  });
  assert.equal(await guard.reloadNow(), false);
  assert.deepEqual([reloads, saves], [0, 0], '后台不在：不载入，也不存草稿');
  // /healthz 请求本身失败也一样
  const broken = createReloadGuard({ storage: memoryStorage(), ping: async () => { throw new Error('连不上'); }, reload: () => reloads++, setTimer: () => 0 });
  assert.equal(await broken.reloadNow(), false);
  assert.equal(reloads, 0);
  // 后台起来了：存好草稿再载入
  alive = true;
  assert.equal(await guard.reloadNow(), true);
  assert.deepEqual([reloads, saves], [1, 1]);
});

// ---------- 在 vm 里跑真的侧边栏页面（照 worker-names.test.mjs 的写法）：假的 DOM、fetch、sessionStorage、location、时钟 ----------
function memoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    has: (k) => m.has(k),
  };
}

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

const SIDE_DATA = {
  quotas: [],
  working: [
    { id: 'cx-1', kind: 'job', roleId: 'backend', who: '后端大师', engine: 'codex', project: '甲', title: '修侧边栏', since: NOW - 65_000, color: '#2563eb', link: 'job=cx-1&flash=1' },
  ],
  waiting: [
    { id: 'in-1', title: '用 A 还是 B', project: '甲', waitText: '刚刚到你这', link: 'inbox=in-1&flash=1', canReply: true, options: ['A', 'B'] },
  ],
  waitingCount: 1,
};

function sidebarPage({ storage, respond, clock = { now: NOW } }) {
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  class El {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.dataset = {};
      this.listeners = {};
      this.style = {
        setProperty(k, v) {
          this[k] = String(v);
        },
      };
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
    }
    get classList() {
      const names = () => this.className.split(/\s+/).filter(Boolean);
      const put = (list) => {
        this.className = [...new Set(list)].join(' ');
      };
      return {
        add: (...c) => put([...names(), ...c]),
        remove: (...c) => put(names().filter((x) => !c.includes(x))),
        toggle: (c, force) => {
          const on = force === undefined ? !names().includes(c) : !!force;
          put(on ? [...names(), c] : names().filter((x) => x !== c));
          return on;
        },
        contains: (c) => names().includes(c),
      };
    }
    get firstElementChild() {
      return this.children.find((c) => c instanceof El) || null;
    }
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v);
      if (k === 'hidden' || k === 'disabled') this[k] = true;
    }
    getAttribute(k) {
      return k in this.attrs ? this.attrs[k] : null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
      if (k.startsWith('data-')) delete this.dataset[camel(k.slice(5))];
      if (k === 'hidden' || k === 'disabled') this[k] = false;
    }
    hasAttr(k) {
      return k.startsWith('data-') ? camel(k.slice(5)) in this.dataset : k in this.attrs;
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    fire(type, ev = {}) {
      for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, stopPropagation() {}, ...ev });
    }
    append(...kids) {
      for (const k of kids) {
        if (k instanceof El) {
          k.remove();
          k.parentNode = this;
        }
        this.children.push(k);
      }
    }
    replaceChildren(...kids) {
      for (const k of this.children) if (k instanceof El) k.parentNode = null;
      this.children = [];
      this.append(...kids);
    }
    insertBefore(node, ref) {
      node.remove();
      const i = ref ? this.children.indexOf(ref) : -1;
      node.parentNode = this;
      if (i < 0) this.children.push(node);
      else this.children.splice(i, 0, node);
      return node;
    }
    remove() {
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
    all() {
      return this.children.flatMap((c) => (c instanceof El ? [c, ...c.all()] : []));
    }
    contains(node) {
      return node === this || this.all().includes(node);
    }
    // 只认这一页用到的几种写法：标签、.类名、[属性] 和它们的组合
    querySelectorAll(sel) {
      const m = /^([a-z]+)?(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/i.exec(sel);
      if (!m) return [];
      const [, tag, cls, attr] = m;
      return this.all().filter((el) => (!tag || el.tagName === tag.toUpperCase()) && (!cls || el.classList.contains(cls)) && (!attr || el.hasAttr(attr)));
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    matches() {
      return false;
    }
    closest() {
      return null;
    }
    focus() {
      doc.activeElement = this;
    }
    setSelectionRange() {}
  }
  const ids = new Map();
  const doc = {
    activeElement: null,
    querySelector: (sel) => (sel.includes('zk-token') ? { content: '旧通行码' } : null),
    getElementById: (id) => {
      if (!ids.has(id)) ids.set(id, new El('div'));
      return ids.get(id);
    },
    createElement: (tag) => new El(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    hasFocus: () => false,
    addEventListener() {},
  };
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [clock.now]));
    }
    static now() {
      return clock.now;
    }
  }
  const page = { reloads: 0, calls: [], intervals: [] };
  const ctx = vm.createContext({
    document: doc,
    Node: El,
    Date: FakeDate,
    sessionStorage: storage,
    location: { reload: () => page.reloads++ },
    fetch: async (url, opts) => {
      page.calls.push(String(url));
      return respond(String(url), opts);
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: (fn) => page.intervals.push(fn),
    clearInterval() {},
    requestAnimationFrame: (fn) => (fn(), 0),
    cancelAnimationFrame() {},
    addEventListener() {},
    console,
  });
  vm.runInContext('globalThis.window = globalThis;', ctx);
  for (const file of ['sidebar-state.js', 'reload-guard.js', 'burn-rate.js', 'sidebar.js']) {
    vm.runInContext(fs.readFileSync(path.join(REPO, 'app/public', file), 'utf8'), ctx, { filename: file });
  }
  return Object.assign(page, { $: (id) => doc.getElementById(id), doc, refresh: () => page.intervals[0]() });
}

test('侧边栏：后台重启后 /api/sidebar 回 403，问 /healthz 活着就重新载入；30 秒内再 403 先等一等，连续 2 次还是 403 停在「页面过期了」；连不上照旧「未连接」', async () => {
  const sidebarHtml = fs.readFileSync(path.join(REPO, 'app/public/sidebar.html'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(REPO, 'app/public/index.html'), 'utf8');
  assert.ok(sidebarHtml.indexOf('src="/reload-guard.js"') < sidebarHtml.indexOf('src="/sidebar.js"'));
  assert.ok(sidebarHtml.indexOf('src="/burn-rate.js"') < sidebarHtml.indexOf('src="/sidebar.js"'));
  assert.ok(indexHtml.indexOf('src="/reload-guard.js"') > 0 && indexHtml.indexOf('src="/reload-guard.js"') < indexHtml.indexOf('src="/app.js"'));

  const storage = memoryStorage();
  const clock = { now: NOW };
  const respond = (url) => (url === '/healthz' ? reply(200, { ok: true }) : reply(403, { error: '页面过期了，刷新一下' }));

  const first = sidebarPage({ storage, respond, clock });
  assert.ok(await until(() => first.reloads === 1), '第一次 403、后台活着：应重新载入');
  assert.ok(first.calls.includes('/healthz'));
  assert.equal(storage.getItem('zk.sidebar.reloadAt'), String(NOW));

  // 重新载入后的页面马上又是 403：30 秒内不再重载，顶栏写「中控刚重启过，正在重新连接…」
  clock.now = NOW + 2_000;
  const second = sidebarPage({ storage, respond, clock });
  assert.ok(await until(() => second.$('sbSummary').textContent === '中控刚重启过，正在重新连接…'));
  assert.ok(second.calls.includes('/healthz'));
  assert.equal(second.reloads, 0);
  // 过了 30 秒还是 403：再自动载入一次
  clock.now = NOW + 32_000;
  await second.refresh();
  assert.equal(second.reloads, 1);

  // 第 2 次载入后还是 403：不再自动载入，写「页面过期了，请重新打开中控」
  clock.now = NOW + 34_000;
  const third = sidebarPage({ storage, respond, clock });
  assert.ok(await until(() => third.$('sbSummary').textContent === '页面过期了，请重新打开中控'));
  clock.now = NOW + 10 * MIN;
  await third.refresh();
  assert.equal(third.reloads, 0, '连续第 2 次过期后不再自动重载');
  assert.equal(third.$('sbSummary').textContent, '页面过期了，请重新打开中控');

  // 连不上（网络错）：照旧「未连接」，不问 /healthz、不重载
  const down = sidebarPage({
    storage: memoryStorage(),
    respond: () => {
      throw new TypeError('Failed to fetch');
    },
  });
  assert.ok(await until(() => down.$('sbSummary').textContent === '未连接到中控后台'));
  assert.equal(down.calls.includes('/healthz'), false);
  assert.equal(down.reloads, 0);
});

test('侧边栏：重新载入前回复框里打了一半的字存进 sessionStorage，载入后放回原来的回复框、光标也放回去', async () => {
  const storage = memoryStorage();
  let mode = 'ok';
  const respond = (url) => {
    if (url === '/healthz') return reply(200, { ok: true });
    return mode === 'stale' ? reply(403, { error: '页面过期了，刷新一下' }) : reply(200, SIDE_DATA);
  };
  const before = sidebarPage({ storage, respond });
  assert.ok(await until(() => before.$('sbWaiting').children.length === 1));
  // 点「回复…」、打几个字
  before.$('sbWaiting').querySelectorAll('button').find((b) => b.classList.contains('ghost')).fire('click');
  const input = before.$('sbWaiting').querySelector('input[data-reply]');
  input.value = '先用 A，下周再看';
  input.fire('input');
  // 后台重启了：下一次刷新 403 → 重新载入
  mode = 'stale';
  before.refresh();
  assert.ok(await until(() => before.reloads === 1));
  assert.ok(storage.has('zk.sidebar.restore'));

  mode = 'ok';
  const after = sidebarPage({ storage, respond });
  assert.ok(await until(() => after.$('sbWaiting').querySelector('input[data-reply]')), '回复框应照原样打开');
  assert.equal(storage.has('zk.sidebar.reloadAt.count'), false, '拿到数据后连续重新载入的次数清零');
  const box = after.$('sbWaiting').querySelector('input[data-reply]');
  assert.equal(box.dataset.reply, 'in-1');
  assert.equal(box.value, '先用 A，下周再看');
  assert.ok(await until(() => after.doc.activeElement === box), '光标放回回复框');
  assert.equal(storage.has('zk.sidebar.restore'), false, '放回去以后就清掉');
});

test('侧边栏：连不上时旧数据写明是几点的、三块变灰、计时停住、不能回复；连上后恢复原样', async () => {
  const clock = { now: NOW };
  let mode = 'ok';
  const respond = () => {
    if (mode === 'down') throw new TypeError('Failed to fetch');
    return reply(200, SIDE_DATA);
  };
  const page = sidebarPage({ storage: memoryStorage(), respond, clock });
  const timer = () => page.$('sbWorking').querySelector('.sb-tm[data-since]');
  const chips = () => page.$('sbWaiting').querySelectorAll('button').filter((b) => b.classList.contains('sb-chip'));
  assert.ok(await until(() => page.$('sbSummary').textContent === '1 人在干活 · 1 件等你'));
  assert.equal(timer().textContent, '1 分');
  assert.equal(page.$('sbCard').classList.contains('stale'), false);

  // 5 分钟后后台停了
  clock.now = NOW + 5 * MIN;
  mode = 'down';
  page.refresh();
  const d = new Date(NOW);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  assert.ok(await until(() => page.$('sbSummary').textContent === `未连接到中控后台 · 下面是 ${hhmm} 的旧数据`));
  assert.ok(page.$('sbCard').classList.contains('stale'), '三块列表变灰（.stale）');
  assert.equal(timer().textContent, '1 分', '计时停在取到数据的那一刻');
  assert.equal(chips().length, 3);
  assert.ok(chips().every((b) => b.disabled && b.getAttribute('title') === '连上中控后才能回复'), '快捷回复和「回复…」禁用');

  // 后台回来了：恢复原样
  clock.now = NOW + 6 * MIN;
  mode = 'ok';
  page.refresh();
  assert.ok(await until(() => !page.$('sbCard').classList.contains('stale')));
  assert.equal(page.$('sbSummary').textContent, '1 人在干活 · 1 件等你');
  assert.ok(chips().every((b) => !b.disabled));
  assert.equal(timer().textContent, '7 分');
});

test('侧边栏用时与文案：1 分钟内写「刚开始」、按分钟/小时显示，已停用统一，网络报错不露出英文', async () => {
  const clock = { now: NOW };
  const data = {
    quotas: [{ engine: 'codex', label: 'Codex', off: true }],
    working: [
      { id: 'w0', kind: 'job', roleId: 'backend', who: '后端大师', engine: 'codex', project: '甲', title: '刚开始的活', since: NOW - 30_000, color: '#2563eb', link: 'job=w0&flash=1' },
      { id: 'w1', kind: 'job', roleId: 'frontend', who: '前端大师', engine: 'gemini', project: '甲', title: '十五分钟的活', since: NOW - 15 * MIN - 20_000, color: '#7c3aed', link: 'job=w1&flash=1' },
      { id: 'w2', kind: 'job', roleId: 'reviewer', who: '审查官', engine: 'codex', project: '甲', title: '整一小时的活', since: NOW - 60 * MIN, color: '#059669', link: 'job=w2&flash=1' },
      { id: 'w3', kind: 'job', roleId: 'ideas', who: '点子王', engine: 'gemini', project: '甲', title: '一小时五分的活', since: NOW - 65 * MIN, color: '#d97706', link: 'job=w3&flash=1' },
    ],
    waiting: [
      { id: 'in-1', title: '确认方案', project: '甲', waitText: '刚刚到你这', link: 'inbox=in-1&flash=1', canReply: true, options: ['好'] },
    ],
    waitingCount: 1,
  };
  const page = sidebarPage({
    storage: memoryStorage(),
    clock,
    respond: (url) => {
      if (url.includes('/answer')) throw new TypeError('Failed to fetch');
      return reply(200, data);
    },
  });
  assert.ok(await until(() => page.$('sbWorking').querySelectorAll('.sb-tm[data-since]').length === 4));
  assert.deepEqual(
    page.$('sbWorking').querySelectorAll('.sb-tm[data-since]').map((el) => el.textContent),
    ['刚开始', '15 分', '1 小时', '1 小时 5 分'],
  );
  assert.equal(page.$('sbQuotas').querySelector('.sb-q-pct').textContent, '已停用');
  assert.equal(page.$('sbDots').querySelector('.sb-dot').getAttribute('title'), 'Codex 已停用');

  // 快捷回复遇到断网（Failed to fetch）：兜底成中文提示，不露英文
  page.$('sbWaiting').querySelector('.sb-chip').fire('click');
  const toast = page.$('sbCard').querySelector('.sb-toast');
  assert.ok(await until(() => toast.textContent === '连不上中控后台，请确认中控正在运行后重试'));
});

// ---------- 在 vm 里跑真的主页面 app.js（同 worker-names.test.mjs）：只测重新载入前后用到的那几个函数 ----------
function mainPage() {
  const listeners = {};
  // document.querySelectorAll 交出去的：开着的弹窗、页面上的文字框
  const found = { dialogs: [], fields: [] };
  const element = { addEventListener() {}, elements: { folder: { addEventListener() {} } } };
  const storage = memoryStorage();
  const ctx = vm.createContext({
    document: {
      querySelector: () => element,
      getElementById: () => element,
      querySelectorAll: (sel) => (sel === 'dialog[open]' ? found.dialogs : sel === 'input, textarea' ? found.fields : []),
      addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    },
    navigator: { userAgent: '' },
    localStorage: { getItem: () => null },
    sessionStorage: storage,
    window: { addEventListener() {} },
    setInterval() {},
  });
  vm.runInContext(fs.readFileSync(path.join(REPO, 'app/public/app.js'), 'utf8'), ctx, { filename: 'app.js' });
  return {
    ctx,
    found,
    storage,
    run: (code) => vm.runInContext(code, ctx),
    // 用户在框里打字：app.js 在捕获阶段的 input 事件里记下来
    type: (el) => (listeners.input || []).forEach((fn) => fn({ target: el })),
  };
}

test('主页面：会议室发言框有字、贴了图或正在发，待处理里还开着的那条打了一半，都先不自动重新载入；存好或不要了的字不算', () => {
  // meeting.js 的 views.meeting.unsent：整个 meeting.js 要真页面才跑得起来，从源码里取出这一行，在主页面里配上假的会议室 R 跑
  const meetingJs = fs.readFileSync(path.join(REPO, 'app/public/meeting.js'), 'utf8');
  const unsentSrc = /^\s*unsent: (\(\) => [^\n]+),$/m.exec(meetingJs)?.[1];
  assert.ok(unsentSrc, 'meeting.js 的 views.meeting 应有一行 unsent: () => …');
  const main = mainPage();
  const { run } = main;
  assert.equal(run('hasUnsavedInput()'), false);
  run(`var R = null; views.meeting = { unsent: ${unsentSrc} };`);
  const room = (cmp) => run(`R = ${JSON.stringify(cmp === null ? { cmp: null } : { cmp: { sending: false, pending: [], ta: { value: '' }, ...cmp } })}; hasUnsavedInput()`);
  assert.equal(room(null), false, '会议室没有输入区（散会了）');
  assert.equal(room({}), false, '发言框是空的');
  assert.equal(room({ ta: { value: '  \n ' } }), false, '只有空白');
  assert.equal(room({ ta: { value: '先定方向' } }), true, '发言框里打了字');
  assert.equal(room({ pending: [{ url: 'blob:1', file: 'a.png' }] }), true, '贴了图');
  assert.equal(room({ sending: true }), true, '正在发（框已经先清空了）：发送途中碰上 403 时先不自动重新载入');
  run('R = null');
  assert.equal(run('hasUnsavedInput()'), false, '没进会议室');

  // 待处理里打了一半的回复：只算还开着、能直接回复的那几条
  run(`S.inbox = [{ id: 'in-1', status: 'open', canReply: true }, { id: 'in-2', status: 'open', canReply: false }]`);
  run(`inboxDrafts.set('gone', '在别处处理掉了'); inboxDrafts.set('in-2', '这条不能直接回复'); inboxDrafts.set('in-1', '  ')`);
  assert.equal(run('hasUnsavedInput()'), false, '已经不在、不能直接回复、只有空白的草稿不算');
  run(`inboxDrafts.set('in-1', '先用 A')`);
  assert.equal(run('hasUnsavedInput()'), true);
  run('S.inbox = []');
  assert.equal(run('hasUnsavedInput()'), false, '这一条在别处处理掉了：草稿不算');

  // 弹窗外的框：用户打过字才算，存好了或者不要了（forgetTyped）就不算
  const field = { tagName: 'TEXTAREA', value: '改了一半的任务描述', disabled: false, closest: () => null };
  main.found.fields.push(field);
  assert.equal(run('hasUnsavedInput()'), false, '代码填进去的字不算');
  main.type(field);
  assert.equal(run('hasUnsavedInput()'), true, '用户打过字、还没存');
  main.ctx.panel = { querySelectorAll: () => [field] };
  run('forgetTyped(panel)');
  assert.equal(run('hasUnsavedInput()'), false, '任务面板点了「保存」以后不再算没保存');
});

test('主页面：重新载入前把待处理里没发出去的回复（正在发的快捷回复也算）、会议室和发言框里的字存起来，载入后取一次就删掉', () => {
  const main = mainPage();
  const { run, storage } = main;
  main.ctx.meetingSnap = { room: 'm-1', draft: { room: 'm-1', text: '会上要说的那段话' } };
  run('views.meeting = { snapshot: () => meetingSnap }');
  run(`page = 'meeting'`);
  run(`inboxDrafts.set('in-1', '先用 A'); inboxDrafts.set('in-3', '   ')`);
  // 点了快捷回复、正在发的时候页面要重新载入：这句也存下来，载入后放进回复框；已经有草稿的不覆盖
  run(`inboxSending.set('in-2', 'B'); inboxSending.set('in-1', '不覆盖草稿')`);
  run('saveForReload()');
  const saved = JSON.parse(storage.getItem('zk.resume'));
  assert.equal(saved.page, 'meeting');
  assert.deepEqual(saved.drafts, [['in-1', '先用 A'], ['in-2', 'B']]);
  assert.deepEqual(saved.meeting, { room: 'm-1', draft: { room: 'm-1', text: '会上要说的那段话' } });
  assert.deepEqual(JSON.parse(run('JSON.stringify(takeResume())')), saved);
  assert.equal(storage.getItem('zk.resume'), null, '取过一次就删掉');
  assert.equal(run('takeResume()'), null);
});
