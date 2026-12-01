'use strict';
// 中控前端核心：状态、侧栏、团队面板、工单详情、弹窗。不依赖框架。
// 所有来自文件和模型的文字一律用 textContent 放进页面（markdown 另有转义处理，见 chat.js）。

const TOKEN = document.querySelector('meta[name="zk-token"]').content;
const $ = (id) => document.getElementById(id);
if (/Electron/.test(navigator.userAgent)) document.documentElement.classList.add('is-app');

let S = { projects: [], jobs: [], inbox: [], permissions: [], archived: [], roles: [], avatarLibrary: [], usage: {}, models: {}, setupOk: true };
let T = { project: null, type: null, tasks: [] }; // 当前项目的任务图
let current = localStorage.getItem('zk.project') || null;
let page = 'project'; // project | roles
let view = localStorage.getItem('zk.view') || 'chat';
let scope = 'project';
let openJobId = null;
let jobLogOffset = 0;
let jobLogRaw = '';
let showRawLog = false;
let detailTimer = null;
let searchText = '';
let firstLoad = true;
const seenJobs = new Map(); // 工单号 → 状态，用来放纸飞机
const views = {}; // chat / flow / term 各自注册
const infoCache = new Map();

// ---------- 小工具 ----------
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
function fill(el, ...kids) {
  el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
}
function icon(name, cls = 'i') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', cls);
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}
async function api(path, opts = {}) {
  const r = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'X-ZK-Token': TOKEN, 'Content-Type': 'application/json' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try {
    data = await r.json();
  } catch {}
  if (!r.ok) throw new Error(data.error || `请求失败（${r.status}）`);
  return data;
}
const enc = encodeURIComponent;
function dur(fromIso, toIso) {
  const s = Math.max(0, Math.round(((toIso ? new Date(toIso) : new Date()) - new Date(fromIso)) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
function ago(t) {
  if (!t) return '';
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return '刚刚';
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function until(ms) {
  if (!ms) return '';
  const s = Math.round((ms - Date.now()) / 1000);
  if (s <= 0) return '马上重置';
  if (s < 3600) return `${Math.ceil(s / 60)} 分钟后重置`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时 ${Math.round((s % 3600) / 60)} 分后重置`;
  return new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' 重置';
}
const firstLine = (s, n = 90) => {
  const l = String(s || '').trim().split('\n').find((x) => x.trim()) || '';
  return l.length > n ? l.slice(0, n) + '…' : l;
};
function toast(text, err = false) {
  const t = h('div', { class: 'toast' + (err ? ' err' : ''), text });
  $('toasts').append(t);
  setTimeout(() => t.remove(), err ? 5000 : 2600);
}
function prettyModel(m) {
  const map = {
    'claude-opus-5-5': 'Opus 5.5',
    'claude-sonnet-5-5': 'Sonnet 5.5',
    'gpt-6.2-astra': 'GPT-6.2 Astra',
    'gpt-6.2-sol': 'GPT-6.2 Sol',
    'gemini-4-neon-high': 'Gemini 4 Neon',
    'gemini-4-neon-xhigh': 'Gemini 4 Neon 深想',
  };
  return map[m] || m || '';
}
function shortPath(p) {
  const home = infoCache.get('__home');
  return home && p && p.startsWith(home) ? '~' + p.slice(home.length) : p || '';
}

// ---------- 职位和头像 ----------
const ENGINE_NAME = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity' };
const ENGINE_COLOR = { claude: 'var(--claude)', codex: 'var(--codex)', gemini: 'var(--gemini)' };
const roleById = (id) => S.roles.find((r) => r.id === id) || null;
const mainRole = () => S.roles.find((r) => r.main) || S.roles[0] || null;
function roleForJob(j) {
  if (j.role?.id) {
    const r = roleById(j.role.id);
    if (r) return r;
  }
  return S.roles.find((r) => r.engine === j.kind && r.mode === j.mode) || S.roles.find((r) => r.engine === j.kind) || null;
}
function roleForWho(who) {
  if (who === 'user') return null;
  return roleById(who) || S.roles.find((r) => r.engine === who && r.main) || S.roles.find((r) => r.engine === who) || null;
}
function whoLabel(who) {
  if (who === 'user') return '你';
  return roleForWho(who)?.name || who;
}
function setBg(el, url, crop) {
  if (!url) return;
  const [size, x, y] = crop || ['cover', 50, 20];
  el.style.backgroundImage = `url("${url}")`;
  el.style.backgroundSize = size === 'cover' ? 'cover' : `${size}% auto`;
  el.style.backgroundPosition = `${x}% ${y}%`;
}
// 圆形头像。who：职位对象 / 'user'
function avatar(who, cls = '', title) {
  if (who === 'user') return h('span', { class: `av user ${cls}`, title: title || '你', text: '你' });
  const r = who;
  const el = h('span', { class: `av ${cls}`, title: title ?? (r ? r.name : '') });
  if (!r) return el;
  el.style.setProperty('--tint', r.color || 'var(--ink3)');
  setBg(el, r.avatarUrl, r.crop?.face);
  return el;
}
function teamFaces(n = 6) {
  const seen = new Set();
  const out = [];
  for (const r of S.roles) {
    if (seen.has(r.avatarUrl)) continue;
    seen.add(r.avatarUrl);
    out.push(avatar(r));
  }
  for (const l of S.avatarLibrary || []) {
    if (out.length >= n) break;
    if (seen.has(l.url)) continue;
    seen.add(l.url);
    const el = h('span', { class: 'av', title: l.name });
    setBg(el, l.url, l.crop.face);
    out.push(el);
  }
  return out.slice(0, n);
}
function whoAvatar(who, cls = '') {
  return who === 'user' ? avatar('user', cls) : avatar(roleForWho(who), cls);
}

// ---------- 刷新 ----------
async function refresh() {
  try {
    S = await api('/api/state' + (document.hidden ? '?visible=0' : ''));
  } catch (e) {
    fill($('projTitle'), '连不上中控后台');
    $('projState').textContent = e.message;
    return;
  }
  if (!S.projects.find((p) => p.name === current)) current = S.projects[0]?.name || null;
  await loadTasks();
  renderSide();
  renderHud();
  renderHead();
  flyPlanes();
  if (page === 'roles') views.roles?.render();
  else for (const v of Object.values(views)) v.update?.();
  firstLoad = false;
}

async function loadTasks() {
  const p = currentProject();
  if (!p) {
    T = { project: null, type: null, tasks: [] };
    return;
  }
  try {
    const d = await api(`/api/projects/${enc(p.name)}/tasks`);
    T = { project: p.name, type: d.type, tasks: d.tasks || [] };
  } catch {
    T = { project: p.name, type: p.type, tasks: [] };
  }
}

const currentProject = () => S.projects.find((p) => p.name === current) || null;
const PROJECT_STATE = { off: '没在运行', idle: '空闲', working: '干活中', needs: '等你处理', exited: 'Claude 已退出' };

// ---------- 左侧栏 ----------
function renderSide() {
  const list = $('projectList');
  const q = searchText.trim().toLowerCase();
  const shown = S.projects.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.desc || '').toLowerCase().includes(q));
  if (!S.projects.length) fill(list, h('li', { class: 'side-empty', text: '还没有项目。点上面「新项目」建一个。' }));
  else if (!shown.length) fill(list, h('li', { class: 'side-empty', text: '没有匹配的项目' }));
  else
    fill(
      list,
      shown.map((p) => {
        const sub = [PROJECT_STATE[p.state] || p.state];
        if (p.runningJobs) sub.push(`${p.runningJobs} 个活在外面`);
        const more = h('button', { class: 'more', type: 'button', title: '更多', 'aria-label': `${p.name} 的更多操作` }, icon('more'));
        more.addEventListener('click', (e) => {
          e.stopPropagation();
          projectMenu(p, more);
        });
        return h(
          'li',
          {
            class: 'project-item' + (p.name === current && page === 'project' ? ' on' : ''),
            title: p.dir,
            onclick: () => selectProject(p.name),
            oncontextmenu: (e) => {
              e.preventDefault();
              projectMenu(p, more, e);
            },
          },
          h('span', { class: `dot ${p.state}` }),
          h('span', { class: 'name', text: p.name }),
          h('span', { class: 'sub', text: sub.join(' · ') }),
          more,
        );
      }),
    );
  $('rolesBtn').classList.toggle('on', page === 'roles');

  // 归档
  const ar = S.archived || [];
  $('archiveCount').textContent = ar.length ? String(ar.length) : '';
  $('archiveFold').hidden = !ar.length;
  fill(
    $('archiveList'),
    ar.map((a) => {
      const more = h('button', { class: 'more', type: 'button', title: '恢复或删除' }, icon('more'));
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        archivedMenu(a, more);
      });
      return h(
        'li',
        { class: 'project-item', title: a.dir || '' },
        h('span', { class: 'dot' }),
        h('span', { class: 'name', text: a.name }),
        h('span', { class: 'sub', text: a.at ? `${ago(a.at)}归档` : '已归档' }),
        more,
      );
    }),
  );

  // 待处理
  const n = S.inbox.length;
  $('inboxCount').textContent = n;
  $('inboxCount').hidden = !n;
  if (!$('inboxPanel').hidden) renderInbox();
}

$('archiveFold').addEventListener('click', () => {
  const b = $('archiveFold');
  const open = b.getAttribute('aria-expanded') !== 'true';
  b.setAttribute('aria-expanded', String(open));
  $('archiveList').hidden = !open;
});

function renderInbox() {
  const panel = $('inboxPanel');
  if (!S.inbox.length) return fill(panel, h('div', { class: 'hud-empty', style: { padding: '10px' }, text: '没有要你处理的事。' }));
  fill(
    panel,
    S.inbox.map((it) =>
      h(
        'div',
        { class: 'inbox-item' },
        h('div', { class: 'meta' }, h('span', { text: it.project || '全局' }), h('span', { text: ago(it.created) })),
        h('div', { class: 'title', text: it.title }),
        it.detail ? h('div', { class: 'detail', text: it.detail }) : null,
        h(
          'div',
          { class: 'acts' },
          it.project
            ? h('button', {
                class: 'btn small',
                type: 'button',
                text: '去看看',
                onclick: () => {
                  selectProject(it.project);
                  if (it.jobId) openJob(it.jobId);
                  panel.hidden = true;
                },
              })
            : null,
          h('button', {
            class: 'btn small',
            type: 'button',
            text: '已处理',
            onclick: async () => {
              await api(`/api/inbox/${enc(it.id)}/resolve`, { method: 'POST' });
              refresh();
            },
          }),
        ),
      ),
    ),
  );
}
$('inboxBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const panel = $('inboxPanel');
  panel.hidden = !panel.hidden;
  renderInbox();
});
document.addEventListener('click', (e) => {
  const panel = $('inboxPanel');
  if (!panel.hidden && !panel.contains(e.target)) panel.hidden = true;
  if (!$('ctxMenu').hidden && !$('ctxMenu').contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeMenu();
    $('inboxPanel').hidden = true;
  }
});

$('searchBtn').addEventListener('click', () => {
  $('searchBtn').hidden = true;
  $('searchBox').hidden = false;
  $('searchInput').focus();
});
$('searchInput').addEventListener('input', (e) => {
  searchText = e.target.value;
  renderSide();
});
$('searchInput').addEventListener('blur', () => {
  if (!searchText) {
    $('searchBox').hidden = true;
    $('searchBtn').hidden = false;
  }
});
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    searchText = '';
    e.target.value = '';
    e.target.blur();
    renderSide();
  }
});

$('rolesBtn').addEventListener('click', () => showPage('roles'));

function showPage(p) {
  page = p;
  $('projectView').hidden = p !== 'project';
  $('rolesView').hidden = p !== 'roles';
  renderSide();
  if (p === 'roles') views.roles?.render();
  else showView(view);
}

function selectProject(name) {
  const changed = name !== current;
  current = name;
  localStorage.setItem('zk.project', name);
  if (changed) {
    closeJob();
    for (const v of Object.values(views)) v.reset?.();
  }
  showPage('project');
  refresh();
}

// ---------- 菜单 ----------
function openMenu(items, anchor, ev) {
  const m = $('ctxMenu');
  fill(
    m,
    items.map((it) =>
      it === '-'
        ? h('hr')
        : h('button', {
            type: 'button',
            class: it.danger ? 'danger' : '',
            text: it.label,
            onclick: () => {
              closeMenu();
              it.run();
            },
          }),
    ),
  );
  m.hidden = false;
  const r = anchor.getBoundingClientRect();
  const x = ev ? ev.clientX : r.left;
  const y = ev ? ev.clientY : r.bottom + 4;
  const mw = m.offsetWidth;
  const mh = m.offsetHeight;
  m.style.left = Math.min(x, innerWidth - mw - 8) + 'px';
  m.style.top = Math.min(y, innerHeight - mh - 8) + 'px';
  anchor.setAttribute('aria-expanded', 'true');
  m._anchor = anchor;
}
function closeMenu() {
  const m = $('ctxMenu');
  m.hidden = true;
  m._anchor?.setAttribute('aria-expanded', 'false');
}

function projectMenu(p, anchor, ev) {
  const items = [];
  if (p.state === 'off' || p.state === 'exited') {
    items.push({ label: '开始新对话', run: () => startClaude(p, 'new') });
    items.push({ label: '接着上次的对话', run: () => startClaude(p, 'continue') });
  } else items.push({ label: '结束会话', run: () => stopClaude(p) });
  items.push({ label: '在访达中打开', run: () => api(`/api/projects/${enc(p.name)}/open`, { method: 'POST' }) });
  items.push('-');
  items.push({
    label: '归档',
    run: async () => {
      const ok = await confirmDlg(
        `归档「${p.name}」？`,
        `项目文件夹会挪到 General/_归档 里，不删任何东西。${p.state !== 'off' ? '正在运行的 Claude 会话会先结束。' : ''}之后在侧栏「归档」里能恢复。`,
        '归档',
      );
      if (!ok) return;
      try {
        await api(`/api/projects/${enc(p.name)}/archive`, { method: 'POST' });
        toast(`已归档「${p.name}」`);
        refresh();
      } catch (e) {
        toast(e.message, true);
      }
    },
  });
  items.push({
    label: '删除…',
    danger: true,
    run: async () => {
      const ok = await confirmDlg(`删除「${p.name}」？`, '整个项目文件夹会移到废纸篓（清空废纸篓之前还能找回）。任务图一起删掉。', '移到废纸篓', true);
      if (!ok) return;
      try {
        const r = await api(`/api/projects/${enc(p.name)}/delete`, { method: 'POST' });
        toast(r.where === '废纸篓' ? '已移到废纸篓' : `已挪到 ${r.where || '_已删除'}`);
        refresh();
      } catch (e) {
        toast(e.message, true);
      }
    },
  });
  openMenu(items, anchor, ev);
}

function archivedMenu(a, anchor) {
  openMenu(
    [
      {
        label: '恢复',
        run: async () => {
          try {
            await api(`/api/archived/${enc(a.folder)}/restore`, { method: 'POST' });
            toast(`已恢复「${a.name}」`);
            refresh();
          } catch (e) {
            toast(e.message, true);
          }
        },
      },
      {
        label: '删除…',
        danger: true,
        run: async () => {
          if (!(await confirmDlg(`彻底删除「${a.name}」？`, '文件夹会移到废纸篓。', '移到废纸篓', true))) return;
          try {
            await api(`/api/archived/${enc(a.folder)}/delete`, { method: 'POST' });
            toast('已移到废纸篓');
            refresh();
          } catch (e) {
            toast(e.message, true);
          }
        },
      },
    ],
    anchor,
  );
}

// ---------- 弹窗 ----------
document.querySelectorAll('dialog').forEach((d) => {
  d.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]')) d.close();
  });
});
function confirmDlg(title, text, okText = '确定', danger = false) {
  const d = $('confirmDlg');
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  const ok = $('confirmOk');
  ok.textContent = okText;
  ok.className = 'btn ' + (danger ? 'danger' : 'primary');
  d.returnValue = '';
  d.showModal();
  return new Promise((resolve) => d.addEventListener('close', () => resolve(d.returnValue === 'yes'), { once: true }));
}

function openNewProject() {
  $('newProjectForm').reset();
  $('newProjectError').textContent = '';
  $('newProjectDlg').showModal();
  setTimeout(() => $('newProjectForm').elements.name.focus(), 30);
}
$('newProjectBtn').addEventListener('click', openNewProject);
$('newProjectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  try {
    const p = await api('/api/projects', { method: 'POST', body: { name: f.name.value.trim(), type: f.type.value, desc: f.desc.value.trim() } });
    $('newProjectDlg').close();
    if (p.warnings?.length) toast(p.warnings.join('；'), true);
    selectProject(p.name);
  } catch (err) {
    $('newProjectError').textContent = err.message;
  }
});

$('settingsBtn').addEventListener('click', () => {
  const m = S.models || {};
  const main = mainRole();
  fill(
    $('settingsBody'),
    h('div', { class: 'dlg-title' }, h('h3', { text: '设置' }), h('button', { class: 'btn small', type: 'button', text: '关闭', 'data-close': '' })),
    h('p', { class: 'dlg-text', text: '各个职位用哪个模型，在「职位」页里改。下面是没指定职位时的默认值，改的话编辑 _zhongkong/config.json。' }),
    h(
      'dl',
      { class: 'settings-list' },
      h('dt', { text: '主控' }),
      h('dd', { text: `${main?.name || ''} · ${m.claude || ''}` }),
      h('dt', { text: '写代码' }),
      h('dd', { text: m.codexWrite || '' }),
      h('dt', { text: '审查' }),
      h('dd', { text: m.codexReview || '' }),
      h('dt', { text: '顾问' }),
      h('dd', { text: m.gemini || '' }),
      h('dt', { text: '语言' }),
      h('dd', { text: '中文（Claude 的思考过程不显示）' }),
    ),
  );
  $('settingsDlg').showModal();
});

// ---------- 主卡片头部 ----------
async function startClaude(p, mode) {
  try {
    await api(`/api/projects/${enc(p.name)}/start`, { method: 'POST', body: { mode } });
    toast(mode === 'new' ? '已开始新对话' : '已接上次的对话');
    setTimeout(refresh, 500);
  } catch (e) {
    toast(e.message, true);
  }
}
async function stopClaude(p) {
  if (!(await confirmDlg(`结束「${p.name}」里的 Claude 会话？`, '正在进行的对话会中断。之后可以「接着上次的对话」。派出去的活不受影响。', '结束会话'))) return;
  await api(`/api/projects/${enc(p.name)}/stop`, { method: 'POST' });
  views.term?.disconnect?.();
  refresh();
}

function renderHead() {
  const p = currentProject();
  $('projectEmpty').hidden = !!p || page !== 'project';
  for (const id of ['view-chat', 'view-flow', 'view-term']) if (!p) $(id).hidden = true;
  $('tabs').hidden = !p;
  if (!p) {
    $('projTitle').textContent = '中控';
    $('projState').hidden = true;
    fill($('headActs'));
    fill(
      $('projectEmpty'),
      h(
        'div',
        { class: 'empty-card' },
        h('div', { class: 'empty-faces' }, teamFaces()),
        h('h2', { text: '先建一个项目' }),
        h('p', { text: '每个项目一个文件夹。项目经理在里面主持，把活派给团队里的其他职位。' }),
        h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '新项目', onclick: openNewProject })),
      ),
    );
    return;
  }
  if ($('view-' + view).hidden && page === 'project') showView(view);
  $('projTitle').textContent = p.name;
  $('projTitle').title = p.desc || p.dir;
  const st = $('projState');
  st.hidden = false;
  fill(st, h('span', { class: `dot ${p.state}` }), `${p.type === 'content' ? '内容' : '代码'} · ${PROJECT_STATE[p.state] || p.state}`);
  const acts = [];
  if (p.state === 'off' || p.state === 'exited') acts.push(h('button', { class: 'btn small primary', type: 'button', text: p.state === 'exited' ? '重新开始对话' : '开始对话', onclick: () => startClaude(p, 'new') }));
  const more = h('button', { class: 'icon-btn', type: 'button', title: '更多', 'aria-label': '项目操作' }, icon('more'));
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    projectMenu(p, more);
  });
  acts.push(more);
  fill($('headActs'), acts);
}

document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
function showView(v) {
  view = v;
  localStorage.setItem('zk.view', v);
  const p = currentProject();
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  for (const k of ['chat', 'flow', 'term']) $('view-' + k).hidden = !p || k !== v;
  for (const [k, obj] of Object.entries(views)) {
    if (k === v) obj.show?.();
    else obj.hide?.();
  }
}

// ---------- 右侧：额度 ----------
function quotaColor(u) {
  if (u == null) return 'var(--ink3)';
  return u >= 90 ? 'var(--q-hot)' : u >= 70 ? 'var(--q-warn)' : 'var(--q-ok)';
}
function ring(usage, face, busy, glowColor) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 62 62');
  const mk = (r, w, used, dashed) => {
    const C = 2 * Math.PI * r;
    const t = document.createElementNS(NS, 'circle');
    t.setAttribute('cx', 31);
    t.setAttribute('cy', 31);
    t.setAttribute('r', r);
    t.setAttribute('class', 'track');
    t.setAttribute('stroke-width', w);
    if (dashed) t.setAttribute('stroke-dasharray', '2 4');
    svg.append(t);
    if (used == null) return;
    const b = document.createElementNS(NS, 'circle');
    b.setAttribute('cx', 31);
    b.setAttribute('cy', 31);
    b.setAttribute('r', r);
    b.setAttribute('class', 'bar');
    b.setAttribute('stroke-width', w);
    b.setAttribute('stroke', quotaColor(used));
    b.setAttribute('stroke-dasharray', C);
    b.setAttribute('stroke-dashoffset', C * (1 - Math.min(100, Math.max(0, used)) / 100));
    svg.append(b);
  };
  mk(28.5, 3.5, usage?.short?.used ?? null, !usage);
  mk(24.2, 2, usage?.long?.used ?? null, !usage);
  const box = h('div', { class: 'ring' }, svg, face);
  if (glowColor) box.style.setProperty('--glow', glowColor);
  return box;
}
function renderEngines() {
  const u = S.usage || {};
  const running = (kind) => S.jobs.filter((j) => j.kind === kind && j.status === 'running').length;
  const claudeBusy = S.projects.some((p) => p.state === 'working');
  const lib = S.avatarLibrary || [];
  const face = (engine) => {
    const l = lib.find((x) => x.engine === engine);
    const el = h('span', { class: 'av', title: ENGINE_NAME[engine] });
    el.style.setProperty('--tint', ENGINE_COLOR[engine]);
    if (l) setBg(el, l.url, l.crop.face);
    return el;
  };
  const tile = (engine, usage, busy, extra) => {
    const lines = [];
    if (usage?.short?.used != null) lines.push(h('div', { class: 'eq', title: usage.short.resetsAt ? `${usage.shortLabel}额度：${until(usage.short.resetsAt)}` : '' }, h('b', { text: Math.round(usage.short.used) + '%' }), ' ' + usage.shortLabel));
    if (usage?.long?.used != null) lines.push(h('div', { class: 'eq', title: usage.long.resetsAt ? `${usage.longLabel}额度：${until(usage.long.resetsAt)}` : '' }, h('b', { text: Math.round(usage.long.used) + '%' }), ' ' + usage.longLabel));
    if (!lines.length) lines.push(h('div', { class: 'eq', text: extra || '额度读不到' }));
    return h(
      'div',
      { class: 'engine' + (busy ? ' busy' : ''), title: busy ? '正在干活' : '' },
      ring(usage, face(engine), busy, ENGINE_COLOR[engine]),
      h('div', { class: 'en', text: ENGINE_NAME[engine] }),
      ...lines,
    );
  };
  fill(
    $('engines'),
    tile('claude', u.claude, claudeBusy, '跑一次就有'),
    tile('codex', u.codex, running('codex') > 0, '用过就有'),
    tile('gemini', u.gemini, running('gemini') > 0, '额度读不到'),
  );
}

// ---------- 右侧：成员（每个职位现在在干嘛） ----------
function memberStatus(r, p) {
  if (!p) return { cls: '', text: '闲置' };
  const jobs = S.jobs.filter((j) => j.project === p.name && j.status === 'running' && roleForJob(j)?.id === r.id);
  if (jobs.length) {
    const j = jobs[0];
    return { cls: 'busy', text: `${jobs.length > 1 ? jobs.length + ' 个活 · ' : ''}${firstLine(j.task, 40)} · ${dur(j.started)}`, job: j };
  }
  if (r.main) {
    if (p.state === 'working') return { cls: 'busy', text: '正在干活' };
    if (p.state === 'needs') return { cls: 'needs', text: (p.message || '').includes('等你选') ? '在终端里等你选' : '等你批准' };
    if (p.state === 'off') return { cls: '', text: '没启动' };
    if (p.state === 'exited') return { cls: 'needs', text: '已退出，要重新开始对话' };
  }
  const t = T.project === p.name && T.tasks.find((x) => x.who === r.id && x.status === 'doing');
  if (t && r.engine === 'claude') return { cls: p.state === 'working' ? 'busy' : '', text: `在做：${t.title}` };
  return { cls: '', text: '闲置' };
}
function renderTeam() {
  const p = currentProject();
  const busy = [];
  const items = S.roles.map((r) => {
    const st = memberStatus(r, p);
    if (st.cls === 'busy') busy.push(r);
    const li = h(
      'li',
      { class: `member ${st.cls}${st.job ? ' clickable' : ''}`, 'data-role': r.id, title: st.job ? '点开看这个活' : r.desc },
      avatar(r),
      h('div', { class: 'mn' }, r.name, h('small', { text: prettyModel(r.model) })),
      h('div', { class: 'ms', text: st.text }),
    );
    if (st.job) li.addEventListener('click', () => openJob(st.job.id));
    return li;
  });
  fill($('team'), items);
  $('teamNote').textContent = busy.length ? `${busy.length} 个在干活` : '都闲着';
}

// ---------- 右侧：最近派出的活 ----------
const JOB_ST = { running: '进行中', done: '完成', failed: '失败', stopped: '已停止', lost: '中断' };
const OUTCOME = { adopted: '已采纳', discarded: '已放弃' };
function jobStatus(j) {
  if (j.outcome) return { cls: j.outcome, text: OUTCOME[j.outcome] };
  return { cls: j.status, text: JOB_ST[j.status] || j.status };
}
document.querySelectorAll('#scopeSeg button').forEach((b) =>
  b.addEventListener('click', () => {
    scope = b.dataset.scope;
    document.querySelectorAll('#scopeSeg button').forEach((x) => x.classList.toggle('on', x === b));
    renderJobs();
  }),
);
function renderJobs() {
  const p = currentProject();
  const list = S.jobs.filter((j) => scope === 'all' || (p && j.project === p.name)).slice(0, 12);
  if (!list.length) return fill($('jobList'), h('li', { class: 'hud-empty', text: scope === 'all' ? '还没派出过活。' : '这个项目还没派出过活。' }));
  fill(
    $('jobList'),
    list.map((j) => {
      const r = roleForJob(j);
      const st = jobStatus(j);
      return h(
        'li',
        { class: 'job-row', onclick: () => openJob(j.id), title: j.task },
        avatar(r),
        h('div', { class: 'jt', text: firstLine(j.task, 60) }),
        h('div', { class: 'jm', text: `${r?.name || j.kind}${scope === 'all' && j.project ? ' · ' + j.project : ''} · ${j.status === 'running' ? dur(j.started) : ago(j.ended || j.started)}` }),
        h('span', { class: `js ${st.cls}`, text: st.text }),
      );
    }),
  );
}

// ---------- 右侧：环境、上下文 ----------
async function projectInfo(p) {
  const key = p.name;
  const hit = infoCache.get(key);
  if (hit && Date.now() - hit.t < 30000) return hit.v;
  try {
    const v = await api(`/api/projects/${enc(p.name)}/info`);
    infoCache.set(key, { t: Date.now(), v });
    if (v.home) infoCache.set('__home', v.home);
    return v;
  } catch {
    return null;
  }
}
async function renderEnvCtx() {
  const p = currentProject();
  $('envSec').hidden = !p;
  $('ctxSec').hidden = !p;
  if (!p) return;
  const info = await projectInfo(p);
  const main = mainRole();
  const row = (ic, text, title) => [h('dt', {}, icon(ic)), h('dd', { text, title: title || text })];
  fill(
    $('env'),
    row('folder', shortPath(p.dir), p.dir),
    row('branch', info?.branch ? `${info.branch} 分支` : '没有 git'),
    row('chip', `${prettyModel(main?.model || S.models.claude)} · Claude Code`),
    row('shield', '要批准的操作会问你'),
  );
  const c = p.context;
  $('compactBtn').hidden = !(c && p.state !== 'off');
  if (!c || c.used == null) {
    fill($('ctx'), h('div', { class: 'hud-empty', text: p.state === 'off' ? '对话没在运行。' : '发第一条消息后显示。' }));
    return;
  }
  const used = Math.round(c.used);
  const fmt = (n) => (n >= 10000 ? (n / 10000).toFixed(n >= 100000 ? 0 : 1) + ' 万' : String(n));
  fill(
    $('ctx'),
    h('div', { class: 'meter' }, h('i', { style: { width: used + '%', background: quotaColor(used) } })),
    h('div', { class: 'ctx-line' }, h('span', {}, '已使用 ', h('b', { text: used + '%' })), h('span', { text: c.tokens && c.size ? `${fmt(c.tokens)} / ${fmt(c.size)}` : '' })),
  );
}
$('compactBtn').addEventListener('click', async () => {
  const p = currentProject();
  if (!p) return;
  if (!(await confirmDlg('压缩上下文？', 'Claude 会把前面的对话总结成一段，腾出空间。细节可能丢一些。', '压缩'))) return;
  try {
    await api(`/api/projects/${enc(p.name)}/send`, { method: 'POST', body: { text: '/compact' } });
    toast('已让 Claude 压缩');
  } catch (e) {
    toast(e.message, true);
  }
});

function renderHud() {
  renderEngines();
  renderTeam();
  if (!openJobId) renderJobs();
  renderEnvCtx();
}

// ---------- 纸飞机：派活飞过去，交活飞回来 ----------
function flyPlanes() {
  const p = currentProject();
  const events = [];
  for (const j of S.jobs) {
    const prev = seenJobs.get(j.id);
    seenJobs.set(j.id, j.status);
    if (firstLoad || !p || j.project !== p.name) continue;
    if (prev === undefined && j.status === 'running') events.push({ j, back: false });
    else if (prev === undefined && Date.now() - new Date(j.started).getTime() < 60000) {
      events.push({ j, back: false });
      events.push({ j, back: true, delay: 1500 });
    }
    else if (prev === 'running' && j.status !== 'running') events.push({ j, back: true });
  }
  events.slice(0, 6).forEach((e, i) => setTimeout(() => plane(e.j, e.back), e.delay ?? i * 260));
}
function memberEl(roleId) {
  return document.querySelector(`#team [data-role="${CSS.escape(roleId)}"] .av`);
}
function plane(j, back) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const target = roleForJob(j);
  const main = mainRole();
  if (!target || !main || target.id === main.id) return;
  const a = memberEl(main.id);
  const b = memberEl(target.id);
  if (!a || !b) return;
  const ra = a.getBoundingClientRect();
  const rb = b.getBoundingClientRect();
  let [x1, y1, x2, y2] = [ra.left + ra.width / 2, ra.top + ra.height / 2, rb.left + rb.width / 2, rb.top + rb.height / 2];
  if (back) [x1, y1, x2, y2] = [x2, y2, x1, y1];
  // 向左鼓出去的弧线
  const cx = Math.min(x1, x2) - 90;
  const cy = (y1 + y2) / 2;
  const d = `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`;
  const NS = 'http://www.w3.org/2000/svg';
  const trail = document.createElementNS(NS, 'svg');
  trail.setAttribute('class', 'trail');
  trail.setAttribute('width', innerWidth);
  trail.setAttribute('height', innerHeight);
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('d', d);
  if (back) path.style.stroke = 'var(--st-done)';
  trail.append(path);
  const pl = h('div', { class: 'plane' + (back ? ' back' : '') });
  pl.append(icon('plane', ''));
  pl.style.offsetPath = `path("${d}")`;
  $('planes').append(trail, pl);
  const len = path.getTotalLength();
  path.style.strokeDashoffset = 0;
  const anim = pl.animate(
    [
      { offsetDistance: '0%', transform: 'scale(.6)', opacity: 0 },
      { offsetDistance: '12%', transform: 'scale(1)', opacity: 1, offset: 0.12 },
      { offsetDistance: '100%', transform: 'scale(.85)', opacity: 1 },
    ],
    { duration: 1300, easing: 'cubic-bezier(.45,.05,.35,1)' },
  );
  trail.animate([{ opacity: 0.9 }, { opacity: 0 }], { duration: 1700, easing: 'ease-in' });
  anim.onfinish = () => {
    pl.remove();
    setTimeout(() => trail.remove(), 300);
    b.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 380 });
  };
  if (!len) trail.remove();
}

// ---------- 工单详情（盖在右侧面板上） ----------
function closeJob() {
  openJobId = null;
  clearTimeout(detailTimer);
  $('jobDetail').hidden = true;
}
async function openJob(id) {
  openJobId = id;
  jobLogOffset = 0;
  jobLogRaw = '';
  showRawLog = false;
  $('jobDetail').hidden = false;
  await renderJobDetail();
}
function prettyLog(raw) {
  const out = [];
  let say = null;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('# ')) {
      out.push(['meta', line.slice(2)]);
      say = null;
      continue;
    }
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      out.push(['raw', line]);
      say = null;
      continue;
    }
    const type = String(o.type || o.event || '');
    const item = o.item || {};
    if (o.event === 'init') {
      out.push(['meta', `会话开始（${o.init?.model || ''}）`]);
      say = null;
      continue;
    }
    if (o.event === 'result') {
      const r = o.result || {};
      out.push(['meta', `结束：${r.status || ''}${r.duration_seconds ? `，${Math.round(r.duration_seconds)} 秒` : ''}`]);
      say = null;
      continue;
    }
    if (o.step_update) {
      const s = o.step_update;
      if (s.step_type === 'agent_response') {
        if (typeof s.text_delta === 'string') {
          if (say) say[1] += s.text_delta;
          else out.push((say = ['say', s.text_delta]));
        }
        continue;
      }
      if (s.step_type === 'user_input') continue;
      if (s.state === 'DONE' || s.state === 'ERROR') out.push([s.state === 'ERROR' ? 'err' : 'cmd', `${s.tool_name || s.step_type || '步骤'}${s.state === 'ERROR' ? ' 出错' : ''}`]);
      say = null;
      continue;
    }
    if (type === 'thread.started') out.push(['meta', '会话开始']);
    else if (item.type === 'error' && item.message) out.push(['err', item.message]);
    else if (item.type === 'agent_message' && item.text) out.push(['say', item.text]);
    else if (item.type === 'reasoning') {
      // 思考过程不显示（不一定是中文）
    } else if (item.type === 'command_execution' && type.endsWith('completed')) out.push(['cmd', `$ ${item.command}${item.exit_code != null ? `（退出码 ${item.exit_code}）` : ''}`]);
    else if (item.type === 'file_change') out.push(['file', '改文件：' + (item.changes || []).map((c) => c.path).join('，')]);
    else if (type.includes('error') || type === 'turn.failed') out.push(['err', o.message || o.error?.message || JSON.stringify(o)]);
    else if (type === 'turn.completed' && o.usage) out.push(['meta', `本轮用了 ${o.usage.input_tokens ?? '?'} 输入 / ${o.usage.output_tokens ?? '?'} 输出 token`]);
    else if (typeof o.delta === 'string' || typeof o.text === 'string') {
      const t = o.delta ?? o.text;
      if (say) say[1] += t;
      else out.push((say = ['say', t]));
      continue;
    } else if (type && !/started|delta|updated|^item\./.test(type) && type !== 'turn.completed') out.push(['meta', type]);
    say = null;
  }
  return out;
}
async function renderJobDetail() {
  const id = openJobId;
  if (!id) return;
  clearTimeout(detailTimer);
  let data;
  try {
    data = await api(`/api/jobs/${enc(id)}`);
    const more = await api(`/api/jobs/${enc(id)}/log?from=${jobLogOffset}`);
    jobLogRaw += more.text;
    jobLogOffset = more.next;
  } catch (e) {
    fill($('jobDetail'), h('div', { class: 'sh' }, h('button', { class: 'btn small', type: 'button', text: '返回', onclick: closeJob })), h('div', { class: 'sb' }, h('div', { class: 'warn', text: e.message })));
    return;
  }
  if (openJobId !== id) return;
  const j = data.job;
  const r = roleForJob(j);
  const st = jobStatus(j);
  const running = j.status === 'running';
  const logBox = h('div', { class: 'box log' });
  if (showRawLog) logBox.textContent = jobLogRaw.slice(-60000);
  else for (const [cls, text] of prettyLog(jobLogRaw).slice(-200)) logBox.append(h('div', { class: cls, text }));

  const acts = [];
  if (running)
    acts.push(
      h('button', {
        class: 'btn small danger',
        type: 'button',
        text: '停掉',
        onclick: async () => {
          if (!(await confirmDlg('停掉这个活？', `${r?.name || ''}正在做的会中断，已经写出来的不会丢。`, '停掉'))) return;
          await api(`/api/jobs/${enc(id)}/stop`, { method: 'POST' });
          renderJobDetail();
        },
      }),
    );
  if (data.hasDiff) acts.push(h('button', { class: 'btn small', type: 'button', text: '看改动', onclick: () => showDiff(j) }));

  let resumeBox = null;
  if (!running && j.sessionId && !j.outcome) {
    const ta = h('textarea', { placeholder: `接着跟${r?.name || '它'}说，比如：接口名改成 getUser，再补一个空数组的测试` });
    resumeBox = h(
      'div',
      {},
      h('div', { class: 'block-title', text: '追加要求（接着同一个会话）' }),
      ta,
      h(
        'div',
        { class: 'row-acts', style: { marginTop: '6px' } },
        h('button', {
          class: 'btn small primary',
          type: 'button',
          text: '发出去',
          onclick: async () => {
            const text = ta.value.trim();
            if (!text) return;
            try {
              await api(`/api/jobs/${enc(id)}/resume`, { method: 'POST', body: { text } });
              await refresh();
              const child = S.jobs.find((x) => x.parent === id);
              if (child) openJob(child.id);
            } catch (e) {
              toast(e.message, true);
            }
          },
        }),
      ),
    );
  }

  fill(
    $('jobDetail'),
    h(
      'div',
      { class: 'sh' },
      avatar(r),
      h('div', { style: { flex: '1', minWidth: '0' } }, h('h3', { text: r ? `${r.name}的活` : '派出去的活' }), h('small', { text: `${prettyModel(j.model)}${j.effort ? ' · ' + j.effort : ''} · ${running ? '已经 ' + dur(j.started) : '用时 ' + dur(j.started, j.ended)}` })),
      h('span', { class: `js ${st.cls}`, text: st.text }),
      h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeJob }),
    ),
    h(
      'div',
      { class: 'sb' },
      ...(j.warnings || []).map((w) => h('div', { class: 'warn', text: w })),
      acts.length ? h('div', { class: 'row-acts' }, ...acts) : null,
      h('div', {}, h('div', { class: 'block-title', text: '任务' }), h('div', { class: 'box', text: j.task })),
      !running ? h('div', {}, h('div', { class: 'block-title', text: '交回来的结果' }), h('div', { class: 'box result', text: data.result || '（没有内容）' })) : null,
      j.changes && !j.outcome ? h('div', {}, h('div', { class: 'block-title', text: `改了 ${j.changes.length} 个文件` }), h('div', { class: 'box', text: j.changes.join('\n') || '无' })) : null,
      resumeBox,
      h(
        'div',
        {},
        h(
          'div',
          { class: 'block-title' },
          running ? '实时记录' : '运行记录',
          h('button', {
            class: 'link',
            type: 'button',
            text: showRawLog ? '看整理过的' : '看原始记录',
            onclick: () => {
              showRawLog = !showRawLog;
              renderJobDetail();
            },
          }),
        ),
        logBox,
      ),
      h('div', { class: 'kv' }, h('span', {}, '工单 ', h('code', { text: j.id })), j.project ? h('span', { text: j.project }) : null, j.parent ? h('span', {}, '接着 ', h('code', { text: j.parent })) : null),
    ),
  );
  logBox.scrollTop = logBox.scrollHeight;
  if (running) detailTimer = setTimeout(renderJobDetail, 1500);
}
async function showDiff(j) {
  $('diffTitle').textContent = `${roleForJob(j)?.name || j.kind} 的改动`;
  const body = $('diffBody');
  body.textContent = '读取中…';
  $('diffDlg').showModal();
  try {
    const { diff } = await api(`/api/jobs/${enc(j.id)}/diff`);
    fill(
      body,
      diff.split('\n').map((l) => {
        let cls = '';
        if (l.startsWith('+') && !l.startsWith('+++')) cls = 'add';
        else if (l.startsWith('-') && !l.startsWith('---')) cls = 'del';
        else if (l.startsWith('@@')) cls = 'hunk';
        return h('div', { class: cls, text: l || ' ' });
      }),
    );
  } catch (e) {
    body.textContent = e.message;
  }
}

// ---------- 启动 ----------
window.addEventListener('DOMContentLoaded', () => {
  showPage('project');
  refresh();
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 2000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
});
