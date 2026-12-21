// 新手引导：无 setup 降级、总览三步上手与 4 格演示、没装/没登录展示、例子带入新建弹窗、先不看与设置重看、
// 项目页「去跟项目经理说」（成功与失败手动三步）、老用户静默、每页小提示一次一条且看过不再出。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = path.join(REPO, 'app/public');

function memoryStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    has: (k) => m.has(k),
  };
}

function createHarness({
  files = ['app.js', 'monitor.js', 'member.js', 'now.js', 'team-switch.js', 'onboarding.js', 'overview.js', 'settings.js'],
  fetchImpl,
  local = {},
  session = {},
  reducedMotion = false,
} = {}) {
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const ids = new Map();

  function matchPart(el, part) {
    const tagM = /^[a-z]+/i.exec(part);
    if (tagM && el.tagName !== tagM[0].toUpperCase()) return false;
    for (const [, id] of part.matchAll(/#([\w-]+)/g)) if (el.id !== id) return false;
    for (const [, cls] of part.matchAll(/\.([\w-]+)/g)) if (!el.classList.contains(cls)) return false;
    for (const [, attr, val] of part.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      if (val !== undefined) {
        if (el.getAttribute(attr) !== val) return false;
      } else if (!el.hasAttr(attr)) return false;
    }
    return true;
  }

  function queryAll(roots, sel) {
    const out = [];
    const seen = new Set();
    const push = (el) => {
      if (!seen.has(el)) {
        seen.add(el);
        out.push(el);
      }
    };
    for (const group of String(sel || '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const parts = group.split(/\s+/);
      if (parts.length === 1) {
        for (const el of roots) if (matchPart(el, parts[0])) push(el);
      } else {
        let cur = roots;
        for (let i = 0; i < parts.length; i++) {
          const hit = cur.filter((el) => matchPart(el, parts[i]));
          if (i === parts.length - 1) hit.forEach(push);
          else cur = hit.flatMap((el) => el.all());
        }
      }
    }
    return out;
  }

  class El {
    constructor(tag = 'div') {
      this.tagName = String(tag).toUpperCase();
      this.id = '';
      this.children = [];
      this.parentNode = null;
      this._root = false;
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
      this.open = false;
      this.value = '';
      this.checked = false;
      this.offsetTop = 0;
      this.offsetWidth = 320;
      this.offsetHeight = 200;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.scrolled = false;
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get isConnected() {
      return !!this._root || !!this.parentNode?.isConnected;
    }
    get childElementCount() {
      return this.children.filter((c) => c instanceof El).length;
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
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === 'id') {
        this.id = String(v);
        ids.set(this.id, this);
      }
      if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v);
      if (k === 'hidden' || k === 'disabled') this[k] = true;
    }
    getAttribute(k) {
      if (k in this.attrs) return this.attrs[k];
      if (k === 'id' && this.id) return this.id;
      return null;
    }
    removeAttribute(k) {
      delete this.attrs[k];
      if (k.startsWith('data-')) delete this.dataset[camel(k.slice(5))];
      if (k === 'hidden' || k === 'disabled') this[k] = false;
    }
    hasAttr(k) {
      if (k === 'open') return 'open' in this.attrs || !!this.open;
      return k.startsWith('data-') ? camel(k.slice(5)) in this.dataset : k in this.attrs;
    }
    hasAttribute(k) {
      return this.hasAttr(k);
    }
    addEventListener(type, fn) {
      (this.listeners[type] ||= []).push(fn);
    }
    fire(type, ev = {}) {
      for (const fn of this.listeners[type] || []) fn({ target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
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
    prepend(...kids) {
      for (const k of [...kids].reverse()) {
        if (k instanceof El) {
          k.remove();
          k.parentNode = this;
        }
        this.children.unshift(k);
      }
    }
    after(...kids) {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      for (const k of kids) {
        if (k instanceof El) {
          k.remove();
          k.parentNode = this.parentNode;
        }
        this.parentNode.children.splice(i + 1, 0, k);
      }
    }
    replaceChildren(...kids) {
      for (const k of this.children) if (k instanceof El) k.parentNode = null;
      this.children = [];
      this.append(...kids);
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
    closest(sel) {
      const parts = String(sel || '').split(',').map((s) => s.trim()).filter(Boolean);
      let cur = this;
      while (cur) {
        if (parts.some((p) => matchPart(cur, p))) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(sel) {
      return queryAll(this.all(), sel);
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    showModal() {
      this.open = true;
    }
    close() {
      this.open = false;
      this.fire('close');
    }
    scrollIntoView() {
      this.scrolled = true;
    }
    focus() {
      doc.activeElement = this;
    }
    blur() {
      if (doc.activeElement === this) doc.activeElement = null;
    }
    select() {}
    setSelectionRange(start, end) {
      this.selectionStart = start;
      this.selectionEnd = end;
    }
    getBoundingClientRect() {
      return { width: 200, height: 32, left: 40, top: 60, right: 240, bottom: 92 };
    }
    getClientRects() {
      return this.hidden ? [] : [this.getBoundingClientRect()];
    }
  }

  const DIALOG_IDS = new Set(['newProjectDlg', 'meetDlg', 'planDlg', 'confirmDlg', 'roleDlg', 'settingsDlg', 'diffDlg']);
  const ensureId = (id, tag) => {
    if (!ids.has(id)) {
      const el = new El(tag || (DIALOG_IDS.has(id) ? 'dialog' : 'div'));
      el.id = id;
      el.attrs.id = id;
      el._root = true;
      if (id === 'newProjectForm') {
        const folder = new El('input');
        const name = new El('input');
        const idea = new El('textarea');
        el.elements = { folder, name, idea };
        el.reset = () => {
          folder.value = '';
          name.value = '';
          idea.value = '';
        };
      }
      ids.set(id, el);
    }
    return ids.get(id);
  };

  // 预建 4 个有小提示的页面卡片头部，测试提示条插在 .card-head 下面
  for (const cid of ['overviewView', 'projectView', 'rolesView', 'meetingView', 'reportView']) {
    const card = ensureId(cid, 'section');
    const head = new El('header');
    head.className = 'card-head';
    card.append(head);
  }
  ensureId('rolesView').append(ensureId('teamSwitchBar'));
  ensureId('obGlobalBanner').hidden = true;

  const body = new El('body');
  body._root = true;
  const docEl = new El('html');
  const allDocNodes = () => {
    const seen = new Set();
    const out = [];
    const walk = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      out.push(el);
      for (const c of el.children) if (c instanceof El) walk(c);
    };
    walk(body);
    for (const el of ids.values()) walk(el);
    return out;
  };

  const doc = {
    body,
    documentElement: docEl,
    activeElement: null,
    hidden: false,
    getElementById: (id) => ensureId(id),
    createElement: (tag) => new El(tag),
    createElementNS: (_ns, tag) => new El(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    querySelector: (sel) => (sel.includes('zk-token') ? { content: 'tok' } : queryAll(allDocNodes(), sel)[0] || null),
    querySelectorAll: (sel) => queryAll(allDocNodes(), sel),
    addEventListener() {},
  };

  // 可控假定时器：推进时间以测试 4 秒完成收起、6 秒演示步骤
  let nowMs = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { at: nowMs + Math.max(0, Number(ms) || 0), fn });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const advanceTimers = (ms) => {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const [id, t] of timers.entries()) {
        if (t.at <= target && (!earliest || t.at < earliest.at)) earliest = { id, ...t };
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      nowMs = earliest.at;
      earliest.fn();
    }
    nowMs = target;
  };

  const copied = [];
  const localStore = memoryStorage(local);
  const sessionStore = memoryStorage(session);
  const defaultFetch = async () => ({ ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] }, events: [], context: [] }) });

  const ctx = vm.createContext({
    document: doc,
    Node: El,
    CSS: { escape: (x) => String(x) },
    navigator: {
      userAgent: '',
      clipboard: {
        writeText: async (txt) => {
          copied.push(txt);
        },
      },
    },
    localStorage: localStore,
    sessionStorage: sessionStore,
    location: { hash: '', pathname: '/', search: '' },
    innerWidth: 1280,
    innerHeight: 800,
    fetch: fetchImpl || defaultFetch,
    URLSearchParams,
    matchMedia: (q) => ({ matches: reducedMotion && String(q).includes('prefers-reduced-motion') }),
    ResizeObserver: class ResizeObserver { observe() {} },
    MutationObserver: class MutationObserver { observe() {} },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: (fn) => (fn(), 0),
    cancelAnimationFrame() {},
    console,
  });
  vm.runInContext('globalThis.window = globalThis; window.addEventListener = () => {}; window.history = { replaceState() {} };', ctx);
  for (const file of files) {
    vm.runInContext(fs.readFileSync(path.join(PUBLIC, file), 'utf8'), ctx, { filename: file });
  }

  const textOf = (el) => {
    if (!el) return '';
    if (el.nodeType === 3) return el.textContent;
    return [el.textContent, ...(el.children || []).map(textOf)].filter(Boolean).join(' ');
  };

  return {
    ctx,
    doc,
    localStore,
    sessionStore,
    copied,
    advanceTimers,
    $: ensureId,
    textOf,
    run: (code) => vm.runInContext(code, ctx),
  };
}

const sampleCfg = {
  notify: { mac: true, jobs: true, claudeDone: false, quiet: { enabled: false, from: '22:00', to: '08:00' } },
  sidebar: { enabled: true },
  failover: { warnAt: 85, enabled: true, cooldownMin: 60, order: ['claude', 'codex', 'gemini'], writeOrder: ['gemini', 'codex', 'claude'] },
  pause: { threshold: 90 },
  projects: { ignore: [] },
  research: { webFetchDomains: [] },
  watchdog: { mainSilentMin: 30, jobSilentMin: 30, permissionRemindMin: 10 },
};

const flush = () => new Promise((r) => setTimeout(r, 15));

test('index.html 按要求顺序引入 onboarding.css 与 onboarding.js', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const ovCss = html.indexOf('/overview.css');
  const obCss = html.indexOf('/onboarding.css');
  const obJs = html.indexOf('/onboarding.js');
  const ovJs = html.indexOf('/overview.js');
  assert.ok(ovCss >= 0 && obCss > ovCss, 'onboarding.css 应在 overview.css 后面');
  assert.ok(obJs >= 0 && ovJs > obJs, 'onboarding.js 应在 overview.js 前面');
  assert.match(html, /id="obGlobalBanner"/);
});

test('没有 S.setup 时整块引导不出现，页面照旧能用', async () => {
  const fetchImpl = async (url) => {
    if (String(url) === '/api/config') return { ok: true, status: 200, json: async () => ({ config: sampleCfg, defaults: sampleCfg }) };
    return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] }, events: [], context: [] }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, doc, textOf } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.projects = [];
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();

  // 总览退回原来的「还没有项目」
  assert.equal($('ovBody').querySelector('.ob-card'), null);
  assert.match(textOf($('ovBody')), /还没有项目/);
  // 顶栏无 Claude 提示
  assert.equal($('obGlobalBanner').hidden, true);
  // 团队页三家无「没装 / 没登录」小标签
  run("teamSwitch.renderBar($('teamSwitchBar'));");
  assert.equal($('teamSwitchBar').querySelector('.ob-eng-tag'), null);
  // 项目页「未运行」退回原「下一步」提示，无「去跟项目经理说」按钮
  run(`
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'off' }];
    current = '甲';
    page = 'project';
    views.now.show();
  `);
  await flush();
  assert.equal($('nowBody').querySelector('.ob-open-claude'), null);
  assert.match(textOf($('nowBody')), /下一步：/);
  // 页面小提示不出现
  run("showPage('roles'); showPage('meeting'); showPage('report');");
  assert.equal(doc.querySelectorAll('.ob-page-tip').length, 0);
  // 设置页不出现新手引导行
  await run("openSettings('prefs')");
  await flush();
  assert.equal($('settingsPrefs').querySelector('.ob-settings-sec'), null);
});

