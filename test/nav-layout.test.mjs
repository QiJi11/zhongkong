// 方案 B 导航与页面组织、记录页四分页、#inbox=/#decision= 直达、待处理的回复框与选项按钮、设置系统检查分页、全局右栏口径、任务图 S4 与交接记录 M3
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

function createHarness({ files = ['app.js', 'monitor.js', 'member.js'], fetchImpl, local = {}, session = {} } = {}) {
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const ids = new Map();

  function matchPart(el, part) {
    const tagM = /^[a-z][a-z0-9]*/i.exec(part);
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
      this.offsetWidth = 800;
      this.offsetHeight = 600;
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.scrolled = false;
      this.selectionStart = 0;
      this.selectionEnd = 0;
    }
    get isConnected() {
      return !!this._root || !!this.parentNode?.isConnected;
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
      for (const k of kids.reverse()) {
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
      return { width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 };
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
        el.elements = { folder: new El('input'), name: new El('input'), idea: new El('textarea') };
        el.reset = () => {};
      }
      ids.set(id, el);
    }
    return ids.get(id);
  };

  // 预建「记录」页四个分页按钮，方便测试 syncRecTabs
  const recTabs = ensureId('recTabs');
  for (const [rv, label] of [['decisions', '决定记录'], ['calls', '执行记录'], ['events', '事件日志'], ['skills', '技能记录']]) {
    const b = new El('button');
    b.setAttribute('data-rv', rv);
    b.textContent = label;
    recTabs.append(b);
  }
  const canvas = ensureId('flowCanvas');
  canvas.setAttribute('aria-label', '任务图。拖空白处移动，按住 Command 滚动缩放，把任务拖到另一行就换人。');
  const world = ensureId('flowWorld');
  world.append(ensureId('flowEdges'), ensureId('flowNodes'));
  canvas.append(ensureId('flowLanes'), world);
  ensureId('view-flow').append(ensureId('flowBar'), canvas, ensureId('flowPanel'), ensureId('flowEmpty'));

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

  const localStore = memoryStorage(local);
  const sessionStore = memoryStorage(session);
  const defaultFetch = async () => ({ ok: true, status: 200, json: async () => ({ items: [], events: [], skills: [], uses: [], checks: [], context: [], tasks: [] }) });

  const ctx = vm.createContext({
    document: doc,
    Node: El,
    CSS: { escape: (x) => String(x) },
    navigator: { userAgent: '' },
    localStorage: localStore,
    sessionStorage: sessionStore,
    location: { hash: '', pathname: '/', search: '' },
    fetch: fetchImpl || defaultFetch,
    URLSearchParams,
    ResizeObserver: class ResizeObserver { observe() {} },
    MutationObserver: class MutationObserver { observe() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: (fn) => (fn(), 0),
    cancelAnimationFrame() {},
    matchMedia: () => ({ matches: true }),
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
    $: ensureId,
    textOf,
    run: (code) => vm.runInContext(code, ctx),
  };
}

test('方案 B 左栏三块骨架、无待处理浮层、改名与 M6/S7 样式到位', () => {
  const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(PUBLIC, 'style.css'), 'utf8');

  // 无待处理独立入口与浮层
  assert.doesNotMatch(html, /id="inboxBtn"|id="inboxPanel"|id="historyBtn"|id="decisionsBtn"/);
  // 顶部 4 项：总览（带件数）、团队、会议室、用量报表
  const topBlock = html.match(/<div class="side-actions">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(topBlock, /id="overviewBtn"[\s\S]*总览[\s\S]*id="inboxCount"/);
  assert.match(topBlock, /id="rolesBtn"[\s\S]*团队/);
  assert.match(topBlock, /id="meetingBtn"[\s\S]*会议室[\s\S]*id="meetingDot"/);
  assert.match(topBlock, /id="reportBtn"[\s\S]*用量报表/);
  // 中间项目区：标题行带搜索、新建项目图标按钮
  assert.match(html, /class="side-label side-proj-head"[\s\S]*id="searchBtn"[\s\S]*id="newProjectBtn"/);
  // 底部固定：记录、设置（带红点）
  const footBlock = html.match(/<div class="side-foot">([\s\S]*?)<\/div>/)?.[1] || '';
  assert.match(footBlock, /id="recordsBtn"[\s\S]*记录/);
  assert.match(footBlock, /id="settingsBtn"[\s\S]*设置[\s\S]*id="settingsDot"/);
  // 记录页四个分页顺序：决定记录 | 执行记录 | 事件日志 | 技能记录
  const rvOrder = [...html.matchAll(/data-rv="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(rvOrder, ['decisions', 'calls', 'events', 'skills']);
  // 新建项目想法框 4 行高（S5）
  assert.match(html, /<textarea name="idea" rows="4"/);

  // 样式：左栏新样式、次要按钮、换行隔断、展开全文、M6 窄窗项目头、S7 团队页说明不截断
  assert.match(css, /\.side-proj-head\b/);
  assert.match(css, /\.side-dot\b/);
  assert.match(css, /\.btn\.secondary\b/);
  assert.match(css, /\.acts-break\b/);
  assert.match(css, /\.inbox-detail\b/);
  assert.match(css, /#projectView[\s\S]*container:\s*proj/);
  assert.match(css, /@container proj[\s\S]*\.meet-label\s*\{\s*display:\s*none;/);
  assert.match(css, /\.roles-page \.head-title \.sub[\s\S]*white-space:\s*normal/);
});

test('记录页四个分页切换（决定记录 / 执行记录 / 事件日志 / 技能记录）与重启恢复', () => {
  const h = createHarness({ files: ['app.js', 'monitor.js', 'member.js', 'history.js', 'decisions.js'] });
  const { run, $, sessionStore } = h;

  run("openRecords('decisions')");
  assert.equal(run('page'), 'decisions');
  assert.equal(run('recTab()'), 'decisions');
  assert.equal($('recordsView').hidden, false);
  assert.equal($('decisionsView').hidden, false);
  assert.equal($('historyView').hidden, true);
  assert.equal($('decActs').hidden, false);

  for (const tab of ['calls', 'events', 'skills']) {
    run(`openRecords(${JSON.stringify(tab)})`);
    assert.equal(run('page'), 'history');
    assert.equal(run('views.history.tab()'), tab);
    assert.equal(run('recTab()'), tab);
    assert.equal($('recordsView').hidden, false);
    assert.equal($('historyView').hidden, false);
    assert.equal($('decisionsView').hidden, true);
    assert.equal($('decActs').hidden, true);
  }

  // 重启自愈记住「记录」页当前分页
  run('saveForReload()');
  const saved = JSON.parse(sessionStore.getItem('zk.resume'));
  assert.equal(saved.page, 'history');
  assert.equal(saved.tab, 'skills');
  assert.deepEqual(JSON.parse(run('JSON.stringify(takeResume())')), saved);
});

test('#inbox= 直达总览：展开那一条、滚到那一行并闪烁；#decision= 直达记录页决定记录并高亮', async () => {
  const fetchImpl = async (url) => {
    if (String(url) === '/api/overview') {
      return { ok: true, status: 200, json: async () => ({ now: Date.now(), tasks: { blocked: [], doing: [], done: [] } }) };
    }
    if (String(url).startsWith('/api/decisions')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{ id: 'dec-42', level: 'big', status: 'active', project: '甲', what: '统一导航结构', why: '更清晰', t: Date.now() }],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };
  // 用真的 overview.js：那一行由它画、由它滚
  const h = createHarness({ files: ['app.js', 'monitor.js', 'member.js', 'overview.js', 'decisions.js'], fetchImpl });
  const { run, $, textOf } = h;

  // views 是 app.js 里的 const，从 ctx 上取不到，要用 run(...)。先更新一次：followLink 也是刷新过一次才跳
  run(`
    S.projects = [{ name: '甲', state: 'idle' }];
    S.inbox = [
      { id: 'in-98', status: 'open', project: '甲', title: '前面那一条' },
      { id: 'in-99', status: 'open', project: '甲', title: '确认方案', detail: ${JSON.stringify('很长的说明。'.repeat(40) + '最后一句')} },
      { id: 'in-100', status: 'open', project: '甲', title: '后面那一条' },
    ];
    page = 'project';
    views.overview.update();
  `);
  const waitRows = () => $('ovBody').querySelectorAll('[data-inbox-id]');
  const scrolledTo = () => waitRows().filter((el) => el.scrolled).map((el) => el.dataset.inboxId);

  await run("goTo({ inbox: 'in-99', flash: true })");
  assert.equal(run('page'), 'overview');
  assert.equal($('overviewView').hidden, false);
  assert.equal(run("inboxOpen.has('in-99')"), true, '直达的那条待处理应自动展开全文');
  // 总览的数据读回来才画得出这一行，画好以后再滚过去
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(waitRows().map((el) => el.dataset.inboxId), ['in-98', 'in-99', 'in-100']);
  assert.deepEqual(scrolledTo(), ['in-99'], '应滚动到目标那一行');
  const target = waitRows()[1];
  assert.match(textOf(target), /最后一句/, '目标那一条的全文已展开');
  assert.equal(target.classList.contains('notify-flash'), true, '应高亮闪烁目标行');

  // 已经在总览上，再从通知点另一条：马上滚过去
  await run("goTo({ inbox: 'in-100' })");
  assert.deepEqual(scrolledTo(), ['in-100']);

  await run("goTo({ decision: 'dec-42', flash: true })");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(run('page'), 'decisions');
  assert.equal(run('recTab()'), 'decisions');
  assert.equal($('recordsView').hidden, false);
  assert.equal($('decisionsView').hidden, false);
  const row = $('decBody').querySelector('[data-id="dec-42"]');
  assert.ok(row, '应渲染出目标决定记录行');
  assert.equal(row.scrolled, true, '应滚动到目标决定记录行');
  assert.equal(row.classList.contains('notify-flash'), true, '应高亮闪烁目标行');
});

test('等你处理：回复框打字后重画，字和光标还在；连着发两次只发一个请求；选项按钮连点、点了甲又点乙只发一个请求，没发成再一起恢复', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
  // 发出去的请求先不回，由下面决定什么时候回、回什么
  const posts = [];
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      return new Promise((resolve) => {
        posts.push({ url: String(url), body: JSON.parse(opts.body), answer: (status, body) => resolve(reply(status, body)) });
      });
    }
    return reply(200, { now: Date.now(), tasks: { blocked: [], doing: [], done: [] } });
  };
  const h = createHarness({ files: ['app.js', 'monitor.js', 'member.js', 'overview.js'], fetchImpl });
  const { run, $, doc } = h;
  // 每 2 秒的刷新在这里只让总览跟着更新（整套刷新要后台的全部数据）
  run(`
    refresh = async () => { views.overview.update(); return true; };
    S.projects = [{ name: '甲', state: 'idle' }];
    S.inbox = [
      { id: 'in-1', status: 'open', project: '甲', title: '用哪个方案', canReply: true, options: ['方案 A'] },
      { id: 'in-2', status: 'open', project: '甲', title: '要不要换人', choices: [
        { label: '交给小时工', action: 'cover', engine: 'claude', kind: 'primary' },
        { label: '不换', action: 'none', kind: 'secondary' },
      ] },
      { id: 'in-3', status: 'open', project: '甲', title: '合并了导航改动', choices: [
        { label: '撤回', action: 'decision-revert', decisionId: 'dec-1' },
        { label: '知道了', action: 'none' },
      ] },
    ];
    views.overview.update();
  `);
  await tick();
  // 来了一条新的待处理：「等你处理」整块重画
  const redraw = (id) => run(`S.inbox.push({ id: '${id}', status: 'open', project: '甲', title: '新来的一条' }); views.overview.update();`);

  // 打了一半的字、光标的位置，重画后都还在
  const replyInput = () => $('ovBody').querySelectorAll('input[data-reply]').find((el) => el.dataset.reply === 'ov:in-1') || null;
  const typed = replyInput();
  typed.value = '先用 A，下周再看';
  typed.fire('input');
  typed.focus();
  typed.setSelectionRange(2, 4);
  redraw('in-4');
  const input = replyInput();
  assert.ok(input && input !== typed, '这一块应重画过');
  assert.equal(input.value, '先用 A，下周再看', '打了一半的字还在');
  assert.ok(doc.activeElement === input, '光标还在这个回复框里');
  assert.deepEqual([input.selectionStart, input.selectionEnd], [2, 4], '光标还在原来的位置');

  // 连按两次回车，再点一下「发送」：只发一个请求
  input.fire('keydown', { key: 'Enter' });
  input.fire('keydown', { key: 'Enter' });
  input.parentNode.querySelector('button').fire('click');
  assert.deepEqual(posts.map((p) => [p.url, p.body]), [['/api/inbox/in-1/answer', { answer: '先用 A，下周再看' }]]);
  posts[0].answer(200, { ok: true, delivery: 'idle', deliveryText: '已记下' });
  await tick();
  assert.equal(replyInput(), null, '发出去以后这一条收起');

  // 选项按钮：连点、点了甲又点乙，只发第一次点的；这一条的几个按钮一起禁用，别的条不受影响
  posts.length = 0;
  const choice = (label) => $('ovBody').querySelectorAll('button').find((b) => b.textContent === label);
  const [cover, none] = [choice('交给小时工'), choice('不换')];
  cover.fire('click');
  cover.fire('click');
  none.fire('click');
  assert.deepEqual(posts.map((p) => [p.url, p.body.index]), [['/api/inbox/in-2/choose', 0]]);
  assert.deepEqual([cover.disabled, none.disabled, choice('知道了').disabled], [true, true, false]);
  // 还没回就重画了：新画的按钮也禁用着，点了不发
  redraw('in-5');
  const redrawn = [choice('交给小时工'), choice('不换')];
  assert.ok(redrawn[0] !== cover && redrawn[1] !== none, '这一块应重画过');
  assert.deepEqual(redrawn.map((b) => b.disabled), [true, true]);
  redrawn[1].fire('click');
  assert.equal(posts.length, 1);
  // 没发成：一起恢复，可以再点；发成了就不恢复，等刷新把这一条收走
  posts[0].answer(500, { error: '没安排上，请稍后重试' });
  await tick();
  assert.deepEqual(redrawn.map((b) => b.disabled), [false, false]);
  redrawn[1].fire('click');
  assert.deepEqual(posts.map((p) => p.body.index), [0, 1]);
  posts[1].answer(200, { ok: true });
  await tick();
  assert.deepEqual(redrawn.map((b) => b.disabled), [true, true]);

  // 撤回类：确认框里点了确认才禁用、才发；点取消什么都不做
  posts.length = 0;
  const dlg = $('confirmDlg');
  const pair = () => [choice('撤回').disabled, choice('知道了').disabled];
  choice('撤回').fire('click');
  assert.equal(dlg.open, true);
  assert.deepEqual(pair(), [false, false]);
  dlg.close();
  await tick();
  assert.equal(posts.length, 0);
  assert.deepEqual(pair(), [false, false]);
  choice('撤回').fire('click');
  dlg.returnValue = 'yes';
  dlg.close();
  await tick();
  assert.deepEqual(posts.map((p) => [p.url, p.body.index]), [['/api/inbox/in-3/choose', 0]]);
  assert.deepEqual(pair(), [true, true]);
});

test('没发出去的回复：这一条还开着才算没保存；在项目页写了一半、到总览处理掉以后，藏着的旧回复框不拦自动重新载入', () => {
  const { run, $ } = createHarness();
  // 项目页「当前进展」里的回复框：切到别的页以后整页藏着、不再重画，旧框和里面的字一直留在页面上
  run(`
    S.inbox = [{ id: 'in-1', status: 'open', project: '甲', title: '用哪个方案', canReply: true }];
    $('view-now').append(inboxReplyBox(S.inbox[0], 'now'));
  `);
  const box = $('view-now').querySelector('input[data-reply]');
  box.value = '先用 A';
  box.fire('input');
  // 页面上由捕获阶段的 input 事件记下「用户打过字」，这里直接记
  run('typedFields').add(box);
  assert.equal(run('hasUnsavedInput()'), true, '这一条还开着：写了一半的字算没保存');
  run('S.inbox = []');
  assert.equal(box.value, '先用 A');
  assert.equal(run('hasUnsavedInput()'), false, '这一条处理掉了：旧框里的字不再拦着');
});

test('设置的「系统检查」分页：显示检查清单与对话容量、红点随 S.health 亮灭、未改偏好不拦自动重载、24 小时制时间选择', async () => {
  const cfg = {
    notify: { mac: true, jobs: true, claudeDone: false, quiet: { enabled: true, from: '22:00', to: '08:00' } },
    sidebar: { enabled: true },
    failover: { warnAt: 85, enabled: true, cooldownMin: 60, order: ['claude', 'codex', 'gemini'], writeOrder: ['gemini', 'codex', 'claude'] },
    pause: { threshold: 90 },
    projects: { ignore: [] },
    research: { webFetchDomains: ['github.com'] },
    watchdog: { mainSilentMin: 30, jobSilentMin: 30, permissionRemindMin: 10 },
  };
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u === '/api/config') return { ok: true, status: 200, json: async () => ({ config: cfg, defaults: cfg }) };
    if (u === '/api/history/health') return { ok: true, status: 200, json: async () => ({ checks: [{ key: 'env', ok: true, title: '运行环境', detail: '正常' }] }) };
    if (u === '/api/history/contexts') return { ok: true, status: 200, json: async () => ({ items: [{ kind: 'session', project: '甲', used: 85, window: 100, t: Date.now() }] }) };
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };
  const h = createHarness({ files: ['app.js', 'monitor.js', 'member.js', 'history.js', 'settings.js'], fetchImpl });
  const { run, $, textOf } = h;

  run("S.roles = [{ id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true }]; S.projects = [{ name: '甲', state: 'idle' }];");
  run("S.health = [{ id: 'model:backend', title: '后端大师的模型不能用', detail: '不在可用列表' }]; renderSide();");
  assert.equal($('settingsDot').hidden, false, 'S.health 有异常时左栏设置按钮亮红点');

  await run("openSettings('check')");
  // 等 checks 与 contexts 两个异步请求完成画完
  await new Promise((r) => setTimeout(r, 10));
  assert.equal($('settingsDlg').open, true);
  assert.equal($('settingsCheck').hidden, false);
  assert.equal($('settingsPrefs').hidden, true);
  assert.equal($('settingsCheckDot').hidden, false);

  const checkText = textOf($('settingsCheck'));
  assert.match(checkText, /检查清单/);
  assert.match(checkText, /复制检查结果/);
  assert.match(checkText, /后端大师的模型不能用/);
  assert.match(checkText, /运行环境/);
  assert.match(checkText, /对话容量/);
  assert.match(checkText, /85%/);

  // 重启自愈记下设置弹窗开着「系统检查」分页；偏好设置没改过时不拦自动重载
  assert.deepEqual(JSON.parse(run('JSON.stringify(views.settings.snapshot())')), { tab: 'check' });
  assert.equal(run('views.settings.dirty()'), false);
  assert.equal(run('hasUnsavedInput()'), false, '只开着设置看系统检查、没改偏好，不拦自动重载');

  // 免打扰时间为 24 小时制下拉框，不含 <input type="time">
  const prefs = $('settingsPrefs');
  const timeSelects = prefs.querySelectorAll('select.st-time-input');
  assert.equal(timeSelects.length, 4, '开始/结束的时分共 4 个 24 小时制下拉框');
  assert.equal(prefs.querySelectorAll('input[type="time"]').length, 0);

  // 改过一项偏好、还没保存：先不自动重载；改回原样就不算
  const jobsSwitch = prefs.querySelectorAll('input[data-field]').find((el) => el.dataset.field === 'notify.jobs');
  const flip = (on) => {
    jobsSwitch.checked = on;
    jobsSwitch.fire('change');
  };
  flip(false);
  assert.equal(run('views.settings.dirty()'), true);
  assert.equal(run('hasUnsavedInput()'), true, '偏好改过没保存，先不自动重载');
  flip(true);
  assert.equal(run('views.settings.dirty()'), false);
  assert.equal(run('hasUnsavedInput()'), false);

  run('S.health = []; renderSide(); views.settings.update();');
  assert.equal($('settingsDot').hidden, true);
  assert.equal($('settingsCheckDot').hidden, true);
});

