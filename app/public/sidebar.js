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

    // 等你处理
    waitCount.textContent = String(count);
    waitCount.hidden = count <= 0;
    if (!waiting.length) {
      fill(waitList, h('div', { class: 'sb-empty', text: '暂无待处理事项' }));
    } else {
      fill(
        waitList,
        waiting.map((it) =>
          h(
            'button',
            {
              class: 'sb-item sb-wait',
              type: 'button',
              title: [it.title, it.waitText].filter(Boolean).join(' · '),
              onclick: () => openInMain(it.link),
            },
            h('div', { class: 'sb-wait-title', text: it.title }),
            h(
              'div',
              { class: 'sb-wait-meta' },
              h('span', { text: it.project || '通用' }),
              it.waitText ? h('span', { class: 'sb-wait-time', text: it.waitText }) : null,
            ),
          ),
        ),
      );
    }
  }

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
      if (drawer.matches(':hover') || pill.matches(':hover')) return;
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
  window.zkSidebar?.onCollapse?.(() => collapseNow());

  refresh();
  setInterval(refresh, REFRESH_MS);
})();
