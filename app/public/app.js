'use strict';
// 中控前端核心：状态、侧栏、团队面板、工单详情、弹窗。不依赖框架。
// 所有来自文件和模型的文字一律用 textContent 放进页面；整段的派活单、返回结果用 md.js 的 mdView 排版（也只拼文字节点）。

const TOKEN = document.querySelector('meta[name="zk-token"]').content;
const $ = (id) => document.getElementById(id);
if (/Electron/.test(navigator.userAgent)) document.documentElement.classList.add('is-app');
// 是不是在 Windows 上：后台把 <html data-platform> 填成 mac / win / linux；没填上（后台还是旧的）就看浏览器报的系统，
// 是 Windows 就补填，样式（win.css）也认这个属性。各页面要分系统的地方都用 IS_WIN，不另外判断
const IS_WIN = ((p) => (/^(mac|win|linux)$/.test(p) ? p === 'win' : /Windows/.test(navigator.userAgent)))(document.documentElement?.dataset?.platform);
if (IS_WIN) document.documentElement.dataset.platform = 'win';
// 两种系统叫法不一样的；后台说删到哪了（where）两种叫法都认
const TRASH = IS_WIN ? '回收站' : '废纸篓';
const FILE_MANAGER = IS_WIN ? '文件资源管理器' : '访达';
const isTrash = (where) => where === '废纸篓' || where === '回收站';

let S = { projects: [], jobs: [], inbox: [], archived: [], roles: [], avatarLibrary: [], usage: {}, models: {}, enginesOff: {}, teamPlans: [], pauses: {}, health: [] };
let T = { project: null, type: null, tasks: [] }; // 当前项目的任务图
let current = localStorage.getItem('zk.project') || null;
let page = 'overview'; // overview | project | roles | history | decisions | report | meeting
// 项目页的三个视图：当前进展（now）、任务图、时间轴（以前存的「对话」「终端」已经拆掉了，落回「当前进展」）
let view = ['now', 'flow', 'time'].includes(localStorage.getItem('zk.view')) ? localStorage.getItem('zk.view') : 'now';
let scope = 'project';
let openJobId = null;
let jobLogOffset = 0;
let jobLogRaw = '';
let showRawLog = false;
let detailTimer = null;
let searchText = '';
let firstLoad = true;
const seenJobs = new Map(); // 工单号 → 状态，用来放纸飞机
const views = {}; // now / flow / time / roles 各自注册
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
// 一段字不在中间断行（窄的地方让换行落在两段之间）
const nowrap = (...kids) => h('span', { style: { whiteSpace: 'nowrap' } }, ...kids);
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
// 请求出错时给用户看的话：断网（浏览器只给英文的 Failed to fetch）和没写原因的失败都翻成中文、写明怎么办
const OFFLINE_TEXT = '连不上中控后台，请确认中控正在运行后重试';
const SERVER_ERROR_TEXT = '中控后台暂时出错，请稍后重试';
async function api(path, opts = {}) {
  let r;
  try {
    r = await fetch(path, {
      method: opts.method || 'GET',
      headers: { 'X-ZK-Token': TOKEN, 'Content-Type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw Object.assign(new Error(OFFLINE_TEXT), { status: 0, offline: true, data: {} });
  }
  let data = {};
  try {
    data = await r.json();
  } catch {}
  if (!r.ok) {
    const err = Object.assign(new Error(data.error || (r.status >= 500 ? SERVER_ERROR_TEXT : OFFLINE_TEXT)), { status: r.status, data });
    // 通行码过期了（中控后台重启过）：检查并重新载入；正在重新载入时先不报错（10 秒后页面还在才报），免得载入前闪一下出错
    if (r.status === 403) {
      err.stale = await reloadIfStale();
      if (err.stale === 'reload') await new Promise((done) => setTimeout(done, 10000));
    }
    throw err;
  }
  return data;
}

// ---------- 中控后台重启后自动重新载入 ----------
// 后台每次启动都换一把新通行码，页面拿旧通行码请求 /api/... 一律回 403。reloadIfStale() 就是「403 就检查并重载」：
// 问一下免通行码的 /healthz，后台活着就重新载入页面拿新通行码（reload-guard.js）；
// 页面上有没保存的字（hasUnsavedInput）时先不重载，在顶上挂一条「中控刚重启过，点这里刷新」；
// 30 秒内刚自动重载过还是 403，先停在「未连接」，写「中控刚重启过，正在重新连接…」，过了 30 秒再试一次；
// 连续自动重载 2 次还是 403，不再自动重载，写「页面过期了，请重新打开中控」，只留「重试」（pageStale）。
// api() 和 meeting.js 里直接 fetch 的两处（会议图片、实时消息）都调它；返回 'reload' | 'hold' | 'wait' | 'expired' | 'offline'
const RESUME_KEY = 'zk.resume';
const RESUME_PAGES = ['overview', 'project', 'roles', 'history', 'decisions', 'report', 'meeting'];
const reloadGuard =
  window.zkReloadGuard?.createReloadGuard({
    key: 'zk.reloadAt',
    canReload: () => !hasUnsavedInput(),
    beforeReload: saveForReload,
  }) || null;
// 'wait' 刚自动重载过、过一会儿再试；'expired' 不再自动重载；连上了是空字符串
let pageStale = '';

async function reloadIfStale() {
  const how = reloadGuard ? await reloadGuard.onForbidden() : 'offline';
  pageStale = how === 'wait' || how === 'expired' ? how : '';
  if (how === 'hold') showReloadBar();
  return how;
}

// 重新载入前存进 sessionStorage、载入后放回去（同侧边栏的 saveForReload / takeSaved）：现在在哪一页（项目和视图本来就记在 localStorage 里）、
// 「记录」页开着哪个分页（tab）、待处理里没发出去的回复（正在发的也算：点了快捷回复碰上 403 时，这句放回回复框）、
// 会议室（正在看哪一间、发言框里的字，见 meeting.js 的 snapshot）、设置窗口开着哪个分页（settings，见 settings.js 的 snapshot）
function saveForReload() {
  try {
    const drafts = new Map([...inboxDrafts].filter(([, text]) => String(text || '').trim()));
    for (const [id, text] of inboxSending) if (!drafts.has(id) && String(text || '').trim()) drafts.set(id, text);
    sessionStorage.setItem(
      RESUME_KEY,
      JSON.stringify({ page, tab: recTab(), drafts: [...drafts], meeting: views.meeting?.snapshot?.() || null, settings: views.settings?.snapshot?.() || null }),
    );
  } catch {}
}

// 载入后取一次就删掉
function takeResume() {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY);
    if (raw == null) return null;
    sessionStorage.removeItem(RESUME_KEY);
    const saved = JSON.parse(raw);
    return saved && typeof saved === 'object' ? saved : null;
  } catch {
    return null;
  }
}

// 页面上有没保存的字：会议室发言框里打了字、贴了图或者正在发；待处理里还开着、能直接回复的那几条打了一半的回复；
// 开着的弹窗里填了字（或者动过）的输入框；弹窗外用户自己打过字、还没清空的输入框（按 input 事件记，代码填进去的不算；搜索框不算；
// 存好了或者不要了的用 forgetTyped 去掉）
const typedFields = new WeakSet();
document.addEventListener('input', (e) => typedFields.add(e.target), true);
const NOT_TEXT = new Set(['search', 'checkbox', 'radio', 'range', 'file', 'hidden', 'button', 'submit', 'reset', 'image', 'color']);
const isTextField = (el) => el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !NOT_TEXT.has(el.type));
// 页面上的字已经存好或者不要了（任务面板点了「保存」或者关掉了、补充要求发出去了）：不再算没保存
function forgetTyped(root) {
  if (!root) return;
  typedFields.delete(root);
  for (const el of root.querySelectorAll?.('input, textarea, select') || []) typedFields.delete(el);
}
function hasUnsavedInput() {
  if (views.meeting?.unsent?.()) return true;
  // 在别处处理掉了（侧边栏回复了、点了「已处理」、主控关掉了）的那几条，草稿不算
  const open = new Set((S.inbox || []).filter((it) => it && it.canReply && (!it.status || it.status === 'open')).map((it) => it.id));
  if ([...inboxDrafts].some(([id, text]) => open.has(id) && String(text || '').trim())) return true;
  for (const dlg of document.querySelectorAll('dialog[open]')) {
    // 设置窗口：只看偏好设置有没有改过（见 settings.js 的 dirty）；只开着、没改，或者在看「系统检查」，照常自动重新载入
    if (dlg.id === 'settingsDlg' && views.settings?.dirty) {
      if (views.settings.dirty()) return true;
      continue;
    }
    for (const el of dlg.querySelectorAll('input, textarea, select')) {
      if (el.disabled) continue;
      if (typedFields.has(el) || (isTextField(el) && el.value.trim())) return true;
    }
  }
  for (const el of document.querySelectorAll('input, textarea')) {
    // 待处理的回复框（data-reply）上面按 inboxDrafts 算过了，这里跳过：藏着的页面不重画，在项目页写了一半、到总览把这一条处理掉以后，
    // 旧框里还留着字，再算一次的话中控重启后页面就一直不自动刷新
    if (el.dataset?.reply) continue;
    if (el.closest('dialog') || el.disabled || !typedFields.has(el) || !isTextField(el)) continue;
    if (el.value.trim()) return true;
  }
  return false;
}

// 中控刚重启过、页面上还有没保存的字：顶上挂一条提示（样子同底下的提示条），用户自己点了再刷新（没发出去的字先存起来，载入后放回去）
let reloadBar = null;
function showReloadBar() {
  if (reloadBar) return;
  reloadBar = h(
    'div',
    { class: 'toast wide reload-bar', role: 'status' },
    h('span', { text: '中控刚重启过，' }),
    h('button', { class: 'toast-act', type: 'button', text: '点这里刷新', onclick: () => reloadByUser() }),
  );
  document.body.append(reloadBar);
}
function hideReloadBar() {
  reloadBar?.remove();
  reloadBar = null;
}
// 用户自己点的「点这里刷新」「重试」：先问一下后台在不在，不在就不重新载入（免得 Mac 软件的主窗口载入失败变成一片空白）
async function reloadByUser() {
  if (!reloadGuard) return false;
  if (await reloadGuard.reloadNow()) return true;
  toast('中控后台还没起来，请确认中控正在运行后重试', true);
  return false;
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
    'claude-fable-5-2': 'Fable 5.2',
    'gpt-6.3-astra': 'GPT-6.3 Astra',
    'gpt-6.2-astra': 'GPT-6.2 Astra',
    'gpt-6.2-sol': 'GPT-6.2 Sol',
    'gemini-4-neon-medium': 'Gemini Neon',
    'gemini-4-neon-high': 'Gemini Neon',
    'gemini-4-neon-xhigh': 'Gemini Neon（深度思考）',
    'gemini-helium-medium': 'Gemini Helium',
    'gemini-helium-high': 'Gemini Helium',
    'gemini-helium-xhigh': 'Gemini Helium（深度思考）',
  };
  // 没写在上面的，用各家报上来的名字（后台从模型列表里取）
  return map[m] || S.modelLabels?.[m] || m || '';
}
// 思考强度：和团队页的选项一样的说法
const EFFORT = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '极高', ultra: '最高' };
const effortText = (e) => EFFORT[e] || e || '';
function shortPath(p) {
  const home = infoCache.get('__home');
  return home && p && p.startsWith(home) ? '~' + p.slice(home.length) : p || '';
}