test('总览页右栏按全部项目算、隐藏项目信息与对话容量、写「N 人工作中」；项目页只算当前项目', async () => {
  const h = createHarness({ files: ['app.js', 'monitor.js', 'member.js'] });
  const { run, $, textOf } = h;

  run(`
    S.roles = [
      { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true },
      { id: 'backend', name: '后端大师', engine: 'codex', mode: 'write', model: 'gpt-6.3-astra' },
    ];
    S.projects = [
      { name: '甲', state: 'idle', dir: '/tmp/a' },
      { name: '乙', state: 'idle', dir: '/tmp/b' },
    ];
    S.jobs = [
      { id: 'cx-1', project: '乙', role: { id: 'backend' }, kind: 'codex', mode: 'write', status: 'running', title: '修接口', started: new Date().toISOString() },
      { id: 'cx-2', project: '甲', role: { id: 'backend' }, kind: 'codex', mode: 'write', status: 'done', title: '旧任务', started: new Date().toISOString(), ended: new Date().toISOString() },
    ];
    current = '甲';
    page = 'overview';
  `);

  assert.equal(run('hudAll()'), true);
  await run('(async () => { renderTeam(true); renderJobs(); await renderEnvCtx(); })()');
  assert.equal($('teamNote').textContent, '1 人工作中', '总览页算全部项目，乙项目在跑的后端大师算工作中');
  assert.match(textOf($('team')), /乙 · 修接口/);
  assert.equal($('scopeSeg').hidden, true, '全局页隐藏「本项目 / 全部」切换');
  assert.match(textOf($('jobList')), /修接口/);
  assert.match(textOf($('jobList')), /旧任务/);
  assert.equal($('envSec').hidden, true, '全局页隐藏项目信息');
  assert.equal($('ctxSec').hidden, true, '全局页隐藏对话容量');

  // 切到项目「甲」：右栏只算甲，后端大师空闲，项目信息与对话容量显示
  run("page = 'project'; scope = 'project';");
  assert.equal(run('hudAll()'), false);
  await run('(async () => { renderTeam(true); renderJobs(); await renderEnvCtx(); })()');
  assert.equal($('teamNote').textContent, '全部空闲');
  assert.equal($('scopeSeg').hidden, false);
  assert.doesNotMatch(textOf($('jobList')), /修接口/);
  assert.equal($('envSec').hidden, false);
  assert.equal($('ctxSec').hidden, false);
});

