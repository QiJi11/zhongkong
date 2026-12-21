// 切换项目经理用哪家：无 S.main 降级、右栏三家各种状态按钮、快没额度顶栏提示条（互斥与先不换周期记住）、
// 两步切换窗口（满额提示、link + needTrust、copy 成功与复制失败、打不开、无项目、焦点返回）、
// 当前进展/侧栏/团队页卡片与命令项、连续刷新不换节点、文案按当前工具切换。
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
    keys: () => [...m.keys()],
  };
}

function createHarness({
  files = ['app.js', 'monitor.js', 'member.js', 'pause.js', 'now.js', 'flow.js', 'team-switch.js', 'roles.js', 'onboarding.js', 'main-switch.js', 'settings.js'],
  fetchImpl,
  local = {},
  session = {},
  clipboardFail = false,
  reducedMotion = false,
} = {}) {
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const ids = new Map();

  function matchPart(el, part) {
    const clean = part.replace(/:not\(([^)]+)\)/g, '');
    for (const [, neg] of part.matchAll(/:not\(([^)]+)\)/g)) {
      if (neg === ':disabled' && el.disabled) return false;
    }
    const tagM = /^[a-z][a-z0-9]*/i.exec(clean);
    if (tagM && el.tagName !== tagM[0].toUpperCase()) return false;
    for (const [, id] of clean.matchAll(/#([\w-]+)/g)) if (el.id !== id) return false;
    for (const [, cls] of clean.matchAll(/\.([\w-]+)/g)) if (!el.classList.contains(cls)) return false;
    for (const [, attr, val] of clean.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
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
      this.offsetWidth = 360;
      this.offsetHeight = 200;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get isConnected() {
      return !!this._root || !!this.parentNode?.isConnected;
    }
    get childElementCount() {
      return this.children.filter((c) => c instanceof El).length;
    }
    get options() {
      return this.querySelectorAll('option');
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
      if (k === 'class') this.className = String(v);
      if (k === 'id') {
        this.id = String(v);
        ids.set(this.id, this);
      }
      if (k.startsWith('data-')) this.dataset[camel(k.slice(5))] = String(v);
      if (k === 'value') this.value = String(v);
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
      let stopped = false;
      const event = {
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {
          stopped = true;
        },
        ...ev,
      };
      let cur = this;
      while (cur) {
        event.currentTarget = cur;
        for (const fn of cur.listeners[type] || []) fn(event);
        if (stopped || type === 'close' || type === 'cancel' || type === 'focus' || type === 'blur') break;
        cur = cur.parentNode;
      }
      return event;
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
    insertBefore(node, ref) {
      if (node instanceof El) {
        node.remove();
        node.parentNode = this;
      }
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i < 0) this.children.push(node);
      else this.children.splice(i, 0, node);
      return node;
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
    scrollIntoView() {}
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
      return { width: 320, height: 32, left: 40, top: 60, right: 360, bottom: 92 };
    }
    getClientRects() {
      return this.hidden ? [] : [this.getBoundingClientRect()];
    }
  }

  const DIALOG_IDS = new Set(['newProjectDlg', 'meetDlg', 'planDlg', 'confirmDlg', 'roleDlg', 'settingsDlg', 'diffDlg', 'mainSwitchDlg']);
  const ensureId = (id, tag) => {
    if (!ids.has(id)) {
      const el = new El(tag || (DIALOG_IDS.has(id) ? 'dialog' : 'div'));
      el.id = id;
      el.attrs.id = id;
      el._root = true;
      if (id === 'newProjectForm') {
        el.elements = { folder: new El('input'), name: new El('input'), idea: new El('textarea') };
        el.reset = () => {};
      }
      ids.set(id, el);
    }
    return ids.get(id);
  };

  for (const cid of ['overviewView', 'projectView', 'rolesView', 'meetingView', 'reportView']) {
    const card = ensureId(cid, 'section');
    const head = new El('header');
    head.className = 'card-head';
    card.append(head);
  }
  const canvas = ensureId('flowCanvas');
  canvas.setAttribute('aria-label', '任务图。拖空白处移动，按住 Command 滚动缩放，把任务拖到另一行就换人。');
  const world = ensureId('flowWorld');
  world.append(ensureId('flowEdges'), ensureId('flowNodes'));
  canvas.append(ensureId('flowLanes'), world);
  ensureId('view-flow').append(ensureId('flowBar'), canvas, ensureId('flowPanel'), ensureId('flowEmpty'));
  ensureId('obGlobalBanner').hidden = true;
  ensureId('mswGlobalBanner').hidden = true;
  ensureId('jobDetail').hidden = true;
  ensureId('mainSwitchDlg');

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

  const copied = [];
  const localStore = memoryStorage(local);
  const sessionStore = memoryStorage(session);
  const defaultFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ events: [], context: [], tasks: [], config: sampleCfg, defaults: sampleCfg, engines: {} }),
  });

  const ctx = vm.createContext({
    document: doc,
    Node: El,
    CSS: { escape: (x) => String(x) },
    navigator: {
      userAgent: '',
      clipboard: {
        writeText: async (txt) => {
          if (clipboardFail) throw new Error('clipboard denied');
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
    setTimeout: () => 0,
    clearTimeout() {},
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

function sampleRoles(mainEng = 'claude') {
  return [
    { id: 'pm', name: '项目经理', engine: mainEng, engineLabel: mainEng === 'codex' ? 'Codex' : mainEng === 'gemini' ? 'Antigravity' : 'Claude Code', mode: 'self', modeLabel: '主控处理', model: 'claude-opus-5-5', main: true, color: '#e0742f', desc: '统筹任务' },
    { id: 'backend', name: '后端大师', engine: 'codex', engineLabel: 'Codex', mode: 'write', modeLabel: '写代码', model: 'gpt-6.3-astra', color: '#4a5568', desc: '写后台' },
  ];
}

test('index.html 正确引入 main-switch.css、main-switch.js、顶栏提示与切换弹窗', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  assert.ok(html.indexOf('/main-switch.css') > html.indexOf('/onboarding.css'));
  assert.ok(html.indexOf('/main-switch.js') > html.indexOf('/onboarding.js'));
  assert.match(html, /id="mswGlobalBanner"/);
  assert.match(html, /id="mainSwitchDlg"/);
});

test('没有 S.main 时整块切换 UI 不出现，页面照旧能用', async () => {
  const h = createHarness();
  const { run, $, textOf } = h;
  run(`
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'off' }];
    current = '甲';
    page = 'project';
    window.mainSwitch.sync();
    renderEngines();
    renderTeam(true);
    views.now.show();
  `);
  await flush();

  assert.equal($('engines').querySelector('.msw-pm-badge'), null);
  assert.equal($('engines').querySelector('.msw-eng-btn'), null);
  assert.equal($('mswGlobalBanner').hidden, true);
  assert.equal($('nowBody').querySelector('.msw-card-eng'), null);
  assert.equal($('team').querySelector('.msw-side-eng'), null);
  assert.equal(run('mainAppName()'), 'Claude 桌面软件');
  assert.equal(run("inMainApp('里')"), '在 Claude 桌面软件里');
  assert.equal(run('window.mainSwitch.commandItems().length'), 0);

  // 团队页 PM 卡保持原有锁定样式
  run("page = 'roles'; views.roles.render();");
  const foot = $('badgeGrid').querySelector('.badge-foot.locked');
  assert.ok(foot, '没有 S.main 时项目经理卡应保持原锁定样式');
  assert.match(foot.getAttribute('title'), /只能用 Claude Code/);
  assert.equal($('badgeGrid').querySelector('.msw-role-btn'), null);
  assert.match(textOf($('nowBody')), /在 Claude 桌面软件中打开本项目文件夹/);
});

test('右栏额度：现在那家带「项目经理」小标，别家按 ready/full/missing/signed-out/off 正确显示按钮或状态', () => {
  const h = createHarness();
  const { run, $, textOf } = h;

  // 场景 1：claude 当前、codex 满额但可用、gemini 正常可用
  run(`
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.main = {
      engine: 'claude',
      since: null,
      from: null,
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 88, usedLong: 91, resetsAt: Date.now() + 3600000, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 100, usedLong: 40, resetsAt: Date.now() + 7200000, full: true, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 12, usedLong: 20, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    renderEngines();
  `);
  const claudeRow = $('engines').querySelector('[data-engine="claude"]');
  const codexRow = $('engines').querySelector('[data-engine="codex"]');
  const geminiRow = $('engines').querySelector('[data-engine="gemini"]');
  assert.equal(textOf(claudeRow.querySelector('.msw-pm-badge')), '项目经理');
  assert.equal(claudeRow.querySelector('.msw-eng-btn'), null);
  assert.equal(textOf(codexRow.querySelector('.msw-eng-btn')), '换过去', '满了的也允许换过去');
  assert.equal(textOf(geminiRow.querySelector('.msw-eng-btn')), '换过去');

  // 场景 2：codex 没装、gemini 没登录 → 都不显示按钮，照旧写没装/没登录
  run(`
    S.main.options = [
      { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 20, usedLong: 30, resetsAt: null, full: false, off: false },
      { engine: 'codex', name: 'Codex', current: false, state: 'missing', usedShort: null, usedLong: null, resetsAt: null, full: false, off: false },
      { engine: 'gemini', name: 'Antigravity', current: false, state: 'signed-out', usedShort: null, usedLong: null, resetsAt: null, full: false, off: false },
    ];
    renderEngines();
  `);
  assert.equal($('engines').querySelector('[data-engine="codex"] .msw-eng-btn'), null);
  assert.match(textOf($('engines').querySelector('[data-engine="codex"]')), /没装/);
  assert.equal($('engines').querySelector('[data-engine="gemini"] .msw-eng-btn'), null);
  assert.match(textOf($('engines').querySelector('[data-engine="gemini"]')), /没登录/);

  // 场景 3：手动停用 → 不显示按钮
  run(`
    S.enginesOff = { codex: { at: Date.now() } };
    S.main.options[1] = { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: true };
    renderEngines();
  `);
  assert.equal($('engines').querySelector('[data-engine="codex"] .msw-eng-btn'), null);
  assert.match(textOf($('engines').querySelector('[data-engine="codex"]')), /已停用/);
});

test('快没额度顶栏提示条：出现、与 Claude 未连上互斥、点先不换记住本周期、下个周期恢复出现、重复 sync 不换节点', () => {
  const h = createHarness();
  const { run, $, textOf, localStore } = h;
  const reset1 = Date.now() + 3600000;
  const reset2 = reset1 + 5 * 3600000;

  run(`
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.main = {
      engine: 'claude',
      since: null,
      from: null,
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 92, usedLong: 91, resetsAt: ${reset1}, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 40, usedLong: 30, resetsAt: null, full: false, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 10, usedLong: 15, resetsAt: null, full: false, off: false },
      ],
      suggest: { engine: 'gemini', reason: 'Claude Code 7 天额度 91%' },
    };
    window.mainSwitch.sync();
  `);

  const banner = $('mswGlobalBanner');
  assert.equal(banner.hidden, false);
  assert.match(textOf(banner), /Claude Code 快没额度了，项目经理可以换到 Antigravity 接着干/);
  const btn1 = banner.querySelector('[data-msw-act="switch"]');
  assert.equal(btn1.textContent, '换过去');
  assert.equal(banner.querySelector('[data-msw-act="dismiss"]').textContent, '先不换');

  // 连续 sync() 不换节点
  run('window.mainSwitch.sync(); window.mainSwitch.sync();');
  assert.strictEqual(banner.querySelector('[data-msw-act="switch"]'), btn1, '连续刷新不应重建提示条按钮');

  // 「Claude Code 还没连上」优先，两者不同时出现
  run(`
    S.setup = {
      engines: { claude: { state: 'signed-out' }, codex: { state: 'ready' }, gemini: { state: 'ready' } },
      steps: { claude: false, project: true, talk: true },
      done: true,
      dismissed: false,
      tips: [],
    };
    page = 'roles';
    window.onboarding.sync();
  `);
  assert.equal($('obGlobalBanner').hidden, false, 'Claude 未连上顶栏应显示');
  assert.equal(banner.hidden, true, 'Claude 未连上时额度切换提示条不应同时出现');

  // Claude 恢复后，切换提示条重新出现
  run(`
    S.setup.engines.claude.state = 'ready';
    S.setup.steps.claude = true;
    window.onboarding.sync();
    window.mainSwitch.sync();
  `);
  assert.equal($('obGlobalBanner').hidden, true);
  assert.equal(banner.hidden, false);

  // 点「先不换」→ 记进 localStorage（键带恢复时间），本周期不再出现
  banner.querySelector('[data-msw-act="dismiss"]').fire('click');
  assert.equal(banner.hidden, true);
  assert.equal(localStore.getItem(`zk.mainSwitch.dismiss.claude.${reset1}`), '1');
  run('window.mainSwitch.sync();');
  assert.equal(banner.hidden, true, '同一周期再次刷新仍不出现');

  // 到了下一个恢复周期（resetsAt 变了）→ 再次出现
  run(`S.main.options[0].resetsAt = ${reset2}; window.mainSwitch.sync();`);
  assert.equal(banner.hidden, false, '新的额度周期应重新出现');
});

test('窗口两步流程：满额黄字警告、取消还焦点、link + needTrust、copy 成功与复制失败、打不开、无项目', async () => {
  const posts = [];
  let openMode = 'link-trust';
  const today1241 = new Date();
  today1241.setHours(12, 41, 0, 0);

  const makeFetch = () => async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') {
      const body = opts.body ? JSON.parse(opts.body) : {};
      posts.push({ url: u, body });
      if (u === '/api/main') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            project: body.project || null,
            main: {
              engine: body.engine,
              since: Date.now(),
              from: 'claude',
              options: [
                { engine: 'claude', name: 'Claude Code', current: body.engine === 'claude', state: 'ready', usedShort: 95, usedLong: 91, resetsAt: null, full: false, off: false },
                { engine: 'codex', name: 'Codex', current: body.engine === 'codex', state: 'ready', usedShort: 100, usedLong: 50, resetsAt: today1241.getTime(), full: true, off: false },
                { engine: 'gemini', name: 'Antigravity', current: body.engine === 'gemini', state: 'ready', usedShort: 10, usedLong: 15, resetsAt: null, full: false, off: false },
              ],
              suggest: null,
            },
            open: { prompt: '你现在是「甲」的项目经理。先读 /tmp/handoff.md，照里面做。' },
          }),
        };
      }
      if (u.endsWith('/open-main')) {
        if (openMode === 'link-trust') {
          return { ok: true, status: 200, json: async () => ({ ok: true, engine: 'codex', how: 'link', prompt: body.prompt || '', copy: false, needTrust: true }) };
        }
        if (openMode === 'copy') {
          return { ok: true, status: 200, json: async () => ({ ok: true, engine: 'gemini', how: 'folder', prompt: body.prompt || '', copy: true, needTrust: false }) };
        }
        if (openMode === 'fail') {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: '没找到 Antigravity 应用', url: 'https://antigravity.google/download' }) };
        }
      }
    }
    return { ok: true, status: 200, json: async () => ({ events: [], context: [], tasks: [] }) };
  };

  // 1) 完整流程 + link + needTrust + 取消返还焦点
  const h = createHarness({ fetchImpl: makeFetch() });
  const { run, $, doc, textOf, copied } = h;
  run(`
    refresh = async () => true;
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    S.main = {
      engine: 'claude',
      since: null,
      from: null,
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 88, usedLong: 91, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 100, usedLong: 50, resetsAt: ${today1241.getTime()}, full: true, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 10, usedLong: 15, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    renderEngines();
  `);

  const codexBtn = $('engines').querySelector('[data-msw-engine="codex"]');
  codexBtn.focus();
  codexBtn.fire('click');
  const dlg = $('mainSwitchDlg');
  assert.equal(dlg.open, true);
  const step1Text = textOf(dlg);
  assert.match(step1Text, /项目经理换到 Codex/);
  assert.match(step1Text, /88%/);
  assert.match(step1Text, /91%/);
  assert.match(step1Text, /100%/);
  assert.match(step1Text, /进度不会丢，任务图和交接它都看得到/);
  assert.match(step1Text, /写代码、审查的分工不变/);
  assert.match(step1Text, /随时能换回来/);
  assert.match(step1Text, /它现在也满了，约 12:41 恢复/);

  // 点取消：关闭并把焦点还给原来的「换过去」按钮
  dlg.querySelector('[data-close]').fire('click');
  assert.equal(dlg.open, false);
  assert.strictEqual(doc.activeElement, codexBtn, '关掉窗口后焦点应回到原来的按钮');

  // 重新打开并确认切换 → 变成第二步
  codexBtn.fire('click');
  dlg.querySelector('[data-msw-confirm]').fire('click');
  await flush();
  assert.deepEqual(posts.at(-1), { url: '/api/main', body: { engine: 'codex', project: '甲' } });
  assert.equal(dlg.open, true);
  assert.match(textOf(dlg), /换好了。去跟它说第一句/);
  assert.equal(textOf(dlg.querySelector('[data-msw-open]')), '打开 Codex');

  // 点「打开 Codex」：how=link + needTrust=true，且请求体里真的带上了第一句开场白
  dlg.querySelector('[data-msw-open]').fire('click');
  await flush();
  assert.equal(posts.at(-1).url, '/api/projects/%E7%94%B2/open-main');
  assert.equal(posts.at(-1).body.prompt, '你现在是「甲」的项目经理。先读 /tmp/handoff.md，照里面做。', 'open-main 请求必须带上第一句开场白');
  assert.match(textOf(dlg), /第一句已经填好，按回车就行。它会问要不要信任中控的钩子，点信任。/);

  // 2) copy=true 成功（Antigravity）
  openMode = 'copy';
  dlg.close();
  $('engines').querySelector('[data-msw-engine="gemini"]').fire('click');
  dlg.querySelector('[data-msw-confirm]').fire('click');
  await flush();
  assert.equal(textOf(dlg.querySelector('[data-msw-open]')), '打开 Antigravity');
  dlg.querySelector('[data-msw-open]').fire('click');
  await flush();
  assert.equal(posts.at(-1).body.prompt, '你现在是「甲」的项目经理。先读 /tmp/handoff.md，照里面做。');
  assert.match(copied.at(-1), /你现在是「甲」的项目经理/);
  assert.match(textOf(dlg), /第一句已经复制好。在 Antigravity 里选「[^」]+」文件夹，新开对话，粘贴、回车。/);
  assert.equal(dlg.querySelector('[data-msw-copy]'), null, '自动复制成功时不需要再显示手动复制框');

  // 3) 打不开（ok: false）：写原因 + 给那句话和复制按钮
  openMode = 'fail';
  dlg.querySelector('[data-msw-open]').fire('click');
  await flush();
  assert.match(textOf(dlg), /没找到 Antigravity 应用/);
  assert.match(textOf(dlg), /你现在是「甲」的项目经理/);
  assert.ok(dlg.querySelector('[data-msw-copy]'), '打不开时应提供复制按钮');
  assert.equal(dlg.querySelector('a').getAttribute('href'), 'https://antigravity.google/download');

  // 4) copy=true 但剪贴板复制失败 → 显示第一句话 + 复制按钮
  openMode = 'copy';
  const hFail = createHarness({ fetchImpl: makeFetch(), clipboardFail: true });
  hFail.run(`
    refresh = async () => true;
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    S.main = {
      engine: 'claude',
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    window.mainSwitch.open('gemini');
  `);
  hFail.$('mainSwitchDlg').querySelector('[data-msw-confirm]').fire('click');
  await flush();
  hFail.$('mainSwitchDlg').querySelector('[data-msw-open]').fire('click');
  await flush();
  const failCopyText = hFail.textOf(hFail.$('mainSwitchDlg'));
  assert.match(failCopyText, /你现在是「甲」的项目经理/);
  assert.ok(hFail.$('mainSwitchDlg').querySelector('[data-msw-copy]'), '复制失败应把那句话显示出来并放复制按钮');

  // 5) 一个项目都没有 → 只显示「换好了」，没有「打开 …」按钮
  const hEmpty = createHarness({ fetchImpl: makeFetch() });
  hEmpty.run(`
    refresh = async () => true;
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [];
    current = null;
    S.main = {
      engine: 'claude',
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    window.mainSwitch.open('codex');
  `);
  hEmpty.$('mainSwitchDlg').querySelector('[data-msw-confirm]').fire('click');
  await flush();
  assert.equal(hEmpty.$('mswDlgTitle').textContent, '换好了');
  assert.equal(hEmpty.$('mainSwitchDlg').querySelector('[data-msw-open]'), null);
});