test('三步依次展开、没装/没登录展示（总览 + 团队页 + 全局顶栏）、三步做完 4 秒后收走', async () => {
  const posts = [];
  let currentSetup = {
    engines: {
      claude: { state: 'missing', version: '', checkedAt: 1, fix: { text: '还没装 Claude Code', command: 'npm i -g @anthropic-ai/claude-code', url: '' } },
      codex: { state: 'missing', version: '', checkedAt: 1, fix: { text: '还没装 Codex 命令行', command: 'npm install -g @openai/codex', url: '' } },
      gemini: { state: 'signed-out', version: '1.2.0', checkedAt: 1, fix: { text: '还没登录 Antigravity', command: 'agy login', url: '' } },
    },
    steps: { claude: false, project: false, talk: false },
    done: false,
    dismissed: false,
    tips: [],
  };
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') {
      posts.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
      if (u === '/api/setup/check') {
        currentSetup = {
          ...currentSetup,
          engines: { ...currentSetup.engines, claude: { state: 'ready', version: '2.1.0', checkedAt: 2, fix: null } },
          steps: { claude: true, project: false, talk: false },
        };
        return { ok: true, status: 200, json: async () => currentSetup };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, textOf, advanceTimers } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.projects = [];
    S.setup = ${JSON.stringify(currentSetup)};
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();

  // 第 1 步展开，其余折叠；显示没装文案、命令与副说明；全局顶栏显示 Claude 未连上
  const card = $('ovBody').querySelector('.ob-card');
  assert.ok(card, '应显示三步上手卡片');
  assert.match(textOf(card), /三步，派出第一件事/);
  assert.equal(card.querySelectorAll('.ob-step-body').length, 1, '同一时间只有当前步展开');
  assert.ok(card.querySelector('[data-ob-step="claude"]').classList.contains('is-active'));
  assert.match(textOf(card), /还没装 Claude Code/);
  assert.match(textOf(card), /npm i -g @anthropic-ai\/claude-code/);
  assert.match(textOf(card), /Codex、Antigravity 可以以后再接/);
  // 总览上卡片正说着同一件事，顶上不重复；去别的页面才出现
  assert.equal($('obGlobalBanner').hidden, true);
  run("page = 'roles'; window.onboarding.onRoute();");
  assert.equal($('obGlobalBanner').hidden, false);
  assert.match(textOf($('obGlobalBanner')), /Claude Code 还没连上，项目经理开不了工/);

  // 团队页三家状态标签与弹层：codex 没装、gemini 没登录；点「怎么接上」展开修复命令和重新检查
  run("page = 'roles'; teamSwitch.renderBar($('teamSwitchBar'));");
  const bar = $('teamSwitchBar');
  const codexCap = bar.querySelector('[data-engine="codex"]');
  const geminiCap = bar.querySelector('[data-engine="gemini"]');
  assert.match(textOf(codexCap), /没装/);
  assert.match(textOf(codexCap), /怎么接上/);
  assert.match(textOf(geminiCap), /没登录/);
  codexCap.querySelector('.ob-eng-how').fire('click');
  const pop = $('teamSwitchPop');
  assert.equal(pop.hidden, false);
  assert.match(textOf(pop), /还没装 Codex 命令行/);
  assert.match(textOf(pop), /npm install -g @openai\/codex/);
  assert.match(textOf(pop), /重新检查/);

  // 回到总览，点第 1 步「重新检查」→ Claude 就绪 → 自动进到第 2 步，顶栏消失
  run("page = 'overview'; views.overview.rerender();");
  const recheckBtn = $('ovBody').querySelectorAll('button').find((b) => textOf(b).includes('重新检查'));
  recheckBtn.fire('click');
  await flush();
  assert.ok(posts.some((p) => p.url === '/api/setup/check'));
  assert.equal($('obGlobalBanner').hidden, true, 'Claude 连上后全局顶栏应消失');
  const step1 = $('ovBody').querySelector('[data-ob-step="claude"]');
  const step2 = $('ovBody').querySelector('[data-ob-step="project"]');
  assert.ok(step1.classList.contains('is-done'));
  assert.match(textOf(step1), /已连上/);
  assert.ok(step2.classList.contains('is-active'));
  assert.equal($('ovBody').querySelectorAll('.ob-step-body').length, 1);

  // 第 2 步完成 → 自动展开第 3 步
  run(`
    S.projects = [{ name: '记账小网页', dir: '/tmp/book', desc: '做一个记账小网页', state: 'off' }];
    S.setup.steps.project = true;
    window.onboarding.sync();
    views.overview.update();
  `);
  const step3 = $('ovBody').querySelector('[data-ob-step="talk"]');
  assert.ok($('ovBody').querySelector('[data-ob-step="project"]').classList.contains('is-done'));
  assert.ok(step3.classList.contains('is-active'));
  assert.match(textOf(step3), /去跟项目经理说/);
  assert.match(textOf(step3), /第一句可以这样说/);
  // 刚建好、没说过话：标题直接说下一步；说过话的用原来的说法
  assert.match(run("window.onboarding.offTitle(S.projects[0])"), /跟项目经理说一句就开工/);
  assert.equal(run("window.onboarding.offTitle({ name: '乙', state: 'off', since: 1 })"), '');

  // 第 3 步完成 → 变成一行完成横条，4 秒后自己收走
  run(`
    S.setup.steps.talk = true;
    S.setup.done = true;
    window.onboarding.sync();
    views.overview.update();
  `);
  assert.ok($('ovBody').querySelector('.ob-done-banner'), '三步做完应换成完成横条');
  assert.match(textOf($('ovBody')), /上手完成，剩下的交给项目经理/);
  advanceTimers(4100);
  assert.equal($('ovBody').querySelector('.ob-done-banner'), null, '约 4 秒后完成横条应自己收走');
  assert.equal($('ovBody').querySelector('.ob-card'), null);
});