// ---------- 职位和头像 ----------
const ENGINE_NAME = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity' };
const engineOrder = Object.keys(ENGINE_NAME);
const byEngine = (a, b) => engineOrder.indexOf(a) - engineOrder.indexOf(b);
// 紧急会议：默认 5 席已经代表了的职位（模型按会议设置跑）、不参会的职位（小时工、秘书）。会议室和团队页共用，和 lib/meeting.mjs 的席位一致
const MEETING_COVERED = new Set(['designer', 'editor', 'backend', 'ideas', 'reviewer', 'checker', 'pm']);
const MEETING_NO_JOIN = new Set(['temp', 'secretary']);
const ENGINE_COLOR = { claude: 'var(--claude)', codex: 'var(--codex)', gemini: 'var(--gemini)' };
const roleById = (id) => S.roles.find((r) => r.id === id) || null;
const mainRole = () => S.roles.find((r) => r.main) || S.roles[0] || null;
// 当前项目经理用哪家；没有 S.main 时沿用旧行为（Claude 桌面软件）
const mainEngine = () => S.main?.engine || mainRole()?.engine || 'claude';
const mainAppName = () => (S.main?.engine ? ENGINE_NAME[S.main.engine] || S.main.engine : 'Claude 桌面软件');
const inMainApp = (end = '里') => {
  const name = mainAppName();
  const sp = /[A-Za-z0-9]$/.test(name) ? ' ' : '';
  return `在 ${name}${sp}${end}`;
};
// 自动头像由后台 roleImage 按职位和工具算好。新建中的职位还没进表，先预览底图。
function roleOnEngine(role, engine) {
  if (!role || !engine || (role.engine === engine && role.avatarUrl !== undefined)) return role;
  if (role.customAvatar) return { ...role, engine };
  const av = S.roleAvatars?.[role.id]?.[engine];
  if (av) return { ...role, engine, ...av };
  const base = S.avatarLibrary.find((x) => x.engine === engine);
  return { ...role, engine, avatarUrl: base?.url, faceUrl: base?.faceUrl, crop: base?.crop };
}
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
function pickAvatarSource(el, url, crop) {
  if (!url || !el?.classList?.contains('av')) return { url, crop };
  const entry = (S.avatarLibrary || []).find((x) => x.faceUrl === url);
  const fb = entry?.faceFallback;
  if (!fb?.url || !entry.facePixels) return { url, crop };
  const dpr = Math.max(1, (typeof window !== 'undefined' && Number(window.devicePixelRatio)) || 1);
  const rectW = el.getBoundingClientRect?.().width || 0;
  const displayPx = rectW > 0 ? rectW : 52;
  if (entry.facePixels < Math.ceil(displayPx * dpr) && fb.pixels > entry.facePixels) {
    return { url: fb.url, crop: fb.crop };
  }
  return { url, crop };
}
function setBg(el, url, crop) {
  if (!el) return;
  el.style.backgroundImage = '';
  el.style.backgroundSize = '';
  el.style.backgroundPosition = '';
  if (!url) {
    el.classList?.remove('has-pic');
    el.querySelector?.(':scope > .av-clip, :scope > .av-img')?.remove();
    return;
  }
  const picked = pickAvatarSource(el, url, crop);
  const [size, x, y] = picked.crop || ['cover', 50, 20];
  const isCircle = !!el.classList?.contains('av');
  let host = el;
  if (isCircle) {
    el.classList.add('has-pic');
    host = el.querySelector(':scope > .av-clip');
    if (!host) {
      host = document.createElement('span');
      host.className = 'av-clip';
      host.setAttribute('aria-hidden', 'true');
      el.prepend(host);
    }
  }
  let img = host.querySelector(':scope > img.av-img');
  if (!img) {
    img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.decoding = 'async';
    host.append(img);
  }
  if (img.getAttribute('src') !== picked.url) img.src = picked.url;
  if (size === 'cover') {
    img.className = 'av-img cover';
    img.style.width = '';
    img.style.height = '';
    img.style.left = '';
    img.style.top = '';
    img.style.transform = '';
    img.style.objectPosition = `${x}% ${y}%`;
  } else {
    img.className = 'av-img';
    img.style.objectPosition = '';
    img.style.width = `${size}%`;
    img.style.height = 'auto';
    img.style.left = `${x}%`;
    img.style.top = `${y}%`;
    img.style.transform = `translate(${-x}%, ${-y}%)`;
  }
}
// 圆形头像。who：职位对象 / 'user'
function avatar(who, cls = '', title) {
  if (who === 'user') return h('span', { class: `av user ${cls}`, title: title || '你', text: '你' });
  const r = who;
  const el = h('span', { class: `av ${cls}`, title: title ?? (r ? r.name : '') });
  if (!r) return el;
  el.style.setProperty('--tint', r.color || 'var(--ink3)');
  setBg(el, r.faceUrl, r.crop?.face);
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
    setBg(el, l.faceUrl, l.crop.face);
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
    S = await api('/api/state');
  } catch (e) {
    // 中控刚重启过、页面上有没保存的字（顶上已经挂了「点这里刷新」）：页面原样留着，不改成「未连接」
    if (e?.stale !== 'hold') showOffline();
    return false;
  }
  // 通行码是对的：收起「点这里刷新」，连续自动重新载入的次数清零
  pageStale = '';
  hideReloadBar();
  reloadGuard?.ok();
  if (!S.projects.find((p) => p.name === current)) current = S.projects[0]?.name || null;
  await loadTasks();
  window.onboarding?.sync?.();
  window.mainSwitch?.sync?.();
  renderSide();
  renderHud();
  renderHead();
  flyPlanes();
  if (page === 'roles') {
    views.roles?.render();
    // 团队页别的视图不用更新，除了这两样：右栏要用的各项目任务、可能正开着的设置窗口
    views.overview?.update?.();
    views.settings?.update?.();
  } else for (const v of Object.values(views)) v.update?.();
  firstLoad = false;
  return true;
}

// 连不上后台：不显示原始报错，给一个重试按钮（每 2 秒也会自动再试）；
// 刚自动重新载入过还是 403 时说明换成「中控刚重启过，正在重新连接…」，连续载入 2 次还是 403 换成「页面过期了，请重新打开中控」
const offlineHint = () =>
  pageStale === 'expired' ? '页面过期了，请重新打开中控' : pageStale === 'wait' ? '中控刚重启过，正在重新连接…' : '请重新打开中控，或稍后再试';
function showOffline() {
  // 连不上了就不再挂「点这里刷新」（点了也载入不成）
  hideReloadBar();
  $('projTitle').textContent = '未连接到中控后台';
  $('projTitle').title = '';
  $('projState').hidden = true;
  $('tabs').hidden = true;
  const hint = $('projHint');
  hint.textContent = offlineHint();
  hint.hidden = false;
  fill(
    $('headActs'),
    h('button', {
      class: 'btn small',
      type: 'button',
      text: '重试',
      title: offlineHint(),
      onclick: () => retryConnect(),
    }),
  );
  views.overview?.offline?.();
}

// 「重试」（项目页和总览页共用）：再拉一次，403 时 api() 会检查、后台活着就重新载入；
// 页面过期了（或者刚载入过、正在等）就直接重新载入（用户自己点的，不受 30 秒和次数限制；后台不在就提示「中控后台还没起来」）；
// 顶上挂着「点这里刷新」时不再另报错
async function retryConnect() {
  if (await refresh()) return true;
  if (pageStale) await reloadByUser();
  else if (!reloadBar) toast('仍未连接到中控后台，请重新打开中控，或稍后再试', true);
  return false;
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
const PROJECT_STATE = { off: '未运行', idle: '空闲', working: '工作中' };
// 主控在等你批准：不改项目状态，旁边单独挂一个「待批准」（批准以后后台就不再列出）
function approvalTag(p) {
  const n = p.approvals?.length || 0;
  return n ? h('span', { class: 'appr-tag', title: firstLine(p.approvals[0].message, 80) || `项目经理${inMainApp('里')}等你批准`, text: n > 1 ? `待批准 ${n}` : '待批准' }) : null;
}
// 同一个项目开着的几个主控对话（后台的 projects[].sessions）：两个及以上才按对话分开显示，只有一个时照旧用项目级的字段
const projectSessions = (p) => p?.sessions || [];
const multiSession = (p) => projectSessions(p).length > 1;
// 对话叫桌面软件里的对话标题，没有标题叫「对话 2e21b76f」（对话号前 8 位）；n 给了就截到 n 个字
const sessionLabel = (s, n) => (s.title ? (n ? firstLine(s.title, n) : s.title) : `对话 ${s.short}`);
const sessionStateText = (s) => (s.approval ? '待批准' : s.state === 'working' ? '工作中' : '空闲');
const sessionOf = (p, id) => projectSessions(p).find((s) => s.session === id) || null;

function projectStageOf(p) {
  if (p.stage?.id && p.stage?.label) return p.stage;
  const waiting = (S.inbox || []).filter((i) => i && i.project === p.name && (!i.status || i.status === 'open')).length;
  if (waiting > 0) return { id: 'waiting', label: `有 ${waiting} 件事等你`, count: waiting };
  if (p.state === 'working' || p.runningJobs > 0) return { id: 'working', label: '工作中' };
  return { id: 'off', label: '未运行' };
}

// ---------- 左侧栏 ----------
function renderSide() {
  const list = $('projectList');
  const q = searchText.trim().toLowerCase();
  const shown = S.projects.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.desc || '').toLowerCase().includes(q));
  if (!S.projects.length) fill(list, h('li', { class: 'side-empty', text: '还没有项目，点上方「新建项目」创建一个' }));
  else if (!shown.length) fill(list, h('li', { class: 'side-empty', text: '没有匹配的项目' }));
  else
    fill(
      list,
      shown.map((p) => {
        const stage = projectStageOf(p);
        const subText = p.missing ? '文件夹找不到了' : stage.label;
        const subClass = p.missing ? 'sub' : `sub stage stage-${stage.id}`;
        const dotClass = p.missing ? 'dot' : `dot stage-${stage.id}`;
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
          h('span', { class: dotClass }),
          h('span', { class: 'name', text: p.name }),
          h('span', { class: subClass, text: subText }),
          more,
        );
      }),
    );
  $('overviewBtn').classList.toggle('on', page === 'overview');
  $('rolesBtn').classList.toggle('on', page === 'roles');
  // 「记录」一页里有决定记录（page 是 decisions）和执行记录、事件日志、技能记录（page 是 history）
  $('recordsBtn').classList.toggle('on', page === 'history' || page === 'decisions');
  $('reportBtn').classList.toggle('on', page === 'report');
  // 会议室：有开着的会时亮一个小点，点了回会议室
  const meets = views.meeting?.openList() || [];
  const meet = meets.find((m) => m.project === current) || meets[0];
  $('meetingBtn').classList.toggle('on', page === 'meeting');
  $('meetingDot').hidden = !meet;
  $('meetingBtn').title = meet ? `正在开会：${meet.topic}，点此回到会议室` : '发起或进入紧急会议';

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
        h('span', { class: 'sub', text: a.at ? `${ago(a.at)} 归档` : '已归档' }),
        more,
      );
    }),
  );

  // 待处理：件数挂在「总览」上（在总览的「等你处理」里处理），和那一块的件数一样算
  const n = openInbox().length;
  $('inboxCount').textContent = n;
  $('inboxCount').hidden = !n;
  $('overviewBtn').title = n ? `有 ${n} 件事等你处理` : '';
  // 设置：系统检查查出问题（/api/state 带的 S.health，只列有问题的）时挂红点，问题在设置的「系统检查」里看
  const issues = (S.health || []).length;
  $('settingsDot').hidden = !issues;
  $('settingsBtn').title = issues ? `系统检查发现 ${issues} 个问题，点开查看` : '';
  $('settingsBtn').setAttribute('aria-label', issues ? `设置，系统检查发现 ${issues} 个问题` : '设置');
}

$('archiveFold').addEventListener('click', () => {
  const b = $('archiveFold');
  const open = b.getAttribute('aria-expanded') !== 'true';
  b.setAttribute('aria-expanded', String(open));
  $('archiveList').hidden = !open;
});

// ---------- 待处理（页面上叫「等你处理」） ----------
// 左栏不再有待处理浮层：总览的「等你处理」和项目页「当前进展」的「等你处理」共用下面这几样——
// 选项按钮（inboxChoiceButtons）、直接回复（inboxReplyBox）、长说明展开全文（inboxDetail）、去看看 / 看记录（inboxLinkButton）、已处理（inboxResolveButton）
const openInbox = () => (S.inbox || []).filter((it) => it && (!it.status || it.status === 'open'));

// 选项按钮的样子：后台给的按钮带 kind——primary 主要（蓝色），secondary 次要（灰色，比如「…，以后都这样」「不换」）；
// 没带 kind 的老条目照旧：顶班的第一个、恢复派活是蓝色，撤回是红字
function choiceClass(c, i) {
  if (c.kind === 'primary') return ' primary';
  if (c.kind === 'secondary') return ' secondary';
  if ((c.action === 'cover' && i === 0) || c.action === 'pause-resume') return ' primary';
  return c.action === 'decision-revert' ? ' danger' : '';
}
// 正在发的选项：待处理号 → 这一条的几个选项按钮。发的途中这一条重画了，新画的按钮也加进来，跟着一起禁用、一起恢复
const inboxChoosing = new Map();
// 带选项按钮的待处理：都走 /api/inbox/:id/choose。主要的排前面，次要的排最后、另起一行；点了按后台原来的序号发。
// 发请求前这一条的几个按钮一起禁用（连点、点了甲又点乙都只发一次），没发成再一起恢复；撤回类的等用户在确认框点了确认再禁用
function inboxChoiceButtons(it) {
  const list = (it.choices || []).map((c, i) => ({ c, i }));
  const main = list.filter(({ c }) => c.kind !== 'secondary');
  const rest = list.filter(({ c }) => c.kind === 'secondary');
  const btns = inboxChoosing.get(it.id) || [];
  const setBusy = (on) => btns.forEach((b) => (b.disabled = on));
  const button = ({ c, i }) => {
    const btn = h('button', {
      class: 'btn small' + choiceClass(c, i),
      type: 'button',
      text: c.label,
      disabled: inboxChoosing.has(it.id),
      onclick: async (e) => {
        e.stopPropagation();
        if (c.action === 'decision-revert') {
          const ok = await confirmDlg('撤回这项大决定？', `${it.title}\n确认后会撤回这项决定。`, '确认撤回', true);
          if (!ok) return;
        }
        if (inboxChoosing.has(it.id)) return;
        inboxChoosing.set(it.id, btns);
        setBusy(true);
        try {
          // 带上看到的按钮：这一条刚在后台重画过（序号换了按钮）就不执行，回 409
          const expect = { action: c.action, engine: c.engine, remember: !!c.remember, label: c.label };
          const res = await api(`/api/inbox/${enc(it.id)}/choose`, { method: 'POST', body: { index: i, expect } });
          toast(
            c.action === 'cover'
              ? res.message || '已安排顶班，额度恢复后自动换回'
              : c.action === 'pause-resume'
                ? '已恢复派活'
                : c.action === 'decision-revert'
                  ? res.message || '已撤回'
                  : '已处理',
          );
          refresh();
          views.decisions?.reload?.();
        } catch (err) {
          setBusy(false);
          toast(err.message, true);
          // 这一条刚更新过：重新拉一次，让用户看到现在的按钮
          if (err.status === 409) refresh();
        } finally {
          inboxChoosing.delete(it.id);
        }
      },
    });
    btns.push(btn);
    return btn;
  };
  // 主要的和次要的都有：中间放一个占满整行的空隔（.acts-break），次要的落到下一行
  return [...main.map(button), main.length && rest.length ? h('span', { class: 'acts-break', 'aria-hidden': 'true' }) : null, ...rest.map(button)].filter(Boolean);
}