test('当前进展、侧边栏、成员弹窗、团队页卡片、命令项与连续刷新不换节点', async () => {
  const h = createHarness();
  const { run, $, textOf } = h;

  run(`
    S.roles = ${JSON.stringify(sampleRoles('codex'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    page = 'project';
    S.main = {
      engine: 'codex',
      since: Date.now(),
      from: 'claude',
      options: [
        { engine: 'claude', name: 'Claude Code', current: false, state: 'ready', usedShort: 20, usedLong: 30, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: true, state: 'ready', usedShort: 30, usedLong: 25, resetsAt: null, full: false, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    renderEngines();
    renderTeam(true);
    views.now.show();
  `);
  await flush();

  // 连续刷新不换节点（右栏额度 + 右栏成员）
  const engBtn1 = $('engines').querySelector('[data-msw-engine="gemini"]');
  const sideBtn1 = $('team').querySelector('.msw-side-eng');
  assert.ok(engBtn1 && sideBtn1);
  assert.match(textOf(sideBtn1), /Codex/);
  run('renderEngines(); renderEngines(); renderTeam(); renderTeam();');
  assert.strictEqual($('engines').querySelector('[data-msw-engine="gemini"]'), engBtn1, '连续刷新不应重建额度切换按钮');
  assert.strictEqual($('team').querySelector('.msw-side-eng'), sideBtn1, '连续刷新不应重建侧栏项目经理引擎按钮');

  // 点侧栏项目经理名字下面的引擎按钮 → 打开切换窗口，不触发成员弹窗
  sideBtn1.fire('click');
  assert.equal($('mainSwitchDlg').open, true);
  assert.equal($('memberPop').hidden, true);
  $('mainSwitchDlg').close();

  // 点侧栏项目经理行本身 → 打开成员弹窗，里面也有「现在用 Codex」和「换一家」按钮
  $('team').querySelector('.member[data-role="pm"]').fire('click');
  assert.equal($('memberPop').hidden, false);
  assert.match(textOf($('memberPop')), /现在用 Codex/);
  $('memberPop').querySelector('.msw-pop-btn').fire('click');
  assert.equal($('memberPop').hidden, true);
  assert.equal($('mainSwitchDlg').open, true);
  $('mainSwitchDlg').close();

  // 点「当前进展」页项目经理卡片名字下面的引擎按钮 → 打开同一个窗口
  const nowBtn = $('nowBody').querySelector('.msw-card-eng');
  assert.ok(nowBtn);
  assert.match(textOf(nowBtn), /现在用 Codex/);
  nowBtn.fire('click');
  assert.equal($('mainSwitchDlg').open, true);
  $('mainSwitchDlg').close();

  // 点「团队」页项目经理卡片的「换一家」→ 打开同一个窗口，不触发编辑职位弹窗
  run("page = 'roles'; views.roles.render();");
  const roleFoot = $('badgeGrid').querySelector('.msw-role-foot');
  assert.ok(roleFoot);
  assert.match(textOf(roleFoot), /现在用 Codex/);
  assert.doesNotMatch(roleFoot.getAttribute('title'), /只能用 Claude Code/);
  roleFoot.querySelector('.msw-role-btn').fire('click');
  assert.equal($('mainSwitchDlg').open, true);
  assert.equal($('roleDlg').open, false);
  $('mainSwitchDlg').close();

  // 命令项：只列非当前的两家
  const cmds = run('window.mainSwitch.commandItems()');
  assert.deepEqual(
    Array.from(cmds, (c) => c.label),
    ['项目经理换到 Claude Code', '项目经理换到 Antigravity'],
  );
});