function flowHarness(options = {}) {
  const h = createHarness({ files: ['app.js', 'monitor.js', 'member.js', 'now.js', 'flow.js'], ...options });
  h.run(`
    S.roles = [
      { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true },
      { id: 'backend', name: '后端大师', engine: 'codex', mode: 'write', model: 'gpt-6.3-astra' },
      { id: 'frontend', name: '前端大师', engine: 'codex', mode: 'write' },
    ];
    S.projects = [{ name: '甲', state: 'idle', dir: '/tmp/a' }];
    current = '甲';
    page = 'project';
    MON.project = '甲';
    MON.fetched = Date.now();
    MON.events = [];
    T = { project: '甲', type: 'code', tasks: [] };
    const task = (n, status = 'todo', after = [], who = 'backend', title = '任务' + n) =>
      ({ id: 't' + n, status, after: after.map((id) => 't' + id), who, title, updated: '2026-12-20T12:00:00Z' });
  `);
  return h;
}

test('任务图只按未完成的前置分步，忽略已删除的依赖，成环也能排完', () => {
  const { run } = flowHarness();
  run(`T.tasks = [task(1, 'done'), task(2, 'doing', [1]), task(3, 'review', [2]), task(4, 'blocked'),
    task(5, 'todo', [1, 99]), task(6, 'todo', [2]), task(7, 'todo', [5]), task(8, 'todo', [6, 7]),
    task(9, 'todo', [8]), task(10, 'todo', [11]), task(11, 'todo', [10]), task(12, 'todo', [], 'user')];
    const levels = taskLevels(T.tasks);`);
  assert.equal(run('levels.has("t1")'), false);
  assert.equal(run('T.tasks.slice(1,9).map(t => levels.get(t.id)).join()'), '0,0,0,1,2,2,3,4');
  assert.ok(run('["t10","t11"].every(id => Number.isFinite(levels.get(id)))'));
  assert.equal(run('taskOrder(T.tasks).slice(0,5).map(t => t.id).join()'), 't4,t3,t2,t12,t5');
});