// 大决定的待处理：按钮上带的决定号，或者 key 是 decision:<号>
const inboxDecisionId = (it) =>
  it.choices?.find((c) => c.decisionId)?.decisionId || (String(it.key || '').startsWith('decision:') ? it.key.slice('decision:'.length) : null);

// 看记录：大决定到「记录」页的决定记录、那一条闪一下；去看看：到这一条的项目，带外派任务的打开那项外派任务。
// here：已经在这一条的项目页里了（当前进展），没有外派任务时不再放「去看看」
function inboxLinkButton(it, here = false) {
  const decisionId = inboxDecisionId(it);
  if (decisionId)
    return h('button', {
      class: 'btn small',
      type: 'button',
      text: '看记录',
      onclick: (e) => {
        e.stopPropagation();
        views.decisions?.open(decisionId, { flash: true });
      },
    });
  if (!it.project || (here && !it.jobId)) return null;
  return h('button', {
    class: 'btn small',
    type: 'button',
    text: '去看看',
    onclick: (e) => {
      e.stopPropagation();
      if (!here) selectProject(it.project);
      if (it.jobId) openJob(it.jobId);
    },
  });
}

// 已处理：不回复、直接关掉这一条。带选项按钮的要点选项，不放
function inboxResolveButton(it) {
  if (it.choices?.length) return null;
  return h('button', {
    class: 'btn small',
    type: 'button',
    text: '已处理',
    title: '不回复，直接关掉这一条',
    onclick: async (e) => {
      e.stopPropagation();
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await api(`/api/inbox/${enc(it.id)}/resolve`, { method: 'POST' });
        toast('已标记处理');
        refresh();
      } catch (err) {
        btn.disabled = false;
        toast(err.message, true);
      }
    },
  });
}

// 说明：超过 140 个字或 4 行时先收起成一段，末尾「展开」看全文；展开过的记在 inboxOpen 里（页面每 2 秒重画也不收回去），
// 从通知或链接点进来的那一条（goTo 的 inbox）直接展开
const inboxOpen = new Set();
const INBOX_FOLD_CHARS = 140;
function inboxDetail(it, cls) {
  const text = String(it.detail || '').trim();
  if (!text) return null;
  const flat = text.replace(/\s+/g, ' ');
  if (flat.length <= INBOX_FOLD_CHARS && text.split('\n').length <= 4) return h('div', { class: cls, text });
  const short = flat.length > INBOX_FOLD_CHARS ? flat.slice(0, INBOX_FOLD_CHARS) + '…' : flat;
  const body = h('span', { class: 'inbox-detail-text' });
  const more = h('button', { class: 'link inbox-more', type: 'button' });
  const box = h('div', { class: `${cls} inbox-detail` }, body, more);
  const paint = () => {
    const open = inboxOpen.has(it.id);
    box.classList.toggle('open', open);
    body.textContent = open ? text : short;
    more.textContent = open ? '收起' : '展开';
    more.setAttribute('aria-expanded', String(open));
  };
  more.addEventListener('click', (e) => {
    e.stopPropagation();
    if (inboxOpen.has(it.id)) inboxOpen.delete(it.id);
    else inboxOpen.add(it.id);
    paint();
  });
  paint();
  return box;
}

// 主控问的、不带按钮（choices）的待处理（后台给的 canReply）在页面上直接回复：快捷回复（zk ask --option）点一下就发，也可以自己写，回车或点「发送」发出。
// 总览和项目页「当前进展」共用，都走 /api/inbox/:id/answer。页面每 2 秒重画一次：打了一半的字记在 inboxDrafts 里，
// 光标在哪个框里重画后放回去（keepReplyFocus），正在用输入法选字时先不重画（replyComposing）
const inboxDrafts = new Map(); // 待处理号 → 还没发出去的字
const inboxSending = new Map(); // 正在发的待处理号 → 发的那句（发的途中碰上后台重启、页面重新载入时，这句存下来放回回复框）
let inboxComposing = false;
const replyComposing = (box) => inboxComposing && !!box?.contains(document.activeElement);

function keepReplyFocus(render) {
  const a = document.activeElement;
  const key = a?.dataset?.reply || null;
  const sel = key ? [a.selectionStart, a.selectionEnd] : null;
  render();
  if (!key) return;
  const el = [...document.querySelectorAll('input[data-reply]')].find((x) => x.dataset.reply === key);
  if (!el || el === a) return;
  el.focus({ preventScroll: true });
  try {
    el.setSelectionRange(...sel);
  } catch {}
}

// 回复送没送到：后台按发问的对话现在的状态写好了，对话已经关了的用红色
function deliveryToast(res) {
  const el = h('div', { class: 'toast wide' + (res.delivery === 'offline' ? ' err' : ''), text: res.deliveryText || '已记下' });
  $('toasts').append(el);
  setTimeout(() => el.remove(), 7000);
}

async function answerInboxItem(it, answer) {
  const text = String(answer || '').trim();
  if (!text || inboxSending.has(it.id)) return false;
  inboxSending.set(it.id, text);
  try {
    const res = await api(`/api/inbox/${enc(it.id)}/answer`, { method: 'POST', body: { answer: text } });
    inboxDrafts.delete(it.id);
    S.inbox = S.inbox.filter((x) => x.id !== it.id);
    deliveryToast(res);
    return true;
  } catch (err) {
    // 后台重启过、通行码换了：这句没发出去，留在回复框里（点的快捷回复也放进去），再发一次就行（同侧边栏）
    if (err.status === 403 && !String(inboxDrafts.get(it.id) || '').trim()) inboxDrafts.set(it.id, text);
    toast(err.message, true);
    return false;
  } finally {
    inboxSending.delete(it.id);
    refresh();
  }
}

// where：在哪画的（ov 总览 / now 当前进展），同一条两处都画着时光标各回各的框
function inboxReplyBox(it, where) {
  const options = (it.options || []).filter((o) => typeof o === 'string' && o.trim());
  const busy = inboxSending.has(it.id);
  const input = h('input', {
    type: 'text',
    placeholder: options.length ? '或者自己写回复，回车发送' : '写回复，回车发送',
    maxlength: '2000',
    'aria-label': `回复「${it.title || '待处理事项'}」`,
    'data-reply': `${where}:${it.id}`,
    disabled: busy,
  });
  input.value = inboxDrafts.get(it.id) || '';
  const sendBtn = h('button', { class: 'btn small primary', type: 'button', text: '发送', disabled: busy || !input.value.trim() });
  const optBtns = options.map((o) => h('button', { class: 'btn small', type: 'button', text: o, title: `直接回复「${o}」`, disabled: busy }));
  const box = h(
    'div',
    // 点回复框里的东西不往外传（外面的卡片有的整块能点）
    { class: 'inbox-reply', onclick: (e) => e.stopPropagation() },
    optBtns.length ? h('div', { class: 'opts' }, ...optBtns) : null,
    h('div', { class: 'row' }, input, sendBtn),
  );
  const setBusy = (on) => {
    for (const el of box.querySelectorAll('button, input')) el.disabled = on || (el === sendBtn && !input.value.trim());
  };
  const go = async (text) => {
    if (!String(text || '').trim() || inboxSending.has(it.id)) return;
    setBusy(true);
    if (await answerInboxItem(it, text)) return;
    // 没发出去：后台重启过时点的快捷回复也放进了回复框（inboxDrafts），框里马上显示出来
    if (!input.value.trim() && inboxDrafts.get(it.id)) input.value = inboxDrafts.get(it.id);
    setBusy(false);
  };
  optBtns.forEach((b, i) => b.addEventListener('click', () => go(options[i])));
  sendBtn.addEventListener('click', () => go(input.value));
  input.addEventListener('input', () => {
    if (input.value) inboxDrafts.set(it.id, input.value);
    else inboxDrafts.delete(it.id);
    sendBtn.disabled = !input.value.trim();
  });
  input.addEventListener('keydown', (e) => {
    // 输入法选字时的回车是确认候选字，不是发送
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    go(input.value);
  });
  input.addEventListener('compositionstart', () => (inboxComposing = true));
  input.addEventListener('compositionend', () => (inboxComposing = false));
  input.addEventListener('blur', () => (inboxComposing = false));
  return box;
}

document.addEventListener('click', (e) => {
  if (!$('ctxMenu').hidden && !$('ctxMenu').contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMenu();
});

// 项目搜索：「项目」标题行的放大镜点开标题下面的搜索框，只筛左栏的项目；再点一次、按 Esc 或者清空后离开，收起
function setSearchOpen(open) {
  $('searchBox').hidden = !open;
  $('searchBtn').setAttribute('aria-expanded', String(open));
  $('searchBtn').classList.toggle('on', open);
}
$('searchBtn').addEventListener('click', () => {
  if ($('searchBox').hidden) {
    setSearchOpen(true);
    $('searchInput').focus();
    return;
  }
  searchText = '';
  $('searchInput').value = '';
  setSearchOpen(false);
  renderSide();
});
$('searchInput').addEventListener('input', (e) => {
  searchText = e.target.value;
  renderSide();
});
$('searchInput').addEventListener('blur', (e) => {
  // 点的就是放大镜：交给它的点击去收（不然这里先收了，点击又把它打开）
  if (!searchText && e.relatedTarget !== $('searchBtn')) setSearchOpen(false);
});
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    searchText = '';
    e.target.value = '';
    e.target.blur();
    setSearchOpen(false);
    renderSide();
  }
});

$('rolesBtn').addEventListener('click', () => showPage('roles'));
// 「记录」：先看决定记录；分页在页顶切换（决定记录归 decisions.js，执行记录、事件日志、技能记录归 history.js）
$('recordsBtn').addEventListener('click', () => openRecords('decisions'));
$('recTabs').addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-rv]');
  if (b) openRecords(b.dataset.rv);
});