test('同类文案按 S.main.engine 动态切换（无 S.main 保持 Claude 桌面软件）', async () => {
  const h = createHarness();
  const { run, $, textOf } = h;

  run(`
    S.roles = ${JSON.stringify(sampleRoles('gemini'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'off', approvals: [{ session: 's1', since: Date.now() }] }];
    current = '甲';
    page = 'project';
    S.main = {
      engine: 'gemini',
      options: [
        { engine: 'claude', name: 'Claude Code', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
        { engine: 'gemini', name: 'Antigravity', current: true, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
  `);

  assert.equal(run('mainAppName()'), 'Antigravity');
  assert.equal(run("inMainApp('里')"), '在 Antigravity 里');
  assert.equal(run("inMainApp('中')"), '在 Antigravity 中');

  // app.js approvalTag & renderEnvCtx
  const tag = run('approvalTag(S.projects[0])');
  assert.equal(tag.getAttribute('title'), '项目经理在 Antigravity 里等你批准');
  await run('renderEnvCtx()');
  assert.match(textOf($('ctx')), /在 Antigravity 开始对话后显示/);

  // monitor.js eventLine('prompt')
  assert.equal(run("eventLine({ event: 'prompt', t: Date.now() }).text"), '在 Antigravity 里发了消息');

  // now.js sentence & waitCol
  run('views.now.show();');
  await flush();
  const nowText = textOf($('nowBody'));
  assert.match(nowText, /项目经理在 Antigravity 里等你批准/);
  assert.match(nowText, /在 Antigravity 里批准/);
  assert.match(nowText, /下一步：在 Antigravity 中打开本项目文件夹并开始对话/);

  // settings.js 偏好设置
  await run("openSettings('prefs')");
  await flush();
  const stText = textOf($('settingsPrefs'));
  assert.match(stText, /主控在 Antigravity 里每答完一轮都弹一次通知/);
  assert.match(stText, /主控在 Antigravity 里等你批准超过这么久/);
  assert.match(stText, /主控用的模型在 Antigravity 中切换/);

  // 切到 Codex 后实时跟着变
  run("S.main.engine = 'codex';");
  assert.equal(run("eventLine({ event: 'prompt', t: Date.now() }).text"), '在 Codex 里发了消息');
  assert.equal(run("approvalTag(S.projects[0]).getAttribute('title')"), '项目经理在 Codex 里等你批准');

  // 去掉 S.main 后退回「Claude 桌面软件」
  run('delete S.main;');
  assert.equal(run('mainAppName()'), 'Claude 桌面软件');
  assert.equal(run("eventLine({ event: 'prompt', t: Date.now() }).text"), '在 Claude 桌面软件里发了消息');
});

