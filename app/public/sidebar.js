'use strict';
// 侧边栏前端（B 胶囊）：收起时为贴右边缘的深色小胶囊（有人干活时叠放头像并绕转亮弧、没人干活时淡色呼吸主控头像、底部三家额度小点、左上角橙色待处理数），
// 并按胶囊实际尺寸通知主进程调整收起窗口（旧版未重新打包的 Mac 软件无 zkSidebar.size 时自动退回 18×120 兼容样式）；
// 悬停先探出、120ms 后展开成浮起卡片（正在干活含转动光环与计时、等你处理可直接回复、额度细条与消耗速度）。
// 每 15 秒刷新一次（胶囊头像与正在干活行按差异局部更新，避免重播动效）；所有文字使用 textContent，不拼 innerHTML。
// 中控后台重启后通行码换了（请求回 403）：照 reload-guard.js 问一下 /healthz，后台活着就重新载入页面，回复框里没发出去的字先存进 sessionStorage、载入后放回去。
// 连不上时有旧数据照旧列着，但顶栏写明是几点的旧数据、三块列表变灰、计时停住、不能回复，连上以后 render() 恢复原样。
(() => {
  const TOKEN = document.querySelector('meta[name="zk-token"]')?.content || '';
  const $ = (id) => document.getElementById(id);
  // 是不是在 Windows 上，和 app.js 的 IS_WIN 一样算：后台没填上 data-platform 时看浏览器报的系统，是 Windows 就补填给样式用
  const IS_WIN = ((p) => (/^(mac|win|linux)$/.test(p) ? p === 'win' : /Windows/.test(window.navigator?.userAgent)))(document.documentElement?.dataset?.platform);
  if (IS_WIN) document.documentElement.dataset.platform = 'win';
  const REFRESH_MS = 15000;
  const PEEK_DELAY_MS = 120;
  const LEAVE_DELAY_MS = 180;
  const COLLAPSE_ANIM_MS = 260;

  const root = $('sbRoot');
  const pill = $('sbPill');
  const badge = $('sbBadge');
  const capFaces = $('sbCapFaces');
  const dots = $('sbDots');
  const drawer = $('sbDrawer');
  const card = $('sbCard');
  const summary = $('sbSummary');
  const headFaces = $('sbHeadFaces');
  const workHead = $('sbWorkHead');
  const workCount = $('sbWorkCount');
  const workList = $('sbWorking');
  const waitSec = $('sbWaitSec');
  const waitHead = $('sbWaitHead');
  const waitCount = $('sbWaitCount');
  const waitList = $('sbWaiting');
  const quotaHead = $('sbQuotaHead');
  const quotaList = $('sbQuotas');

  const inApp = !!window.zkSidebar;
  const isLegacy = inApp && typeof window.zkSidebar.size !== 'function';
  if (inApp) root.classList.add('in-app');
  if (isLegacy) root.classList.add('legacy');

  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) sk.startsWith('--') ? el.style.setProperty(sk, sv) : (el.style[sk] = sv);
      } else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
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

  // 额度小字：消耗速度换成「照这速度约 N 分钟用完」或「每小时约 X%」，原始数字放进悬停提示（见 burn-rate.js）
  const rateText = (q, now) => window.zkBurnRate?.burnRateText(q, now) || { text: '', tip: '' };

  // 几点几分（旧数据是几点取到的）
  function clockText(ms) {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function levelLabel(level) {
    return { green: '充足', yellow: '偏高', red: '紧张', gray: '暂无数据' }[level] || '暂无数据';
  }

  function formatElapsed(sinceMs, nowMs = Date.now()) {
    const ms = Number(sinceMs);
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const totalMin = Math.max(0, Math.floor((nowMs - ms) / 60000));
    if (totalMin < 1) return '刚开始';
    const hr = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    if (hr > 0) return min > 0 ? `${hr} 小时 ${min} 分` : `${hr} 小时`;
    return `${min} 分`;
  }

  function friendlyErr(err) {
    const status = err?.status;
    const msg = String(err?.message || '').trim();
    if (!msg || /^请求失败（\d+）$/.test(msg) || !/[\u4e00-\u9fff]/.test(msg)) {
      return status >= 500 ? '中控后台暂时出错，请稍后重试' : '连不上中控后台，请确认中控正在运行后重试';
    }
    return msg;
  }

  function firstChar(name) {
    return Array.from(String(name || '').trim())[0] || '·';
  }

  // ---------- 头像地址校验与裁切（非法地址或加载失败退回职位色首字圆） ----------
  const imgStatus = new Map(); // url → 'loading' | 'ok' | 'err'

  function safeFaceUrl(url) {
    if (typeof url !== 'string') return null;
    if (!url.startsWith('/avatars/')) return null;
    if (/[\\'"\r\n]/.test(url)) return null;
    return url;
  }

  function probeImage(url) {
    if (!url || imgStatus.has(url)) return;
    imgStatus.set(url, 'loading');
    const img = new Image();
    img.onload = () => imgStatus.set(url, 'ok');
    img.onerror = () => {
      imgStatus.set(url, 'err');
      // 连不上时不重画（重画会把旧数据当新的显示），连上以后自然用上首字圆
      if (data && !stale) render(data);
    };
    img.src = url;
  }

  function applyFaceBg(style, face) {
    const url = safeFaceUrl(face?.url);
    if (!url) return false;
    const [size, x = 50, y = 20] = Array.isArray(face.crop) ? face.crop : ['cover', 50, 20];
    style.backgroundImage = `url("${url}")`;
    style.backgroundPosition = `${x}% ${y}%`;
    style.backgroundSize = size === 'cover' ? 'cover' : `${size}% auto`;
    return true;
  }

  function avatarKey(face, name, color) {
    const url = safeFaceUrl(face?.url);
    if (url && imgStatus.get(url) !== 'err') {
      const crop = Array.isArray(face.crop) ? face.crop.join(',') : '';
      return `img:${url}|${crop}`;
    }
    return `fb:${color || '#7b8494'}|${firstChar(name)}`;
  }

  function makeAvatar({ face, name, color, cls = '', title, style = {} }) {
    const url = safeFaceUrl(face?.url);
    if (url && imgStatus.get(url) !== 'err') {
      probeImage(url);
      const st = { ...style };
      if (applyFaceBg(st, face)) {
        return h('span', { class: cls ? `sb-av ${cls}` : 'sb-av', title: title ?? name ?? '', style: st });
      }
    }
    return h('span', {
      class: cls ? `sb-av fallback ${cls}` : 'sb-av fallback',
      title: title ?? name ?? '',
      style: { ...style, '--c': color || '#7b8494' },
      text: firstChar(name),
    });
  }

  function makeWorkAvatar(it) {
    return h(
      'span',
      { class: 'sb-av-work', style: { '--c': it.color || 'var(--sb-accent)' } },
      h('span', { class: 'sb-av-ring', 'aria-hidden': 'true' }, h('i')),
      makeAvatar({ face: it.face, name: it.who, color: it.color, title: it.who }),
    );
  }

  const workerKey = (w) => w.covering ? `stand-in:${w.engine}` : `${w.roleId || w.id}:${w.engine}`;

  function uniqueWorking(list, max) {
    const seen = new Set();
    const out = [];
    for (const it of list || []) {
      const key = workerKey(it);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(it);
      if (out.length >= max) break;
    }
    return out;
  }

  function openInMain(link) {
    state.collapseNow();
    const target = String(link || '');
    if (window.zkSidebar?.open) {
      window.zkSidebar.open(target);
      return;
    }
    const url = target ? `/#${target}` : '/';
    window.open(url, '_blank');
  }

  // ---------- 按胶囊实际大小同步收起窗口 ----------
  let sizeRaf = 0;
  let lastSentSize = '';

  function measureCapsule() {
    const pw = pill.offsetWidth;
    const ph = pill.offsetHeight;
    if (!(pw > 0 && ph > 0)) return null;
    let left = 0;
    let top = 0;
    let right = pw;
    let bottom = ph;
    if (!badge.hidden && badge.offsetWidth > 0 && badge.offsetHeight > 0) {
      left = Math.min(left, badge.offsetLeft);
      top = Math.min(top, badge.offsetTop);
      right = Math.max(right, badge.offsetLeft + badge.offsetWidth);
      bottom = Math.max(bottom, badge.offsetTop + badge.offsetHeight);
    }
    return { width: Math.ceil(right - left), height: Math.ceil(bottom - top) };
  }

  function reportSize() {
    if (typeof window.zkSidebar?.size !== 'function') return;
    if (sizeRaf) cancelAnimationFrame(sizeRaf);
    sizeRaf = requestAnimationFrame(() => {
      sizeRaf = 0;
      const next = measureCapsule();
      if (!next) return;
      const key = `${next.width}x${next.height}`;
      if (key === lastSentSize) return;
      lastSentSize = key;
      window.zkSidebar.size(next);
    });
  }

  // ---------- 展开态实时计时器 ----------
  let tickTimer = null;

  // now：算到哪一刻（连不上时停在最后一次取到数据的时候，不再往上数）
  function updateTimers(now = Date.now()) {
    workList.querySelectorAll('.sb-tm[data-since]').forEach((el) => {
      el.textContent = formatElapsed(Number(el.dataset.since), now);
    });
  }

  function startTick() {
    stopTick();
    updateTimers();
    tickTimer = setInterval(() => updateTimers(), 60000);
  }

  function stopTick() {
    clearInterval(tickTimer);
    tickTimer = null;
  }

  // ---------- 展开与收起状态机 ----------
  let openAnimTimer = null;
  let openedAt = 0;
  let lastFetch = 0;

  // 正在回复框里打字：鼠标移开也先不收起；侧边栏窗口不在前台了（点了别的地方）照常收起
  const typing = () => document.hasFocus() && !!document.activeElement?.closest?.('.sb-reply-row');

  const state = window.zkSidebarState.createSidebarState({
    peekDelayMs: PEEK_DELAY_MS,
    leaveDelayMs: LEAVE_DELAY_MS,
    collapseAnimMs: COLLAPSE_ANIM_MS,
    reducedMotion,
    isHovered: () => drawer.matches(':hover'),
    isTyping: () => typing(),
    onPeekChange: (peeking) => root.classList.toggle('peek', peeking),
    onExpand: () => {
      openedAt = Date.now();
      window.zkSidebar?.expand?.();
      if (!stale) startTick();
      const apply = () => {
        if (!state.isExpanded()) return;
        root.classList.add('expanded');
        root.dataset.state = 'expanded';
        drawer.setAttribute('aria-hidden', 'false');
        if (!reducedMotion()) {
          root.classList.add('opening');
          clearTimeout(openAnimTimer);
          const totalMs = Math.min(1600, Math.max(1200, 80 + drawer.querySelectorAll('.sb-stag').length * 40 + 480));
          openAnimTimer = setTimeout(() => root.classList.remove('opening'), totalMs);
        }
      };
      if (reducedMotion()) apply();
      else requestAnimationFrame(apply);
      if (Date.now() - lastFetch > 3000) refresh();
    },
    onCollapseStart: () => {
      clearTimeout(openAnimTimer);
      stopTick();
      root.classList.remove('expanded', 'opening', 'peek');
      root.dataset.state = 'collapsed';
      drawer.setAttribute('aria-hidden', 'true');
    },
    onCollapseEnd: () => {
      window.zkSidebar?.collapse?.();
    },
  });

  // ---------- 增量渲染状态（减少 15 秒刷新时的整块重建） ----------
  let data = null;
  // 连不上中控后台、下面列的是旧数据时：'offline' 未连接；'wait' 刚重载过还是 403、过一会儿再试；'expired' 页面过期了（连续重载 2 次还是 403）；正常时是空字符串
  let stale = '';
  let prevCapRoles = new Set();
  let lastCapFacesKey = '';
  let lastHeadFacesKey = '';
  let lastWorkEmptyKey = '';
  let lastQuotasKey = '';
  const workNodes = new Map(); // working item id → 行 DOM 引用

  function clearOpeningIfSettled() {
    if (state.isExpanded() && Date.now() > openedAt + 150) root.classList.remove('opening');
  }

  function renderCapFaces(capWorkers, mainFace) {
    const busy = capWorkers.length > 0;
    pill.classList.toggle('busy', busy);
    pill.removeAttribute('title');
    dots.hidden = false;

    if (busy) {
      const key = 'busy:' + capWorkers.map((w) => `${workerKey(w)}=${avatarKey(w.face, w.who, w.color)}`).join(';');
      if (key !== lastCapFacesKey) {
        let popIdx = 0;
        fill(
          capFaces,
          capWorkers.map((w, idx) => {
            const rid = workerKey(w);
            const isNew = !prevCapRoles.has(rid);
            return makeAvatar({
              face: w.face,
              name: w.who,
              color: w.color,
              cls: isNew ? 'pop' : '',
              title: w.who,
              style: { '--i': idx, ...(isNew ? { '--pop-i': popIdx++ } : {}) },
            });
          }),
        );
        prevCapRoles = new Set(capWorkers.map(workerKey));
        lastCapFacesKey = key;
      } else {
        capWorkers.forEach((w, idx) => {
          const el = capFaces.children[idx];
          if (el && el.title !== w.who) el.title = w.who;
        });
      }
      return;
    }

    const idleFace = mainFace.url ? { url: mainFace.url, crop: mainFace.crop } : null;
    const key = 'idle:' + avatarKey(idleFace, mainFace.name, mainFace.color);
    prevCapRoles = new Set();
    if (key !== lastCapFacesKey) {
      fill(
        capFaces,
        makeAvatar({
          face: idleFace,
          name: mainFace.name,
          color: mainFace.color,
          cls: 'idle breathe',
          title: mainFace.name,
        }),
      );
      lastCapFacesKey = key;
    }
  }

  function renderHeadFaces(headWorkers, mainFace) {
    if (headWorkers.length) {
      const key = 'busy:' + headWorkers.map((w) => `${workerKey(w)}=${avatarKey(w.face, w.who, w.color)}`).join(';');
      if (key !== lastHeadFacesKey) {
        fill(
          headFaces,
          headWorkers.map((w) => makeAvatar({ face: w.face, name: w.who, color: w.color, title: w.who })),
        );
        lastHeadFacesKey = key;
      }
      return;
    }
    const idleFace = mainFace.url ? { url: mainFace.url, crop: mainFace.crop } : null;
    const key = 'idle:' + avatarKey(idleFace, mainFace.name, mainFace.color);
    if (key !== lastHeadFacesKey) {
      fill(
        headFaces,
        makeAvatar({
          face: idleFace,
          name: mainFace.name,
          color: mainFace.color,
          cls: 'idle',
          title: mainFace.name,
        }),
      );
      lastHeadFacesKey = key;
    }
  }

  function renderWorking(working, mainFace, stagStart) {
    workCount.textContent = working.length ? String(working.length) : '';
    workCount.hidden = !working.length;
    if (!working.length) {
      workNodes.clear();
      const idleFace = mainFace.url ? { url: mainFace.url, crop: mainFace.crop } : null;
      const key = 'empty:' + avatarKey(idleFace, mainFace.name, mainFace.color);
      if (lastWorkEmptyKey !== key || !workList.firstElementChild?.classList.contains('sb-empty')) {
        fill(
          workList,
          h(
            'div',
            { class: 'sb-empty sb-stag', style: { '--i': stagStart } },
            makeAvatar({
              face: idleFace,
              name: mainFace.name,
              color: mainFace.color,
              cls: 'idle',
              title: mainFace.name,
            }),
            h('span', { text: '现在没人在干活' }),
          ),
        );
        lastWorkEmptyKey = key;
      } else {
        workList.firstElementChild.style.setProperty('--i', stagStart);
      }
      return stagStart + 1;
    }

    lastWorkEmptyKey = '';
    if (workList.firstElementChild?.classList.contains('sb-empty')) workList.replaceChildren();

    const nextIds = new Set(working.map((it) => it.id));
    for (const [id, rec] of workNodes) {
      if (!nextIds.has(id)) {
        rec.row.remove();
        workNodes.delete(id);
      }
    }

    const now = Date.now();
    working.forEach((it, idx) => {
      const avKey = avatarKey(it.face, it.who, it.color);
      let rec = workNodes.get(it.id);
      if (!rec) {
        const workAv = makeWorkAvatar(it);
        const whoEl = h('span', { class: 'sb-who', text: it.who });
        const projEl = h('span', { class: 'sb-proj', text: it.project || '', hidden: !it.project });
        const whatEl = h('span', { class: 'sb-what', text: it.title });
        const tmEl = h('span', { class: 'sb-tm', hidden: true });
        rec = { row: null, workAv, avKey, whoEl, projEl, whatEl, tmEl, link: it.link };
        rec.row = h(
          'button',
          {
            class: 'sb-w-row sb-stag',
            type: 'button',
            onclick: () => openInMain(rec.link),
          },
          workAv,
          h('span', { class: 'sb-w-txt' }, h('span', { class: 'sb-w-top' }, whoEl, projEl), whatEl),
          tmEl,
        );
        workNodes.set(it.id, rec);
      } else if (rec.avKey !== avKey) {
        rec.avKey = avKey;
        rec.workAv.style.setProperty('--c', it.color || 'var(--sb-accent)');
        const oldAv = rec.workAv.querySelector('.sb-av');
        const nextAv = makeAvatar({ face: it.face, name: it.who, color: it.color, title: it.who });
        if (oldAv) oldAv.replaceWith(nextAv);
        else rec.workAv.append(nextAv);
      }

      rec.link = it.link;
      rec.row.style.setProperty('--i', stagStart + idx);
      const nextTip = `${it.who}${it.project ? ' · ' + it.project : ''}：${it.title}`;
      if (rec.row.title !== nextTip) rec.row.title = nextTip;
      if (rec.whoEl.textContent !== it.who) rec.whoEl.textContent = it.who;
      const proj = it.project || '';
      if (rec.projEl.textContent !== proj) rec.projEl.textContent = proj;
      rec.projEl.hidden = !proj;
      if (rec.whatEl.textContent !== it.title) rec.whatEl.textContent = it.title;

      const elapsed = formatElapsed(it.since, now);
      if (elapsed) {
        rec.tmEl.dataset.since = String(it.since);
        rec.tmEl.textContent = elapsed;
        rec.tmEl.hidden = false;
      } else {
        delete rec.tmEl.dataset.since;
        rec.tmEl.textContent = '';
        rec.tmEl.hidden = true;
      }

      // 已经在正确位置时不重插节点，避免转动光环重新从 0 度开始
      const curAtIdx = workList.children[idx];
      if (curAtIdx !== rec.row) workList.insertBefore(rec.row, curAtIdx || null);
    });

    return stagStart + working.length;
  }

  function renderQuotas(quotas, stagStart) {
    // 小字要看离恢复还有多久：说法变了也要重画
    const now = Date.now();
    const rates = quotas.map((q) => (q.off ? { text: '', tip: '' } : rateText(q, now)));
    const key = JSON.stringify([quotas, rates.map((r) => r.text)]);
    if (key !== lastQuotasKey) {
      fill(
        dots,
        quotas.map((q) => {
          if (q.off) {
            const tip = `${q.label} ${q.offText || '已停用'}`;
            return h('span', { class: 'sb-dot off', 'data-engine': q.engine, title: tip, 'aria-label': tip });
          }
          const tip = q.used != null
            ? `${q.label}：已用 ${q.used}%（${levelLabel(q.level)}）`
            : `${q.label}：${q.reset ? '已恢复' : '暂无数据'}`;
          return h('span', { class: `sb-dot ${q.level || 'gray'}`, 'data-engine': q.engine, title: tip, 'aria-label': tip });
        }),
      );
      fill(
        quotaList,
        quotas.map((q, idx) => {
          if (q.off) {
            const tip = `${q.label} ${q.offText || '已停用'}`;
            return h(
              'button',
              { class: 'sb-quota off sb-stag', type: 'button', style: { '--i': stagStart + idx }, title: tip, onclick: () => openInMain('') },
              h('span', { class: 'sb-q-name', text: q.label }),
              h('span', { class: 'sb-q-bar' }, h('i', { class: 'gray', style: { '--v': '0' } })),
              h('span', { class: 'sb-q-pct gray', text: q.offText || '已停用' }),
            );
          }
          const rate = rates[idx];
          const pctText = q.used != null ? `${q.used}%` : q.reset ? '已恢复' : '暂无';
          const ratio = q.used != null ? Math.min(100, Math.max(0, q.used)) / 100 : 0;
          const tip = [
            `${q.label} ${q.shortLabel || '5 小时'}`,
            q.used != null ? `已用 ${q.used}%` : q.reset ? '已恢复' : '暂无数据',
            rate.tip,
          ].filter(Boolean).join(' · ');
          return h(
            'button',
            { class: 'sb-quota sb-stag', type: 'button', style: { '--i': stagStart + idx }, title: tip, onclick: () => openInMain('') },
            h('span', { class: 'sb-q-name', text: q.label }),
            h('span', { class: 'sb-q-bar' }, h('i', { class: q.level || 'gray', style: { '--v': String(ratio) } })),
            h('span', { class: `sb-q-pct ${q.level || 'gray'}`, text: pctText }),
            rate.text ? h('span', { class: 'sb-q-sub', text: rate.text }) : null,
          );
        }),
      );
      lastQuotasKey = key;
    } else {
      [...quotaList.children].forEach((el, idx) => el.style.setProperty('--i', stagStart + idx));
    }
  }

  // 只在拿到新数据时调（refresh 成功）：先把「连不上」的样子恢复原样；重画手上已有的数据用 redraw()
  function render(d) {
    data = d;
    leaveStale();
    clearOpeningIfSettled();
    const quotas = d?.quotas || [];
    const working = d?.working || [];
    const waiting = d?.waiting || [];
    const count = Number(d?.waitingCount ?? waiting.length) || 0;
    const mainFace = d?.mainFace || { url: null, crop: null, name: '项目经理', color: '#7b8494' };

    // 收起态：深色小胶囊
    renderCapFaces(uniqueWorking(working, 3), mainFace);
    const badgeText = count > 99 ? '99+' : String(count);
    if (badge.textContent !== badgeText) badge.textContent = badgeText;
    badge.hidden = count <= 0;
    pill.setAttribute('aria-label', count > 0 ? `展开中控侧边栏，有 ${count} 件事等你处理` : '展开中控侧边栏');

    // 顶栏摘要与头像堆叠
    const nextSummary = working.length || count > 0
      ? [working.length ? `${working.length} 人在干活` : '没人在干活', count > 0 ? `${count} 件等你` : null].filter(Boolean).join(' · ')
      : '都空闲着';
    if (summary.textContent !== nextSummary) summary.textContent = nextSummary;
    renderHeadFaces(uniqueWorking(working, 4), mainFace);

    // 展开态各块按顺序编号（--i），仅展开瞬间依次上浮
    let stag = 0;

    // 1. 正在干活（按 id 复用节点，减少重建）
    workHead.style.setProperty('--i', stag++);
    stag = renderWorking(working, mainFace, stag);

    // 2. 等你处理（没有就整块不显示）
    let waitBase = 0;
    if (waiting.length) {
      waitHead.style.setProperty('--i', stag++);
      waitBase = stag;
      stag += waiting.length;
    }
    renderWaiting(waitBase, true);

    // 3. 额度（同时更新胶囊底部三颗小点）
    quotaHead.style.setProperty('--i', stag++);
    renderQuotas(quotas, stag);

    reportSize();
  }

  // ---------- 等你处理：不带按钮的在这里直接回复 ----------
  // 快捷回复（zk ask --option）点一下就发；「回复…」点开一个小输入框，回车或「发送」发出。都走 /api/inbox/:id/answer。
  // 每 15 秒重画一次：打了一半的字记在 drafts 里，光标重画后放回去；正在用输入法选字时先不重画这一块
  const drafts = new Map(); // 待处理号 → 还没发出去的字
  const sending = new Set(); // 正在发的待处理号
  let replyOpen = null; // 点开了「回复…」的那一条
  let composing = false;
  let toastTimer = null;
  const toastEl = h('div', { class: 'sb-toast', role: 'status', hidden: true });
  card.append(toastEl);

  function showToast(text, err = false) {
    clearTimeout(toastTimer);
    toastEl.textContent = text;
    toastEl.classList.toggle('err', err);
    toastEl.hidden = false;
    toastTimer = setTimeout(() => (toastEl.hidden = true), 7000);
  }

  async function postAnswer(id, answer) {
    const r = await fetch(`/api/inbox/${encodeURIComponent(id)}/answer`, {
      method: 'POST',
      headers: { 'X-ZK-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ answer }),
    });
    let body = {};
    try {
      body = await r.json();
    } catch {}
    if (!r.ok) {
      const fallback = r.status >= 500 ? '中控后台暂时出错，请稍后重试' : '连不上中控后台，请确认中控正在运行后重试';
      throw Object.assign(new Error(body.error || fallback), { status: r.status });
    }
    return body;
  }

  async function sendReply(it, text) {
    const answer = String(text || '').trim();
    if (!answer || sending.has(it.id) || stale) return;
    sending.add(it.id);
    renderWaiting();
    let res = null;
    let err = null;
    try {
      res = await postAnswer(it.id, answer);
    } catch (e) {
      err = e;
    }
    sending.delete(it.id);
    if (err?.status === 403) {
      // 后台重启过、通行码换了：这句没发出去，留在回复框里（点的快捷回复也放进去），页面重新载入后放回去，再发一次就行
      if (!String(drafts.get(it.id) || '').trim()) drafts.set(it.id, answer);
      replyOpen = it.id;
      const how = await onForbidden();
      if (how !== 'reload') renderOffline(how);
      return;
    }
    if (err) {
      showToast(friendlyErr(err), true);
    } else {
      drafts.delete(it.id);
      if (replyOpen === it.id) replyOpen = null;
      // 先从列表里拿掉，再拉一次最新的
      if (data) {
        const waiting = (data.waiting || []).filter((x) => x.id !== it.id);
        data = { ...data, waiting, waitingCount: Math.max(0, (Number(data.waitingCount) || 0) - 1) };
      }
      // 送没送到：后台按发问的对话现在的状态写好了，对话已经关了的用红色
      showToast(res.deliveryText || '已记下', res.delivery === 'offline');
    }
    redraw();
    refresh();
  }

  function waitItem(it, stagIdx) {
    const metaText = [it.project || '通用', it.waitText].filter(Boolean).join(' · ');
    const tip = [it.title, it.waitText].filter(Boolean).join(' · ');
    const head = [
      h('div', { class: 'sb-wait-title', text: it.title }),
      h('div', { class: 'sb-wait-meta', text: metaText }),
    ];
    const stagStyle = stagIdx != null ? { '--i': stagIdx } : undefined;
    // 带按钮的（顶班、继续、撤回…）照旧点开主窗口去点
    if (!it.canReply) {
      return h('button', { class: 'sb-wait sb-stag', type: 'button', style: stagStyle, title: tip, onclick: () => openInMain(it.link) }, ...head);
    }
    // 连不上中控时回复框和快捷回复先禁用（打了一半的字还留在 drafts 里）
    const offTip = stale ? '连上中控后才能回复' : null;
    const busy = sending.has(it.id) || !!stale;
    const open = replyOpen === it.id;
    const chips = (it.options || []).map((o) =>
      h('button', { class: 'sb-chip', type: 'button', text: o, title: offTip || `直接回复「${o}」`, disabled: busy, onclick: () => sendReply(it, o) }),
    );
    const toggle = h('button', {
      class: 'sb-chip ghost',
      type: 'button',
      text: open ? '收起' : '回复…',
      title: offTip,
      'aria-expanded': String(open),
      disabled: busy,
      onclick: () => {
        replyOpen = open ? null : it.id;
        renderWaiting();
        if (!open) replyInput(it.id)?.focus();
      },
    });
    let row = null;
    if (open) {
      const input = h('input', {
        type: 'text',
        placeholder: '写回复，回车发送',
        maxlength: '2000',
        'aria-label': `回复「${it.title}」`,
        'data-reply': it.id,
        title: offTip,
        disabled: busy,
      });
      input.value = drafts.get(it.id) || '';
      const send = h('button', { class: 'sb-send', type: 'button', text: '发送', title: offTip, disabled: busy || !input.value.trim(), onclick: () => sendReply(it, input.value) });
      input.addEventListener('input', () => {
        if (input.value) drafts.set(it.id, input.value);
        else drafts.delete(it.id);
        send.disabled = !input.value.trim();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          // 只收起输入框（字留着），不收起整个侧边栏
          e.stopPropagation();
          replyOpen = null;
          renderWaiting();
          return;
        }
        // 输入法选字时的回车是确认候选字，不是发送
        if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        sendReply(it, input.value);
      });
      input.addEventListener('compositionstart', () => (composing = true));
      input.addEventListener('compositionend', () => (composing = false));
      input.addEventListener('blur', () => (composing = false));
      row = h('div', { class: 'sb-reply-row' }, input, send);
    }
    return h(
      'div',
      { class: 'sb-wait sb-wait-box sb-stag', style: stagStyle },
      h('button', { class: 'sb-wait-open', type: 'button', title: tip, onclick: () => openInMain(it.link) }, ...head),
      // 禁用的按钮有的地方不出悬停提示：外面这一圈也挂上
      h('div', { class: 'sb-reply', title: offTip }, ...chips, toggle, row),
    );
  }

  const replyInput = (id) => [...waitList.querySelectorAll('input[data-reply]')].find((x) => x.dataset.reply === id) || null;

  function renderWaiting(stagBase = null, fromRender = false) {
    if (!fromRender) root.classList.remove('opening');
    const waiting = data?.waiting || [];
    const count = Number(data?.waitingCount ?? waiting.length) || 0;
    waitCount.textContent = String(count);
    waitCount.hidden = count <= 0;
    waitSec.hidden = !waiting.length;
    if (composing && waitList.contains(document.activeElement)) return;
    const a = document.activeElement;
    const focusId = waitList.contains(a) && a.dataset?.reply ? a.dataset.reply : null;
    const sel = focusId ? [a.selectionStart, a.selectionEnd] : null;
    if (!waiting.length) {
      fill(waitList);
      return;
    }
    if (replyOpen && !waiting.some((x) => x.id === replyOpen && x.canReply)) replyOpen = null;
    fill(
      waitList,
      waiting.map((it, idx) => waitItem(it, stagBase != null ? stagBase + idx : null)),
    );
    const el = focusId ? replyInput(focusId) : null;
    if (el) {
      el.focus({ preventScroll: true });
      try {
        el.setSelectionRange(...sel);
      } catch {}
    }
  }

  // 连不上中控后台（kind 'offline'）；刚重新载入过还是 403（'wait'：过 30 秒重试）；
  // 页面过期了（'expired'：连续重新载入 2 次还是 403，不再自动载入）。
  // 有旧数据时照旧列着，但顶栏写明是几点取到的、三块列表变灰变淡、计时停在那一刻、回复框和快捷回复禁用；连上以后 render() 恢复原样
  function renderOffline(kind = 'offline') {
    const head = kind === 'expired' ? '页面过期了，请重新打开中控' : kind === 'wait' ? '中控刚重启过，正在重新连接…' : '未连接到中控后台';
    badge.hidden = true;
    pill.classList.remove('busy');
    pill.setAttribute('title', head);
    pill.setAttribute('aria-label', head);
    dots.hidden = true;
    prevCapRoles = new Set();
    if (lastCapFacesKey !== 'offline') {
      fill(capFaces, h('span', { class: 'sb-av offline', title: head }));
      lastCapFacesKey = 'offline';
    } else {
      capFaces.firstElementChild?.setAttribute('title', head);
    }
    if (!data) {
      summary.textContent = head;
      if (lastHeadFacesKey !== 'offline') {
        fill(headFaces, h('span', { class: 'sb-av offline', title: head }));
        lastHeadFacesKey = 'offline';
      }
      workNodes.clear();
      lastWorkEmptyKey = '';
      lastQuotasKey = '';
      workCount.hidden = true;
      fill(workList, h('div', { class: 'sb-empty', text: '连不上中控后台，请点上方打开中控，或稍后再试' }));
      waitSec.hidden = true;
      fill(quotaList);
    } else {
      const text = lastFetch ? `${head} · 下面是 ${clockText(lastFetch)} 的旧数据` : head;
      summary.textContent = text;
      summary.title = text;
      stale = kind;
      card.classList.add('stale');
      stopTick();
      updateTimers(lastFetch || Date.now());
      renderWaiting();
    }
    reportSize();
  }

  // 连上了：去掉「连不上」的样子（render 开头调），卡片开着就接着计时
  function leaveStale() {
    if (!stale) return;
    stale = '';
    card.classList.remove('stale');
    summary.removeAttribute('title');
    if (state.isExpanded()) startTick();
  }

  // 重画手上已有的数据：连不上时只更新「连不上」的样子，不把旧数据当新的画
  function redraw() {
    if (!data) return;
    if (stale) renderOffline(stale);
    else render(data);
  }

  // ---------- 后台重启后自动重新载入（reload-guard.js） ----------
  // 重新载入前把回复框里没发出去的字、点开了哪一条、卡片开没开着、光标在不在回复框里存进 sessionStorage，载入后放回去
  const RESTORE_KEY = 'zk.sidebar.restore';

  function saveForReload() {
    try {
      const a = document.activeElement;
      sessionStorage.setItem(
        RESTORE_KEY,
        JSON.stringify({
          drafts: [...drafts].filter(([, text]) => String(text || '').trim()),
          open: replyOpen,
          expanded: state.isExpanded(),
          focus: !!(a && waitList.contains(a) && a.dataset?.reply),
        }),
      );
    } catch {}
  }

  function takeSaved() {
    try {
      const raw = sessionStorage.getItem(RESTORE_KEY);
      if (raw == null) return null;
      sessionStorage.removeItem(RESTORE_KEY);
      const saved = JSON.parse(raw);
      return saved && typeof saved === 'object' ? saved : null;
    } catch {
      return null;
    }
  }

  const guard = window.zkReloadGuard?.createReloadGuard({ key: 'zk.sidebar.reloadAt', beforeReload: saveForReload }) || null;
  // 请求回 403：后台活着就重新载入（'reload'），30 秒内刚重新载入过返回 'wait'，连续载入 2 次还是 403 返回 'expired'，连不上返回 'offline'
  const onForbidden = () => (guard ? guard.onForbidden() : Promise.resolve('offline'));

  const restored = takeSaved();
  if (restored) {
    for (const entry of Array.isArray(restored.drafts) ? restored.drafts : []) {
      const [id, text] = Array.isArray(entry) ? entry : [];
      if (typeof id === 'string' && typeof text === 'string' && text.trim()) drafts.set(id, text);
    }
    if (typeof restored.open === 'string') replyOpen = restored.open;
  }

  async function refresh() {
    let r;
    try {
      r = await fetch('/api/sidebar', { headers: { 'X-ZK-Token': TOKEN } });
    } catch {
      renderOffline();
      return;
    }
    // 通行码过期了（后台重启过）：后台活着就重新载入页面；连不上照旧「未连接」，15 秒后再试
    if (r.status === 403) {
      const how = await onForbidden();
      if (how !== 'reload') renderOffline(how);
      return;
    }
    try {
      if (!r.ok) throw new Error(String(r.status));
      const next = await r.json();
      lastFetch = Date.now();
      // 通行码是对的：连续自动重新载入的次数清零
      guard?.ok();
      render(next);
    } catch {
      renderOffline();
    }
  }

  // 收起时的悬停触发区：在 Mac 软件里挂在 #sbRoot（含右边 4px 缝隙，探出不移触发区，且不清 collapseTimer）；
  // 浏览器直接打开预览时挂在胶囊上，避免鼠标划过空白区域误展开。
  if (inApp) {
    root.addEventListener('mouseenter', () => state.rootEnter());
    root.addEventListener('mouseleave', () => state.rootLeave());
  } else {
    pill.addEventListener('mouseenter', () => state.rootEnter());
    pill.addEventListener('mouseleave', () => {
      if (!state.isExpanded()) state.rootLeave();
    });
    root.addEventListener('mouseleave', () => state.rootLeave());
  }
  drawer.addEventListener('mouseenter', () => state.drawerEnter());
  drawer.addEventListener('mouseleave', () => state.drawerLeave());
  pill.addEventListener('click', () => state.expand());
  pill.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      state.expand();
    }
  });
  $('sbOpenMain').addEventListener('click', () => openInMain(''));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.isExpanded()) state.collapseNow();
  });
  // 主进程光标轮询兜底要求收起：打字时不收，收起动画中不清原定时器，已收起时补发一次 collapse 自愈
  window.zkSidebar?.onCollapse?.(() => state.forceCollapse());

  reportSize();
  // 重新载入前卡片开着、光标在回复框里：拿到数据后照原样打开卡片、把光标放回打了一半的字后面
  refresh().finally(() => {
    if (!restored) return;
    if (restored.expanded && !state.isExpanded()) state.expand();
    const el = restored.focus && replyOpen ? replyInput(replyOpen) : null;
    if (!el || el.disabled) return;
    el.focus({ preventScroll: true });
    try {
      el.setSelectionRange(el.value.length, el.value.length);
    } catch {}
  });
  setInterval(refresh, REFRESH_MS);
})();