// 「记录」页现在开着的分页：decisions 决定记录 / calls 执行记录 / events 事件日志 / skills 技能记录；不在「记录」页是 null
function recTab() {
  if (page === 'decisions') return 'decisions';
  if (page === 'history') return views.history?.tab?.() || 'calls';
  return null;
}
function openRecords(tab = 'decisions') {
  if (tab === 'decisions') showPage('decisions');
  else views.history?.open({ view: tab });
}
// 页顶的分页按钮、副标题和右上角按钮跟着分页走（副标题、右上角按钮只有决定记录有）
function syncRecTabs() {
  const tab = recTab();
  if (!tab) return;
  document.querySelectorAll('#recTabs [data-rv]').forEach((b) => {
    const on = b.dataset.rv === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  $('recSub').textContent = tab === 'decisions' ? '主控对话替你做出的决定，随时可以查找和撤回。' : '';
  $('decActs').hidden = tab !== 'decisions';
}

function showPage(p) {
  const was = page;
  page = p;
  $('overviewView').hidden = p !== 'overview';
  $('projectView').hidden = p !== 'project';
  $('rolesView').hidden = p !== 'roles';
  $('recordsView').hidden = p !== 'history' && p !== 'decisions';
  $('historyView').hidden = p !== 'history';
  $('decisionsView').hidden = p !== 'decisions';
  $('reportView').hidden = p !== 'report';
  $('meetingView').hidden = p !== 'meeting';
  syncRecTabs();
  syncSide();
  renderSide();
  // 右栏跟着页面换口径：项目页只算这个项目，全局页（总览、团队、会议室、用量报表、记录）算全部项目。还没读到数据时先不画
  if (was !== p && !firstLoad) renderHud();
  if (was === 'meeting' && p !== 'meeting') views.meeting?.leave();
  if (was === 'roles' && p !== 'roles') window.teamSwitch?.close?.();
  if (p === 'overview') views.overview?.enter();
  else if (p === 'roles') views.roles?.render();
  else if (p === 'history') views.history?.enter();
  else if (p === 'decisions') views.decisions?.enter();
  else if (p === 'report') views.report?.enter();
  else if (p === 'meeting') views.meeting?.enter();
  else showView(view);
  if (!currentProject() && (p === 'project' || was === 'project')) renderHead();
  window.onboarding?.onRoute?.();
  window.mainSwitch?.sync?.();
  views.meeting?.poll(); // 切页时读一次开着的会（左边栏的小点、项目页的「回到会议」）
}
// 右栏：会议室里换成参会席、后台纸条、本场消耗；离开会议室换回团队面板
function syncSide() {
  const inRoom = !!views.meeting?.inRoom();
  $('hud').hidden = inRoom;
  $('meetSide').hidden = !inRoom;
}

function selectProject(name) {
  const changed = name !== current;
  current = name;
  localStorage.setItem('zk.project', name);
  if (changed) {
    closeJob();
    closeMonPanel();
    for (const v of Object.values(views)) v.reset?.();
  }
  showPage('project');
  return refresh();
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
  items.push({ label: `在${FILE_MANAGER}中打开`, run: () => api(`/api/projects/${enc(p.name)}/open`, { method: 'POST' }) });
  items.push('-');
  items.push({
    label: '归档',
    run: async () => {
      const ok = await confirmDlg(
        `归档「${p.name}」？`,
        p.linked
          ? `项目从列表移到侧栏「归档」，随时可以恢复。你的文件夹 ${shortPath(p.dir)} 原地不动。`
          : '项目会移到侧栏「归档」，不会删除任何文件，随时可以恢复。',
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
    label: p.linked ? '移出中控…' : '删除…',
    danger: true,
    run: async () => {
      const ok = p.linked
        ? await confirmDlg(
            `把「${p.name}」移出中控？`,
            `中控不再管理这个项目，任务图记录会一起删除（无法恢复）。你的文件夹 ${shortPath(p.dir)} 不会被删，只去掉中控写入的连接设置。`,
            '移出中控',
            true,
          )
        : await confirmDlg(`删除「${p.name}」？`, `项目文件夹会移到${TRASH}（清空前可找回），但任务图记录会直接删除，无法恢复。`, `移到${TRASH}`, true);
      if (!ok) return;
      try {
        const r = await api(`/api/projects/${enc(p.name)}/delete`, { method: 'POST' });
        toast(r.linked ? `已把「${p.name}」移出中控，文件夹没动` : trashedText(r));
        if (r.warnings?.length) toast(r.warnings.join('；'), true);
        refresh();
      } catch (e) {
        toast(e.message, true);
      }
    },
  });
  openMenu(items, anchor, ev);
}

// 删除后的提示：按后台说的实际位置写（废纸篓 / 回收站，或者移不进去时的备份文件夹 General/_已删除）
const trashedText = (r) => (isTrash(r?.where) ? `已移到${TRASH}` : `已移至「${r?.where || '已删除备份文件夹'}」`);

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
          const text = a.link ? `只删中控里的记录，你的文件夹 ${shortPath(a.link)} 不会动。` : `文件夹会移到${TRASH}。`;
          if (!(await confirmDlg(`删除「${a.name}」？`, text, a.link ? '删除记录' : `移到${TRASH}`, true))) return;
          try {
            const r = await api(`/api/archived/${enc(a.folder)}/delete`, { method: 'POST' });
            toast(r.linked ? `已删除「${a.name}」的记录，文件夹没动` : trashedText(r));
            if (r.warnings?.length) toast(r.warnings.join('；'), true);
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

// 新建项目：在 General 里新建一个文件夹，或者用一个已有的文件夹（不搬它，中控只在里面写一份接上主控的设置）
let npSrc = 'new';
let npAutoName = ''; // 按文件夹名自动填的名字：用户改过就不再跟着换
function setNpSrc(src) {
  npSrc = src;
  document.querySelectorAll('#npSrc button').forEach((b) => b.classList.toggle('on', b.dataset.src === src));
  const f = $('newProjectForm').elements;
  $('npFolderRow').hidden = src !== 'folder';
  f.name.required = src === 'new';
  f.name.placeholder = src === 'folder' ? '不填就用文件夹的名字' : '比如：产品宣传视频、个人记账软件';
  $('newProjectSubmit').textContent = src === 'folder' ? '加入中控' : '创建项目';
  $('newProjectError').textContent = '';
}
function npFolderChosen(dir, name) {
  const f = $('newProjectForm').elements;
  f.folder.value = dir;
  if (!f.name.value.trim() || f.name.value === npAutoName) f.name.value = npAutoName = name;
}
function openNewProject(preset) {
  $('newProjectForm').reset();
  npAutoName = '';
  setNpSrc('new');
  if (preset && typeof preset === 'object') {
    const f = $('newProjectForm').elements;
    if (typeof preset.name === 'string') f.name.value = preset.name;
    if (typeof preset.idea === 'string') f.idea.value = preset.idea;
  }
  $('newProjectDlg').showModal();
  setTimeout(() => $('newProjectForm').elements.name.focus(), 30);
}
$('newProjectBtn').addEventListener('click', () => openNewProject());
$('npSrc').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-src]');
  if (b) setNpSrc(b.dataset.src);
});
$('npPick').addEventListener('click', async () => {
  const btn = $('npPick');
  btn.disabled = true;
  btn.textContent = '正在选择…';
  $('newProjectError').textContent = '';
  try {
    const r = await api('/api/pick-folder', { method: 'POST' });
    if (r.cancelled) return;
    if (r.error) return ($('newProjectError').textContent = r.error);
    npFolderChosen(r.path, r.name);
    $('newProjectError').textContent = r.problem || '';
  } catch (err) {
    $('newProjectError').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = '选择文件夹…';
  }
});
// 直接粘贴的路径：名字跟着文件夹名走（和用窗口选的一样）
$('newProjectForm').elements.folder.addEventListener('change', (e) => {
  // 去掉末尾的斜杠（/ 和 \ 都认）；只有盘符的 C:\ 留着，去掉就不是那个文件夹了
  const dir = e.target.value.trim().replace(/(?<=.)(?<!^[A-Za-z]:)[\\/]+$/, '');
  const base = dir.split(/[\\/]/).pop();
  // 默认名字和后台一样：文件夹名去掉开头的 _ 和 .（项目名不能以它们开头）
  if (dir) npFolderChosen(dir, base.replace(/^[_.]+/, '') || base);
});
$('newProjectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const body = { name: f.name.value.trim(), idea: f.idea.value.trim() };
  if (npSrc === 'folder') {
    body.folder = f.folder.value.trim();
    if (!body.folder) return ($('newProjectError').textContent = '先选一个文件夹');
  }
  try {
    const p = await api('/api/projects', { method: 'POST', body });
    $('newProjectDlg').close();
    window.onboarding?.onProjectCreated?.(p, body);
    const hasSetup = !!window.onboarding?.hasSetup?.();
    toast(p.linked ? (hasSetup ? `已加入「${p.name}」` : `已加入「${p.name}」，${inMainApp('')}打开该项目文件夹即可开始`) : `已创建「${p.name}」`);
    if (p.warnings?.length) toast(p.warnings.join('；'), true);
    if (hasSetup) {
      view = 'now';
      localStorage.setItem('zk.view', 'now');
    }
    selectProject(p.name);
  } catch (err) {
    $('newProjectError').textContent = err.message;
  }
});

// 设置弹窗的加载与保存由 settings.js 负责（挂载到 #settingsBtn）

// ---------- 主卡片头部 ----------
let projectEmptySig = '';
function renderHead() {
  const p = currentProject();
  const emptyEl = $('projectEmpty');
  const showEmpty = !p && page === 'project';
  emptyEl.hidden = !showEmpty;
  for (const id of ['view-now', 'view-flow', 'view-time']) if (!p) $(id).hidden = true;
  $('tabs').hidden = !p;
  $('projHint').hidden = true;
  if (!p) {
    $('projTitle').textContent = '中控';
    $('projTitle').title = '';
    $('projState').hidden = true;
    fill($('headActs'));
    if (!showEmpty) {
      if (projectEmptySig || emptyEl.children.length) {
        projectEmptySig = '';
        fill(emptyEl);
      }
      return;
    }
    const sig = JSON.stringify([
      page,
      window.onboarding?.overviewSig?.() || '',
      (S.roles || []).map((r) => [r.id, r.avatarUrl, r.faceUrl, r.crop?.face]),
    ]);
    if (sig === projectEmptySig && emptyEl.children.length) return;
    projectEmptySig = sig;
    const obCard = window.onboarding?.renderOverviewTop?.();
    fill(
      emptyEl,
      obCard ||
        h(
          'div',
          { class: 'empty-card' },
          h('div', { class: 'empty-faces' }, teamFaces()),
          h('h2', { text: '先创建一个项目' }),
          h('p', { text: '每个项目对应一个独立文件夹，由主控统筹安排，并分发任务给其他职位。' }),
          h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '新建项目', onclick: () => openNewProject() })),
        ),
    );
    return;
  }
  if (projectEmptySig || emptyEl.children.length) {
    projectEmptySig = '';
    fill(emptyEl);
  }
  if ($('view-' + view).hidden && page === 'project') showView(view);
  $('projTitle').textContent = p.name;
  $('projTitle').title = p.desc || p.dir;
  const st = $('projState');
  st.hidden = false;
  fill(st, h('span', { class: `dot ${p.state}` }), PROJECT_STATE[p.state] || p.state, approvalTag(p));
  const acts = [];
  // 开会：这个项目已有开着的会时变成「回到会议」。窄窗时只留图标（字在 .meet-label 里，样式表收起），悬停看说明
  const meet = views.meeting?.openFor(p.name);
  const meetText = meet ? '回到会议' : '开会';
  acts.push(
    h(
      'button',
      {
        class: 'btn small meet-entry' + (meet ? ' live' : ''),
        type: 'button',
        title: meet ? `正在开会：${meet.topic}，点此回到会议室` : '发起或进入这个项目的紧急会议',
        'aria-label': meetText,
        onclick: () => (meet ? views.meeting.openRoom(meet.id) : views.meeting.startDialog(p.name)),
      },
      icon('meet'),
      h('span', { class: 'meet-label', text: meetText }),
    ),
  );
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
  for (const k of ['now', 'flow', 'time']) $('view-' + k).hidden = !p || k !== v;
  if (v === 'flow') closeMonPanel();
  for (const [k, obj] of Object.entries(views)) {
    if (k === v) obj.show?.();
    else obj.hide?.();
  }
  window.onboarding?.onRoute?.();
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
  const box = h('div', { class: 'ring', title: `外圈 ${usage?.shortLabel || '5 小时'}，内圈 ${usage?.longLabel || '7 天'}` }, svg, face);
  if (glowColor) box.style.setProperty('--glow', glowColor);
  return box;
}
function renderEngines() {
  const host = $('engines');
  const u = S.usage || {};
  const running = (kind) => S.jobs.filter((j) => j.kind === kind && j.status === 'running').length;
  const pmEng = mainEngine();
  const pmBusy = S.projects.some((p) => p.state === 'working');
  const engBusy = (eng) => (pmEng === eng && pmBusy) || running(eng) > 0;
  const lib = S.avatarLibrary || [];
  const face = (engine) => {
    const l = lib.find((x) => x.engine === engine);
    const el = h('span', { class: 'av', title: ENGINE_NAME[engine] });
    el.style.setProperty('--tint', ENGINE_COLOR[engine]);
    if (l) setBg(el, l.faceUrl, l.crop.face);
    return el;
  };
  const now = Date.now();
  // 某个窗口的恢复时间已经过了：旧的百分比不再算数，环上也不画
  const fresh = (w) => (w?.resetsAt && w.resetsAt <= now ? { ...w, used: null, reset: true } : w);
  const hm = (d) => d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  // 什么时候恢复：24 小时内写钟点（跨天写「明天」），更远写日期
  const resetText = (t) => {
    const d = new Date(t);
    if (t - now < 86400000) return sameDay(d, new Date(now)) ? `约 ${hm(d)} 恢复` : `明天 ${hm(d)} 恢复`;
    return `${d.getMonth() + 1}月${d.getDate()}日恢复`;
  };
  // 数据是几点的：30 分钟内写「刚刚更新」「N 分钟前」，更早的写钟点
  const dataTime = (t) => {
    const age = now - t;
    if (age < 60000) return '刚刚更新';
    if (age < 30 * 60000) return `${Math.floor(age / 60000)} 分钟前`;
    const d = new Date(t);
    if (sameDay(d, new Date(now))) return `${hm(d)} 的数据`;
    if (sameDay(d, new Date(now - 86400000))) return `昨天 ${hm(d)} 的数据`;
    return `${d.getMonth() + 1}月${d.getDate()}日 ${hm(d)} 的数据`;
  };
  const STALE_MS = 2 * 3600000;
  const specs = [
    ['claude', u.claude, engBusy('claude'), '活跃时每 5 分钟自动更新', '暂无额度：活跃时自动获取'],
    ['codex', u.codex, engBusy('codex'), '派一次外派任务后自动更新', '暂无额度：使用一次后自动获取'],
    ['gemini', u.gemini, engBusy('gemini'), '每 10 分钟自动读一次', '暂无额度：每 10 分钟自动获取'],
  ];
  const sig = JSON.stringify(
    specs.map(([engine, raw, busy, , none]) => {
      const off = S.pauses?.[engine]?.window === 'off' || !!S.enginesOff?.[engine];
      const act = window.mainSwitch?.engineAction?.(engine) || null;
      const lack = window.onboarding?.engineStatus?.(engine) || null;
      const l = lib.find((x) => x.engine === engine);
      const usage = raw && { ...raw, short: fresh(raw.short), long: fresh(raw.long) };
      const age = usage?.updated ? now - usage.updated : 0;
      const stale = !!(usage?.updated && age > STALE_MS);
      const staleHours = stale ? Math.max(2, Math.floor(age / 3600000)) : 0;
      const wSig = (w) => (w?.reset ? 'reset' : w?.used != null ? [Math.round(w.used), w.resetsAt ? resetText(w.resetsAt) : ''] : null);
      return [
        engine,
        busy,
        off,
        S.pauses?.[engine] || null,
        S.enginesOff?.[engine]?.auto || '',
        act ? [act.kind, act.label || '', act.reason || ''] : null,
        lack ? [lack.state, lack.label] : null,
        l ? [l.faceUrl, l.crop?.face] : null,
        raw?.error || '',
        wSig(usage?.short),
        wSig(usage?.long),
        usage?.shortLabel || '',
        usage?.longLabel || '',
        stale ? `stale:${staleHours}` : usage?.updated ? [age > 30 * 60000, dataTime(usage.updated)] : none,
      ];
    }),
  );
  // 每 2 秒刷新时内容没变就不重画，避免丢焦点
  if (sig === renderEngines.sig && host.childElementCount) return;
  renderEngines.sig = sig;

  // 一个窗口一行：「5 小时  47%  · 约 13:20 恢复」。窗口名和百分比不拆开，放不下时只在恢复时间前面换行
  // later：已过恢复时间的窗口什么时候会有新数（Antigravity 是后台定时读的，别家要用一次）
  const quotaLine = (w, label, later, stale) => {
    if (w?.reset)
      return h('div', { class: 'eq', title: `${label}额度已过恢复时间，${later}` }, nowrap(h('span', { class: 'ew', text: label }), h('b', { text: '已恢复' })), h('span', { class: 'er', text: '· ' + later }));
    if (w?.used == null) return null;
    const pct = h('b', { text: Math.round(w.used) + '%' });
    if (!stale) pct.style.color = quotaColor(w.used);
    return h('div', { class: 'eq' }, nowrap(h('span', { class: 'ew', text: label }), pct), w.resetsAt ? h('span', { class: 'er', text: '· ' + resetText(w.resetsAt) }) : null);
  };
  const pmBadge = (engine, label) => h('span', { class: 'msw-pm-badge', style: { '--eng': ENGINE_COLOR[engine] }, text: label });
  const switchBtn = (engine, act) =>
    h('button', {
      class: 'btn small msw-eng-btn',
      type: 'button',
      'data-msw-engine': engine,
      'aria-label': `项目经理换到 ${act.name}`,
      text: act.label,
      onclick: (e) => {
        e.stopPropagation();
        window.mainSwitch?.open?.(engine, e.currentTarget);
      },
    });
  // how：数据怎么更新（悬停说明）；none：还没读到额度时写什么
  const tile = (engine, raw, busy, how, none) => {
    const off = S.pauses?.[engine]?.window === 'off' || !!S.enginesOff?.[engine];
    const pauseEl = typeof enginePauseNote === 'function' ? enginePauseNote(engine) : null;
    const act = window.mainSwitch?.engineAction?.(engine) || null;
    const isMain = act?.kind === 'current';
    if (off) {
      const tip = pauseEl?.title || '已手动停用，可在「团队」页重新启用';
      const ringEl = ring(null, face(engine), false, ENGINE_COLOR[engine]);
      ringEl.title = tip;
      return h(
        'div',
        { class: 'engine paused' + (isMain ? ' is-main' : ''), 'data-engine': engine, title: tip },
        ringEl,
        h(
          'div',
          { class: 'eb' },
          h(
            'div',
            { class: 'eh' },
            h('span', { class: 'eh-name' }, h('span', { class: 'en', text: ENGINE_NAME[engine] }), isMain ? pmBadge(engine, act.label) : null),
          ),
          pauseEl || h('div', { class: 'epause epause-off', title: tip }, h('span', { class: 'epause-txt', text: '已停用' })),
        ),
      );
    }
    const usage = raw && { ...raw, short: fresh(raw.short), long: fresh(raw.long) };
    const age = usage?.updated ? now - usage.updated : 0;
    const stale = !!(usage?.updated && age > STALE_MS);
    const staleHours = stale ? Math.max(2, Math.floor(age / 3600000)) : 0;
    const later = engine === 'gemini' ? '10 分钟内自动更新' : engine === 'claude' ? '5 分钟内自动更新' : '下次使用后更新';
    const lines = [quotaLine(usage?.short, usage?.shortLabel || '5 小时', later, stale), quotaLine(usage?.long, usage?.longLabel || '7 天', later, stale)].filter(Boolean);
    const hasData = lines.length > 0;
    const lack = window.onboarding?.engineStatus?.(engine);
    const unavailText = !lack && act?.kind === 'unavailable' ? act.reason : '';
    if (!hasData) lines.push(h('div', { class: 'eq none', text: lack ? `还${lack.label}` : unavailText || raw?.error || none, title: raw?.error ? how : '' }));
    const time = [];
    if (hasData || stale) {
      const old = usage?.updated && age > 30 * 60000;
      if (hasData && raw?.error) time.push(h('span', { class: 'ewarn', text: '读取失败', title: raw.error }));
      if (stale) {
        time.push(h('span', { class: 'et stale', text: `数据已过期（${staleHours} 小时前）`, title: `${dataTime(usage.updated)}；${how}` }));
      } else if (usage?.updated) {
        time.push(h('span', { class: 'et' + (old ? ' old' : ''), text: dataTime(usage.updated), title: how }));
      }
    }
    const canBtn = act?.kind === 'switch';
    const headKids = [
      h('span', { class: 'eh-name' }, h('span', { class: 'en', text: ENGINE_NAME[engine] }), isMain ? pmBadge(engine, act.label) : null),
      canBtn ? switchBtn(engine, act) : time.length ? h('span', { class: 'etime' }, ...time) : null,
    ];
    const unavailBadge = hasData && !pauseEl && unavailText ? h('div', { class: 'epause epause-off' }, h('span', { class: 'epause-txt', text: unavailText })) : null;
    return h(
      'div',
      {
        class: 'engine' + (busy ? ' busy' : '') + (pauseEl ? ' paused' : '') + (stale ? ' stale' : '') + (isMain ? ' is-main' : ''),
        'data-engine': engine,
        title: stale ? `数据采集于 ${staleHours} 小时前，已过期` : busy ? '工作中' : '',
      },
      ring(usage, face(engine), busy, ENGINE_COLOR[engine]),
      h(
        'div',
        { class: 'eb' },
        h('div', { class: 'eh' }, ...headKids),
        canBtn && time.length ? h('div', { class: 'etime-row' }, ...time) : null,
        ...lines,
        pauseEl || unavailBadge,
      ),
    );
  };
  fill(host, ...specs.map((args) => tile(...args)));
}