test('换好后后台返回 warning 时在弹窗第二步显示出来（有项目与无项目均显示）', async () => {
  const warnMsg = '~/.codex/hooks.json 不是合法 JSON，未写入中控钩子，请修复后再切换一次';
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'POST' && String(url) === '/api/main') {
      const body = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          project: body.project || null,
          warning: warnMsg,
          main: {
            engine: body.engine,
            options: [
              { engine: 'claude', name: 'Claude Code', current: false, state: 'ready', usedShort: 20, usedLong: 20, resetsAt: null, full: false, off: false },
              { engine: 'codex', name: 'Codex', current: true, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
            ],
            suggest: null,
          },
          open: { prompt: '你现在是「甲」的项目经理。先读 /tmp/handoff.md，照里面做。' },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ events: [], context: [], tasks: [] }) };
  };

  // 有项目
  const h1 = createHarness({ fetchImpl });
  h1.run(`
    refresh = async () => true;
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    S.main = {
      engine: 'claude',
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 20, usedLong: 20, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    window.mainSwitch.open('codex');
  `);
  h1.$('mainSwitchDlg').querySelector('[data-msw-confirm]').fire('click');
  await flush();
  const w1 = h1.$('mainSwitchDlg').querySelector('[data-msw-warning]');
  assert.ok(w1, '有项目时应显示 warning 提示');
  assert.equal(h1.textOf(w1), warnMsg);

  // 无项目
  const h2 = createHarness({ fetchImpl });
  h2.run(`
    refresh = async () => true;
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [];
    current = null;
    S.main = {
      engine: 'claude',
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 20, usedLong: 20, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: null,
    };
    window.mainSwitch.open('codex');
  `);
  h2.$('mainSwitchDlg').querySelector('[data-msw-confirm]').fire('click');
  await flush();
  const w2 = h2.$('mainSwitchDlg').querySelector('[data-msw-warning]');
  assert.ok(w2, '无项目时也应显示 warning 提示');
  assert.equal(h2.textOf(w2), warnMsg);
});

