// 侧边栏数据、接口与通知直达链接：额度颜色分级、消耗速度、待处理时间与链接、接替显示小时工、pageLink 带 flash=1
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { api, fixture, lines } from './fixture.mjs';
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
      ['gemini', 90, 'red', null], // Gemini 只有当前 1 条点，记录不够不显示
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
  assert.equal(sub2.who, '小时工（Gemini）接替审查官');
  assert.doesNotMatch(sub2.who, /^(Claude|Codex|Gemini) ?接替/);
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
      name: 'Gemini',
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