test('当前进展的进度线从左往右走：做完的在左、正在做的接着、没轮到的在右，长标签不出边', async () => {
  const { run, $, textOf } = flowHarness();
  run(`T.tasks = [task(1, 'done'), task(2, 'done'), task(3, 'todo', [4]), task(4, 'doing', [2]), task(5, 'doing', [2], 'frontend')];
    views.now.show()`);
  await new Promise((r) => setImmediate(r));
  const rail = $('nowBody').querySelector('.rail');
  assert.deepEqual(rail.querySelectorAll('.stop').map(textOf), ['t1', 't2', 't4', 't5', 't3']);
  assert.equal(rail.querySelector('.fill').style.width, '25%');
  for (const cap of rail.querySelectorAll('.cap')) {
    const half = Math.min(40, textOf(cap).length * 0.9);
    const left = parseFloat(cap.style.left);
    assert.ok(left - half >= 0 && left + half <= 100, textOf(cap));
  }
});

test('119 件已完成只占一张窄卡，三个窗口的首屏都从正在做、可以开始排起，工具条只列非零状态', async () => {
  for (const width of [872, 712, 470]) {
    const { run, $, textOf } = flowHarness();
    $('flowCanvas').getBoundingClientRect = () => ({ width, height: 600, left: 0, top: 0, right: width, bottom: 600 });
    await run(`T.tasks = Array.from({length:119}, (_,i) => task(i+1, 'done', i ? [i] : []));
      T.tasks.push(task(120,'doing',[119],'pm'), task(121), task(122,'todo',[120]),
        task(123,'todo',[122]), task(124,'todo',[123]), task(125,'todo',[121]));
      views.flow.show(); views.flow.update()`);
    assert.equal($('flowNodes').children.length, 6);
    assert.equal($('flowLanes').children.length, 0);
    assert.equal($('flowEdges').querySelectorAll('.hit').length, 4);
    const world = $('flowWorld');
    assert.deepEqual(world.querySelectorAll('.cn').map(textOf), ['正在做', '可以开始', '接着做', '再往后']);
    assert.deepEqual(world.querySelectorAll('.col-count').map(textOf), ['1', '1', '2', '1', '1']);
    assert.equal(world.querySelectorAll('.done-preview').length, 3);
    assert.match(textOf(world.querySelector('.done-heading')), /已完成 119/);
    assert.deepEqual($('flowBar').querySelector('.legend').children.map(textOf), ['待开始 5', '进行中 1', '已完成 119']);
    const scale = Number(world.style.transform.match(/scale\((.+)\)/)[1]);
    assert.ok(scale >= 0.85);
    assert.match(world.style.transform, /translate\(12px, 12px\)/);
    const second = world.querySelectorAll('.col-head')[1];
    assert.ok(12 + (parseFloat(second.style.left) + parseFloat($('flowCanvas').style['--node-w'])) * scale <= width);
    $('flowCanvas').fire('wheel', { deltaX: 180, deltaY: 80 });
    const moved = world.style.transform;
    await run('T.tasks[119].title = "新标题"; views.flow.update()');
    assert.equal(world.style.transform, moved);
  }
});