test('3 个例子能带进新建项目弹窗，并原地展开「看看它怎么干活」4 格演示（含减少动态效果）', async () => {
  const setup = {
    engines: { claude: { state: 'ready', version: '2.1.0', checkedAt: 1, fix: null }, codex: { state: 'unknown', version: '', checkedAt: 1, fix: null }, gemini: { state: 'unknown', version: '', checkedAt: 1, fix: null } },
    steps: { claude: true, project: false, talk: false },
    done: false,
    dismissed: false,
    tips: [],
  };

  // 普通模式：点例子填好名字和想法；点「看看它怎么干活」依次亮起
  const h = createHarness();
  const { run, $, textOf, advanceTimers } = h;
  run(`
    S.roles = [
      { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true },
      { id: 'designer', name: '设计师', engine: 'gemini', mode: 'plan' },
      { id: 'frontend', name: '前端大师', engine: 'codex', mode: 'write' },
      { id: 'reviewer', name: '审查官', engine: 'codex', mode: 'review' },
    ];
    S.setup = ${JSON.stringify(setup)};
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();

  const exBtns = $('ovBody').querySelectorAll('.ob-example-btn');
  assert.equal(exBtns.length, 3);
  assert.deepEqual(
    exBtns.map((b) => b.textContent),
    ['做一个记账小网页', '写一条产品介绍短视频的脚本', '整理一份租房对比表'],
  );

  exBtns[0].fire('click');
  assert.equal($('newProjectDlg').open, true);
  assert.equal($('newProjectForm').elements.name.value, '记账小网页');
  assert.match($('newProjectForm').elements.idea.value, /记账小网页/);

  // 演示默认收起、不自动播放；点开后从第 1 格依次亮到第 4 格
  assert.equal($('ovBody').querySelector('.ob-demo-box'), null);
  const toggle = $('ovBody').querySelector('.ob-demo-toggle');
  toggle.fire('click');
  const demo = $('ovBody').querySelector('.ob-demo-box');
  assert.ok(demo);
  assert.match(textOf(demo), /这是演示/);
  assert.equal(demo.querySelectorAll('.ob-demo-panel.lit').length, 1);
  advanceTimers(1500);
  assert.equal(demo.querySelectorAll('.ob-demo-panel.lit').length, 2);
  advanceTimers(3000);
  assert.equal(demo.querySelectorAll('.ob-demo-panel.lit').length, 4);

  // 减少动态效果：点开立刻 4 格全亮
  const h2 = createHarness({ reducedMotion: true });
  h2.run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.setup = ${JSON.stringify(setup)};
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();
  h2.$('ovBody').querySelector('.ob-demo-toggle').fire('click');
  assert.equal(h2.$('ovBody').querySelectorAll('.ob-demo-panel.lit').length, 4, '减少动态效果时 4 格应直接全部亮起');
});

test('「先不看」收起并提示，在设置里「重新看一遍」可找回（含已 done 用户重看）', async () => {
  const posts = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u === '/api/config') return { ok: true, status: 200, json: async () => ({ config: sampleCfg, defaults: sampleCfg }) };
    if (opts.method === 'POST') {
      posts.push({ url: u, body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, textOf } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.setup = {
      engines: { claude: { state: 'ready' }, codex: { state: 'ready' }, gemini: { state: 'ready' } },
      steps: { claude: true, project: false, talk: false },
      done: false,
      dismissed: false,
      tips: ['roles'],
    };
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();

  // 点「先不看」
  $('ovBody').querySelector('.ob-dismiss').fire('click');
  await flush();
  assert.equal($('ovBody').querySelector('.ob-card'), null);
  assert.match(textOf($('toasts')), /可以在设置里重新打开/);
  assert.ok(posts.some((p) => p.url === '/api/setup/dismiss' && p.body?.dismissed === true));

  // 在设置里点「重新看一遍」：清掉 dismissed 和 tips，回到总览显示卡片
  posts.length = 0;
  run("showPage('roles');");
  await run("openSettings('prefs')");
  await flush();
  const reopenBtn = $('settingsPrefs').querySelector('.ob-settings-sec button');
  assert.equal(reopenBtn.textContent, '重新看一遍');
  reopenBtn.fire('click');
  await flush();
  assert.equal($('settingsDlg').open, false);
  assert.equal(run('page'), 'overview');
  assert.ok(posts.some((p) => p.url === '/api/setup/dismiss' && p.body?.dismissed === false));
  assert.ok(posts.some((p) => p.url === '/api/setup/tips' && p.body?.reset === true));
  assert.ok($('ovBody').querySelector('.ob-card'), '重新看一遍后总览应重新显示三步卡片');

  // 已经 done 的老用户，在设置点「重新看一遍」：卡片显示三步全打勾 + 看看它怎么干活
  run(`
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    S.setup = {
      engines: { claude: { state: 'ready' }, codex: { state: 'ready' }, gemini: { state: 'ready' } },
      steps: { claude: true, project: true, talk: true },
      done: true,
      dismissed: false,
      tips: ['flow', 'roles'],
    };
    window.onboarding.sync();
  `);
  await run("openSettings('prefs')");
  await flush();
  $('settingsPrefs').querySelector('.ob-settings-sec button').fire('click');
  await flush();
  const card = $('ovBody').querySelector('.ob-card');
  assert.ok(card, '已 done 用户重看时应显示卡片');
  assert.equal(card.querySelectorAll('.ob-step.is-done').length, 3, '三步都应打勾');
  assert.ok(card.querySelector('.ob-demo-toggle'), '应带「看看它怎么干活」按钮');
});

test('项目页「去跟项目经理说」：打开成功提示、打开失败展开三步手动做法、首次与已聊过项目区分', async () => {
  let shouldFail = false;
  const openBodies = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST' && u.endsWith('/open-claude')) {
      if (shouldFail) {
        return { ok: false, status: 400, json: async () => ({ error: '没找到 Claude 桌面软件，先下载安装', url: 'https://claude.ai/download', dir: '/Users/me/General/记账小网页' }) };
      }
      openBodies.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ events: [], context: [], tasks: [] }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, textOf, copied } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.setup = {
      engines: { claude: { state: 'ready' }, codex: { state: 'unknown' }, gemini: { state: 'unknown' } },
      steps: { claude: true, project: true, talk: false },
      done: false,
      dismissed: false,
      tips: [],
    };
    S.projects = [
      { name: '记账小网页', dir: '/Users/me/General/记账小网页', desc: '做一个记账小网页', state: 'off' },
      { name: '空白项目', dir: '/Users/me/General/空白项目', desc: '', state: 'off' },
      { name: '老项目', dir: '/Users/me/General/老项目', desc: '旧需求', state: 'off', since: 1700000000000 },
    ];
    current = '记账小网页';
    page = 'project';
    views.now.show();
  `);
  await flush();

  // 从没聊过且填了想法：有按钮 + 第一句提示 + 复制
  assert.match(textOf($('nowBody')), /去跟项目经理说/);
  assert.match(textOf($('nowBody')), /第一句可以这样说/);
  assert.match(textOf($('nowBody')), /按我写的想法开始/);
  $('nowBody').querySelector('.ob-prompt-box button').fire('click');
  await flush();
  assert.match(copied[0], /按我写的想法开始/);

  // 点打开成功：第一句话一起带过去，告诉用户接着会看到什么；没弹出来能自己展开手动步骤
  $('nowBody').querySelector('.ob-open-claude').fire('click');
  await flush();
  assert.deepEqual(openBodies, [{ prompt: copied[0] }]);
  assert.match(textOf($('nowBody').querySelector('.ob-opened')), /点信任.*按回车就开工/);
  assert.equal($('nowBody').querySelector('.ob-manual'), null);
  $('nowBody').querySelector('.ob-opened button').fire('click');
  await flush();
  assert.match(textOf($('nowBody').querySelector('.ob-manual')), /手动打开也很快.*点 Code.*记账小网页/);

  // 点打开失败：不弹红错框，在按钮下方展开三步手动做法 + 路径 + 复制路径
  shouldFail = true;
  $('nowBody').querySelector('.ob-open-claude').fire('click');
  await flush();
  const manual = $('nowBody').querySelector('.ob-manual');
  assert.ok(manual, '失败时应在按钮下面展开手动做法');
  const mText = textOf(manual);
  assert.match(mText, /没找到 Claude 桌面软件.*去下载/);
  assert.equal(manual.querySelector('a').getAttribute('href'), 'https://claude.ai/download');
  assert.match(mText, /打开 Claude 桌面软件/);
  assert.match(mText, /点 Code/);
  assert.match(mText, /选这个文件夹/);
  assert.match(mText, /\/Users\/me\/General\/记账小网页/);
  assert.equal($('toasts').querySelector('.toast.err'), null, '失败时不弹错误框');
  manual.querySelector('button').fire('click');
  await flush();
  assert.equal(copied.at(-1), '/Users/me/General/记账小网页');

  // 没填想法的项目：提示句为「我想做……，先问我几个问题再开始」
  run("current = '空白项目'; views.now.reset(); views.now.update(true);");
  await flush();
  assert.match(textOf($('nowBody')), /我想做……，先问我几个问题再开始/);

  // 已经聊过的项目：只留按钮，没有「第一句可以这样说」
  run("current = '老项目'; views.now.reset(); views.now.update(true);");
  await flush();
  assert.ok($('nowBody').querySelector('.ob-open-claude'));
  assert.equal($('nowBody').querySelector('.ob-prompt-box'), null, '已聊过的项目不显示第一句提示');
  shouldFail = false;
  $('nowBody').querySelector('.ob-open-claude').fire('click');
  await flush();
  assert.deepEqual(openBodies.at(-1), {}, '聊过的项目不替用户填话');
});