// ---------- 右侧：成员（每个职位这会儿在做什么） ----------
// 右栏的口径：项目页只算这个项目；全局页（总览、团队、会议室、用量报表、记录）按全部项目算，不露出上一次打开的项目
const hudAll = () => page !== 'project';
// 全部项目里这个职位名下进行中、没有外派在做的任务：和总览「N 件在跑」用同一份数据（/api/overview）、同样的算法
// （有外派在跑或排队的，按外派算），总览列出来的每一件，做它的人在右栏都是工作中。总览还没读到时先看当前项目的任务图
function doingTasksAll(r) {
  const key = (project, id) => `${project}\0${id}`;
  const active = new Set(S.jobs.filter((j) => ['running', 'queued'].includes(j.status) && j.project && j.taskId).map((j) => key(j.project, j.taskId)));
  const list = views.overview?.tasks?.()?.doing || T.tasks.filter((t) => t.status === 'doing').map((t) => ({ ...t, project: T.project }));
  return list.filter((t) => !active.has(key(t.project, t.id)) && roleForWho(t.who)?.id === r.id);
}
// 全局页里主控的状态：哪个项目在等批准、在工作（几个项目时写个数，悬停列出项目名）。doing：记在主控名下、进行中的任务
function mainStatusAll(doing) {
  const names = (list) => list.map((x) => x.name).join('、');
  const asks = S.projects.filter((x) => x.approvals?.length);
  // 等你批准最要紧，先写它；手上还有进行中的任务就照样算进「N 人工作中」（working）
  if (asks.length) return { cls: 'needs', working: doing.length > 0, text: asks.length > 1 ? `${asks.length} 个项目等你批准` : `${asks[0].name} · 等你批准`, title: names(asks) };
  const live = S.projects.filter((x) => x.state === 'working');
  if (live.length > 1) return { cls: 'busy', text: `${live.length} 个项目工作中`, title: names(live) };
  const t = live.length ? doing.find((x) => x.project === live[0].name) : doing[0];
  if (t) return { cls: 'busy', text: `${t.project} · 在做：${t.title}` };
  if (live.length) return { cls: 'busy', text: `${live[0].name} · 工作中` };
  return { cls: '', text: S.projects.some((x) => x.state === 'idle') ? '空闲' : '未运行' };
}
// p：项目页里看的那个项目，只算它；all：全局页，谁在任何项目里干活都算工作中，「在做」那一行前面写项目名
function memberStatus(r, p, all = false) {
  const pause = S.pauses?.[r.engine];
  const isOff = (pause?.window === 'off' || !!S.enginesOff?.[r.engine]) && !r.main;
  if (!p && !all) return isOff ? { cls: '', text: `${ENGINE_NAME[r.engine]} 已停用` } : { cls: '', text: '空闲' };
  const mine = (j) => (all || j.project === p.name) && seatRole(j)?.id === r.id;
  const where = (j) => (all ? j.project || '' : '');
  const jobs = S.jobs.filter((j) => j.status === 'running' && mine(j));
  if (jobs.length) {
    const j = jobs.find(isCover) || jobs[0];
    const text = [where(j), jobs.length > 1 ? `${jobs.length} 项外派任务` : '', coverLabel(j), firstLine(j.title || j.task, 40), dur(j.started)].filter(Boolean).join(' · ');
    return { cls: 'busy', text, job: j };
  }
  if (all) {
    const doing = doingTasksAll(r);
    if (r.main) return mainStatusAll(doing);
    if (doing.length) return { cls: 'busy', text: `${doing[0].project} · 在做：${doing[0].title}` };
  }
  const queued = S.jobs.find((j) => j.status === 'queued' && mine(j));
  if (queued) return { cls: 'needs', text: [where(queued), queueText(queued), coverLabel(queued), firstLine(queued.title || queued.task, 40)].filter(Boolean).join(' · '), job: queued };
  if (isOff) return { cls: '', text: `${ENGINE_NAME[r.engine]} 已停用` };
  // 这一家额度用完、在冷却：派给这个职位的活会自动换小时工接替
  const cool = S.cooldowns?.[r.engine];
  if (cool && !r.main) return { cls: 'needs', text: `额度用完 · 约 ${Math.max(1, Math.ceil((cool.until - Date.now()) / 60000))} 分钟后恢复（${tempName()}接替）` };
  // 额度快用完：已经安排了顶班就写小时工在顶；还没安排就提醒（主控兼任的 Claude Code 职位换不了人，不写）
  const hhmm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const cov = S.covers?.[r.id];
  if (cov && !S.pauses?.[cov.engine]?.paused) return { cls: '', text: `${standIn(cov.engine)}顶班中 · 约 ${hhmm(cov.until)} 换回来` };
  if (pause?.paused && !r.main) {
    return {
      cls: 'needs',
      text: pause.window === '7d' ? `已暂停派活 · 7 天额度 ${pause.pct}%，请在额度栏点「继续」` : `已暂停派活 · 5 小时额度 ${pause.pct}%${pause.resetAt ? `，约 ${hhmm(pause.resetAt)} 恢复` : ''}`,
    };
  }
  const low = S.lowQuota?.[r.engine];
  if (low && r.mode !== 'self') return { cls: 'needs', text: `额度快用完 · 已用 ${low.used}%${low.resetsAt ? `，约 ${hhmm(low.resetsAt)} 恢复` : ''}` };
  if (all) return { cls: '', text: '空闲' };
  if (r.main) {
    // 开着两个及以上对话：写几个对话在工作（有等批准的先说），悬停列出每个对话的标题和状态
    if (multiSession(p)) {
      const ss = projectSessions(p);
      const title = ss.map((s) => `${sessionLabel(s)}：${sessionStateText(s)}`).join('\n');
      const asks = ss.filter((s) => s.approval).length;
      const busy = ss.filter((s) => s.state === 'working').length;
      if (asks) return { cls: 'needs', text: `${asks} 个对话等你批准`, title };
      if (busy) return { cls: 'busy', text: `${busy} 个对话在工作`, title };
      return { cls: '', text: `${ss.length} 个对话空闲`, title };
    }
    if (p.approvals?.length) return { cls: 'needs', text: '等你批准' };
    if (p.state === 'working') return { cls: 'busy', text: '工作中' };
    if (p.state === 'off') return { cls: '', text: '未运行' };
  }
  const t = T.project === p.name && T.tasks.find((x) => x.who === r.id && x.status === 'doing');
  if (t && r.mode === 'self') return { cls: p.state === 'working' ? 'busy' : '', text: `在做：${t.title}` };
  return { cls: '', text: '空闲' };
}
// 成员按分组列出（职位上的 group，分组的先后按组里第一个成员的位置）；没建过分组就是一整列。
// 「整理」：拖动成员调顺序、拖进别的分组，建分组、改名、解散；改完整张职位表一起存（团队页也按这个顺序）
const team = { edit: false, drag: null, extra: [], fold: new Set(JSON.parse(localStorage.getItem('zk.teamFold') || '[]')) };
function teamGroups(roles) {
  const groups = [];
  for (const r of roles) {
    const name = r.group || '';
    let g = groups.find((x) => x.name === name);
    if (!g) groups.push((g = { name, roles: [] }));
    g.roles.push(r);
  }
  if (team.edit) for (const name of team.extra) if (!groups.some((g) => g.name === name)) groups.push({ name, roles: [] });
  // 没分组的放最后
  return [...groups.filter((g) => g.name), ...groups.filter((g) => !g.name)];
}
// 在原地输入一个名字（Mac 软件里浏览器自带的输入框弹不出来）：回车确定，Esc 或点别处取消
function inlineName(slot, value, placeholder, done) {
  const input = h('input', { class: 'tg-input', value: value || '', maxlength: '12', placeholder });
  let over = false;
  const finish = (ok) => {
    if (over) return;
    over = true;
    const name = input.value.trim();
    if (ok && name) done(name);
    else renderTeam(true);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  slot.replaceChildren(input);
  input.focus();
  input.select();
}
// 整理成员：每一步只把这一步（挪谁、改名、解散）交给后台，后台在最新的职位表上改；几步按顺序一步步发
let teamQueue = Promise.resolve();
function arrange(op) {
  teamQueue = teamQueue.then(async () => {
    try {
      await api('/api/roles/arrange', { method: 'POST', body: op });
      await refresh();
    } catch (e) {
      toast(e.message, true);
    }
    renderTeam(true);
  });
  return teamQueue;
}
// 把 id 这个成员挪到 target 成员的前面或后面（target 为空就放到 group 分组的最后），分组跟着改
function moveMember(id, group, target, after) {
  team.extra = team.extra.filter((n) => n !== group);
  return arrange({ kind: 'move', id, group: group || '', target: target || null, after: !!after });
}
function groupHeader(g) {
  const folded = !team.edit && team.fold.has(g.name);
  const label = g.name || '未分组';
  const kids = [h('span', { class: 'tg-name', text: label }), h('span', { class: 'tg-n', text: String(g.roles.length) })];
  if (team.edit && g.name) {
    kids.push(
      h('button', {
        class: 'link',
        type: 'button',
        text: '改名',
        onclick: (e) =>
          inlineName(e.currentTarget.parentElement, g.name, '分组名称', (name) => {
            if (name === g.name) return renderTeam(true);
            team.extra = team.extra.map((n) => (n === g.name ? name : n));
            if (!g.roles.length) return renderTeam(true);
            arrange({ kind: 'rename', from: g.name, to: name });
          }),
      }),
      h('button', {
        class: 'link',
        type: 'button',
        text: '解散',
        title: '组里的成员回到「未分组」',
        onclick: () => {
          team.extra = team.extra.filter((n) => n !== g.name);
          if (!g.roles.length) return renderTeam(true);
          arrange({ kind: 'dissolve', name: g.name });
        },
      }),
    );
  } else if (!team.edit) kids.unshift(icon('chev', 'i tg-chev'));
  const li = h('li', {
    class: 'team-group' + (folded ? ' folded' : ''),
    onclick: team.edit
      ? null
      : () => {
          if (team.fold.has(g.name)) team.fold.delete(g.name);
          else team.fold.add(g.name);
          localStorage.setItem('zk.teamFold', JSON.stringify([...team.fold]));
          renderTeam(true);
        },
  }, ...kids);
  if (team.edit) dropZone(li, () => ({ group: g.name, target: null }));
  return li;
}
function dropZone(el, where) {
  el.addEventListener('dragover', (e) => {
    if (!team.drag) return;
    e.preventDefault();
    const after = e.offsetY > el.offsetHeight / 2;
    el.classList.toggle('drop-before', !after);
    el.classList.toggle('drop-after', after);
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop-before', 'drop-after'));
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    const after = el.classList.contains('drop-after');
    el.classList.remove('drop-before', 'drop-after');
    const w = where(after);
    if (team.drag && team.drag !== w.target) moveMember(team.drag, w.group, w.target, after);
  });
}
function renderTeam(force) {
  if (team.edit) closeMember();
  // 整理的时候不跟着每 2 秒的刷新重画（拖到一半会断）
  if (team.edit && !force) return;
  const all = hudAll();
  const p = all ? null : currentProject();
  const busy = [];
  const list = $('team');
  // 名单和头像没变时保留行节点，呼吸、鼠标按下和键盘焦点可以跨过轮询。
  const mainEng = S.main?.engine || '';
  const layout = team.edit ? null : JSON.stringify([mainEng, S.roles.map((r) => [r.id, r.group, r.name, !!r.main, prettyModel(r.model), r.faceUrl, r.crop?.face, r.color])]);
  const reuse = !team.edit && !force && layout === renderTeam.layout;
  renderTeam.layout = layout;
  function update(li, r) {
    const st = memberStatus(r, p, all);
    if (st.cls === 'busy' || st.working) busy.push(r);
    const state = st.cls || 'idle';
    if (li.dataset.state !== state) {
      li.classList.remove('busy', 'needs');
      if (st.cls) li.classList.add(st.cls);
      li.dataset.state = state;
    }
    const sub = isCover(st.job) ? jobWorker(st.job) : null;
    const badge = sub ? JSON.stringify([sub.name, sub.faceUrl, sub.crop?.face, sub.color]) : '';
    if (badge !== (li.dataset.badge || '')) {
      const face = li.querySelector('.member-face');
      face.querySelector('.handed-badge')?.remove();
      if (sub) face.append(avatar(sub, 'handed-badge'));
      li.dataset.badge = badge;
    }
    li.querySelector('.ms').textContent = st.text;
    li.title = team.edit ? '拖动调整位置' : [st.title, '点开看进度'].filter(Boolean).join('\n');
  }
  const member = (r) => {
    const face = avatar(r);
    face.removeAttribute('title');
    const showMainEng = !!(r.main && mainEng && !team.edit);
    const mainEngName = ENGINE_NAME[mainEng] || mainEng;
    const li = h(
      'li',
      { class: 'member ' + (team.edit ? 'editing' : 'clickable') + (showMainEng ? ' has-main-eng' : ''), 'data-role': r.id,
        ...(team.edit ? {} : { tabindex: '0', role: 'button', 'aria-haspopup': 'dialog', 'aria-expanded': 'false', 'aria-controls': 'memberPop' }) },
      h('span', { class: 'member-face' }, face),
      // 一行放不下时先去掉模型名后面的「（深度思考）」，完整的名字在弹窗里
      h('div', { class: 'mn' }, r.name, showMainEng ? null : h('small', { text: prettyModel(r.model).replace(/（[^（）]*）$/, '') })),
      showMainEng
        ? h(
            'button',
            {
              class: 'msw-side-eng',
              type: 'button',
              'data-msw-trigger': 'side',
              style: { '--eng': ENGINE_COLOR[mainEng] || 'var(--claude)' },
              title: '点击切换项目经理用哪家',
              'aria-label': `项目经理现在用 ${mainEngName}，点击换一家`,
              onclick: (e) => {
                e.stopPropagation();
                window.mainSwitch?.open?.(null, e.currentTarget);
              },
              onkeydown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
              },
            },
            h('span', { class: 'msw-dot', 'aria-hidden': 'true' }),
            mainEngName,
          )
        : null,
      h('div', { class: 'ms' }),
    );
    update(li, r);
    if (team.edit) {
      li.draggable = true;
      li.addEventListener('dragstart', (e) => {
        team.drag = r.id;
        e.dataTransfer.effectAllowed = 'move';
        li.classList.add('dragging');
      });
      li.addEventListener('dragend', () => {
        team.drag = null;
        li.classList.remove('dragging');
      });
      dropZone(li, () => ({ group: r.group || '', target: r.id }));
    } else {
      li.addEventListener('click', () => openMember(r.id));
      li.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        if (!e.repeat) openMember(r.id);
      });
    }
    return li;
  };
  if (reuse) {
    for (const li of list.querySelectorAll('.member')) update(li, roleById(li.dataset.role));
  } else {
    const groups = teamGroups(S.roles);
    const grouped = team.edit || groups.some((g) => g.name);
    const items = [];
    for (const g of groups) {
      if (grouped) items.push(groupHeader(g));
      if (!team.fold.has(g.name) || team.edit) items.push(...g.roles.map(member));
      if (team.edit && !g.roles.length) {
        const empty = h('li', { class: 'team-empty', text: '把成员拖到这里' });
        dropZone(empty, () => ({ group: g.name, target: null }));
        items.push(empty);
      }
    }
    if (team.edit)
      items.push(
        h('li', { class: 'team-add' }, h('button', {
          class: 'link',
          type: 'button',
          text: '＋ 新建分组',
          onclick: (e) =>
            inlineName(e.currentTarget.parentElement, '', '分组名称，比如：写代码', (name) => {
              if (!team.extra.includes(name) && !S.roles.some((r) => r.group === name)) team.extra.push(name);
              renderTeam(true);
            }),
        })),
      );
    const focused = document.activeElement?.closest?.('#team .member.clickable')?.dataset.role;
    fill(list, items);
    if (focused && !team.edit) list.querySelector(`[data-role="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
  $('teamNote').textContent = team.edit ? '' : busy.length ? `${busy.length} 人工作中` : '全部空闲';
  $('teamNote').title = team.edit ? '' : all ? '按全部项目算' : `只算「${p?.name || ''}」这个项目`;
  $('teamEditBtn').textContent = team.edit ? '完成' : '整理';
  renderMemberPop();
}
$('teamEditBtn').addEventListener('click', () => {
  team.edit = !team.edit;
  if (!team.edit) team.extra = [];
  renderTeam(true);
});

// ---------- 右侧：外派记录 ----------
const JOB_ST = { running: '进行中', queued: '排队中', done: '已完成', failed: '已失败', stopped: '已停止', lost: '已中断' };
const OUTCOME = { adopted: '已采纳', discarded: '已放弃' };
const networkNote = (j) => j.networkError && j.statusNote;
function jobStatus(j) {
  if (networkNote(j)) return { cls: j.netRetryAt && !j.retryError ? 'queued' : 'failed', text: j.statusNote };
  if (j.outcome) return { cls: j.outcome, text: OUTCOME[j.outcome] };
  if (j.needsHuman) return { cls: 'failed', text: '需要人工干预' };
  if (j.status === 'queued') return { cls: 'queued', text: queueText(j) };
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
  // 全局页只看「全部」（不露出上一次打开的项目，「本项目 / 全部」也收起来）；项目页照旧可以切
  const all = hudAll() || scope === 'all';
  $('scopeSeg').hidden = hudAll();
  const p = currentProject();
  const list = S.jobs.filter((j) => all || (p && j.project === p.name)).slice(0, 12);
  // 带着现在的范围（本项目 / 全部）去「记录」页的执行记录
  const toRecords = h(
    'li',
    { class: 'jobs-more' },
    h('button', { class: 'link', type: 'button', text: '看全部记录', onclick: () => views.history?.open({ view: 'calls', project: !all && p ? p.name : '' }) }),
  );
  if (!list.length) return fill($('jobList'), h('li', { class: 'hud-empty', text: all ? '暂无外派记录' : '本项目暂无外派记录' }), toRecords);
  fill(
    $('jobList'),
    list.map((j) => {
      const st = jobStatus(j);
      const meta = [jobWorkerName(j), coverText(j), all && j.project, j.status === 'running' ? dur(j.started) : j.status === 'queued' ? '排队中' : ago(j.ended || j.started)].filter(Boolean).join(' · ');
      return h(
        'li',
        { class: 'job-row' + (isCover(j) ? ' cover' : '') + (networkNote(j) ? ' network-retry' : ''), onclick: () => openJob(j.id), title: '点击查看详情' },
        avatar(jobWorker(j)),
        h('div', { class: 'jt', text: firstLine(j.title || j.task, 60) }),
        h('div', { class: 'jm', text: meta, title: meta }),
        h('span', { class: `js ${st.cls}`, text: st.text }),
      );
    }),
    toRecords,
  );
}

// ---------- 右侧：项目信息、对话容量（只在项目页显示） ----------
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
  const p = hudAll() ? null : currentProject();
  $('envSec').hidden = !p;
  $('ctxSec').hidden = !p;
  if (!p) return;
  const info = await projectInfo(p);
  const main = mainRole();
  const row = (ic, text, title) => [h('dt', {}, icon(ic)), h('dd', { text, title: title || text })];
  fill(
    $('env'),
    row('folder', shortPath(p.dir), p.dir),
    info ? row('branch', info.branch ? `分支：${info.branch}` : '未开启版本管理') : null,
    row('chip', `${prettyModel(main?.model || S.models?.[mainEngine()] || S.models?.claude)} · ${ENGINE_NAME[mainEngine()] || mainEngine()}`),
  );
  const fmt = (n) => (n >= 10000 ? (n / 10000).toFixed(n >= 100000 ? 0 : 1) + ' 万' : String(n));
  const tipOf = (c) => (c.tokens && c.size ? `${fmt(c.tokens)} / ${fmt(c.size)}` : '');
  const bar = (c) => {
    const used = Math.round(c.used);
    return h('div', { class: 'meter', title: tipOf(c) }, h('i', { style: { width: used + '%', background: quotaColor(used) } }));
  };
  // 开着两个及以上对话：每个对话一条，前面写对话标题（太长截断，悬停看全名）
  if (multiSession(p)) {
    fill(
      $('ctx'),
      projectSessions(p).map((s) => {
        const c = s.context?.used != null ? s.context : null;
        return h(
          'div',
          { class: 'ctx-sess' },
          h('div', { class: 'ctx-line', title: c ? tipOf(c) : '' }, h('span', { class: 'ctx-name', text: sessionLabel(s), title: sessionLabel(s) }), c ? h('span', {}, '已用 ', h('b', { text: Math.round(c.used) + '%' })) : h('span', { text: '暂无数据' })),
          c ? bar(c) : null,
        );
      }),
    );
    return;
  }
  const c = p.context;
  if (!c || c.used == null) {
    fill($('ctx'), h('div', { class: 'hud-empty', text: p.state === 'off' ? `${inMainApp('')}开始对话后显示` : '等待对话产生上下文数据' }));
    return;
  }
  const used = Math.round(c.used);
  const tip = tipOf(c);
  fill(
    $('ctx'),
    bar(c),
    h('div', { class: 'ctx-line', title: tip }, h('span', {}, '已用 ', h('b', { text: used + '%' }))),
  );
}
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
    if ((prev === undefined || prev === 'queued') && j.status === 'running') events.push({ j, back: false });
    else if (prev === undefined && j.status !== 'queued' && Date.now() - new Date(j.started).getTime() < 60000) {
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
  const target = seatRole(j);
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

// ---------- 外派任务详情（盖在右侧面板上） ----------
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
  jobPainted = false;
  $('jobDetail').hidden = false;
  await renderJobDetail();
}
// 在跑的时候每 1.5 秒整块重画，重画前后按顺序对上这几处滚到了哪：面板、任务内容、返回结果和里面的表格。
// 运行记录不算，它总是滚到最底下
let jobPainted = false; // 这一项已经画过一次（刚点开的从头看）
const jobScrollers = () => [...$('jobDetail').querySelectorAll('.sb, .box, .md-table')].filter((el) => !el.classList.contains('log'));
const RESULT_ST = { success: '成功', error: '出错' };
// 派活脚本写进记录的「# 」说明行：开头的时间换成本地时间；结束那一行退出码是 0 就不写
const END_ST = { 完成: '已完成', 失败: '已失败' };
function metaLine(t) {
  t = t.replace(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) /, (_, iso) => new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }) + ' ');
  return t.replace(/结束：([^（]+)（退出码 (\d+)(，信号 [^）]+)?）$/, (_, st, code, sig) => `结束：${END_ST[st] || st}${code === '0' && !sig ? '' : `（代码 ${code}${sig || ''}）`}`);
}
// 模型和后台写的话显示前去掉 Markdown 记号：行首的 #、成对的 **、反引号（行内代码留下原文）。实时记录、交接记录、动态共用
function plainText(s) {
  return String(s ?? '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/(`+)([^`\n]*?)\1/g, '$2')
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')
    .replace(/`/g, '');
}
// 三家的工具名先对到同一套（和后台 lib/history.mjs 的 aliases 一样），再写成和 lib/feed.mjs 的 describeToolUse 一样的中文：
// 「看 xxx.js」「改 xxx.js」「搜 xxx」「运行命令」，能拿到文件名的带上文件名；英文工具名只留在「原始日志」里
const TOOL_ALIAS = {
  command_execution: 'Bash', run_command: 'Bash', read_file: 'Read', view_file: 'Read',
  write_to_file: 'Write', replace_file_content: 'Edit', multi_replace_file_content: 'Edit',
  sed_file: 'Edit', notebook_edit: 'NotebookEdit', search_web: 'WebSearch', web_search: 'WebSearch',
  read_url_content: 'WebFetch', open_browser_url: 'WebFetch', grep_search: 'Grep', find_by_name: 'Glob',
};
const hasChinese = (s) => /[㐀-鿿]/.test(s || '');
const fileName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
function toolText(tool, input) {
  const name = TOOL_ALIAS[tool] || tool || '';
  const inp = input && typeof input === 'object' ? input : {};
  const file = fileName(inp.file_path || inp.notebook_path || inp.Path || inp.AbsolutePath || inp.TargetFile || inp.File);
  switch (name) {
    case 'Bash':
      return hasChinese(inp.description) ? firstLine(inp.description, 60) : '运行命令';
    case 'Read':
      return file ? `看 ${file}` : '看文件';
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return file ? `改 ${file}` : '改文件';
    case 'Grep':
    case 'Glob': {
      const q = firstLine(inp.pattern || inp.Pattern || inp.Query || inp.query, 40);
      return q ? `搜 ${q}` : '搜索';
    }
    case 'WebSearch':
    case 'WebFetch':
      return '查网页';
    case 'Agent':
    case 'Task':
      return hasChinese(inp.description) ? `派子任务：${firstLine(inp.description, 40)}` : '派子任务';
    case 'Skill':
      return inp.skill ? `用技能 ${firstLine(inp.skill, 30)}` : '用技能';
    case 'ToolSearch':
      return '找工具';
    case 'TodoWrite':
      return '更新计划';
    default:
      return '执行步骤';
  }
}
const errText = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.map((x) => x?.text || '').join(' ') : v?.message || '');
const LOG_ERR_FALLBACK = '执行出错（可切到「原始日志」查看详情）';
// 简洁视图：Claude Code（stream-json）、Codex（item.*）、Antigravity（step_update）三家的记录写成同一种中文说法；不认识的事件不显示
function prettyLog(raw) {
  const out = [];
  const tools = new Map(); // Claude Code 的工具调用号 → 这一步的说法（出错时用）
  let say = null;
  const talk = (t) => {
    if (say) say[1] += t;
    else out.push((say = ['say', t]));
  };
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('# ')) {
      out.push(['meta', metaLine(line.slice(2))]);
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
    if (!o || typeof o !== 'object') continue;
    const type = String(o.type || o.event || '');
    const item = o.item || {};
    // Antigravity：开始、结束、每一步
    if (o.event === 'init') {
      out.push(['meta', `会话开始${o.init?.model ? '：' + prettyModel(o.init.model) : ''}`]);
      say = null;
      continue;
    }
    if (o.event === 'result') {
      const r = o.result || {};
      out.push(['meta', `结束：${RESULT_ST[String(r.status || '').toLowerCase()] || r.status || ''}${r.duration_seconds ? `，${Math.round(r.duration_seconds)} 秒` : ''}`]);
      say = null;
      continue;
    }
    if (o.step_update) {
      const s = o.step_update;
      if (s.step_type === 'agent_response') {
        if (typeof s.text_delta === 'string') talk(s.text_delta);
        continue;
      }
      if (s.step_type === 'user_input') continue;
      const info = s.tool_info || {};
      if (s.state === 'DONE' || s.state === 'ERROR') {
        const what = toolText(s.tool_name || info.name, info.parameters);
        out.push(s.state === 'ERROR' ? ['err', `${what}（出错）`] : ['cmd', what]);
      }
      say = null;
      continue;
    }
    // Claude Code：助手说的话和工具调用、工具出错、开始和结束
    if (type === 'system') {
      if (o.subtype === 'init') out.push(['meta', `会话开始${o.model ? '：' + prettyModel(o.model) : ''}`]);
      continue;
    }
    if (type === 'assistant' || type === 'user') {
      for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
        if (type === 'assistant' && b?.type === 'text' && typeof b.text === 'string') {
          // 每条是整段话（不是一个个字），接着上一段时另起一行
          talk((say ? '\n' : '') + b.text);
          continue;
        }
        if (b?.type === 'tool_use') {
          const what = toolText(b.name, b.input);
          tools.set(b.id, what);
          out.push(['cmd', what]);
        } else if (b?.type === 'tool_result' && b.is_error) {
          const why = firstLine(plainText(errText(b.content)), 80);
          out.push(['err', `${tools.get(b.tool_use_id) || '这一步'}（出错）${why ? '：' + why : ''}`]);
        } else continue;
        say = null;
      }
      continue;
    }
    if (type === 'result') {
      const secs = o.duration_ms ? `，${Math.round(o.duration_ms / 1000)} 秒` : '';
      out.push(['meta', `结束：${o.is_error || (o.subtype && o.subtype !== 'success') ? '出错' : '已完成'}${secs}`]);
      say = null;
      continue;
    }
    // Codex
    if (type === 'thread.started') out.push(['meta', '会话开始']);
    else if (item.type === 'error') out.push(['err', errText(item.message || item.error) || LOG_ERR_FALLBACK]);
    else if (item.type === 'agent_message' && item.text) out.push(['say', item.text]);
    else if (item.type === 'reasoning') {
      // 思考过程不显示（不一定是中文）
    } else if (item.type === 'command_execution' && type.endsWith('completed')) out.push(['cmd', `运行命令${item.exit_code != null && item.exit_code !== 0 ? '（没成功）' : ''}`]);
    else if (item.type === 'file_change' && type.endsWith('completed')) {
      const files = (item.changes || []).map((c) => fileName(c.path)).filter(Boolean);
      out.push(['file', files.length ? '改 ' + files.join('、') : '改文件']);
    } else if (['mcp_tool_call', 'web_search', 'collab_tool_call', 'dynamic_tool_call'].includes(item.type) && type.endsWith('completed'))
      out.push(['cmd', toolText(item.tool || item.type, item.arguments)]);
    else if (type === 'error' || type === 'turn.failed') out.push(['err', errText(o.message || o.error) || LOG_ERR_FALLBACK]);
    else if (typeof o.delta === 'string' || typeof o.text === 'string') {
      talk(o.delta ?? o.text);
      continue;
    } else continue; // 不认识的事件名不显示（原样留在「原始日志」里）
    say = null;
  }
  // 模型说的话去掉 Markdown 记号
  for (const row of out) if (row[0] === 'say' || row[0] === 'err') row[1] = plainText(row[1]);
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
    if (openJobId !== id) return;
    fill(
      $('jobDetail'),
      h('div', { class: 'sh' }, h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeJob })),
      h('div', { class: 'sb' }, h('div', { class: 'warn' }, h('span', { text: e.message }), ' ', h('button', { class: 'link', type: 'button', text: '重试', onclick: () => renderJobDetail() }))),
    );
    return;
  }
  if (openJobId !== id) return;
  const j = data.job;
  const r = jobWorker(j);
  const name = jobWorkerName(j);
  const hand = handText(j);
  const st = jobStatus(j);
  const running = j.status === 'running';
  const queued = j.status === 'queued';
  const retrying = j.retrying && j.netRetryAt;
  const active = running || queued || retrying;
  const logBox = h('div', { class: 'box log' });
  if (showRawLog) logBox.textContent = jobLogRaw.slice(-60000);
  else for (const [cls, text] of prettyLog(jobLogRaw).slice(-200)) logBox.append(h('div', { class: cls, text }));

  const acts = [];
  if (running || retrying)
    acts.push(
      h('button', {
        class: 'btn small danger',
        type: 'button',
        text: retrying ? '取消重试' : '停止',
        onclick: async () => {
          const ok = retrying
            ? await confirmDlg('取消自动重试？', '取消后不再自动重连，已完成的内容会保留。', '取消重试', true)
            : await confirmDlg('停止这项外派任务？', `${name || '它'}手上的工作会马上中断，已经完成的内容会保留。`, '停止', true);
          if (!ok) return;
          await api(`/api/jobs/${enc(id)}/stop`, { method: 'POST' });
          renderJobDetail();
        },
      }),
    );
  else if (queued)
    acts.push(
      h('button', {
        class: 'btn small danger',
        type: 'button',
        text: '取消排队',
        onclick: async () => {
          if (!(await confirmDlg('取消排队中的外派任务？', '取消后这项外派任务不会在额度恢复时自动派出。', '取消排队', true))) return;
          await api(`/api/jobs/${enc(id)}/stop`, { method: 'POST' });
          renderJobDetail();
        },
      }),
    );
  if (data.hasDiff) acts.push(h('button', { class: 'btn small', type: 'button', text: '看改动', onclick: () => showDiff(j) }));

  // 同一个会话或隔离副本上已经有一项在进行（接着补充的、或者自动重来的那一项）：不能再补充，指向正在进行的那一项。
  // 和后台续接前的检查（core.mjs 的 busyJob）一样；后台仍然拒绝时（409）也落到这里
  const sessions = [j.sessionId, j.resumeSession].filter(Boolean);
  const busyJob = (busyId) =>
    S.jobs.find((x) => (x.status === 'running' || x.status === 'queued' || (x.retrying && x.netRetryAt)) && x.id !== j.id && (x.id === busyId || x.id === j.retriedBy || sessions.some((s) => x.sessionId === s || x.resumeSession === s) || (j.worktree && x.worktree === j.worktree)));
  const busyNote = (b, id) =>
    h('div', { class: 'warn' }, '还有一项外派任务正在进行，等它结束后再补充要求。', h('button', { class: 'link', type: 'button', text: '看进行中任务', title: `编号：${b?.id || id}`, onclick: () => openJob(b?.id || id) }));
  let resumeBox = null;
  // 被还开着的紧急会议暂停的：开会期间不能手动接着做（后台也会拒绝），散会后自动接着做
  const meetingHold = !active && !!j.pausedByMeeting && (views.meeting?.openList() || []).some((x) => x.id === j.pausedByMeeting);
  const busy = !active && busyJob();
  const resumeTitle = j.networkError ? '网络恢复后继续' : '继续补充要求';
  if (meetingHold) resumeBox = h('div', { class: 'warn', text: '这项外派任务因紧急会议暂停，散会后会自动接着做。' });
  else if (!active && (j.sessionId || j.networkError) && !j.outcome && busy) resumeBox = h('div', {}, h('div', { class: 'block-title', text: resumeTitle }), busyNote(busy));
  else if (!active && (j.sessionId || j.networkError) && !j.outcome) {
    const ta = h('textarea', { placeholder: j.networkError ? '说明从哪里接着做' : `告诉${name || '它'}还需要补充或修改什么` });
    const note = h('div', {});
    resumeBox = h(
      'div',
      {},
      h('div', { class: 'block-title', text: resumeTitle }),
      ta,
      note,
      h(
        'div',
        { class: 'row-acts', style: { marginTop: '6px' } },
        h('button', {
          class: 'btn small primary',
          type: 'button',
          text: '发送',
          onclick: async () => {
            const text = ta.value.trim();
            if (!text) return;
            try {
              const force = !j.networkError && data.maxFollowRound >= 2;
              if (force && !(await confirmDlg('已经返工两轮了，还要继续吗？', '请先核对还没解决的分歧和选项。确认后会再续接一次，并记录这次决定。', '继续返工'))) return;
              await api(`/api/jobs/${enc(id)}/resume`, { method: 'POST', body: j.networkError ? { text, keepRound: true } : { text, force } });
              // 发出去了：框里的字不再算没保存
              forgetTyped(ta);
              await refresh();
              const child = S.jobs.find((x) => x.parent === id && x.status === 'running') || S.jobs.find((x) => x.parent === id);
              if (child) openJob(child.id);
            } catch (e) {
              if (e.status === 409 && e.data?.job) fill(note, busyNote(busyJob(e.data.job), e.data.job));
              else toast(e.message, true);
            }
          },
        }),
      ),
    );
  }
  // 中途卡住、进度监控自动重来了：指向重来的那一项（编号放在悬停提示里）
  const retryNote = j.retriedBy
    ? h('div', { class: 'warn' }, j.netRetryAt ? '网络重试已派出。' : '中途卡住，已自动重新派出。', h('button', { class: 'link', type: 'button', text: '看重试任务', title: `编号：${j.retriedBy}`, onclick: () => openJob(j.retriedBy) }))
    : null;

  const spots = jobPainted ? jobScrollers().map((el) => [el.scrollTop, el.scrollLeft]) : [];
  fill(
    $('jobDetail'),
    h(
      'div',
      { class: 'sh' },
      avatar(r),
      h(
        'div',
        { style: { flex: '1', minWidth: '0' } },
        h('h3', {}, name ? [name, nowrap('的外派任务')] : '外派任务'),
        hand ? h('small', { text: hand, title: hand }) : null,
        h('small', { text: `${prettyModel(j.model)}${j.effort ? ' · 思考强度：' + effortText(j.effort) : ''} · ${queued ? '排队中 · 已等待 ' + dur(j.queuedAt || j.started) : running ? '已耗时 ' + dur(j.started) : '用时 ' + dur(j.started, j.ended)}` }),
        h('button', { class: 'link sh-hist', type: 'button', text: '在记录里看', title: '打开「记录」页的执行记录，查看这项外派任务的运行信息、每一步和用量', onclick: () => (closeJob(), views.history?.open({ call: { kind: 'job', id } })) }),
      ),
      h('span', { class: `js ${st.cls}`, text: st.text }),
      h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeJob }),
    ),
    h(
      'div',
      { class: 'sb' },
      queued ? h('div', { class: 'warn', text: j.statusNote || queueText(j) }) : null,
      j.needsHuman ? h('div', { class: 'warn', text: j.statusNote || '需要人工干预' }) : null,
      retryNote,
      // 顶班、冷却时的旧提示也记了换人的经过。头部已经说明了人选，这里只补恢复时间。
      ...(j.warnings || []).filter((w) => !(meetingHold && w === '因紧急会议暂停')).map((w) => {
        if (isCover(j)) {
          const cover = w.match(/^「.+」这段时间由 .+ 顶班（约 (.+?) 还给 .+?），/);
          if (cover) return h('div', { class: 'warn', text: `约 ${cover[1]} 换回${seatName(j, j.coveringFor)}。` });
          const cool = w.match(/^(.+?（约 \d+ 分钟后恢复）)，.+ 接替来做。$/);
          if (cool) return h('div', { class: 'warn', text: cool[1] });
        }
        return h('div', { class: 'warn', text: w });
      }),
      acts.length ? h('div', { class: 'row-acts' }, ...acts) : null,
      h('div', {}, h('div', { class: 'block-title', text: '任务内容' }), h('div', { class: 'box' }, mdView(j.task))),
      !active ? h('div', {}, h('div', { class: 'block-title', text: '返回结果' }), h('div', { class: 'box result' }, data.result?.trim() ? mdView(data.result) : '暂无输出')) : null,
      j.changes && !j.outcome ? h('div', {}, h('div', { class: 'block-title', text: `改了 ${j.changes.length} 个文件` }), h('div', { class: 'box', text: j.changes.join('\n') || '无' })) : null,
      resumeBox,
      !queued || jobLogRaw.trim()
        ? h(
            'div',
            {},
            h(
              'div',
              { class: 'block-title' },
              running ? '实时记录' : '运行记录',
              h('button', {
                class: 'link',
                type: 'button',
                text: showRawLog ? '简洁视图' : '原始日志',
                onclick: () => {
                  showRawLog = !showRawLog;
                  renderJobDetail();
                },
              }),
            ),
            logBox,
          )
        : null,
      h('div', { class: 'kv' }, h('span', {}, '编号 ', h('code', { text: j.id })), j.project ? h('span', { text: j.project }) : null, j.parent ? h('span', {}, '上一轮 ', h('code', { text: j.parent })) : null),
    ),
  );
  jobPainted = true;
  if (spots.length) jobScrollers().forEach((el, i) => spots[i] && ([el.scrollTop, el.scrollLeft] = spots[i]));
  logBox.scrollTop = logBox.scrollHeight;
  if (active) detailTimer = setTimeout(renderJobDetail, 1500);
}
async function showDiff(j) {
  $('diffTitle').textContent = `${jobWorkerName(j)}的改动`;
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

// ---------- 从通知点进来 ----------
// 点 Mac 通知或侧边栏打开中控时，网址 # 后面写着要看哪里（lib/core.mjs 的 pageLink 生成，带 flash=1）：
// job=<号> 外派任务详情；inbox=<号> 待处理里的那一条（展开全文、闪 2.5 秒）；project=<名>&view=now|flow|time；
// report=<daily|7d|weekly>/<号> 报表的那一期；meeting=<号> 会议室。跳完把 # 清掉，免得刷新又跳一次
const FLASH_MS = 2500;
const flashTimers = new WeakMap();
function flashTarget(el) {
  if (!el?.classList) return;
  clearTimeout(flashTimers.get(el));
  el.classList.remove('notify-flash');
  void el.offsetWidth;
  el.classList.add('notify-flash');
  flashTimers.set(
    el,
    setTimeout(() => {
      el.classList.remove('notify-flash');
      flashTimers.delete(el);
    }, FLASH_MS),
  );
}

let inboxFocus = null; // { id, at, flash }：从通知或链接点进来要看的那条待处理
let inboxFocusTimer = null;
// 那一条在「等你处理」里闪 2.5 秒（总览、当前进展都用，挂在带 inbox-item 的那一行上）：
// 页面会重画，闪烁接着上次的进度放，不从头来
function inboxFlash(it) {
  const t = inboxFocus?.id === it.id && inboxFocus.flash ? Date.now() - inboxFocus.at : Infinity;
  return t < FLASH_MS ? { cls: ' notify-flash', style: { animationDelay: `-${t}ms` } } : null;
}
// 总览页和直达链接（followLink）共用：按参数跳到外派任务、待处理、项目视图、报表、会议室或决定记录
async function goTo(target = {}) {
  const shouldFlash = !!target.flash;
  if (target.job) {
    const id = target.job;
    let j = S.jobs.find((x) => x.id === id);
    if (!j) {
      try {
        j = (await api(`/api/jobs/${enc(id)}`)).job;
      } catch {
        return toast('找不到这项外派任务了', true);
      }
    }
    if (j.project && S.projects.some((p) => p.name === j.project)) selectProject(j.project);
    else showPage('project');
    await openJob(id);
    if (shouldFlash) flashTarget($('jobDetail'));
  } else if (target.inbox) {
    // 待处理的那一条：到总览的「等你处理」，展开全文、滚到眼前、闪一下
    const id = target.inbox;
    if (!openInbox().some((it) => it.id === id)) return toast('这一条已经处理过了');
    clearTimeout(inboxFocusTimer);
    inboxFocus = { id, at: Date.now(), flash: shouldFlash };
    inboxOpen.add(id);
    if (page !== 'overview') showPage('overview');
    views.overview?.reveal?.(id);
    if (shouldFlash) {
      inboxFocusTimer = setTimeout(() => {
        if (inboxFocus?.id === id) inboxFocus.flash = false;
        document.querySelectorAll('[data-inbox-id]').forEach((el) => el.dataset.inboxId === id && el.classList.remove('notify-flash'));
      }, FLASH_MS);
    }
  } else if (target.project) {
    const name = target.project;
    if (!S.projects.some((p) => p.name === name)) return toast('找不到这个项目了', true);
    const refreshed = selectProject(name);
    if (['now', 'flow', 'time'].includes(target.view)) showView(target.view);
    if (shouldFlash) flashTarget($('projectView'));
    if (target.task && target.view === 'flow') {
      await refreshed;
      if (page === 'project' && view === 'flow' && current === name) {
        await views.flow?.update?.();
        views.flow?.focus?.(target.task);
      }
    }
  } else if (target.report) {
    const [kind, id] = String(target.report).split('/');
    if (['daily', '7d', 'weekly'].includes(kind) && id) {
      views.report?.open(kind, id);
      if (shouldFlash) flashTarget($('reportView'));
    }
  } else if (target.meeting) {
    views.meeting?.openRoom(target.meeting);
    if (shouldFlash) flashTarget($('meetingView'));
  } else if (target.decision) {
    await views.decisions?.open(target.decision, { flash: shouldFlash });
  } else if (target.overview) {
    showPage('overview');
    if (shouldFlash) flashTarget($('overviewView'));
  }
}

async function followLink() {
  const raw = location.hash.slice(1);
  if (!raw) return;
  window.history.replaceState(null, '', location.pathname + location.search);
  const q = new URLSearchParams(raw);
  const flash = q.get('flash') === '1';
  await refresh();
  if (q.has('overview')) return goTo({ overview: true, flash });
  if (q.has('job')) return goTo({ job: q.get('job'), flash });
  if (q.has('inbox')) return goTo({ inbox: q.get('inbox'), flash });
  if (q.has('project')) return goTo({ project: q.get('project'), view: q.get('view'), task: q.get('task'), flash });
  if (q.has('report')) return goTo({ report: q.get('report'), flash });
  if (q.has('meeting')) return goTo({ meeting: q.get('meeting'), flash });
  if (q.has('decision')) return goTo({ decision: q.get('decision'), flash });
}
window.addEventListener('hashchange', followLink);

// ---------- 启动 ----------
window.addEventListener('DOMContentLoaded', () => {
  // 中控后台重启、页面重新载入过：放回待处理里没发出去的回复、会议室发言框里的字，回到刚才那一页（「记录」页回到刚才的分页），
  // 设置窗口刚才开着就再打开、回到刚才的分页
  const resume = takeResume();
  if (resume) {
    for (const entry of Array.isArray(resume.drafts) ? resume.drafts : []) {
      const [id, text] = Array.isArray(entry) ? entry : [];
      if (typeof id === 'string' && typeof text === 'string' && text.trim()) inboxDrafts.set(id, text);
    }
    views.meeting?.restore?.(resume.meeting);
  }
  if (resume?.page === 'history' && ['calls', 'events', 'skills'].includes(resume.tab)) views.history?.open({ view: resume.tab });
  else if (RESUME_PAGES.includes(resume?.page)) showPage(resume.page);
  else showPage('overview');
  if (resume?.settings) views.settings?.restore?.(resume.settings);
  if (location.hash.slice(1)) followLink();
  else refresh();
  setInterval(() => {
    if (!document.hidden) refresh();
  }, 2000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
});