test('onboarding 与 overview 跟随当前项目经理工具，且老项目无第一句时不误报已复制/已填好', async () => {
  let openResp = { ok: true, engine: 'gemini', how: 'folder', prompt: '', copy: true, needTrust: false };
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u === '/api/overview') {
      return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
    }
    if (opts.method === 'POST' && u.endsWith('/open-main')) {
      return { ok: true, status: 200, json: async () => openResp };
    }
    return { ok: true, status: 200, json: async () => ({ events: [], context: [], tasks: [] }) };
  };
  const h = createHarness({
    files: ['app.js', 'monitor.js', 'member.js', 'pause.js', 'now.js', 'team-switch.js', 'onboarding.js', 'main-switch.js', 'overview.js'],
    fetchImpl,
  });
  const { run, $, textOf, copied } = h;

  // 1) 项目经理切到 Codex，Claude Code 没装但 Codex 正常 → 不亮未连上红条、不挡切换提示条、总览照常说「一切正常」
  run(`
    S.roles = ${JSON.stringify(sampleRoles('codex'))};
    S.projects = [{ name: '老项目', dir: '/tmp/old', state: 'off', since: 1700000000000 }];
    current = '老项目';
    S.setup = {
      engines: {
        claude: { state: 'missing', fix: { text: '还没装 Claude Code', command: 'npm i -g @anthropic-ai/claude-code' } },
        codex: { state: 'ready', fix: null },
        gemini: { state: 'ready', fix: null },
      },
      steps: { claude: true, project: true, talk: true },
      done: true,
      dismissed: false,
      tips: [],
    };
    S.main = {
      engine: 'codex',
      options: [
        { engine: 'claude', name: 'Claude Code', current: false, state: 'missing', usedShort: null, usedLong: null, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: true, state: 'ready', usedShort: 92, usedLong: 91, resetsAt: Date.now() + 3600000, full: false, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: { engine: 'gemini', reason: 'Codex 快没额度了' },
    };
    page = 'overview';
    window.onboarding.sync();
    window.mainSwitch.sync();
    views.overview.update();
  `);
  await flush();
  assert.equal($('obGlobalBanner').hidden, true, 'Codex 正常时不应因为 Claude 没装而亮未连上红条');
  assert.equal($('mswGlobalBanner').hidden, false, '不应压掉快没额度提示条');
  assert.equal(run('window.onboarding.claudeOff()'), false);
  assert.match(textOf($('ovBody')), /一切正常/);

  // 2) 当前项目经理 Codex 退登录（即使 Claude Code 正常）→ 顶栏报 Codex 没连上，总览不写「一切正常」，卡片第 1 步写 Codex
  run(`
    S.setup.engines.claude = { state: 'ready', fix: null };
    S.setup.engines.codex = { state: 'signed-out', fix: { text: '还没登录 Codex', command: 'codex login' } };
    S.setup.steps.claude = false;
    S.setup.done = false;
    page = 'roles';
    window.onboarding.sync();
    window.mainSwitch.sync();
  `);
  assert.equal($('obGlobalBanner').hidden, false);
  assert.match(textOf($('obGlobalBanner')), /Codex 还没连上，项目经理开不了工/);
  assert.equal($('mswGlobalBanner').hidden, true, '未连上提示条优先，互斥收起切换提示条');
  assert.equal(run('window.onboarding.claudeOff()'), true);

  run("page = 'overview'; window.onboarding.onRoute(); views.overview.rerender();");
  await flush();
  const card = $('ovBody').querySelector('.ob-card');
  assert.ok(card);
  assert.match(textOf(card), /连上 Codex/);
  assert.match(textOf(card), /还没登录 Codex/);
  assert.match(textOf(card), /codex login/);
  assert.match(textOf(card), /Claude Code、Antigravity 可以以后再接/);
  assert.doesNotMatch(textOf($('ovBody')), /一切正常/);

  // 3) 老项目切到 Antigravity，点「去跟项目经理说」（无第一句，copy: true, prompt: ''）→ 不复制、不说已复制/第一句
  run(`
    S.setup.engines.codex = { state: 'ready', fix: null };
    S.setup.steps = { claude: true, project: true, talk: true };
    S.setup.done = true;
    S.main.engine = 'gemini';
    page = 'project';
    views.now.show();
  `);
  await flush();
  $('nowBody').querySelector('.ob-open-claude').fire('click');
  await flush();
  assert.equal(copied.length, 0, '没有第一句时不应写入剪贴板');
  const agMsg = textOf($('nowBody').querySelector('.ob-opened'));
  assert.match(agMsg, /已打开 Antigravity/);
  assert.match(agMsg, /老项目/);
  assert.doesNotMatch(agMsg, /已复制|第一句|粘贴/);

  // 4) 老项目切到 Codex，点「去跟项目经理说」（无第一句，needTrust: true, prompt: ''）→ 不说已填好/第一句
  openResp = { ok: true, engine: 'codex', how: 'link', prompt: '', copy: false, needTrust: true };
  run("S.main.engine = 'codex'; window.onboarding._state.manualFallback.clear(); views.now.rerender();");
  await flush();
  $('nowBody').querySelector('.ob-open-claude').fire('click');
  await flush();
  const cxMsg = textOf($('nowBody').querySelector('.ob-opened'));
  assert.match(cxMsg, /已打开 Codex，它会问要不要信任中控的钩子，点信任就能接着说。/);
  assert.doesNotMatch(cxMsg, /已填好|第一句/);
});