test('老用户（更新前已 done）不出现卡片和小提示；新用户小提示一次只出一条，点知道了或离开页面不再出', async () => {
  const tipPosts = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST' && u === '/api/setup/tips') {
      tipPosts.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
  };

  // 1) 老用户：localStorage 没走过未完成态，S.setup.done 一上来就是 true → 卡片与 4 个页面小提示都不出现
  const oldH = createHarness({ fetchImpl });
  oldH.run(`
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    S.setup = {
      engines: { claude: { state: 'ready' }, codex: { state: 'ready' }, gemini: { state: 'ready' } },
      steps: { claude: true, project: true, talk: true },
      done: true,
      dismissed: false,
      tips: [],
    };
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();
  assert.equal(oldH.$('ovBody').querySelector('.ob-card'), null, '老用户不出现三步卡片');
  assert.equal(oldH.$('ovBody').querySelector('.ob-done-banner'), null, '老用户不出现完成横条');
  oldH.run("showPage('roles');");
  assert.equal(oldH.doc.querySelectorAll('.ob-page-tip').length, 0, '老用户团队页不出现小提示');
  oldH.run("showPage('meeting');");
  assert.equal(oldH.doc.querySelectorAll('.ob-page-tip').length, 0, '老用户会议室不出现小提示');
  oldH.run("showPage('report');");
  assert.equal(oldH.doc.querySelectorAll('.ob-page-tip').length, 0, '老用户报表页不出现小提示');
  oldH.run("showPage('project'); showView('flow');");
  assert.equal(oldH.doc.querySelectorAll('.ob-page-tip').length, 0, '老用户任务图不出现小提示');

  // 2) 更新后走上手的用户：一次只出一条，点「知道了」或离开页面就记下不再出
  const newH = createHarness({ fetchImpl });
  newH.run(`
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    S.setup = {
      engines: { claude: { state: 'ready' }, codex: { state: 'ready' }, gemini: { state: 'ready' } },
      steps: { claude: true, project: true, talk: false },
      done: false,
      dismissed: false,
      tips: [],
    };
    page = 'overview';
    window.onboarding.sync();
  `);
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 0, '总览页不出现小提示');

  // 进入团队页 → 出现团队提示，点「知道了」→ 记下且不再出现
  newH.run("showPage('roles');");
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 1);
  assert.match(newH.textOf(newH.$('rolesView').querySelector('.ob-page-tip')), /每个职位都能换人、换工具/);
  newH.$('rolesView').querySelector('.ob-page-tip button').fire('click');
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 0);
  assert.deepEqual(tipPosts.at(-1), { id: 'roles' });
  newH.run("showPage('overview'); showPage('roles');");
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 0, '点过「知道了」不再出现');

  // 进入会议室不点「知道了」，直接切到用量报表 → 会议室记下，报表出现，始终最多一条
  newH.run("showPage('meeting');");
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 1);
  assert.match(newH.textOf(newH.$('meetingView').querySelector('.ob-page-tip')), /拿不准的事/);
  newH.run("showPage('report');");
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 1, '同一时间最多一条提示');
  assert.deepEqual(tipPosts.at(-1), { id: 'meeting' });
  assert.match(newH.textOf(newH.$('reportView').querySelector('.ob-page-tip')), /每天早上自动整理/);
  // 再回会议室不再出现
  newH.run("showPage('meeting');");
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 0, '离开页面已记下，回来不再出');
  assert.deepEqual(tipPosts.at(-1), { id: 'report' });

  // 完成上手后（done: true），因这台电脑走过上手，任务图仍会首次展示小提示
  newH.run(`
    S.setup.steps.talk = true;
    S.setup.done = true;
    window.onboarding.sync();
    showPage('project');
    showView('flow');
  `);
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 1);
  assert.match(newH.textOf(newH.$('projectView').querySelector('.ob-page-tip')), /从左往右看/);
  newH.run("showView('now');");
  assert.equal(newH.doc.querySelectorAll('.ob-page-tip').length, 0);
  assert.deepEqual(tipPosts.at(-1), { id: 'flow' });
});

test('已 done 且 Claude 掉登录：点「去看看」展开第 1 步修复、顶上横条收起，连上后恢复三步全勾且不消失', async () => {
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST' && u === '/api/setup/check') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          engines: {
            claude: { state: 'ready', version: '2.1.0', checkedAt: 2, fix: null },
            codex: { state: 'ready', version: '1.0.0', checkedAt: 2, fix: null },
            gemini: { state: 'ready', version: '1.2.0', checkedAt: 2, fix: null },
          },
          steps: { claude: true, project: true, talk: true },
          done: true,
          dismissed: false,
          tips: ['flow', 'roles'],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, textOf } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    S.setup = {
      engines: {
        claude: { state: 'signed-out', version: '2.1.0', checkedAt: 1, fix: { text: '还没登录 Claude Code', command: 'claude login', url: '' } },
        codex: { state: 'ready', version: '1.0.0', checkedAt: 1, fix: null },
        gemini: { state: 'ready', version: '1.2.0', checkedAt: 1, fix: null },
      },
      steps: { claude: false, project: true, talk: true },
      done: true,
      dismissed: false,
      tips: ['flow', 'roles'],
    };
    page = 'overview';
    window.onboarding.sync();
    views.overview.update();
  `);
  await flush();

  // 还没点「去看看」：顶上横条显示，总览无卡片
  assert.equal($('obGlobalBanner').hidden, false);
  assert.equal($('ovBody').querySelector('.ob-card'), null);
  assert.doesNotMatch(textOf($('ovBody')), /一切正常/, 'Claude Code 没连上时不能说一切正常');

  // 点「去看看」：总览卡片展开第 1 步（有命令和重新检查），第 2/3 步打勾，顶上横条收起
  $('obGlobalBanner').querySelector('button').fire('click');
  await flush();
  assert.equal(run('page'), 'overview');
  assert.equal($('obGlobalBanner').hidden, true, '卡片正展开第 1 步时顶上横条应收起');
  const card = $('ovBody').querySelector('.ob-card');
  assert.ok(card, '应显示引导卡片');
  const step1 = card.querySelector('[data-ob-step="claude"]');
  assert.ok(step1.classList.contains('is-active'), '第 1 步应展开');
  assert.equal(step1.classList.contains('is-done'), false, '第 1 步不能误画成已连上');
  assert.match(textOf(step1), /还没登录 Claude Code/);
  assert.match(textOf(step1), /claude login/);
  const recheckBtn = step1.querySelectorAll('button').find((b) => textOf(b).includes('重新检查'));
  assert.ok(recheckBtn, '第 1 步应有「重新检查」按钮');
  assert.ok(card.querySelector('[data-ob-step="project"]').classList.contains('is-done'));
  assert.ok(card.querySelector('[data-ob-step="talk"]').classList.contains('is-done'));

  // 点「重新检查」连上后：重看模式卡片恢复成三步全勾，不自己消失
  recheckBtn.fire('click');
  await flush();
  const cardAfter = $('ovBody').querySelector('.ob-card');
  assert.ok(cardAfter, '连上后重看模式卡片不应自己消失');
  assert.equal(cardAfter.querySelectorAll('.ob-step.is-done').length, 3, '应恢复三步全勾');
  assert.match(textOf(cardAfter.querySelector('[data-ob-step="claude"]')), /已连上/);
  assert.match(textOf($('ovBody')), /一切正常/);
  assert.equal($('obGlobalBanner').hidden, true);
});