test('按人只画有活的泳道，切换分组能记住，冻结入口在列菜单里', async () => {
  const { run, $, textOf, localStore } = flowHarness();
  const open = `T.tasks = [task(1,'doing',[],'pm'), task(2), task(3), task(4,'done',[],'frontend')];
    views.flow.show(); views.flow.update()`;
  await run(open);
  const groupBtn = (value) => $('flowBar').querySelector(`[data-group="${value}"]`);
  assert.equal(groupBtn('progress').getAttribute('aria-pressed'), 'true');
  groupBtn('person').fire('click');
  assert.equal(localStore.getItem('zk.flowGroup'), 'person');
  assert.equal($('flowLanes').children.length, 2);
  const again = flowHarness({ local: { 'zk.flowGroup': localStore.getItem('zk.flowGroup') } });
  await again.run(open);
  assert.equal(again.$('flowLanes').children.length, 2);
  groupBtn('progress').fire('click');
  assert.equal($('flowLanes').children.length, 0);
  assert.equal(localStore.getItem('zk.flowGroup'), 'progress');
  const menu = $('flowWorld').querySelector('.col-menu');
  const more = $('flowWorld').querySelector('.col-more');
  assert.ok(menu.hidden);
  more.fire('click');
  assert.equal(menu.hidden, false);
  assert.equal(textOf(menu.querySelector('button')), '冻结此列');
  $('flowCanvas').fire('keydown', { key: 'Escape' });
  assert.ok(menu.hidden);
});