test('非项目经理工具过滤掉 self：职位编辑弹窗与团队页卡片快捷换人均不把 self 暴露给别家', () => {
  const h = createHarness();
  const { run, $, textOf } = h;
  run(`
    S.engines = {
      claude: { label: 'Claude Code', modes: ['self', 'write', 'review', 'read'] },
      codex: { label: 'Codex', modes: ['self', 'write', 'review', 'read'] },
      gemini: { label: 'Antigravity', modes: ['self', 'write', 'review', 'plan'] },
    };
    S.main = { engine: 'claude', options: [], suggest: null };
    S.roles = [
      { id: 'pm', name: '项目经理', engine: 'claude', engineLabel: 'Claude Code', mode: 'self', modeLabel: '主控处理', model: 'claude-opus-5-5', main: true, color: '#e0742f', desc: '统筹' },
      { id: 'editor', name: '主编', engine: 'claude', engineLabel: 'Claude Code', mode: 'self', modeLabel: '主控处理', model: 'claude-opus-5-5', color: '#4f4fc4', desc: '内容' },
      { id: 'backend', name: '后端大师', engine: 'codex', engineLabel: 'Codex', mode: 'write', modeLabel: '写代码', model: 'gpt-6.3-astra', color: '#4a5568', desc: '后台' },
    ];
    page = 'roles';
    views.roles.render();
  `);

  // 1) 编辑 Codex 职位（后端大师）：工作方式下拉框不含 self
  const cards = $('badgeGrid').querySelectorAll('.badge-card');
  cards[2].fire('click');
  const selects = $('roleForm').querySelectorAll('select');
  // selects[0] = engine, selects[1] = mode
  const modeOpts = selects[1].querySelectorAll('option').map((o) => o.getAttribute('value'));
  assert.equal(modeOpts.includes('self'), false, '非项目经理工具 Codex 的工作方式不应包含 self');
  $('roleDlg').close();

  // 2) 卡片快捷换人：把「主编」（claude + self）切到 Codex → 立刻弹出工作方式选择框，不含 self，说明不误写由 Codex 直接切换
  const editorFoot = $('badgeGrid').querySelector('[data-role-foot="editor"]');
  editorFoot.fire('click');
  const pop = $('teamSwitchPop');
  const codexSeg = pop.querySelectorAll('.ts-eng-seg button').find((b) => textOf(b).includes('Codex'));
  codexSeg.fire('click');
  const popSelects = pop.querySelectorAll('select');
  const popModeSel = popSelects.at(-1);
  const popModes = popModeSel.querySelectorAll('option').map((o) => o.getAttribute('value'));
  assert.equal(popModes.includes('self'), false, '快捷换人切到非项目经理工具不应提供 self');
  assert.match(textOf(pop), /原来由主控直接处理，换到 Codex 需要先选一种工作方式/);
  assert.doesNotMatch(textOf(pop), /由 Codex 直接切换为此身份处理/);
  run('window.teamSwitch.close();');

  // 3) 项目经理换成 Codex 后：Codex 允许 self，Claude Code 反而过滤掉 self
  run("S.main.engine = 'codex'; views.roles.invalidate(); views.roles.render();");
  const cardsAfter = $('badgeGrid').querySelectorAll('.badge-card');
  cardsAfter[2].fire('click');
  const codexModesWhenPm = $('roleForm').querySelectorAll('select')[1].querySelectorAll('option').map((o) => o.getAttribute('value'));
  assert.equal(codexModesWhenPm.includes('self'), true, '当前项目经理是 Codex 时，Codex 的工作方式应保留 self');
  $('roleDlg').close();
  cardsAfter[1].fire('click');
  const claudeModesWhenNotPm = $('roleForm').querySelectorAll('select')[1].querySelectorAll('option').map((o) => o.getAttribute('value'));
  assert.equal(claudeModesWhenNotPm.includes('self'), false, '当前项目经理是 Codex 时，Claude Code 的工作方式应过滤掉 self');
  $('roleDlg').close();
});