test('同样状态连续 sync() 三次，全局横条里的按钮保持同一个节点不重建', () => {
  const h = createHarness();
  const { run, $ } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    S.setup = {
      engines: {
        claude: { state: 'signed-out', version: '2.1.0', checkedAt: 1, fix: { text: '还没登录 Claude Code', command: 'claude login', url: '' } },
        codex: { state: 'ready' },
        gemini: { state: 'ready' },
      },
      steps: { claude: false, project: true, talk: true },
      done: true,
      dismissed: false,
      tips: [],
    };
    page = 'roles';
    window.onboarding.sync();
  `);

  const btn1 = $('obGlobalBanner').querySelector('button');
  assert.ok(btn1, '横条应渲染「去看看」按钮');
  run('window.onboarding.sync();');
  const btn2 = $('obGlobalBanner').querySelector('button');
  run('window.onboarding.sync();');
  const btn3 = $('obGlobalBanner').querySelector('button');
  assert.strictEqual(btn2, btn1, '第 2 次 sync() 不应重建横条按钮');
  assert.strictEqual(btn3, btn1, '第 3 次 sync() 不应重建横条按钮');
});

test('空项目页连续刷新不重建卡片、点演示与重新检查可更新，停在总览或有项目时不留 #projectEmpty', async () => {
  let checkCount = 0;
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST' && u === '/api/setup/check') {
      checkCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          engines: {
            claude: { state: 'ready', version: '2.1.0', checkedAt: 2, fix: null },
            codex: { state: 'unknown', version: '', checkedAt: 2, fix: null },
            gemini: { state: 'unknown', version: '', checkedAt: 2, fix: null },
          },
          steps: { claude: true, project: false, talk: false },
          done: false,
          dismissed: false,
          tips: [],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, textOf } = h;

  run(`
    S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }];
    S.projects = [];
    S.setup = {
      engines: {
        claude: { state: 'missing', version: '', checkedAt: 1, fix: { text: '还没装 Claude Code', command: 'npm i -g @anthropic-ai/claude-code', url: '' } },
        codex: { state: 'unknown', version: '', checkedAt: 1, fix: null },
        gemini: { state: 'unknown', version: '', checkedAt: 1, fix: null },
      },
      steps: { claude: false, project: false, talk: false },
      done: false,
      dismissed: false,
      tips: [],
    };
    page = 'overview';
    window.onboarding.sync();
    renderHead();
  `);

  // 停在总览时，不要在 #projectEmpty 里偷偷再画一份
  assert.equal($('projectEmpty').hidden, true);
  assert.equal($('projectEmpty').children.length, 0, '停在总览时 #projectEmpty 应为空');

  // 切到空项目页：绘制卡片，连续 renderHead() 节点不换
  run("showPage('project');");
  assert.equal($('projectEmpty').hidden, false);
  const card1 = $('projectEmpty').querySelector('.ob-card');
  assert.ok(card1, '空项目页应显示引导卡片');
  run('renderHead(); renderHead();');
  const card2 = $('projectEmpty').querySelector('.ob-card');
  assert.strictEqual(card2, card1, '同样状态下连续刷新不应重建卡片节点');

  // 点「看看它怎么干活」：空项目页卡片更新并展开演示
  card2.querySelector('.ob-demo-toggle').fire('click');
  const demo = $('projectEmpty').querySelector('.ob-demo-box');
  assert.ok(demo, '空项目页点演示按钮后应出现演示区');
  assert.match(textOf(demo), /这是演示/);

  // 点「重新检查」：空项目页卡片跟着进到第 2 步
  const recheckBtn = $('projectEmpty').querySelectorAll('button').find((b) => textOf(b).includes('重新检查'));
  assert.ok(recheckBtn);
  recheckBtn.fire('click');
  await flush();
  assert.equal(checkCount, 1);
  assert.ok($('projectEmpty').querySelector('[data-ob-step="claude"]').classList.contains('is-done'));
  assert.ok($('projectEmpty').querySelector('[data-ob-step="project"]').classList.contains('is-active'));

  // 切回总览或有了项目后：#projectEmpty 清空
  run("S.projects = [{ name: '甲', dir: '/tmp/a', state: 'off' }]; current = '甲'; renderHead();");
  assert.equal($('projectEmpty').hidden, true);
  assert.equal($('projectEmpty').children.length, 0, '有项目时应清空 #projectEmpty');
});
