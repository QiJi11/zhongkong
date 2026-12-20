'use strict';
// 报表页：首席财务官的日报、最近 7 天报告（以及已生成的旧周报）。数字和图表全来自后台算好的报表文件，文字来自首席财务官和文案高手。
// 只在打开报表页、切换报表、翻期时请求接口；正在整理的那一期每 10 秒再读一次，还没有报表时每 30 秒看一次有没有新出的。
// 来自后台、模型的文字一律用 textContent（h() 的 text）放进页面；图表的 SVG 按容器实际宽度画，宽度变了就重画。
(() => {
  const NS = 'http://www.w3.org/2000/svg';
  const BUSY = new Set(['computing', 'cfo', 'copy']);
  const MOODS = { 轻松: 'easy', 平稳: 'calm', 忙碌: 'busy', 心疼: 'ouch' };
  // 图表里三家工具的顺序和配色固定（配色在 report.css 的 --rp-claude 等变量里，深浅色各一组）
  const ENGS = Object.entries(ENGINE_NAME);
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const K = {
    daily: { prev: '前一天', next: '后一天', cmp: '前一天', word: '当日', emptyMain: '还没有日报', emptySub: '每天早上会自动整理前一天的用量，明早再来看。' },
    '7d': { prev: '前一期', next: '后一期', cmp: '前 7 天', word: '这 7 天', emptyMain: '还没有最近 7 天报告', emptySub: '每天早上会自动整理最近 7 天的用量，明早再来看。' },
    weekly: { prev: '上一周', next: '下一周', cmp: '上周', word: '本周', emptyMain: '还没有旧周报', emptySub: '以前生成过的周报会保留在这里，新的已改为每天出的「最近 7 天」。' },
  };

  const st = {
    kind: 'daily',
    lists: { daily: null, '7d': null, weekly: null }, // null 读取中 / { items } / { err }
    pos: { daily: null, '7d': null, weekly: null }, // 正在看的那一期
    reports: new Map(), // 'daily/2026-11-30' → { r } / { missing: true } / { err }
    reads: new Map(), // 只接收每期最后发出的读取请求，补写前发出的旧请求不能盖回失败状态
    sending: new Set(), // 按期记住还没收到答复的补写请求，翻期和重进页面也保留
    polled: 0,
  };
  let observers = [];

  // ---------- 小工具 ----------
  const pad = (n) => String(n).padStart(2, '0');
  const keyOf = (kind, id) => `${kind}/${id}`;
  // ≥ 1 万写「128.4 万」，否则整数加千分位
  const fmt = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万` : Math.round(n || 0).toLocaleString('zh-CN'));
  // 财务官/文案高手写的文字：5 位及以上裸整数按卡片口径换成「17.2 万」，补齐中文与数字/英文名之间的空格
  function polishCopy(text) {
    if (typeof text !== 'string' || !text) return text == null ? '' : String(text);
    // 旧报表里的工具名也要补空格，保留当时的原文。
    return text
      .replace(/(?<![A-Za-z0-9_.\-:])[1-9]\d{4,}(?![A-Za-z0-9_.\-:%％年月日点万亿])(?!\s+[万亿%％])/g, (m) => fmt(Number(m)))
      .replace(/([\u4e00-\u9fff])(Claude Code|Codex|Antigravity|Claude|Gemini)(?![A-Za-z])/g, '$1 $2')
      .replace(/(?<![A-Za-z])(Claude Code|Codex|Antigravity|Claude|Gemini)([\u4e00-\u9fff])/g, '$1 $2')
      .replace(/([\u4e00-\u9fff])(\d)/g, '$1 $2')
      .replace(/(\d[%％]?)([\u4e00-\u9fff])/g, '$1 $2');
  }
  function friendlyErr(err) {
    const status = err?.status;
    const msg = String(err?.message || '').trim();
    if (!msg || /^请求失败（\d+）$/.test(msg) || !/[\u4e00-\u9fff]/.test(msg)) {
      return status >= 500 ? '中控后台暂时出错，请稍后重试' : '连不上中控后台，请确认中控正在运行后重试';
    }
    return msg;
  }
  // 数字大、单位小
  function numEl(n) {
    if (n < 10000) return [fmt(n)];
    return [(n / 10000).toFixed(1), h('small', { text: ' 万' })];
  }
  const pctText = (x) => (x > 0 && x < 1 ? '< 1%' : `${Math.round(x)}%`);
  const thisYear = () => new Date().getFullYear();
  function md(t, withYear) {
    const d = new Date(t);
    const s = `${d.getMonth() + 1}月${d.getDate()}日`;
    return withYear ? `${d.getFullYear()}年${s}` : s;
  }
  // 这一期的日期：日报「11月30日」，周报「11月23日 – 11月29日」（不是今年的带上年份）
  function rangeText(kind, from, to) {
    const y = new Date(from).getFullYear() !== thisYear();
    return kind === 'daily' ? md(from, y) : `${md(from, y)} – ${md(to - 1)}`;
  }
  function rel(kind, from, to) {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    if (kind === 'daily') {
      d.setDate(d.getDate() - 1);
      return new Date(from).setHours(0, 0, 0, 0) === d.getTime() ? '昨天' : '';
    }
    if (kind === '7d') {
      return to != null && new Date(to).setHours(0, 0, 0, 0) === d.getTime() ? '最近 7 天' : '';
    }
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7) - 7);
    return new Date(from).setHours(0, 0, 0, 0) === d.getTime() ? '上周' : '';
  }
  const periodLabel = (kind, from, to) => rangeText(kind, from, to) + (rel(kind, from, to) ? `（${rel(kind, from, to)}）` : '');

  let ctx2d = null;
  function textW(s, size = 11) {
    ctx2d ||= document.createElement('canvas').getContext('2d');
    ctx2d.font = `${size}px ${getComputedStyle(document.body).fontFamily}`;
    return ctx2d.measureText(s).width;
  }
  function sv(tag, attrs = {}, text) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
    if (text != null) el.textContent = text;
    return el;
  }
  // 柱子：顶端圆角、底边方
  function topRound(x, y, w, hh, r) {
    r = Math.min(r, hh, w / 2);
    if (r <= 0) return `M${x},${y}h${w}v${hh}h${-w}Z`;
    return `M${x},${y + hh}V${y + r}A${r},${r} 0 0 1 ${x + r},${y}H${x + w - r}A${r},${r} 0 0 1 ${x + w},${y + r}V${y + hh}Z`;
  }
  // 纵轴：取整的刻度；顶上到了 1 万就整根轴都用「万」
  function niceScale(max, n = 4) {
    if (!(max > 0)) return { top: 1, step: 1 };
    const raw = max / n;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const f = raw / mag;
    const step = Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag);
    return { top: Math.ceil(max / step) * step, step };
  }
  const axisText = (v, wan) => (v === 0 ? '0' : wan ? `${parseFloat((v / 10000).toFixed(2))} 万` : v.toLocaleString('zh-CN'));

  // 图表容器：量到实际宽度才画，宽度变了重画
  function chartHost(draw, cls = '') {
    const host = h('div', { class: `rp-chart ${cls}` });
    let lastW = 0;
    let raf = 0;
    const ro = new ResizeObserver((entries) => {
      const w = Math.floor(entries[0].contentRect.width);
      if (!w || w === lastW) return;
      lastW = w;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => draw(host, w));
    });
    ro.observe(host);
    observers.push(ro);
    return host;
  }
  // 悬停提示：值在前、名字在后；短线做图例
  function tipRow(key, name, value, note) {
    return h('div', { class: 'row' }, h('i', { style: { '--c': key ? `var(--rp-${key})` : 'transparent' } }), h('span', { text: name }), h('b', { text: value }), note ? h('small', { text: note }) : null);
  }
  function placeTip(tip, kids, x, side, y, W, H) {
    fill(tip, kids.flat(Infinity));
    tip.hidden = false;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = x + side + 6;
    if (left + tw > W) left = x - side - 6 - tw;
    tip.style.left = Math.max(0, left) + 'px';
    tip.style.top = Math.max(0, Math.min(y, H - th)) + 'px';
  }

  // ---------- 图 1：各时段用量 / 每天用量（堆叠柱） ----------
  function drawColumns(host, W, r) {
    const kind = r.kind;
    const rows = r.series || [];
    const n = rows.length;
    const tot = rows.map((b) => ENGS.reduce((s, [k]) => s + (b[k] || 0), 0));
    const sc = niceScale(Math.max(0, ...tot));
    const wan = sc.top >= 10000;
    const ticks = [];
    for (let v = 0; v <= sc.top + 1e-6; v += sc.step) ticks.push(v);
    const padL = Math.ceil(Math.max(...ticks.map((v) => textW(axisText(v, wan))))) + 10;
    const padR = 2;
    const padT = 8;
    const plotH = 190;
    const axisH = kind === 'daily' ? 24 : 40;
    const H = padT + plotH + axisH;
    const plotW = Math.max(40, W - padL - padR);
    const band = plotW / n;
    const bw = Math.max(3, Math.min(24, band * (n > 12 ? 0.62 : 0.42)));
    const y = (v) => padT + plotH - (v / sc.top) * plotH;
    const title = kind === 'daily' ? '各时段用量' : '每天用量';
    const svg = sv('svg', { class: 'rp-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, tabindex: '0', role: 'img', 'aria-label': `${title}图，按左右方向键逐个查看` });

    for (const v of ticks) {
      const yy = Math.round(y(v)) + 0.5;
      svg.append(sv('line', { class: v === 0 ? 'base' : 'grid', x1: padL, x2: W - padR, y1: yy, y2: yy }));
      svg.append(sv('text', { x: padL - 8, y: yy, 'text-anchor': 'end', 'dominant-baseline': 'middle' }, axisText(v, wan)));
    }

    // 柱子：自下而上 Claude Code、Codex、Antigravity，段与段之间留 2px 底色缝，最上面一段顶端圆角
    const cols = rows.map((b, i) => {
      const g = sv('g', { class: 'rp-col' });
      const x = padL + band * i + (band - bw) / 2;
      const segs = [];
      let acc = 0;
      for (const [k] of ENGS) {
        const v = b[k] || 0;
        if (v <= 0) continue;
        const yb = y(acc) - (segs.length ? 2 : 0);
        acc += v;
        const yt = y(acc);
        if (yb - yt >= 0.5) segs.push({ k, yt, hh: yb - yt });
      }
      segs.forEach((s, j) => g.append(sv('path', { class: `rp-f-${s.k}`, d: topRound(x, s.yt, bw, s.hh, j === segs.length - 1 ? 4 : 0) })));
      svg.append(g);
      return g;
    });

    // 横轴：日报每 3 小时一个刻度（太挤就 6 小时），周报写周几和日期
    const every = band * 3 >= 40 ? 3 : 6;
    rows.forEach((b, i) => {
      const d = new Date(b.t);
      const cx = padL + band * i + band / 2;
      if (kind === 'daily') {
        if (i % every === 0) svg.append(sv('text', { x: cx, y: padT + plotH + 16, 'text-anchor': 'middle' }, `${pad(d.getHours())}:00`));
      } else {
        svg.append(sv('text', { x: cx, y: padT + plotH + 16, 'text-anchor': 'middle' }, WEEK[d.getDay()]));
        svg.append(sv('text', { x: cx, y: padT + plotH + 31, 'text-anchor': 'middle', class: 'sub' }, band >= 64 ? md(b.t) : `${d.getDate()}日`));
      }
    });

    const tip = h('div', { class: 'rp-tip', hidden: true });
    let hot = null;
    function setHot(i) {
      hot = i;
      svg.classList.toggle('has-hot', i != null);
      cols.forEach((g, j) => g.classList.toggle('hot', j === i));
      if (i == null) return (tip.hidden = true);
      const b = rows[i];
      const d = new Date(b.t);
      const head = kind === 'daily' ? `${pad(d.getHours())}:00–${pad(d.getHours() + 1)}:00` : `${md(b.t)} ${WEEK[d.getDay()]}`;
      placeTip(tip, [h('div', { class: 't', text: head }), ENGS.map(([k, name]) => tipRow(k, name, fmt(b[k] || 0))), h('div', { class: 'row sum' }, h('i'), h('span', { text: '合计' }), h('b', { text: fmt(tot[i]) }))], padL + band * i + band / 2, bw / 2 + 4, Math.min(y(tot[i]), padT + plotH - 60) - 8, W, H);
    }
    // 命中区是整条竖带（比柱子宽、连着横轴），不用对准柱子
    rows.forEach((_, i) => {
      const hit = sv('rect', { class: 'rp-hit', x: padL + band * i, y: 0, width: band, height: H });
      hit.addEventListener('pointerenter', () => setHot(i));
      svg.append(hit);
    });
    svg.addEventListener('pointerleave', () => setHot(null));
    svg.addEventListener('focus', () => setHot(hot ?? tot.indexOf(Math.max(...tot))));
    svg.addEventListener('blur', () => setHot(null));
    svg.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      setHot(Math.max(0, Math.min(n - 1, (hot ?? 0) + (e.key === 'ArrowLeft' ? -1 : 1))));
    });
    fill(host, svg, tip);
  }

  // ---------- 图 4：额度变化（拆成 5 小时额度、7 天额度两张，每家一条线，恢复时间画竖虚线） ----------
  function quotaWindowLines(r, win) {
    const q = r.quota || {};
    const isShort = win === 'short';
    const mk = (key, src, field, resetField, lab) => {
      const samples = src?.samples || [];
      const pts = samples.filter((s) => s[field] != null).map((s) => ({ t: s.t, v: s[field] })).sort((x, z) => x.t - z.t);
      const resets = Array.isArray(src?.[resetField]) ? src[resetField] : [];
      return { key, name: ENGINE_NAME[key], lab, pts, resets };
    };
    const out = [
      mk('claude', q.claude, isShort ? 'five' : 'seven', isShort ? 'fiveResets' : 'sevenResets', isShort ? '5 小时' : '7 天'),
      mk('codex', q.codex, isShort ? 'short' : 'long', isShort ? 'shortResets' : 'longResets', isShort ? q.codex?.shortLabel || '5 小时' : q.codex?.longLabel || '7 天'),
    ];
    if (q.gemini?.samples?.length) {
      out.push(mk('gemini', q.gemini, isShort ? 'short' : 'long', isShort ? 'shortResets' : 'longResets', isShort ? q.gemini?.shortLabel || '5 小时' : q.gemini?.longLabel || '7 天'));
    }
    return out;
  }
  function resetLabel(rt, kind, win) {
    const d = new Date(rt);
    if (kind !== 'daily' && win === 'long') return `${d.getMonth() + 1}月${d.getDate()}日恢复`;
    return `${pad(d.getHours())}:${pad(d.getMinutes())} 恢复`;
  }
  function drawQuota(host, W, r, lines, win) {
    const kind = r.kind;
    const padT = 28;
    const plotH = 146;
    const axisH = kind === 'daily' ? 24 : 40;
    const padL = Math.ceil(textW('100%')) + 10;
    const padR = 14;
    const H = padT + plotH + axisH;
    const plotW = Math.max(40, W - padL - padR);
    const span = r.to - r.from;
    const x = (t) => padL + ((t - r.from) / span) * plotW;
    const y = (v) => padT + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH;
    const title = win === 'short' ? '5 小时额度' : '7 天额度';
    const svg = sv('svg', { class: 'rp-svg', width: W, height: H, viewBox: `0 0 ${W} ${H}`, tabindex: '0', role: 'img', 'aria-label': `${title}变化图，按左右方向键逐个查看` });

    for (const v of [0, 25, 50, 75, 100]) {
      const yy = Math.round(y(v)) + 0.5;
      svg.append(sv('line', { class: v === 0 ? 'base' : 'grid', x1: padL, x2: W - padR, y1: yy, y2: yy }));
      svg.append(sv('text', { x: padL - 8, y: yy, 'text-anchor': 'end', 'dominant-baseline': 'middle' }, `${v}%`));
    }
    if (kind === 'daily') {
      const every = plotW / 8 >= 44 ? 3 : 6;
      for (let hr = 0; hr < 24; hr += every) {
        const d = new Date(r.from);
        d.setHours(hr);
        svg.append(sv('text', { x: x(d.getTime()), y: padT + plotH + 16, 'text-anchor': 'middle' }, `${pad(hr)}:00`));
      }
    } else {
      const band = plotW / 7;
      for (let i = 0; i < 7; i++) {
        const a = new Date(r.from);
        a.setDate(a.getDate() + i);
        const b = new Date(a);
        b.setDate(b.getDate() + 1);
        const cx = (x(a.getTime()) + x(b.getTime())) / 2;
        svg.append(sv('text', { x: cx, y: padT + plotH + 16, 'text-anchor': 'middle' }, WEEK[a.getDay()]));
        svg.append(sv('text', { x: cx, y: padT + plotH + 31, 'text-anchor': 'middle', class: 'sub' }, band >= 64 ? md(a.getTime()) : `${a.getDate()}日`));
      }
    }

    // 恢复时间：竖虚线 + 标签（「HH:MM 恢复」或「12月3日恢复」），自动避开重叠
    const labels = [];
    const hitLabel = (cx, yy, tw) => labels.some((b) => Math.abs(b.x - cx) < (b.w + tw) / 2 + 6 && Math.abs(b.y - yy) < 13);
    const resets = lines
      .flatMap((l) => (l.resets || []).filter((rt) => rt >= r.from && rt < r.to).map((rt) => ({ key: l.key, name: l.name, rt })))
      .sort((a, b) => a.rt - b.rt);
    for (const m of resets) {
      const rx = Math.round(x(m.rt)) + 0.5;
      const d = new Date(m.rt);
      const ln = sv('line', { class: `rp-reset rp-s-${m.key}`, x1: rx, x2: rx, y1: padT, y2: padT + plotH });
      ln.append(sv('title', {}, `${m.name} ${md(m.rt)} ${pad(d.getHours())}:${pad(d.getMinutes())} 恢复`));
      svg.append(ln);
      const text = resetLabel(m.rt, kind, win);
      const tw = textW(text, 10.5);
      const cx = Math.max(padL + tw / 2, Math.min(W - padR - tw / 2, rx));
      let ty = padT - 7;
      if (hitLabel(cx, ty, tw)) ty = padT + 11;
      if (!hitLabel(cx, ty, tw)) {
        labels.push({ x: cx, y: ty, w: tw });
        svg.append(sv('text', { class: `reset rp-t-${m.key}`, x: cx, y: ty, 'text-anchor': 'middle', 'dominant-baseline': 'auto' }, text));
      }
    }

    // 线、末端圆点、最高点
    for (const l of lines) {
      if (!l.pts.length) continue;
      svg.append(sv('path', { class: `rp-ln rp-s-${l.key}`, d: l.pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('') }));
      const last = l.pts.at(-1);
      const peak = l.pts.reduce((m, p) => (p.v > m.v ? p : m), l.pts[0]);
      if (peak !== last) svg.append(sv('circle', { class: `rp-dot rp-f-${l.key}`, cx: x(peak.t), cy: y(peak.v), r: 4 }));
      svg.append(sv('circle', { class: `rp-dot rp-f-${l.key}`, cx: x(last.t), cy: y(last.v), r: 4 }));
      // 最高点的字写在点上方；和别的字撞了就改写在点下方
      const text = `${l.name} 最高 ${Math.round(peak.v)}%`;
      const tw = textW(text);
      const cx = Math.max(padL + tw / 2, Math.min(W - padR - tw / 2, x(peak.t)));
      let ty = y(peak.v) - 10;
      if (hitLabel(cx, ty, tw)) ty = y(peak.v) + 18;
      if (hitLabel(cx, ty, tw)) ty = Math.max(12, Math.min(...labels.map((b) => b.y)) - 14);
      labels.push({ x: cx, y: ty, w: tw });
      svg.append(sv('text', { class: 'peak', x: cx, y: ty, 'text-anchor': 'middle', 'dominant-baseline': 'auto' }, text));
    }

    // 悬停：竖线吸到最近的采样时间，提示里各家都列
    const times = [...new Set(lines.flatMap((l) => l.pts.map((p) => p.t)))].sort((a, b) => a - b);
    const TOL = 75 * 60000;
    const near = (l, t) => {
      let best = null;
      for (const p of l.pts) if (Math.abs(p.t - t) <= TOL && (!best || Math.abs(p.t - t) < Math.abs(best.t - t))) best = p;
      return best;
    };
    const cross = sv('line', { class: 'rp-cross', y1: padT, y2: padT + plotH, visibility: 'hidden' });
    const hov = lines.map((l) => sv('circle', { class: `rp-dot rp-f-${l.key}`, r: 4, visibility: 'hidden' }));
    svg.append(cross, ...hov);
    const tip = h('div', { class: 'rp-tip', hidden: true });
    let hot = null;
    function setHot(i) {
      hot = i;
      const off = i == null;
      cross.setAttribute('visibility', off ? 'hidden' : 'visible');
      if (off) {
        hov.forEach((c) => c.setAttribute('visibility', 'hidden'));
        return (tip.hidden = true);
      }
      const t = times[i];
      const cx = Math.round(x(t)) + 0.5;
      cross.setAttribute('x1', cx);
      cross.setAttribute('x2', cx);
      const d = new Date(t);
      const head = `${kind !== 'daily' ? `${md(t)} ${WEEK[d.getDay()]} ` : ''}${pad(d.getHours())}:${pad(d.getMinutes())}`;
      const rows = lines.map((l, j) => {
        const p = near(l, t);
        hov[j].setAttribute('visibility', p ? 'visible' : 'hidden');
        if (p) {
          hov[j].setAttribute('cx', x(p.t));
          hov[j].setAttribute('cy', y(p.v));
        }
        return tipRow(l.key, `${l.name} ${l.lab}`, p ? `${Math.round(p.v)}%` : '未记录', null);
      });
      placeTip(tip, [h('div', { class: 't', text: head }), rows], cx, 4, padT, W, H);
    }
    if (times.length) {
      const hit = sv('rect', { class: 'rp-hit', x: padL - 6, y: 0, width: plotW + 12, height: H });
      hit.addEventListener('pointermove', (e) => {
        const box = svg.getBoundingClientRect();
        const t = r.from + ((e.clientX - box.left - padL) / plotW) * span;
        let best = 0;
        times.forEach((tt, i) => Math.abs(tt - t) < Math.abs(times[best] - t) && (best = i));
        if (best !== hot) setHot(best);
      });
      svg.append(hit);
      svg.addEventListener('pointerleave', () => setHot(null));
      svg.addEventListener('focus', () => setHot(hot ?? times.length - 1));
      svg.addEventListener('blur', () => setHot(null));
      svg.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        setHot(Math.max(0, Math.min(times.length - 1, (hot ?? times.length - 1) + (e.key === 'ArrowLeft' ? -1 : 1))));
      });
    }
    fill(host, svg, tip);
  }

  // ---------- 图 2、3：各职位占比 / 各项目占比（横向条形，一个颜色） ----------
  function hbars(items, nameOf, faceOf) {
    const all = items.filter((x) => x.total > 0);
    const sum = all.reduce((s, x) => s + x.total, 0);
    const rows = all.length > 6 ? [...all.slice(0, 5), { other: true, total: all.slice(5).reduce((s, x) => s + x.total, 0) }] : all;
    const max = Math.max(...rows.map((x) => x.total));
    return h(
      'ul',
      { class: 'rp-hbars' },
      rows.map((it) => {
        const name = it.other ? '其他' : nameOf(it);
        const share = pctText((it.total / sum) * 100);
        return h(
          'li',
          { class: 'rp-hb', title: `${name}：${share}，${fmt(it.total)}` },
          h('div', { class: 'rp-hb-name' }, faceOf ? (it.other ? h('span', { class: 'av rp-av-blank' }) : faceOf(it)) : null, h('span', { text: name })),
          h('div', { class: 'rp-hb-track' }, h('i', { style: { width: `calc((100% - var(--rp-val-w)) * ${(it.total / max).toFixed(4)})` } }), h('span', { class: 'rp-hb-val' }, h('b', { text: share }), h('small', { text: fmt(it.total) }))),
        );
      }),
    );
  }
  function roleName(it) {
    const r = it.id ? roleById(it.id) : null;
    return r?.main ? '主控' : r?.name || it.name || '';
  }
  function roleFace(it) {
    const r = it.id ? roleById(it.id) : null;
    return avatar(r, '', r?.name || it.name || '');
  }

  // ---------- 报表的各块 ----------
  const copyOf = (r) => (r.status === 'done' ? r.copy : null);
  function caption(r, key) {
    const t = copyOf(r)?.captions?.[key];
    return t ? h('p', { class: 'rp-cap', text: polishCopy(t) }) : null;
  }
  function card(title, extra, ...kids) {
    return h('section', { class: 'rp-card' }, h('div', { class: 'rp-card-h' }, h('h3', { text: title }), extra), ...kids);
  }
  function legend(items) {
    return h(
      'div',
      { class: 'rp-legend' },
      items.map(([key, name, line]) =>
        h(
          'span',
          {},
          h('i', { class: line === 'dash' ? 'dash' : line ? 'ln' : '', style: { '--c': key === 'reset' ? 'var(--ink3)' : `var(--rp-${key})` } }),
          name,
        ),
      ),
    );
  }
  function moodTag(mood) {
    return MOODS[mood] ? h('span', { class: `rp-mood m-${MOODS[mood]}`, text: mood }) : null;
  }

  function headCard(r) {
    const range = rangeText(r.kind, r.from, r.to);
    const c = copyOf(r);
    let title;
    let sub = null;
    let mood = null;
    if (BUSY.has(r.status)) {
      if (r.kind === 'daily') title = `正在整理 ${range} 日报…`;
      else if (r.kind === '7d') title = `正在整理 ${range} 最近 7 天报告…`;
      else title = rel(r.kind, r.from, r.to) ? '正在整理上周周报…' : `正在整理 ${range} 周报…`;
      sub = '算好后会自动显示，稍等片刻。';
    } else if (c) {
      title = polishCopy(c.headline);
      sub = c.joke ? polishCopy(c.joke) : null;
      mood = c.mood;
    } else {
      title = `${range} 用量汇总`;
      mood = r.cfo?.mood;
    }
    return h('section', { class: 'rp-head' + (BUSY.has(r.status) ? ' busy' : '') }, moodTag(mood), h('div', { class: 'rp-head-t' }, h('h2', { text: title }), sub ? h('p', { text: sub }) : null));
  }

  function tile(label, value, sub, tip) {
    return h('div', { class: 'rp-tile', title: tip }, h('div', { class: 'rp-tile-l', text: label }), h('div', { class: 'rp-tile-v' }, value), sub ? h('div', { class: 'rp-tile-s', text: sub }) : null);
  }
  function tiles(r) {
    const n = r.numbers;
    const k = K[r.kind];
    let cmp;
    if (n.prevTotal == null) cmp = `暂无${k.cmp}数据`;
    else if (n.prevTotal === 0) cmp = `${k.cmp}休市`;
    else {
      const d = ((n.total - n.prevTotal) / n.prevTotal) * 100;
      cmp = Math.abs(d) <= 2 ? `和${k.cmp}差不多` : `比${k.cmp} ${d > 0 ? '+' : '-'}${Math.round(Math.abs(d))}%`;
    }
    const cacheV = n.cacheRate == null ? '—' : `${Math.round(n.cacheRate * 100)}%`;
    const cacheS = n.cacheRate == null || !n.cached ? '暂无缓存记录' : `少算了 ${fmt(n.cached)}`;
    const ctxV = n.ctxHigh || n.compacted ? ['偏高 ', h('b', { text: String(n.ctxHigh || 0) }), ' 次 · 压缩 ', h('b', { text: String(n.compacted || 0) }), ' 次'] : ['0', h('small', { text: ' 次' })];
    return h(
      'div',
      { class: 'rp-tiles' },
      tile('总用量', numEl(n.total), cmp, '包含主控对话、外派任务、子任务和紧急会议'),
      tile('缓存省下', cacheV, cacheS, '重复读过的内容直接复用，不用重新计入用量'),
      h('div', { class: 'rp-tile' + (n.ctxHigh || n.compacted ? ' words' : ''), title: '偏高指单次用到 80% 以上；压缩指对话过长时系统自动精简过内容' }, h('div', { class: 'rp-tile-l', text: '上下文提醒' }), h('div', { class: 'rp-tile-v' }, ctxV), n.ctxHigh || n.compacted ? null : h('div', { class: 'rp-tile-s', text: '没出现快满的情况' })),
      tile('白花的用量', n.waste ? numEl(n.waste) : '0', n.waste ? `占总用量 ${pctText((n.waste / n.total) * 100)} · 共 ${n.wasteCount} 次` : '没有失败或重来', '来自已失败、已中断的任务，以及进度监控超时自动重试'),
    );
  }

  function timeCard(r) {
    const any = (r.series || []).some((b) => ENGS.some(([k]) => b[k] > 0));
    return card(
      r.kind === 'daily' ? '各时段用量' : '每天用量',
      any ? legend(ENGS.map(([k, name]) => [k, name])) : null,
      any ? chartHost((host, w) => drawColumns(host, w, r)) : h('p', { class: 'rp-none', text: r.kind === 'daily' ? '这一天没有各时段用量记录' : '这 7 天没有每天用量记录' }),
      caption(r, 'by_time'),
    );
  }
  function shareCards(r) {
    const roles = (r.byRole || []).filter((x) => x.total > 0);
    const projects = (r.byProject || []).filter((x) => x.total > 0);
    return h(
      'div',
      { class: 'rp-two' },
      card('各职位占比', null, roles.length ? hbars(roles, roleName, roleFace) : h('p', { class: 'rp-none', text: '暂无职位用量记录' }), caption(r, 'by_role')),
      card('各项目占比', null, projects.length ? hbars(projects, (it) => it.name || '未归属项目') : h('p', { class: 'rp-none', text: '暂无项目用量记录' }), caption(r, 'by_project')),
    );
  }
  function quotaCard(r) {
    const shortLines = quotaWindowLines(r, 'short');
    const longLines = quotaWindowLines(r, 'long');
    const hasAny = (key) => shortLines.some((l) => l.key === key && l.pts.length) || longLines.some((l) => l.key === key && l.pts.length);
    const anyChart = shortLines.some((l) => l.pts.length) || longLines.some((l) => l.pts.length);
    const none = shortLines.filter((l) => !hasAny(l.key));
    // 这一期这家有用量却没有额度采样（探针没跑成、或这一期没新的额度数据）写「暂无额度记录」；确实没用到才写没用到
    const used = (key) => (r.series || []).some((b) => b[key] > 0);
    const emptyText = (key) => (used(key) ? '暂无额度记录' : r.kind === 'daily' ? '这一天没用到，未记录额度' : '这 7 天没用到，未记录额度');
    const g = r.quota?.gemini?.total || 0;
    const hasGemQuota = !!r.quota?.gemini?.samples?.length;
    const word = K[r.kind].word;
    const subChart = (title, win, lines) => {
      const shown = lines.filter((l) => l.pts.length);
      const hasResets = shown.some((l) => (l.resets || []).some((rt) => rt >= r.from && rt < r.to));
      const lg = shown.length ? legend([...shown.map((l) => [l.key, l.name, 'ln']), ...(hasResets ? [['reset', '恢复时间', 'dash']] : [])]) : null;
      return h(
        'div',
        { class: 'rp-qsub' },
        h('div', { class: 'rp-qsub-h' }, h('h4', { text: title }), lg),
        shown.length ? chartHost((host, w) => drawQuota(host, w, r, shown, win)) : h('p', { class: 'rp-none left', text: '暂无额度记录' }),
      );
    };
    return card(
      '额度变化',
      null,
      h(
        'div',
        { class: 'rp-quota' },
        h(
          'div',
          { class: 'rp-quota-main' },
          none.map((l) => h('p', { class: 'rp-none left' }, h('b', { text: `${l.name}：` }), emptyText(l.key))),
          anyChart ? [subChart('5 小时额度', 'short', shortLines), subChart('7 天额度', 'long', longLines)] : null,
        ),
        h(
          'aside',
          { class: 'rp-gem' },
          h('div', { class: 'rp-gem-h' }, h('i', { style: { '--c': 'var(--rp-gemini)' } }), h('b', { text: ENGINE_NAME.gemini })),
          h('p', { text: hasGemQuota ? '实时额度请看右侧团队面板。' : `本期未记录 ${ENGINE_NAME.gemini} 额度，实时额度请看右侧团队面板。` }),
          h('div', { class: 'rp-gem-n' }, g ? [`${word}用量 `, h('b', { text: fmt(g) })] : `${word}未用`),
        ),
      ),
      caption(r, 'quota'),
    );
  }

  // 「去历史查看」：在报表的 top / wasteItems 里按编号找到那一条，打开历史页的详情
  function gotoRef(r, ref) {
    const it = [...(r.top || []), ...(r.wasteItems || [])].find((x) => x.ref === ref);
    if (!it) return toast('找不到这条记录，可能已被清理');
    views.history.open({ call: { kind: it.kind, id: ref, session: it.session, turn: it.turn } });
  }
  function tipsCard(r) {
    const c = copyOf(r);
    if (!c) return null;
    const tips = c.tips || [];
    return card(
      '财务官提醒',
      null,
      tips.length
        ? h(
            'ul',
            { class: 'rp-tips' },
            tips.map((t) => h('li', {}, h('span', { text: polishCopy(t.text) }), t.ref_id ? h('button', { class: 'link', type: 'button', text: '去记录查看', onclick: () => gotoRef(r, t.ref_id) }) : null)),
          )
        : h('p', { class: 'rp-none left', text: r.kind === 'daily' ? '这一天用得很省，没发现明显浪费。' : '这 7 天用得很省，没发现明显浪费。' }),
    );
  }

  // 休市：这一期没有业务用量。只有整理报表本身花了一点时（financeTotal），如实写出来，不说「一分没花」
  function closedCard(r) {
    const near = rel(r.kind, r.from, r.to);
    const when = near || rangeText(r.kind, r.from, r.to);
    const own = r.numbers?.total || 0;
    return h(
      'section',
      { class: 'rp-closed' },
      h('span', { class: 'rp-mood m-off', text: '休市' }),
      h('h2', { text: own ? `${when}休市` : `${when}休市，一分没花` }),
      h('p', {
        text: own
          ? `三家工具都放了假，只有整理报表本身产生了 ${fmt(own)} 用量。`
          : r.kind === 'daily'
            ? '三家工具都放了假，财务官也早退了。'
            : r.kind === '7d'
              ? '三家工具这 7 天都放了假，账本干干净净。'
              : '三家工具放了一周假，账本干干净净。',
      }),
    );
  }

  function retryNote(r) {
    const failed = r.status === 'text-failed';
    if (!failed && !(r.textRetryAt && BUSY.has(r.status))) return null;
    const busy = !failed || st.sending.has(keyOf(r.kind, r.id));
    return h('div', { class: failed ? 'warn rp-note' : 'rp-note' },
      failed ? '这期的文字解读没生成出来，数字和图表可以正常看。' : null,
      r.kind === 'weekly' ? null : h('button', { class: 'btn small', type: 'button', disabled: busy,
        text: busy ? '正在写…' : '重新写一次', onclick: () => retryText(r) }));
  }

  function reportView(r) {
    if (r.status === 'closed') return closedCard(r);
    const hasNums = !!(r.numbers && r.series);
    return [
      retryNote(r),
      // 中控关着那几天补出来的旧期次：只有数字和图
      r.status === 'numbers-only' ? h('div', { class: 'rp-note', text: '中控那几天没开着，这一期只补了数字和图表，没有文字解读。' }) : null,
      headCard(r),
      hasNums ? [tiles(r), timeCard(r), shareCards(r), quotaCard(r)] : null,
      tipsCard(r),
    ].flat();
  }

  // ---------- 读接口 ----------
  function syncWeeklyTab() {
    const btn = document.querySelector('#rpTabs button[data-kind="weekly"]');
    if (!btn) return;
    const hasOld = (st.lists.weekly?.items?.length || 0) > 0;
    btn.hidden = st.kind !== 'weekly' && !hasOld;
  }
  async function loadList(kind, quiet) {
    try {
      const d = await api(`/api/reports?kind=${kind}`);
      st.lists[kind] = { items: d.items || [] };
    } catch (e) {
      if (!quiet || !st.lists[kind]?.items) st.lists[kind] = { err: friendlyErr(e) };
    }
    const items = st.lists[kind].items;
    if (items && !items.some((x) => x.id === st.pos[kind])) st.pos[kind] = items[0]?.id || null;
    if (kind === 'weekly') syncWeeklyTab();
    if (st.kind === kind) {
      render();
      if (items?.length && !st.reports.has(keyOf(kind, st.pos[kind]))) await loadReport(kind, st.pos[kind]);
    }
  }
  async function loadReport(kind, id) {
    const key = keyOf(kind, id);
    const request = api(`/api/reports/${kind}/${enc(id)}`);
    st.reads.set(key, request);
    let entry;
    try {
      entry = { r: await request };
    } catch (e) {
      entry = e.status === 404 ? { missing: true } : { err: friendlyErr(e) };
    }
    if (st.reads.get(key) !== request) return;
    st.reads.delete(key);
    st.reports.set(key, entry);
    if (st.kind === kind && st.pos[kind] === id) render();
  }

  async function retryText(r) {
    const { kind, id } = r;
    const key = keyOf(kind, id);
    if (st.kind !== kind || st.pos[kind] !== id || st.reports.get(key)?.r !== r ||
        r.status !== 'text-failed' || st.sending.has(key)) return;
    st.sending.add(key);
    render();
    try {
      const report = await api(`/api/reports/${kind}/${enc(id)}/retry`, { method: 'POST' });
      st.reads.delete(key);
      st.reports.set(key, { r: report });
    } catch (e) {
      toast(friendlyErr(e), true);
      if (e.status === 409) await loadReport(kind, id);
    } finally {
      st.sending.delete(key);
      if (st.kind === kind && st.pos[kind] === id) render();
    }
  }

  // ---------- 画页面 ----------
  const emptyBox = (main, sub, ...kids) => h('div', { class: 'rp-empty' }, h('h2', { text: main }), sub ? h('p', { text: sub }) : null, ...kids);
  const errBox = (msg, retry) => h('div', { class: 'rp-empty' }, h('div', { class: 'warn', text: `报表读取失败：${msg}` }), h('button', { class: 'btn small', type: 'button', text: '重试', onclick: retry }));

  function navBtn(dir, label, ok, run) {
    return h(
      'button',
      {
        class: `icon-btn rp-nav ${dir}`,
        type: 'button',
        title: label,
        'aria-label': label,
        'aria-disabled': ok ? null : 'true',
        onclick: () => ok && run(),
      },
      icon('chev'),
    );
  }
  function renderBar() {
    const bar = $('rpBar');
    const kind = st.kind;
    const items = st.lists[kind]?.items || [];
    const i = items.findIndex((x) => x.id === st.pos[kind]);
    if (i < 0) {
      bar.hidden = true;
      return;
    }
    const it = items[i];
    const k = K[kind];
    const older = i < items.length - 1;
    bar.hidden = false;
    fill(
      bar,
      navBtn('back', older ? k.prev : '已是最早一期', older, () => go(i + 1)),
      h('span', { class: 'rp-date', text: periodLabel(kind, it.from, it.to) }),
      navBtn('fwd', i > 0 ? k.next : '已是最新一期', i > 0, () => go(i - 1)),
      i > 0 ? h('button', { class: 'btn small rp-latest', type: 'button', text: '回到最新', onclick: () => go(0) }) : null,
    );
  }
  // 返回 undefined：这一期还在读，先留着上一期的画面（调暗），不闪
  function bodyKids() {
    const kind = st.kind;
    const L = st.lists[kind];
    if (!L) return undefined;
    if (L.err) return errBox(L.err, () => ((st.lists[kind] = null), render(), loadList(kind)));
    if (!L.items.length) return emptyBox(K[kind].emptyMain, K[kind].emptySub);
    const id = st.pos[kind];
    const c = st.reports.get(keyOf(kind, id));
    if (!c) return undefined;
    if (c.err) return errBox(c.err, () => (st.reports.delete(keyOf(kind, id)), render(), loadReport(kind, id)));
    if (c.missing) return emptyBox(kind === 'daily' ? '这一天没有报表记录' : kind === '7d' ? '这一期没有最近 7 天报告记录' : '这一周没有报表记录');
    return reportView(c.r);
  }
  function render() {
    if (page !== 'report') return;
    syncWeeklyTab();
    document.querySelectorAll('#rpTabs button').forEach((b) => {
      b.classList.toggle('on', b.dataset.kind === st.kind);
      b.setAttribute('aria-selected', String(b.dataset.kind === st.kind));
    });
    renderBar();
    const body = $('rpBody');
    // 新画面里的图会登记自己的尺寸监听，先把旧的换下来
    const old = observers;
    observers = [];
    const kids = bodyKids();
    if (kids === undefined) {
      observers = old;
      if (!body.firstChild) fill(body, h('div', { class: 'rp-empty', text: '读取中…' }));
      body.classList.add('loading');
      return;
    }
    body.classList.remove('loading');
    for (const o of old) o.disconnect();
    const key = keyOf(st.kind, st.pos[st.kind]);
    const keep = body.dataset.key === key ? body.scrollTop : 0;
    fill(body, kids);
    body.dataset.key = key;
    body.scrollTop = keep;
  }
  function go(i) {
    const kind = st.kind;
    const it = st.lists[kind]?.items?.[i];
    if (!it) return;
    st.pos[kind] = it.id;
    render();
    if (!st.reports.has(keyOf(kind, it.id))) loadReport(kind, it.id);
  }
  function setKind(kind) {
    if (st.kind === kind) return;
    st.kind = kind;
    render();
    if (!st.lists[kind]) loadList(kind);
    else if (st.lists[kind].items?.length && !st.reports.has(keyOf(kind, st.pos[kind]))) loadReport(kind, st.pos[kind]);
  }
  document.querySelectorAll('#rpTabs button').forEach((b) => b.addEventListener('click', () => setKind(b.dataset.kind)));

  // ---------- 进出 ----------
  // 每次进来都重新读（翻到的那一期留着，那一期没了就回到最新）；顺带查一下有没有旧周报，有才显示「旧周报」切换
  function enter() {
    st.lists = { daily: null, '7d': null, weekly: null };
    st.reads.clear();
    st.reports.clear();
    st.polled = Date.now();
    render();
    loadList(st.kind);
    if (st.kind !== 'weekly') loadList('weekly', true);
  }
  // 每 2 秒的刷新：正在整理的那一期隔 10 秒再读一次；还没有报表时隔 30 秒看看有没有新出的
  function update() {
    if (page !== 'report') return;
    const kind = st.kind;
    const now = Date.now();
    const c = st.reports.get(keyOf(kind, st.pos[kind]));
    if (c?.r && BUSY.has(c.r.status) && now - st.polled > 10000) {
      st.polled = now;
      loadReport(kind, st.pos[kind]);
    } else if (st.lists[kind]?.items?.length === 0 && now - st.polled > 30000) {
      st.polled = now;
      loadList(kind, true);
    }
  }
  // 直接打开某一期（点 Mac 通知「日报已出」进来）：那一期还在列表里就停在它上面，不在就落回最新
  function open(kind, id) {
    st.kind = kind;
    st.pos[kind] = id;
    if (page !== 'report') showPage('report');
    else enter();
  }
  $('reportBtn').addEventListener('click', () => showPage('report'));
  views.report = { enter, update, open, polishCopy };
})();