test('省掉可间接到达的线，悬停或聚焦突出整条链，选中端点恢复可断开的直连', async () => {
  const { run, $ } = flowHarness();
  await run(`T.tasks = [task(1,'doing'), task(2,'todo',[1]), task(3,'todo',[1,2]), task(4,'todo',[3]), task(5)];
    views.flow.show(); views.flow.update()`);
  const edges = $('flowEdges');
  const hits = () => edges.querySelectorAll('.hit').map((p) => p.dataset.from + '>' + p.dataset.to);
  const node = (n) => $('flowNodes').querySelector(`[data-id="t${n}"]`);
  assert.deepEqual(hits(), ['t1>t2','t2>t3','t3>t4']);
  node(2).fire('pointerenter');
  assert.equal(edges.querySelectorAll('.hot').length, 3);
  assert.ok(node(5).classList.contains('dim'));
  assert.ok(node(4).classList.contains('related'));
  node(2).fire('pointerleave');
  assert.equal(edges.querySelectorAll('.hot').length, 0);
  node(3).fire('focus');
  assert.equal(edges.querySelectorAll('.hot').length, 3);
  node(3).fire('keydown', { key: 'Enter' });
  assert.ok(hits().includes('t1>t3'));
  assert.match(edges.querySelectorAll('.hit').find((p) => p.dataset.from === 't1' && p.dataset.to === 't3').getAttribute('d'), / V/);
  $('flowCanvas').fire('keydown', { key: 'Escape' });
  assert.ok(!hits().includes('t1>t3'));
  await run("T.tasks = [task(1,'todo',[2]), task(2,'todo',[1]), task(3,'todo',[1,2])]; views.flow.update()");
  assert.ok(hits().includes('t1>t3') || hits().includes('t2>t3'));
});

