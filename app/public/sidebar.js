'use strict';
// 侧边栏前端：收起时显示三家额度小圆点和橙色待处理数；鼠标碰到滑出展开，显示在干活的职位、三家额度和消耗速度、等你处理的事。
// 每 15 秒刷新一次；所有文字使用 textContent，不拼 innerHTML。
(() => {
  const TOKEN = document.querySelector('meta[name="zk-token"]')?.content || '';
  const $ = (id) => document.getElementById(id);
  const REFRESH_MS = 15000;
  const LEAVE_DELAY_MS = 180;
  const COLLAPSE_ANIM_MS = 200;

  const root = $('sbRoot');
  const pill = $('sbPill');
  const badge = $('sbBadge');
  const dots = $('sbDots');
  const drawer = $('sbDrawer');
  const summary = $('sbSummary');
  const workCount = $('sbWorkCount');
  const workList = $('sbWorking');
  const quotaList = $('sbQuotas');
  const waitCount = $('sbWaitCount');
  const waitList = $('sbWaiting');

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

  function formatRate(rate) {
    if (rate == null || !Number.isFinite(Number(rate))) return '';
    const n = Number(rate);
    const num = Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
    return `${num}%/小时`;
  }

  function levelLabel(level) {
    return { green: '充足', yellow: '偏高', red: '紧张', gray: '暂无数据' }[level] || '暂无数据';
  }

  function openInMain(link) {
    collapseNow();
    const target = String(link || '');
    if (window.zkSidebar?.open) {
      window.zkSidebar.open(target);
      return;
    }
    const url = target ? `/#${target}` : '/';
    window.open(url, '_blank');
  }

  let data = null;
  let lastFetch = 0;

  function render(d) {
    data = d;
    const quotas = d?.quotas || [];
    const working = d?.working || [];
    const waiting = d?.waiting || [];
    const count = Number(d?.waitingCount ?? waiting.length) || 0;

    // 收起态：橙色角标 + 三家小圆点
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count <= 0;
    pill.classList.toggle('has-wait', count > 0);
    pill.setAttribute('aria-label', count > 0 ? `展开中控侧边栏，有 ${count} 件事等你处理` : '展开中控侧边栏');

    fill(
      dots,
      quotas.map((q) => {
        if (q.off) {
          const tip = `${q.label} 停用`;
          return h('span', { class: 'sb-dot off', 'data-engine': q.engine, title: tip, 'aria-label': tip });
        }
        const tip = q.used != null
          ? `${q.label}：已用 ${q.used}%（${levelLabel(q.level)}）`
          : `${q.label}：${q.reset ? '已恢复' : '暂无数据'}`;
        return h('span', { class: `sb-dot ${q.level || 'gray'}`, 'data-engine': q.engine, title: tip, 'aria-label': tip });
      }),
    );

    // 顶栏状态摘要
    const bits = [];
    if (working.length) bits.push(`${working.length} 位正在干活`);
    if (count > 0) bits.push(`${count} 件等你处理`);
    summary.textContent = bits.length ? bits.join(' · ') : '当前空闲';

    // 在干活的职位
    workCount.textContent = working.length ? String(working.length) : '';
    if (!working.length) {
      fill(workList, h('div', { class: 'sb-empty', text: '现在没人正在干活' }));
    } else {
      fill(
        workList,
        working.map((it) =>
          h(
            'button',
            {
              class: 'sb-item',
              type: 'button',
              title: `${it.who}${it.project ? ' · ' + it.project : ''}：${it.title}`,
              onclick: () => openInMain(it.link),
            },
            h(
              'div',
              { class: 'sb-item-top' },
              h('span', { class: 'sb-role-dot', style: { background: it.color || 'var(--sb-accent)' } }),
              h('span', { class: 'sb-who', text: it.who }),
              it.project ? h('span', { class: 'sb-proj', text: it.project }) : null,
            ),
            h('div', { class: 'sb-what', text: it.title }),
          ),
        ),
      );
    }

    // 三家额度与消耗速度
    fill(
      quotaList,
      quotas.map((q) => {
        if (q.off) {
          const tip = `${q.label} 停用`;
          return h(
            'button',
            { class: 'sb-quota off', type: 'button', title: tip, onclick: () => openInMain('') },
            h(
              'div',
              { class: 'sb-q-top' },
              h('span', { class: 'sb-dot off' }),
              h('span', { class: 'sb-q-name', text: q.label }),
              h('span', { class: 'sb-q-pct gray', text: '停用' }),
            ),
            h('div', { class: 'sb-q-bar' }, h('i', { class: 'gray', style: { width: '0%' } })),
          );
        }
        const rateText = formatRate(q.burnRate);
        const pctText = q.used != null ? `${q.used}%` : q.reset ? '已恢复' : '暂无';
        const width = q.used != null ? `${Math.min(100, Math.max(0, q.used))}%` : '0%';
        const tip = [
          `${q.label} ${q.shortLabel || '5 小时'}`,
          q.used != null ? `已用 ${q.used}%` : q.reset ? '已恢复' : '暂无数据',
          rateText ? `消耗速度 ${rateText}` : '',
        ].filter(Boolean).join(' · ');
        return h(
          'button',
          { class: 'sb-quota', type: 'button', title: tip, onclick: () => openInMain('') },
          h(
            'div',
            { class: 'sb-q-top' },
            h('span', { class: `sb-dot ${q.level || 'gray'}` }),
            h('span', { class: 'sb-q-name', text: q.label }),
            rateText ? h('span', { class: 'sb-q-rate', text: rateText }) : null,
            h('span', { class: `sb-q-pct ${q.level || 'gray'}`, text: pctText }),
          ),
          h('div', { class: 'sb-q-bar' }, h('i', { class: q.level || 'gray', style: { width } })),
        );
      }),
    );

    renderWaiting();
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
  drawer.append(toastEl);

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
    if (!r.ok) throw new Error(body.error || `请求失败（${r.status}）`);
    return body;
  }

  async function sendReply(it, text) {
    const answer = String(text || '').trim();
    if (!answer || sending.has(it.id)) return;
    sending.add(it.id);
    renderWaiting();
    try {
      const res = await postAnswer(it.id, answer);
      drafts.delete(it.id);
      if (replyOpen === it.id) replyOpen = null;
      // 先从列表里拿掉，再拉一次最新的
      if (data) {
        const waiting = (data.waiting || []).filter((x) => x.id !== it.id);
        data = { ...data, waiting, waitingCount: Math.max(0, (Number(data.waitingCount) || 0) - 1) };
      }
      // 送没送到：后台按发问的对话现在的状态写好了，对话已经关了的用红色
      showToast(res.deliveryText || '已记下。', res.delivery === 'offline');
    } catch (e) {
      showToast(e.message, true);
    } finally {
      sending.delete(it.id);
      if (data) render(data);
      refresh();
    }
  }

  function waitItem(it) {
    const tip = [it.title, it.waitText].filter(Boolean).join(' · ');
    const head = [
      h('div', { class: 'sb-wait-title', text: it.title }),
      h(
        'div',
        { class: 'sb-wait-meta' },
        h('span', { text: it.project || '通用' }),
        it.waitText ? h('span', { class: 'sb-wait-time', text: it.waitText }) : null,
      ),
    ];
    // 带按钮的（顶班、继续、推翻…）照旧点开主窗口去点
    if (!it.canReply) {
      return h('button', { class: 'sb-item sb-wait', type: 'button', title: tip, onclick: () => openInMain(it.link) }, ...head);
    }
    const busy = sending.has(it.id);
    const open = replyOpen === it.id;
    const chips = (it.options || []).map((o) =>
      h('button', { class: 'sb-chip', type: 'button', text: o, title: `直接回复「${o}」`, disabled: busy, onclick: () => sendReply(it, o) }),
    );
    const toggle = h('button', {
      class: 'sb-chip ghost',
      type: 'button',
      text: open ? '收起' : '回复…',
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
        disabled: busy,
      });
      input.value = drafts.get(it.id) || '';
      const send = h('button', { class: 'sb-send', type: 'button', text: '发送', disabled: busy || !input.value.trim(), onclick: () => sendReply(it, input.value) });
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
      { class: 'sb-item sb-wait sb-wait-box' },
      h('button', { class: 'sb-wait-open', type: 'button', title: tip, onclick: () => openInMain(it.link) }, ...head),
      h('div', { class: 'sb-reply' }, ...chips, toggle, row),
    );
  }

  const replyInput = (id) => [...waitList.querySelectorAll('input[data-reply]')].find((x) => x.dataset.reply === id) || null;

  function renderWaiting() {
    const waiting = data?.waiting || [];
    const count = Number(data?.waitingCount ?? waiting.length) || 0;
    waitCount.textContent = String(count);
    waitCount.hidden = count <= 0;
    if (composing && waitList.contains(document.activeElement)) return;
    const a = document.activeElement;
    const focusId = waitList.contains(a) && a.dataset?.reply ? a.dataset.reply : null;
    const sel = focusId ? [a.selectionStart, a.selectionEnd] : null;
    if (!waiting.length) {
      fill(waitList, h('div', { class: 'sb-empty', text: '暂无待处理事项' }));
      return;
    }
    if (replyOpen && !waiting.some((x) => x.id === replyOpen && x.canReply)) replyOpen = null;
    fill(waitList, waiting.map(waitItem));
    const el = focusId ? replyInput(focusId) : null;
    if (el) {
      el.focus({ preventScroll: true });
      try {
        el.setSelectionRange(...sel);
      } catch {}
    }
  }

  // 正在回复框里打字：鼠标移开也先不收起；侧边栏窗口不在前台了（点了别的地方）照常收起
  const typing = () => document.hasFocus() && !!document.activeElement?.closest?.('.sb-reply-row');

  function renderOffline() {
    summary.textContent = '未连接到中控后台';
    badge.hidden = true;
    pill.classList.remove('has-wait');
    dots.querySelectorAll('.sb-dot').forEach((d) => (d.className = 'sb-dot gray'));
    if (!data) {
      fill(workList, h('div', { class: 'sb-empty', text: '等待中控后台响应…' }));
      fill(waitList, h('div', { class: 'sb-empty', text: '暂无数据' }));
    }
  }

  async function refresh() {
    try {
      const r = await fetch('/api/sidebar', { headers: { 'X-ZK-Token': TOKEN } });
      if (!r.ok) throw new Error(String(r.status));
      const next = await r.json();
      lastFetch = Date.now();
      render(next);
    } catch {
      renderOffline();
    }
  }

  // ---------- 展开与收起 ----------
  let expanded = false;
  let leaveTimer = null;
  let collapseTimer = null;

  function expand() {
    clearTimeout(leaveTimer);
    clearTimeout(collapseTimer);
    if (expanded) return;
    expanded = true;
    window.zkSidebar?.expand?.();
    const apply = () => {
      if (!expanded) return;
      root.classList.add('expanded');
      root.dataset.state = 'expanded';
      drawer.setAttribute('aria-hidden', 'false');
    };
    if (reducedMotion()) apply();
    else requestAnimationFrame(apply);
    if (Date.now() - lastFetch > 3000) refresh();
  }

  function collapseNow() {
    clearTimeout(leaveTimer);
    clearTimeout(collapseTimer);
    if (!expanded) return;
    expanded = false;
    root.classList.remove('expanded');
    root.dataset.state = 'collapsed';
    drawer.setAttribute('aria-hidden', 'true');
    const shrink = () => {
      if (!expanded) window.zkSidebar?.collapse?.();
    };
    if (reducedMotion()) shrink();
    else collapseTimer = setTimeout(shrink, COLLAPSE_ANIM_MS);
  }

  function scheduleCollapse() {
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => {
      if (drawer.matches(':hover') || pill.matches(':hover') || typing()) return;
      collapseNow();
    }, LEAVE_DELAY_MS);
  }

  pill.addEventListener('mouseenter', expand);
  drawer.addEventListener('mouseenter', () => {
    clearTimeout(leaveTimer);
    clearTimeout(collapseTimer);
    if (!expanded) expand();
  });
  pill.addEventListener('mouseleave', scheduleCollapse);
  drawer.addEventListener('mouseleave', scheduleCollapse);
  root.addEventListener('mouseleave', scheduleCollapse);
  pill.addEventListener('click', expand);
  pill.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      expand();
    }
  });
  $('sbOpenMain').addEventListener('click', () => openInMain(''));
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && expanded) collapseNow();
  });
  // 主窗口那边发现鼠标在侧边栏外面时也会让它收起：在回复框里打字时先不收
  window.zkSidebar?.onCollapse?.(() => {
    if (!typing()) collapseNow();
  });

  refresh();
  setInterval(refresh, REFRESH_MS);
})();