test('切换中拦截 Esc 与关闭、过时异步响应不串弹窗、缺少 resetsAt 时先不换只记 sessionStorage', async () => {
  const pending = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'POST' && String(url) === '/api/main') {
      const body = JSON.parse(opts.body);
      return new Promise((resolve) => {
        pending.push({
          body,
          finish: (payload) => resolve({ ok: true, status: 200, json: async () => payload }),
        });
      });
    }
    return { ok: true, status: 200, json: async () => ({ events: [], context: [], tasks: [] }) };
  };
  const h = createHarness({ fetchImpl });
  const { run, $, localStore, sessionStore } = h;

  run(`
    refresh = async () => true;
    S.roles = ${JSON.stringify(sampleRoles('claude'))};
    S.projects = [{ name: '甲', dir: '/tmp/a', state: 'idle' }];
    current = '甲';
    S.main = {
      engine: 'claude',
      options: [
        { engine: 'claude', name: 'Claude Code', current: true, state: 'ready', usedShort: 92, usedLong: 91, resetsAt: null, full: false, off: false },
        { engine: 'codex', name: 'Codex', current: false, state: 'ready', usedShort: 20, usedLong: 20, resetsAt: null, full: false, off: false },
        { engine: 'gemini', name: 'Antigravity', current: false, state: 'ready', usedShort: 10, usedLong: 10, resetsAt: null, full: false, off: false },
      ],
      suggest: { engine: 'gemini', reason: '快没额度了' },
    };
    window.mainSwitch.sync();
  `);

  // 1) 无 resetsAt 时点「先不换」只记 sessionStorage，不污染 localStorage
  const banner = $('mswGlobalBanner');
  assert.equal(banner.hidden, false);
  banner.querySelector('[data-msw-act="dismiss"]').fire('click');
  assert.equal(banner.hidden, true);
  assert.equal(sessionStore.getItem('zk.mainSwitch.dismiss.claude.0'), '1', '缺 resetsAt 时应记进 sessionStorage');
  assert.equal(localStore.getItem('zk.mainSwitch.dismiss.claude.0'), null, '缺 resetsAt 时不应永久写入 localStorage');

  // 2) 切换请求进行中：Esc（cancel 事件）被拦下，点取消按钮也不关闭
  run("window.mainSwitch.open('codex');");
  const dlg = $('mainSwitchDlg');
  dlg.querySelector('[data-msw-confirm]').fire('click');
  assert.equal(pending.length, 1);
  const cancelEv = dlg.fire('cancel');
  assert.equal(cancelEv.defaultPrevented, true, '切换进行中应拦截 Esc 取消事件');
  assert.equal(dlg.querySelector('[data-close]').disabled, true, '切换进行中取消按钮点不了');
  assert.equal(dlg.open, true);

  // 3) 即使弹窗被强制关掉并重开切另一家，旧的切换响应回来时按序号丢弃，不覆盖新弹窗
  dlg.close();
  run("window.mainSwitch.open('gemini');");
  assert.equal(h.$('mswDlgTitle').textContent, '项目经理换到 Antigravity');
  pending[0].finish({
    ok: true,
    project: '甲',
    main: { engine: 'codex', options: [], suggest: null },
    open: { prompt: '旧响应' },
  });
  await flush();
  assert.equal(h.$('mswDlgTitle').textContent, '项目经理换到 Antigravity', '过时的切换响应不应覆盖新开的弹窗');
  assert.equal(run("window.mainSwitch._state.step"), 'confirm');
});