test('任务图和当前进展顺序一致，等待显示标题或件数，提示包含全部标题', async () => {
  const { run, $, textOf } = flowHarness();
  await run(`T.tasks = [task(1,'done'), task(2,'todo',[1,4,99]), task(3,'todo',[2,4]), task(4,'doing',[1],'pm','体验 2：第一批'), task(5)];
    views.flow.show(); views.flow.update()`);
  const nodes = $('flowNodes');
  assert.deepEqual(nodes.children.map((n) => n.dataset.id), ['t4','t5','t2','t3']);
  assert.doesNotMatch(textOf(nodes.children[0]), /进行中/);
  assert.match(textOf(nodes.children[0]), /项目经理/);
  assert.equal(textOf(nodes.children[2].querySelector('.wait')), '等「体验 2：第一批」');
  const wait = nodes.children[3].querySelector('.wait');
  assert.equal(textOf(wait), '等 2 件');
  assert.match(wait.getAttribute('title'), /任务2[\s\S]*体验 2：第一批/);
  run('views.now.show()');
  await new Promise((r) => setImmediate(r));
  const now = $('nowBody');
  assert.deepEqual(now.querySelectorAll('.stop').map(textOf), ['t1','t4','t5','t2','t3']);
  assert.deepEqual(now.querySelectorAll('.next small').map(textOf), ['可以开始','等「体验 2：第一批」','等 2 件']);
});

test('全部做完仍可智能加任务，历史按完成日分组，点一行或从通知直达打开详情', async () => {
  const { run, $, textOf } = flowHarness();
  await run(`T.tasks = Array.from({length:20}, (_,i) => task(i+1, 'done'));
    T.tasks[0].statusSince = '2026-12-17T12:00:00Z';
    T.tasks[0].updated = '2026-12-21T12:00:00Z';
    views.flow.show(); views.flow.update()`);
  assert.equal($('flowNodes').children.length, 0);
  assert.ok(parseFloat($('flowEmpty').style.left) > 0);
  assert.match(textOf($('flowEmpty')), /都做完了 智能加任务/);
  $('flowEmpty').querySelector('button').fire('click');
  assert.ok($('planDlg').open);
  $('planDlg').close();
  await run("T.tasks.push(task(21,'done')); views.flow.update()");
  assert.equal($('flowNodes').children.length, 0);
  const history = $('flowWorld').querySelector('.flow-done');
  assert.equal(history.querySelectorAll('.done-preview').length, 3);
  history.fire('click');
  const panel = $('flowPanel');
  assert.equal(panel.hidden, false);
  assert.equal(panel.querySelectorAll('.done-row').length, 21);
  assert.equal(panel.querySelectorAll('h4').length, 2);
  assert.match(textOf(panel.querySelector('.done-row')), /任务21.*后端大师/);
  panel.scrollTop = 120;
  await run("MON.events.push({ t: Date.now(), event: 'stop' }); views.flow.update()");
  assert.equal(panel.scrollTop, 120);
  history.fire('click');
  assert.equal(panel.hidden, true);
  history.fire('click');
  assert.equal(panel.hidden, false);
  panel.querySelector('.done-row').fire('click');
  assert.equal(panel.dataset.id, 't21');
  run("views.flow.focus('t1')");
  assert.equal(panel.dataset.id, 't1');
  assert.equal(panel.hidden, false);
  assert.equal($('flowNodes').children.length, 0);
});

test('按人拖动改派、拉线、断线撤销、按列冻结和编辑沿用任务接口', async () => {
  const posts = [];
  const { run, $, doc, textOf, ctx } = flowHarness({ local: { 'zk.flowGroup': 'person' } });
  const tasks = run("[task(1,'doing',[],'pm'), task(2), task(3,'done',[1]), task(4,'todo',[3])]");
  const flush = () => new Promise((r) => setImmediate(r));
  const canvas = $('flowCanvas');
  canvas.setPointerCapture = () => {};
  const node = (id) => $('flowNodes').querySelector(`[data-id="${id}"]`);
  const pointer = { clientX: 200, clientY: 90, button: 0, pointerId: 1 };
  const respond = async (url, { body }) => {
    const action = url.split('/').at(-1);
    const patch = body && JSON.parse(body);
    if (patch) {
      posts.push([action, patch]);
      if (action === 'freeze') tasks.filter((t) => patch.ids.includes(t.id)).forEach((t) => t.frozen = patch.frozen);
      else Object.assign(tasks.find((t) => t.id === action), patch);
    }
    return { ok: true, json: async () => ({ tasks, ids: patch?.ids }) };
  };
  ctx.fetch = respond;
  ctx.requestAnimationFrame = () => 1;
  ctx.fixtureTasks = tasks;
  await run('T.tasks = fixtureTasks; views.flow.show(); views.flow.update()');
  const second = $('flowLanes').children[1];
  const drop = { ...pointer, clientY: 12 + parseFloat(second.style.top) + 30 };
  node('t1').fire('pointerdown', pointer);
  canvas.fire('pointermove', drop);
  assert.ok(second.classList.contains('drop'));
  canvas.fire('pointerup', drop);
  await flush();
  assert.deepEqual(posts.at(-1), ['t1', { who: 'backend' }]);
  // 已完成的 t3 把 t1、t4 串起来；虽然不画这两条边，反向拉线仍然会成环。
  doc.elementFromPoint = () => node('t1');
  node('t4').querySelector('.port.out').fire('pointerdown', pointer);
  assert.equal(canvas.querySelector('.link-tip').textContent, '会互相等待');
  canvas.fire('pointerup', pointer);
  assert.equal(posts.length, 1);
  doc.elementFromPoint = () => node('t2');
  node('t1').querySelector('.port.out').fire('pointerdown', pointer);
  canvas.fire('pointerup', pointer);
  await flush();
  assert.deepEqual(posts.at(-1), ['t2', { after: ['t1'] }]);
  const hit = $('flowEdges').querySelector('path.hit');
  canvas.fire('pointerdown', { ...pointer, target: hit });
  canvas.fire('pointerup', pointer);
  $('flowWorld').querySelector('.edge-cut').fire('click');
  await flush();
  assert.deepEqual(posts.at(-1), ['t2', { after: [] }]);
  $('toasts').querySelector('.toast-act').fire('click');
  await flush();
  assert.deepEqual(posts.at(-1), ['t2', { after: ['t1'] }]);
  const head = $('flowWorld').querySelectorAll('.col-head')[1];
  head.querySelector('.col-more').fire('click');
  head.querySelector('.col-btn').fire('click');
  await flush();
  assert.deepEqual(posts.at(-1), ['freeze', { ids: ['t4'], frozen: true }]);
  assert.ok(node('t4').classList.contains('frozen'));
  assert.ok($('flowWorld').querySelector('.col-more.cold'));
  node('t2').fire('keydown', { key: 'Enter' });
  $('flowPanel').querySelector('input').value = '新名称';
  $('flowPanel').querySelector('.panel-acts .primary').fire('click');
  await flush();
  assert.equal(posts.at(-1)[1].title, '新名称');
  assert.match(textOf(node('t2')), /新名称/);
});

test('任务变更只过渡移动和新增的卡片，缩放取消过渡，减少动态效果时不启动', async () => {
  const { run, $, ctx } = flowHarness();
  const motions = [];
  ctx.Node.prototype.animate = function (frames, options) {
    const motion = { id: this.dataset.id, frames, options, cancel() { this.cancelled = true; } };
    motions.push(motion);
    return motion;
  };
  ctx.matchMedia = () => ({ matches: false });
  await run("T.tasks = [task(1, 'doing'),task(2),task(3,'todo',[2])]; views.flow.show(); views.flow.update()");
  await run("T.tasks[1].after = ['t1']; T.tasks.push(task(4)); views.flow.update()");
  assert.deepEqual(motions.map((m) => m.id), ['t4','t2','t3']);
  assert.equal(motions[0].frames[0].opacity, 0);
  assert.match(motions[1].frames[0].transform, /translate/);
  assert.equal(motions[1].options.duration, 220);
  ctx.matchMedia = () => ({ matches: true });
  await run("T.tasks.push(task(5)); views.flow.update()");
  assert.equal(motions.length, 3);
  $('flowCanvas').fire('wheel', { ctrlKey: true, deltaY: 24, clientX: 200, clientY: 180 });
  assert.ok(motions.every((m) => m.cancelled));
});

test('当前进展 M3 去掉交接记录的 Markdown 和「。；还剩」，保留等你处理', async () => {
  const { run, $, textOf } = flowHarness();
  run("T.tasks = Array.from({length:21}, (_,i) => task(i+1, 'done'));");
  // 当前进展 M3：交接记录去掉 Markdown 和「。；还剩」，且展示「等你处理」共用部件
  run(`
    MON.context = [{ t: Date.now(), role: { id: 'backend' }, engine: 'codex', task: '## 实现 **接口**', status: 'done', summary: '改好了 \`a.js\`。', open: '1. **补测试**' }];
    S.inbox = [{ id: 'in-1', status: 'open', project: '甲', title: '选方案', detail: '说明', canReply: true, options: ['方案 A'] }];
  `);
  run('views.now.show();');
  await new Promise((r) => setTimeout(r, 10));
  const nowText = textOf($('nowBody'));
  assert.match(nowText, /交接记录/);
  assert.match(nowText, /等你处理/);
  assert.match(nowText, /改好了 a\.js；还剩：1\. 补测试/);
  assert.doesNotMatch(nowText, /\*\*|`|##|。；还剩|共享上下文|待你处理/);
  assert.ok($('nowBody').querySelector('input[data-reply]'), '项目页等你处理应能直接回复');
});
