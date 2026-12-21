'use strict';
// 任务图和当前进展按同一套步骤排列。按人查看时可以拖动换人。
(() => {
  const ROW_GAP = 14;
  const LANE_PAD = 9;
  const HEAD_H = 42;
  const NS = 'http://www.w3.org/2000/svg';
  const ST = TASK_ST; // 和其他视图同一套说法（monitor.js）
  const ST_ICON = {
    todo: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/>',
    doing: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="6 3"/>',
    review: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6" cy="6" r="1.7" fill="currentColor"/>',
    done: '<circle cx="6" cy="6" r="5" fill="currentColor"/><path d="m3.6 6.1 1.7 1.7 3.2-3.4" fill="none" stroke="var(--card)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
    blocked: '<circle cx="6" cy="6" r="5" fill="currentColor"/><path d="M6 3.4v3.2M6 8.4v.2" stroke="var(--card)" stroke-width="1.6" stroke-linecap="round"/>',
  };
  // drag：拖卡片换泳道；pan：拖画布；link：从小圆点拉线；edge：选中的那条线 { from, to }（to 要等 from）
  const group = localStorage.getItem('zk.flowGroup') === 'person' ? 'person' : 'progress';
  const f = { group, tx: 12, ty: 12, k: 1, sel: null, history: false, historySig: '', fitted: false, visible: false, project: null, sig: '', L: null, drag: null, pan: null, link: null, edge: null, flash: null };
  const motions = new Set();
  let lastMove = 0;

  const canvas = $('flowCanvas');
  const instructions = canvas.getAttribute('aria-label').replace('Command', IS_WIN ? 'Ctrl' : 'Command');
  const world = $('flowWorld');
  const lanesEl = $('flowLanes');
  const edgesEl = $('flowEdges');
  const nodesEl = $('flowNodes');
  const panel = $('flowPanel');
  const historyBtn = h('button', { class: 'flow-done', type: 'button', hidden: true, onclick: showHistory });
  historyBtn.addEventListener('focus', () => {
    if (historyBtn.matches(':focus-visible')) revealBox({ x: 0, y: 0, h: historyBtn.offsetHeight }, historyBtn.offsetWidth, 0);
  });
  world.insertBefore(historyBtn, edgesEl);
  const zoomValue = h('button', { type: 'button', title: '默认大小', 'aria-label': '默认大小', onclick: () => zoomBy(1 / f.k) });
  const zoom = h('div', { class: 'flow-zoom glass', hidden: true },
    h('button', { type: 'button', text: '－', title: '缩小', 'aria-label': '缩小', onclick: () => zoomBy(1 / 1.2) }),
    zoomValue,
    h('button', { type: 'button', text: '＋', title: '放大', 'aria-label': '放大', onclick: () => zoomBy(1.2) }),
    h('button', { type: 'button', text: '看全部', onclick: () => fit(false) }));
  canvas.append(zoom);
  // 职位名片单独一层，浮在任务卡上面：任务往左拖时从名片底下滑过，名片始终看得清
  const labelsEl = h('div', { class: 'flow-labels' });
  canvas.append(labelsEl);
  // 列头和画布一起平移缩放；拉线时跟着鼠标的虚线、选中线时的「断开」按钮盖在卡片上面
  const colsEl = h('div', { class: 'flow-cols' });
  world.insertBefore(colsEl, nodesEl);
  const linkSvg = document.createElementNS(NS, 'svg');
  linkSvg.setAttribute('class', 'flow-linkline');
  const edgeUi = h('div', { class: 'flow-edgeui' });
  world.append(linkSvg, edgeUi);
  const linkTip = h('div', { class: 'link-tip', hidden: true });
  canvas.append(linkTip);
  // 有冻结的任务时，工具条下面一条提示
  const freezeBar = h('div', { class: 'flow-freeze', hidden: true });
  $('flowBar').after(freezeBar);

  function stChip(s) {
    const chip = h('span', { class: `st-chip st-${s}` });
    chip.innerHTML = `<svg viewBox="0 0 12 12">${ST_ICON[s] || ST_ICON.todo}</svg>`;
    chip.append(h('span', { text: ST[s] || s }));
    return chip;
  }
  const laneOf = (t) => (t.who === 'user' ? 'user' : roleForWho(t.who)?.id || t.who);
  const flashing = (id) => !!f.flash && Date.now() < f.flash.until && f.flash.ids.has(id);
  const shortTitle = (id) => `「${firstLine(f.L.byId.get(id)?.title || id, 10)}」`;
  const tasksUrl = (project, sub = '') => `/api/projects/${enc(project)}/tasks${sub}`;

  // 提示条：能多放一会儿、可以带一个按钮（撤销）
  function noteToast(text, act, ms = 7000) {
    const el = h('div', { class: 'toast wide' }, h('span', { text }));
    if (act)
      el.append(
        h('button', {
          class: 'toast-act',
          type: 'button',
          text: act.label,
          onclick: () => {
            el.remove();
            act.run();
          },
        }),
      );
    $('toasts').append(el);
    setTimeout(() => el.remove(), ms);
  }
  // 解冻以后：项目经理闲着时不会自己接着做，要你在桌面软件里说一句
  function thawToast(text) {
    const state = currentProject()?.state;
    if (state === 'working') return toast(text);
    noteToast(state === 'off'
      ? `${text}。项目经理当前未运行，请${inMainApp('中')}打开本项目并发送「继续」。`
      : `${text}。项目经理当前空闲，请${inMainApp('中')}发送「继续」。`, null, 12000);
  }

  // 卡片上的实时信息：派出去的活（最近 3 个）、项目经理正在做的那一步（live：liveActions 给的，每个对话在做的那张卡写它自己的）、
  // 开着两个及以上对话时被哪个对话认领了（sess）
  function extrasOf(t, live) {
    const jobs = taskJobs(t);
    const chips = jobs.filter((j) => !j.netRetryAt || !j.retriedBy).slice(-3);
    return { chips, live: live.get(t.id) || '', sess: taskSession(t) };
  }
  function jobChip(j) {
    const r = jobWorker(j);
    const name = jobWorkerName(j);
    let cls = '';
    let text = jobKindText(j);
    const prior = j.status === 'running' && j.parent && jobById(j.parent);
    const note = networkNote(j) || (prior?.netRetryAt && prior.statusNote);
    if (note) return h('span', { class: 'jobchip net-retry', title: `${name} · ${note}`, text: note });
    if (j.status === 'queued') {
      const qt = queueText(j);
      return h('span', { class: 'jobchip queued', title: `${name} · ${qt}` }, avatar(r), h('span', { text: qt }));
    }
    if (j.status === 'running') {
      cls = 'running';
      return h('span', { class: 'jobchip running', title: `${name}在${text}` }, avatar(r), h('span', { class: 'spin' }), h('span', { 'data-clock': j.started, text: dur(j.started) }));
    }
    if (j.mustFix) {
      cls = 'bad';
      text += ` · ${j.mustFix} 项必改`;
    } else if (j.outcome === 'adopted' || j.mustFix === 0) cls = 'ok';
    else if (j.needsHuman || j.status === 'failed' || j.status === 'lost') {
      cls = 'bad';
      text += j.needsHuman ? ' · 需要人工干预' : j.status === 'lost' ? ' · 已中断' : ' · 已失败';
    }
    return h('span', { class: `jobchip ${cls}`, title: `${name} · ${text}` }, avatar(r), h('span', { text }));
  }

  // 先按最终宽度排好卡片内容，再一次读完高度。标题、对话和外派任务换行都会计入行高。
  function layout(tasks, level, nodes, done) {
    const width = canvas.getBoundingClientRect().width;
    const compact = width < 600;
    const people = f.group === 'person' && tasks.length > 0;
    const doneW = compact ? 112 : width < 700 ? 140 : 154;
    const doneSpace = done.length ? doneW + (compact ? 14 : 18) : 0;
    const labelW = people ? (compact ? 72 : width < 700 ? 92 : 154) : 0;
    const nodeW = compact ? (people ? 148 : 178) : width < 700 ? 198 : 208;
    const gap = compact ? 30 : width < 700 ? 38 : 44;
    const colW = nodeW + gap;
    const x0 = doneSpace + labelW || gap / 2;
    canvas.style.setProperty('--node-w', nodeW + 'px');
    canvas.style.setProperty('--label-w', labelW + 'px');
    historyBtn.style.width = doneW + 'px';
    fill(nodesEl, nodes);
    const heights = nodes.map((node) => node.offsetHeight);
    const cols = [...new Set(tasks.map((t) => level.get(t.id)))];
    const colX = new Map(cols.map((lv, i) => [lv, x0 + i * colW]));
    const pos = new Map();
    const rows = new Map();
    tasks.forEach((t, i) => {
      const lane = people ? laneOf(t) : '';
      if (!rows.has(lane)) rows.set(lane, { key: lane, height: 0, stack: new Map() });
      const row = rows.get(lane);
      const x = colX.get(level.get(t.id));
      const y = row.stack.get(x) || 0;
      pos.set(t.id, { x, y, h: heights[i], lane });
      row.stack.set(x, y + heights[i] + ROW_GAP);
      row.height = Math.max(row.height, y + heights[i] + 2 * LANE_PAD);
    });
    let bottom = HEAD_H;
    for (const row of rows.values()) {
      row.top = bottom;
      bottom += row.height;
    }
    for (const ps of pos.values()) ps.y += rows.get(ps.lane).top + LANE_PAD;
    const lanes = people ? [...rows.values()] : [];
    const height = Math.max(bottom, done.length ? historyBtn.offsetHeight : 0);
    return { viewport: width, lanes, pos, cols, colX, nodeW, colW, gap, doneSpace, labelW, x0, width: x0 + cols.length * colW - gap, height };
  }

  function applyView() {
    world.style.transform = `translate(${f.tx}px, ${f.ty}px) scale(${f.k})`;
    // 泳道横条只跟着纵向缩放，横着始终铺满画布
    lanesEl.style.transform = `translate(0px, ${f.ty}px) scaleY(${f.k})`;
    const left = Math.max(0, f.tx + f.L.doneSpace * f.k);
    labelsEl.style.transform = `translate(${left}px, ${f.ty}px) scale(${f.k})`;
    const percent = Math.round(f.k * 100) + '%';
    if (zoomValue.textContent !== percent) {
      zoomValue.textContent = percent;
      zoomValue.setAttribute('aria-label', `缩放 ${percent}，恢复默认大小`);
    }
  }

  function stopMotion() {
    lastMove = Date.now();
    for (const motion of motions) motion.cancel();
    motions.clear();
  }

  function placeNodes(nodes, previous) {
    const animate = previous && !f.pan && !f.drag && !f.link && Date.now() - lastMove > 220 &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const node of nodes) {
      const id = node.dataset.id;
      const ps = f.L.pos.get(id);
      node.style.left = ps.x + 'px';
      node.style.top = ps.y + 'px';
      if (!animate) continue;
      const old = previous.pos.get(id);
      if (old && old.x === ps.x && old.y === ps.y) continue;
      const frames = old
        ? [{ transform: `translate(${old.x - ps.x}px, ${old.y - ps.y}px)` }, { transform: 'translate(0, 0)' }]
        : [{ opacity: 0 }, { opacity: 1 }];
      const motion = node.animate(frames, { duration: 220, easing: 'ease-out' });
      motions.add(motion);
      motion.onfinish = () => motions.delete(motion);
    }
  }

  function svgPath(d, cls) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    if (cls) p.setAttribute('class', cls);
    return p;
  }

  // 跨列和回连时，竖段只走列间空隙，横段取沿途所有卡片之间最近的空档。
  function connector(a, b) {
    const { nodeW, gap, colW, pos } = f.L;
    const x1 = a.x + nodeW, y1 = a.y + a.h / 2;
    const x2 = b.x - 4, y2 = b.y + b.h / 2;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    if (b.x - a.x === colW) {
      return { d: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`, mx, my };
    }
    const out = x1 + gap / 2, into = b.x - gap / 2;
    const blocks = [...pos.values()].filter((p) => p.x > Math.min(out, into) && p.x < Math.max(out, into));
    let above = my, below = my;
    blocks.sort((p, q) => p.y - q.y);
    for (const p of blocks) if (below > p.y - 6 && below < p.y + p.h + 6) below = p.y + p.h + 6;
    for (const p of blocks.reverse()) if (above > p.y - 6 && above < p.y + p.h + 6) above = p.y - 6;
    const y = above >= HEAD_H && my - above <= below - my ? above : below;
    const dir = Math.sign(into - out);
    const r1 = Math.min(7, Math.abs(y - y1) / 2), r2 = Math.min(7, Math.abs(y - y2) / 2);
    const dy1 = Math.sign(y - y1) * r1, dy2 = Math.sign(y2 - y) * r2;
    const d = `M${x1} ${y1} H${out - r1} Q${out} ${y1} ${out} ${y1 + dy1} V${y - dy1} Q${out} ${y} ${out + dir * r1} ${y}` +
      ` H${into - dir * r2} Q${into} ${y} ${into} ${y + dy2} V${y2 - dy2} Q${into} ${y2} ${into + r2} ${y2} H${x2}`;
    return { d, mx: (out + into) / 2, my: y };
  }

  function dependencies(tasks) {
    const up = new Map(), down = new Map();
    for (const t of tasks) down.set(t.id, []);
    for (const t of tasks) {
      const parents = (t.after || []).filter((id) => down.has(id));
      up.set(t.id, parents);
      for (const id of parents) down.get(id).push(t.id);
    }
    return { up, down };
  }

  function chain(id, links) {
    const seen = new Set();
    const stack = [id];
    while (stack.length) {
      const next = stack.pop();
      if (seen.has(next)) continue;
      seen.add(next);
      stack.push(...links.get(next));
    }
    return seen;
  }

  function renderEdges() {
    const { up, pos, byId, width, height } = f.L;
    edgesEl.setAttribute('width', width + 40);
    edgesEl.setAttribute('height', height + 40);
    const ancestors = new Map();
    const ancestorsOf = (id) => {
      if (!ancestors.has(id)) ancestors.set(id, chain(id, up));
      return ancestors.get(id);
    };
    function indirect(from, parents) {
      return parents.some((other) => {
        if (other === from) return false;
        if (!ancestorsOf(other).has(from)) return false;
        // 环上节点互为祖先时保留编号小的那条，避免整组连线都被省掉
        return !ancestorsOf(from).has(other) || from > other;
      });
    }
    const paths = [];
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = ['arr', 'arrHot'].map((id) =>
      `<marker id="${id}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 8 4 0 8z" fill="var(--${id === 'arr' ? 'ink3' : 'accent'})"/></marker>`).join('');
    paths.push(defs);
    let cut = null;
    f.L.edges = [];
    for (const [to, parents] of up) {
      for (const from of parents) {
        const picked = f.edge?.from === from && f.edge?.to === to;
        if (!picked && f.sel !== from && f.sel !== to && indirect(from, parents)) continue;
        const c = connector(pos.get(from), pos.get(to));
        const hit = svgPath(c.d, 'hit');
        hit.dataset.from = from;
        hit.dataset.to = to;
        const path = svgPath(c.d, 'wire' + (isFrozen(byId.get(from)) ? ' cold' : '') + (picked ? ' pick' : ''));
        f.L.edges.push({ from, to, path, picked });
        paths.push(hit, path);
        if (picked) cut = { x: c.mx, y: c.my, from, to };
      }
    }
    if (!cut) f.edge = null;
    edgesEl.replaceChildren(...paths);
    fill(edgeUi, cut ? h('button', { class: 'edge-cut', type: 'button', style: { left: cut.x + 'px', top: cut.y + 'px' },
      title: `${shortTitle(cut.to)}不再等${shortTitle(cut.from)}（也可以按 Delete）`, text: '断开', onclick: cutEdge }) : null);
    highlight();
  }

  function highlight() {
    if (!f.L) return;
    const { up, down, edges, nodes } = f.L;
    const id = f.link || f.drag?.moved ? null : f.hover || f.focus || f.sel;
    const active = up.has(id);
    const before = active && chain(id, up);
    const after = active && chain(id, down);
    for (const n of nodes) {
      const key = n.dataset.id;
      n.classList.toggle('dim', active && !before.has(key) && !after.has(key));
      n.classList.toggle('related', active && (before.has(key) || after.has(key)));
    }
    for (const { from, to, path, picked } of edges) {
      const hot = active && ((before.has(from) && before.has(to)) || (after.has(from) && after.has(to)));
      path.classList.toggle('hot', hot);
      path.classList.toggle('dim', active && !hot && !picked);
      path.setAttribute('marker-end', hot || picked ? 'url(#arrHot)' : 'url(#arr)');
    }
  }

  const doneTime = (t) => t.statusSince || t.updated || t.created;
  function doneAge(at) {
    const days = Math.floor((Date.now() - Date.parse(at)) / 86400000);
    return days > 0 ? `${days} 天前` : ago(at);
  }
  function renderDone(done) {
    historyBtn.hidden = !done.length;
    historyBtn.setAttribute('aria-expanded', String(f.history));
    historyBtn.setAttribute('aria-label', `已完成 ${done.length}，查看全部`);
    fill(historyBtn, h('span', { class: 'done-heading' }, '已完成', h('b', { text: done.length }), icon('chev')),
      done.slice(0, 3).map((t) => {
        const at = doneTime(t);
        return h('span', { class: 'done-preview', title: `${t.title} · ${whoLabel(t.who)}` },
          h('span', { class: 'done-title', text: t.title }), whoAvatar(t.who),
          h('small', { text: doneAge(at) }));
      }));
  }

  function showHistory() {
    if (f.history) return select(null);
    select(null);
    closeMonPanel();
    f.history = true;
    historyBtn.setAttribute('aria-expanded', 'true');
    renderHistory(true);
    panel.scrollTop = 0;
    panel.querySelector('button')?.focus({ preventScroll: true });
  }

  function renderHistory(force = false) {
    panel.hidden = false;
    delete panel.dataset.id;
    const sig = JSON.stringify([f.L.done.map((t) => [t.id, t.title, t.who, doneTime(t)]), S.roleAvatars, S.roles.map((r) => [r.id, r.name, r.faceUrl, r.crop?.face])]);
    if (!force && f.historySig === sig) return;
    f.historySig = sig;
    const scroll = panel.scrollTop;
    const focusId = panel.contains(document.activeElement) ? document.activeElement.dataset?.id || null : null;
    const rows = [];
    let lastDay;
    for (const t of f.L.done) {
      const at = doneTime(t);
      const day = at ? new Date(at).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }) : '时间未知';
      if (day !== lastDay) rows.push(h('h4', { text: day }));
      lastDay = day;
      rows.push(h('button', { class: 'done-row', type: 'button', 'data-id': t.id, title: t.title, onclick: () => select(t.id) },
        h('span', { class: 'done-title', text: t.title }), whoAvatar(t.who), h('span', { text: whoLabel(t.who) }), h('time', { text: at ? hhmm(at) : '' })));
    }
    fill(panel, h('h3', {}, `已完成 ${f.L.done.length}`,
      h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: () => select(null) })),
      h('div', { class: 'done-list' }, rows));
    panel.scrollTop = scroll;
    if (focusId) panel.querySelector(`.done-row[data-id="${CSS.escape(focusId)}"]`)?.focus({ preventScroll: true });
  }

  function waitLabel(t, byId) {
    if (isFrozen(t)) return h('span', { class: 'fz', title: '项目经理不会开始，点开卡片可解冻' }, snowIcon(), '已冻结');
    const thaw = thawWait(t);
    const titles = (thaw || t.after || []).map((id) => byId.get(id)?.title).filter(Boolean);
    if (!titles.length) return null;
    const suffix = thaw ? '解冻' : '';
    const text = (titles.length === 1 ? `等「${titles[0]}」` : `等 ${titles.length} 件`) + suffix;
    return h('span', { class: thaw ? 'fz wait' : 'wait', title: titles.map((title) => `等「${title}」${suffix}`).join('\n') },
      thaw ? snowIcon() : null, h('span', { text }));
  }

  function taskNode(t, live, byId) {
    const ex = extrasOf(t, live);
    const name = whoLabel(t.who);
    const doing = t.status === 'doing';
    const wait = t.status === 'todo' || isFrozen(t) ? waitLabel(t, byId) : null;
    // 底下一行没有别的可写时，编号提到名字那一行，卡片矮一截
    const foot = !!(wait || ex.sess);
    const id = h('span', { class: 'id', text: t.id });
    const node = h('div', {
      class: `node st-${t.status}${isFrozen(t) ? ' frozen' : ''}${thawWait(t) ? ' thaw' : ''}${f.sel === t.id ? ' sel' : ''}${flashing(t.id) ? ' flash' : ''}`,
      'data-id': t.id, tabindex: '0', role: 'button', title: t.note || t.title,
    },
    h('div', { class: 'nt', text: t.title, title: t.title }),
    h('div', { class: 'nm' }, whoAvatar(t.who), h('span', { class: 'owner', text: name, title: name }),
      // 派出去的活自己带着转圈和用时，名字旁边不再转一个
      !doing ? stChip(t.status) : ex.chips.some((j) => j.status === 'running') ? null : h('span', { class: 'spin', role: 'img', 'aria-label': ST.doing, title: ST.doing }), foot ? null : id),
    ex.live ? h('div', { class: 'step', title: ex.live, text: ex.live }) : null,
    ex.chips.length ? h('div', { class: 'jobs' }, ex.chips.map(jobChip)) : null,
    !foot ? null : h('div', { class: 'node-foot' }, wait,
      ex.sess ? h('span', { class: 'sess-tag', text: sessionLabel(ex.sess, 10), title: `${sessionLabel(ex.sess)}在做` }) : null,
      id),
    port(t, 'in'), port(t, 'out'));
    node.addEventListener('pointerdown', (e) => nodeDown(e, t, node));
    node.addEventListener('pointerenter', () => { f.hover = t.id; highlight(); });
    node.addEventListener('pointerleave', () => { f.hover = null; highlight(); });
    node.addEventListener('focus', () => {
      if (!f.drag && !f.link && f.focus !== t.id) {
        f.hover = null;
        reveal(t.id);
      }
      f.focus = t.id;
      highlight();
    });
    node.addEventListener('blur', () => { f.focus = null; highlight(); });
    node.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        select(t.id);
      }
    });
    return node;
  }

  function render() {
    const all = T.tasks;
    const level = taskLevels(all);
    const tasks = taskOrder(all, level);
    const done = all.filter((t) => t.status === 'done').sort((a, b) => (Date.parse(doneTime(b)) || 0) - (Date.parse(doneTime(a)) || 0) || taskNum(b) - taskNum(a));
    const previous = f.L;
    const focused = nodesEl.contains(document.activeElement) ? f.focus : null;
    f.focus = f.hover = null;
    if (!done.length) {
      f.history = false;
      f.historySig = '';
    }
    if (!all.length) {
      panel.hidden = true;
      f.sel = null;
      f.edge = null;
    }
    renderBar(all);
    renderFreezeBar(all);
    renderTicker();
    renderDone(done);
    zoom.hidden = !tasks.length;
    const empty = $('flowEmpty');
    empty.hidden = !!tasks.length;
    if (!tasks.length) {
      fill(empty, h('div', { class: 'empty-card' },
        done.length ? null : h('div', { class: 'empty-faces' }, S.roles.slice(0, 5).map((r) => avatar(r))),
        h('h2', { text: done.length ? '都做完了' : '任务图还是空的' }),
        done.length ? null : h('p', { text: '把想法告诉项目经理，项目经理会在这里排出每一步：做什么、交给谁、要等哪几步。' }),
        h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '智能加任务', onclick: openPlan }),
          done.length ? null : h('button', { class: 'btn', type: 'button', text: '手动加任务', onclick: addTask }))));
    }
    const live = liveActions(tasks);
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const nodes = tasks.map((t) => taskNode(t, live, byId));
    const L = f.L = { ...layout(tasks, level, nodes, done), ...dependencies(tasks), nodes, byId, done };
    empty.style.left = done.length ? L.doneSpace + 12 + 'px' : '';
    placeNodes(nodes, previous);
    labelsEl.hidden = !L.lanes.length;
    labelsEl.style.height = L.height + 'px';
    fill(lanesEl, L.lanes.map((l) => h('div', { class: 'lane', 'data-lane': l.key, style: { top: l.top + 'px', height: l.height + 'px' } })));
    fill(labelsEl, L.lanes.map((l) => {
      const r = l.key === 'user' ? null : roleById(l.key);
      const name = l.key === 'user' ? '你' : r?.name || '原职位已删除';
      const detail = l.key === 'user' ? '拍板、验收' : r ? prettyModel(r.model) : '记得把任务改派给别人';
      return h('div', { class: 'lane-label', title: `${name} · ${detail}`, style: { top: l.top + l.height / 2 + 'px' } },
        l.key === 'user' ? avatar('user') : avatar(r), h('div', {}, h('b', { text: name }), h('small', { text: detail })));
    }));
    fill(colsEl, L.cols.map((lv) => colHead(tasks.filter((t) => level.get(t.id) === lv), lv, L.colX.get(lv))));
    renderEdges();
    if (!f.fitted || !tasks.length) fit(true);
    else applyView();
    if (focused && L.pos.has(focused)) {
      f.focus = focused;
      nodes.find((n) => n.dataset.id === focused).focus({ preventScroll: true });
    }
  }

  // 卡片左右边缘中间的小圆点：从右边的点拖出去 = 那张卡要等这张；从左边的点拖出去 = 这张卡要等那张
  function port(t, side) {
    const el = h('span', { class: `port ${side}`, title: side === 'out' ? `拖到别的卡片上，让它等「${t.title}」做完` : `拖到别的卡片上，让「${t.title}」等它做完` });
    el.addEventListener('pointerdown', (e) => linkStart(e, t, side));
    return el;
  }

  function closeColumnMenu() {
    const menu = colsEl.querySelector('.col-menu.open');
    if (!menu) return;
    menu.classList.remove('open');
    menu.hidden = true;
    const more = menu.parentNode.querySelector('.col-more');
    more.setAttribute('aria-expanded', 'false');
    return more;
  }
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.col-head')) closeColumnMenu();
  });

  function colHead(here, lv, x) {
    const name = ['正在做', '可以开始', '接着做', '再往后'][lv] || '';
    const head = h('div', { class: 'col-head' + (lv === 0 ? ' current' : ''), style: { left: x + 'px' } },
      name ? h('span', { class: 'cn', text: name }) : null, h('span', { class: 'col-count', text: here.length }));
    const cold = here.filter(isFrozen);
    const warm = here.filter((t) => t.status === 'todo' && !isFrozen(t));
    if (!cold.length && !warm.length) return head;
    const action = (items, freeze) => {
      const verb = freeze ? '冻结' : '解冻';
      return h('button', { class: 'col-btn', type: 'button', title: `${verb}这一列的 ${items.length} 个任务`,
        onclick: () => {
          closeColumnMenu();
          setFrozen(items.map((t) => t.id), freeze, (n) => `已${verb}这一列的 ${n} 个任务`);
        } }, snowIcon(), verb + '此列');
    };
    const menu = h('div', { class: 'col-menu', hidden: true }, cold.length ? action(cold, false) : null, warm.length ? action(warm, true) : null);
    const label = `${name || '再往后'}，列操作`;
    const more = h('button', { class: 'col-more' + (cold.length ? ' cold' : ''), type: 'button', 'aria-label': label, title: label,
      'aria-expanded': 'false', onclick: () => {
        const open = menu.hidden;
        closeColumnMenu();
        if (!open) return;
        menu.hidden = false;
        menu.classList.add('open');
        more.setAttribute('aria-expanded', 'true');
        menu.querySelector('button').focus({ preventScroll: true });
      } }, cold.length ? snowIcon() : null, icon('more'));
    more.addEventListener('focus', () => {
      if (more.matches(':focus-visible')) revealBox({ x, y: 0, h: HEAD_H + 76 });
    });
    head.append(more, menu);
    head.addEventListener('focusout', (e) => {
      if (e.relatedTarget && !head.contains(e.relatedTarget)) closeColumnMenu();
    });
    return head;
  }

  async function setFrozen(ids, frozen, done) {
    try {
      const r = await api(tasksUrl(T.project, '/freeze'), { method: 'POST', body: { ids, frozen } });
      await reload();
      const n = r.ids?.length || 0;
      if (!n) toast(frozen ? '没有可以冻结的任务' : '没有冻结的任务');
      else if (frozen) toast(done(n));
      else thawToast(done(n));
      return n;
    } catch (e) {
      toast(e.message, true);
      return 0;
    }
  }

  function renderFreezeBar(all) {
    const cold = all.filter(isFrozen);
    freezeBar.hidden = !cold.length;
    if (cold.length)
      fill(
        freezeBar,
        snowIcon(),
        h('span', { class: 'fz-text', text: `${cold.length} 个任务已冻结：项目经理不会开始，正在做的不受影响；新加的任务也会默认冻结。` }),
        h('button', { class: 'btn small', type: 'button', text: '全部解冻', onclick: () => setFrozen(cold.map((t) => t.id), false, () => '已全部解冻') }),
      );
    // 右边面板从画布顶上开始，不压住提示条
    panel.style.top = canvas.offsetTop + 18 + 'px';
  }

  function renderBar(tasks) {
    const count = {};
    for (const t of tasks) count[t.status] = (count[t.status] || 0) + 1;
    const P = plans.get(T.project);
    canvas.setAttribute('aria-label', f.group === 'person' ? instructions : instructions.replace('把任务拖到另一行就换人', '切到按人后，把任务拖到另一行就换人'));
    function groupButton(value, text) {
      const on = f.group === value;
      return h('button', { class: on ? 'on' : '', type: 'button', text, 'data-group': value, 'aria-pressed': String(on),
        onclick: () => {
          if (on) return;
          f.group = value;
          localStorage.setItem('zk.flowGroup', value);
          f.fitted = false;
          render();
          $('flowBar').querySelector(`[data-group="${value}"]`).focus({ preventScroll: true });
        } });
    }
    fill($('flowBar'),
      h('button', { class: 'btn small primary', type: 'button', title: P?.phase === 'running' ? `${pmName()}正在拆任务` : P?.phase === 'done' ? '拆好了，点开确认' : P?.phase === 'failed' ? '没拆成，点开看原因' : `说说想做什么，${pmName()}帮你拆成任务`, onclick: openPlan },
        P?.phase === 'running' ? h('span', { class: 'spin light' }) : P?.phase === 'done' || P?.phase === 'failed' ? h('span', { class: 'plan-dot' + (P.phase === 'failed' ? ' bad' : '') }) : null,
        '智能加任务'),
      h('button', { class: 'btn small', type: 'button', text: '手动加任务', onclick: addTask }),
      h('div', { class: 'seg', role: 'group', 'aria-label': '任务分组' }, groupButton('progress', '按进度'), groupButton('person', '按人')),
      h('div', { class: 'legend' }, Object.keys(ST).filter((s) => count[s]).map((s) =>
        h('span', { title: `${ST[s]} ${count[s]}`, 'aria-label': `${ST[s]} ${count[s]}` }, stChip(s), String(count[s])))));
  }

  function fit(readable) {
    if (!f.L) return;
    const r = canvas.getBoundingClientRect();
    const L = f.L;
    const availW = r.width - 24 - (panel.hidden ? 0 : panel.offsetWidth + 14);
    const availH = r.height - (ticker.hidden ? 62 : 108);
    if (!readable) stopMotion();
    const all = Math.max(0.01, Math.min(1, availW / L.width, availH / L.height));
    // 首屏至少放下前两列；再远的列可以平移查看。
    const first = L.x0 + Math.min(2, L.cols.length) * L.colW - L.gap;
    f.k = readable && all < 0.85 ? Math.max(0.85, Math.min(1, availW / first)) : all;
    if (!L.nodes.length) f.k = 1;
    f.tx = f.ty = 12;
    f.fitted = !!L.nodes.length;
    applyView();
  }
  function zoomBy(m, cx, cy) {
    const r = canvas.getBoundingClientRect();
    stopMotion();
    const px = cx ?? (r.width - (panel.hidden ? 0 : panel.offsetWidth + 14)) / 2;
    const py = cy ?? r.height / 2;
    const k2 = Math.max(Math.min(0.3, f.k), Math.min(2, f.k * m));
    f.tx = px - ((px - f.tx) * k2) / f.k;
    f.ty = py - ((py - f.ty) * k2) / f.k;
    f.k = k2;
    applyView();
  }
  // 卡片不在看得见的地方（被职位名片、右边面板、底部动态挡着也算）就挪过去
  function reveal(id) {
    const ps = f.L?.pos.get(id);
    if (ps) revealBox(ps);
  }
  function revealBox(ps, width = f.L.nodeW, inset = labelsEl.hidden ? 0 : labelsEl.offsetWidth) {
    const r = canvas.getBoundingClientRect();
    const left = inset * f.k + 12;
    const right = r.width - (panel.hidden ? 16 : panel.offsetWidth + 26);
    const bottom = r.height - (ticker.hidden ? 50 : 100);
    const x1 = ps.x * f.k + f.tx;
    const x2 = (ps.x + width) * f.k + f.tx;
    const y1 = ps.y * f.k + f.ty;
    const y2 = (ps.y + ps.h) * f.k + f.ty;
    if (x1 < left) f.tx += left - x1;
    else if (x2 > right) f.tx -= Math.min(x2 - right, x1 - left);
    if (y1 < 12) f.ty += 12 - y1;
    else if (y2 > bottom) f.ty -= Math.min(y2 - bottom, y1 - 12);
    applyView();
  }

  // ---------- 拖动、缩放、点线 ----------
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      if (!f.L?.nodes.length) return;
      const r = canvas.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomBy(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      else {
        stopMotion();
        f.tx -= e.deltaX;
        f.ty -= e.deltaY;
        applyView();
      }
      if (f.link) linkHover();
    },
    { passive: false },
  );
  canvas.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.node, button') || e.button !== 0 || f.link) return;
    if (!f.L?.nodes.length) return select(null);
    stopMotion();
    // 按在线上：没拖动就算点中这条线，拖了就是拖画布
    const hit = e.target.closest('path.hit');
    f.pan = { x: e.clientX, y: e.clientY, tx: f.tx, ty: f.ty, moved: false, edge: hit ? { from: hit.dataset.from, to: hit.dataset.to } : null };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('panning');
  });
  canvas.addEventListener('pointermove', (e) => {
    if (f.link) linkMove(e);
    else if (f.pan) {
      const dx = e.clientX - f.pan.x;
      const dy = e.clientY - f.pan.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) f.pan.moved = true;
      f.tx = f.pan.tx + dx;
      f.ty = f.pan.ty + dy;
      applyView();
    } else if (f.drag) dragMove(e);
  });
  const endPointer = (e) => {
    if (f.link) linkEnd(e.type === 'pointercancel');
    else if (f.pan) {
      const { moved, edge } = f.pan;
      f.pan = null;
      canvas.classList.remove('panning');
      if (!moved && edge) pickEdge(edge);
      else if (!moved && (f.sel || f.edge || f.history)) select(null);
    } else if (f.drag) dragEnd(e);
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const more = closeColumnMenu();
      if (more) more.focus({ preventScroll: true });
      else if (f.link) linkEnd(true);
      else if (f.edge) pickEdge(null);
      else select(null);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && f.edge) {
      e.preventDefault();
      cutEdge();
    }
  });

  function laneAt(clientY) {
    if (!f.L) return null;
    const r = canvas.getBoundingClientRect();
    const wy = (clientY - r.top - f.ty) / f.k;
    return f.L.lanes.find((l) => wy >= l.top && wy < l.top + l.height) || null;
  }
  function nodeDown(e, t, node) {
    if (e.button !== 0 || f.link) return;
    e.stopPropagation();
    stopMotion();
    f.drag = { t, node, x: e.clientX, y: e.clientY, moved: false, lane: laneOf(t) };
    canvas.setPointerCapture(e.pointerId);
  }
  function dragMove(e) {
    const d = f.drag;
    const dx = (e.clientX - d.x) / f.k;
    const dy = (e.clientY - d.y) / f.k;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
    if (!d.moved) {
      d.moved = true;
      highlight();
    }
    if (f.group !== 'person') return;
    d.node.classList.add('dragging');
    d.node.style.transform = `translate(${dx}px, ${dy}px)`;
    const l = laneAt(e.clientY);
    if (d.target === l) return;
    d.target = l;
    lanesEl.querySelectorAll('.lane').forEach((el) => el.classList.toggle('drop', !!l && el.dataset.lane === l.key && l.key !== d.lane));
  }
  async function dragEnd(e) {
    const d = f.drag;
    f.drag = null;
    lanesEl.querySelectorAll('.lane.drop').forEach((el) => el.classList.remove('drop'));
    highlight();
    if (e.type !== 'pointercancel' && !d.moved) return select(d.t.id);
    const l = laneAt(e.clientY);
    d.node.style.transform = '';
    d.node.classList.remove('dragging');
    if (e.type === 'pointercancel' || !l || l.key === d.lane) return;
    try {
      await saveTask(d.t.id, { who: l.key });
      toast(`「${d.t.title}」交给了${whoLabel(l.key)}`);
    } catch (err) {
      toast(err.message, true);
    }
  }

  // 拉线时成环仍按完整任务图判断，已完成的任务也可能在链上。
  const linkPair = (origin, side, other) => (side === 'out' ? { src: origin, dep: other } : { src: other, dep: origin });
  function toWorld(cx, cy) {
    const r = canvas.getBoundingClientRect();
    return [(cx - r.left - f.tx) / f.k, (cy - r.top - f.ty) / f.k];
  }
  function linkStart(e, t, side) {
    if (e.button !== 0 || f.link) return;
    e.stopPropagation();
    e.preventDefault();
    const ps = f.L?.pos.get(t.id);
    if (!ps) return;
    stopMotion();
    const { up, down } = dependencies(T.tasks);
    const blocked = chain(t.id, side === 'out' ? up : down);
    const linked = new Set((side === 'out' ? down : up).get(t.id));
    const why = new Map();
    for (const id of f.L.byId.keys()) {
      why.set(id, id === t.id ? '不能连自己' : linked.has(id) ? '已经连着了' : blocked.has(id) ? '会互相等待' : '');
    }
    f.link = { id: t.id, side, ax: side === 'out' ? ps.x + f.L.nodeW : ps.x, ay: ps.y + ps.h / 2, cx: e.clientX, cy: e.clientY, why, over: null };
    canvas.setPointerCapture(e.pointerId);
    canvas.focus({ preventScroll: true });
    highlight();
    canvas.classList.add('linking');
    nodesEl.querySelectorAll('.node').forEach((n) => {
      const r = why.get(n.dataset.id);
      if (n.dataset.id === t.id) n.classList.add('link-from');
      else if (r) {
        n.classList.add('nolink');
        n.title = r;
      }
    });
    linkHover();
    f.link.raf = requestAnimationFrame(linkTick);
  }
  function linkMove(e) {
    f.link.cx = e.clientX;
    f.link.cy = e.clientY;
    linkHover();
  }
  // 鼠标下面是哪张卡、能不能连；画跟着鼠标的虚线和旁边的一句提示
  function linkHover() {
    const k = f.link;
    const el = document.elementFromPoint(k.cx, k.cy)?.closest('.node');
    const id = el && nodesEl.contains(el) ? el.dataset.id : null;
    if (id !== k.over) {
      nodesEl.querySelector('.node.link-to')?.classList.remove('link-to');
      k.over = id;
      if (id && !k.why.get(id)) el.classList.add('link-to');
    }
    const [x, y] = toWorld(k.cx, k.cy);
    const dir = k.side === 'out' ? 1 : -1;
    const dx = Math.max(30, Math.abs(x - k.ax) / 2);
    linkSvg.replaceChildren(svgPath(`M ${k.ax} ${k.ay} C ${k.ax + dir * dx} ${k.ay}, ${x - dir * dx} ${y}, ${x} ${y}`, 'temp'));
    if (!k.over) return (linkTip.hidden = true);
    const bad = k.why.get(k.over);
    const { src, dep } = linkPair(k.id, k.side, k.over);
    const r = canvas.getBoundingClientRect();
    linkTip.textContent = bad || `${shortTitle(dep)}要等${shortTitle(src)}`;
    linkTip.className = 'link-tip' + (bad ? ' bad' : '');
    linkTip.hidden = false;
    linkTip.style.left = Math.min(k.cx - r.left + 14, r.width - linkTip.offsetWidth - 8) + 'px';
    linkTip.style.top = Math.min(k.cy - r.top + 16, r.height - linkTip.offsetHeight - 8) + 'px';
  }
  // 拖到画布边上：慢慢往那边移（不移出任务图太远）
  function linkTick() {
    const k = f.link;
    if (!k) return;
    const r = canvas.getBoundingClientRect();
    const right = panel.hidden ? r.right : panel.getBoundingClientRect().left;
    const bottom = zoom.getBoundingClientRect().top;
    const E = 48;
    const V = 11;
    const sp = (d) => (d < E ? ((E - Math.max(0, d)) / E) * V : 0);
    let vx = sp(k.cx - r.left - labelsEl.offsetWidth * f.k) - sp(right - k.cx);
    let vy = sp(k.cy - r.top) - sp(bottom - k.cy);
    const minX = Math.min(24, right - r.left - (f.L.width + 30) * f.k);
    const minY = Math.min(16, bottom - r.top - (f.L.height + 20) * f.k);
    if ((vx > 0 && f.tx >= 24) || (vx < 0 && f.tx <= minX)) vx = 0;
    if ((vy > 0 && f.ty >= 16) || (vy < 0 && f.ty <= minY)) vy = 0;
    if (vx || vy) {
      f.tx += vx;
      f.ty += vy;
      applyView();
      linkHover();
    }
    k.raf = requestAnimationFrame(linkTick);
  }
  async function linkEnd(cancel) {
    const k = f.link;
    f.link = null;
    cancelAnimationFrame(k.raf);
    canvas.classList.remove('linking');
    linkSvg.replaceChildren();
    linkTip.hidden = true;
    f.sig = '';
    const id = cancel ? null : k.over;
    if (!id || k.why.get(id)) return render();
    const { src, dep } = linkPair(k.id, k.side, id);
    const t = T.tasks.find((x) => x.id === dep);
    try {
      await saveTask(dep, { after: [...(t?.after || []), src] });
      toast(`已连上，${shortTitle(dep)}要等${shortTitle(src)}`);
    } catch (err) {
      toast(err.message, true);
      render();
    }
  }

  // ---------- 选中线、断开 ----------
  function pickEdge(edge) {
    f.edge = edge;
    canvas.focus({ preventScroll: true });
    renderEdges();
  }
  async function cutEdge() {
    const e = f.edge;
    f.edge = null;
    const t = e && T.tasks.find((x) => x.id === e.to);
    if (!t) return render();
    try {
      await saveTask(t.id, { after: (t.after || []).filter((a) => a !== e.from) });
      noteToast(`已断开，${shortTitle(e.to)}不再等${shortTitle(e.from)}`, {
        label: '撤销',
        run: async () => {
          const cur = T.tasks.find((x) => x.id === e.to);
          if (!cur) return toast(`${e.to} 已经不在任务图里了`, true);
          try {
            await saveTask(cur.id, { after: [...new Set([...(cur.after || []), e.from])] });
            toast(`已恢复，${shortTitle(e.to)}要等${shortTitle(e.from)}`);
          } catch (err) {
            toast(err.message, true);
          }
        },
      }, 10000);
    } catch (err) {
      toast(err.message, true);
      render();
    }
  }

  // ---------- 编辑面板 ----------
  function select(id) {
    const wasHistory = f.history;
    f.history = false;
    f.historySig = '';
    historyBtn.setAttribute('aria-expanded', 'false');
    f.sel = id;
    f.edge = null;
    if (id) {
      MON.sel = id;
      closeMonPanel();
    }
    nodesEl.querySelectorAll('.node').forEach((n) => n.classList.toggle('sel', n.dataset.id === id));
    renderPanel(true);
    panel.scrollTop = 0;
    if (f.L) renderEdges();
    if (id) reveal(id);
    if (wasHistory) (id ? panel.querySelector('button') : historyBtn)?.focus({ preventScroll: true });
  }
  function renderPanel(force) {
    const t = T.tasks.find((x) => x.id === f.sel);
    if (!t) {
      // 用户把面板关掉了：里面改了一半的字不要了，不再算没保存（app.js 的 forgetTyped）。
      // 还选着、只是一时找不到这件任务（任务图没读到）的先留着，免得后台重启时被自动重新载入冲掉
      if (!f.sel) forgetTyped(panel);
      panel.hidden = true;
      return;
    }
    if (!force && !panel.hidden && panel.dataset.id === t.id) return;
    panel.hidden = false;
    panel.dataset.id = t.id;
    const st = { who: t.who, status: t.status, after: new Set(t.after || []) };
    const title = h('input', { value: t.title, maxlength: '120' });
    const desc = h('textarea', { class: 'desc', placeholder: '要做什么、做到什么程度算完成' });
    desc.value = t.desc || '';
    const note = h('textarea', { placeholder: '状态说明，比如卡住的原因' });
    note.value = t.note || '';
    const whoBox = h('div', { class: 'who-pick' });
    const drawWho = () =>
      fill(
        whoBox,
        [{ key: 'user', label: '你' }, ...S.roles.map((r) => ({ key: r.id, label: r.name, r }))].map((o) =>
          h(
            'button',
            {
              type: 'button',
              class: (roleForWho(st.who)?.id || st.who) === o.key ? 'on' : '',
              title: o.r ? `${o.r.name} · ${prettyModel(o.r.model)}` : '你自己',
              onclick: () => {
                st.who = o.key;
                drawWho();
              },
            },
            o.key === 'user' ? avatar('user') : avatar(o.r),
            o.label,
          ),
        ),
      );
    drawWho();
    const stBox = h('div', { class: 'st-pick' });
    const drawSt = () =>
      fill(
        stBox,
        Object.keys(ST).map((s) =>
          h('button', {
            type: 'button',
            class: `st-${s}${st.status === s ? ' on' : ''}`,
            text: ST[s],
            onclick: () => {
              st.status = s;
              drawSt();
            },
          }),
        ),
      );
    drawSt();
    const others = T.tasks.filter((x) => x.id !== t.id);
    const deps = h(
      'div',
      { class: 'deps' },
      others.length
        ? others.map((o) => {
            const cb = h('input', { type: 'checkbox' });
            cb.checked = st.after.has(o.id);
            cb.addEventListener('change', () => (cb.checked ? st.after.add(o.id) : st.after.delete(o.id)));
            return h('label', { title: o.title }, cb, h('code', { text: o.id }), o.title);
          })
        : h('span', { class: 'hud-empty', text: '没有别的任务' }),
    );
    // 进程和冻结按钮：冻结、解冻马上生效，只重画这一块，正在改的字不丢
    const procBox = h('div', { class: 'proc-wrap' });
    const drawProc = (focus) => {
      const cur = T.tasks.find((x) => x.id === t.id) || t;
      const btn = isFrozen(cur)
        ? h('button', { class: 'btn small fz-btn', type: 'button', onclick: () => freezeOne(cur, false) }, snowIcon(), '解冻此任务')
        : cur.status === 'todo'
          ? h('button', { class: 'btn small fz-btn', type: 'button', onclick: () => freezeOne(cur, true) }, snowIcon(), '冻结此任务')
          : null;
      fill(procBox, h('div', { class: 'block-title', text: '进程' }), processView(cur), btn ? h('div', { class: 'fz-act' }, btn) : null);
      if (focus) procBox.querySelector('.fz-btn')?.focus();
    };
    const freezeOne = async (cur, on) => {
      await setFrozen([cur.id], on, () => (on ? `已冻结 ${cur.id}` : `已解冻 ${cur.id}`));
      if (panel.dataset.id === t.id && !panel.hidden) drawProc(true);
    };
    drawProc();
    fill(
      panel,
      h('h3', {}, `任务 ${t.id}`, h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: () => select(null) })),
      procBox,
      h('div', { class: 'edit-fold', text: '编辑任务' }),
      h('label', { class: 'field' }, h('span', { text: '任务名称' }), title),
      h('label', { class: 'field' }, h('span', { text: '任务描述' }), desc),
      h('div', { class: 'field' }, h('span', { text: '负责人' }), whoBox),
      h('div', { class: 'field' }, h('span', { text: '状态' }), stBox),
      h('div', { class: 'field' }, h('span', { text: '等待这些任务完成' }), deps),
      h('label', { class: 'field' }, h('span', { text: '备注' }), note),
      t.updatedBy ? h('div', { class: 'kv', style: { marginBottom: '10px' } }, `最后由${t.updatedBy === 'user' ? '你' : whoLabel(t.updatedBy)}更新 · ${ago(t.updated)}`) : null,
      h(
        'div',
        { class: 'panel-acts' },
        h('button', {
          class: 'btn small danger',
          type: 'button',
          text: '删除',
          onclick: async () => {
            if (!(await confirmDlg(`删除任务 ${t.id}？`, `「${t.title}」会从任务图里去掉，等它的任务不再受它限制。`, '删除', true))) return;
            try {
              await api(tasksUrl(T.project, `/${enc(t.id)}/delete`), { method: 'POST' });
              f.sel = null;
              await reload();
            } catch (e) {
              toast(e.message, true);
            }
          },
        }),
        h('button', {
          class: 'btn small primary',
          type: 'button',
          text: '保存',
          onclick: async () => {
            try {
              await saveTask(t.id, { title: title.value.trim() || t.title, desc: desc.value, who: st.who, status: st.status, note: note.value, after: [...st.after] });
              // 存好了：面板里打过的字不再算没保存（后台重启时照常自动重新载入）
              forgetTyped(panel);
              toast('已保存');
              renderPanel(true);
            } catch (e) {
              toast(e.message, true);
            }
          },
        }),
      ),
    );
    return title;
  }

  async function saveTask(id, patch) {
    await api(tasksUrl(T.project, `/${enc(id)}`), { method: 'POST', body: patch });
    await reload();
  }
  async function reload() {
    await loadTasks();
    f.sig = '';
    await update();
    renderTeamSafe();
  }
  function renderTeamSafe() {
    try {
      renderHud();
    } catch {}
  }
  // 手动加任务：建一张「新任务」，挪到看得见的地方，打开面板，光标在标题上
  async function addTask() {
    try {
      const t = await api(tasksUrl(T.project || current), { method: 'POST', body: { title: '新任务' } });
      await reload();
      select(t.id);
      const input = panel.querySelector('input');
      input?.focus();
      input?.select();
    } catch (e) {
      toast(e.message, true);
    }
  }

  // ---------- 智能加任务 ----------
  // 每个项目一单：{ project, phase: input|running|done|failed, text, freeze, job, started, rows, pick, error, busy }
  // 中途关掉弹窗不丢，再点「智能加任务」回到这一单；确认加入以后才清掉
  const planDlg = $('planDlg');
  const planBody = $('planBody');
  const plans = new Map();
  const pmName = () => mainRole()?.name || '项目经理';

  function openPlan() {
    const name = T.project || current;
    if (!name) return;
    let P = plans.get(name);
    if (!P) plans.set(name, (P = { project: name, phase: 'input', text: '', freeze: T.tasks.some(isFrozen), error: '' }));
    drawPlan(P);
    if (!planDlg.open) planDlg.showModal();
    if (P.phase === 'input') planBody.querySelector('textarea')?.focus();
  }
  // 状态变了：弹窗开着就重画，工具条上的按钮也跟着变
  function planChanged(P) {
    if (planDlg.open && planDlg.dataset.project === P.project) drawPlan(P);
    if (f.visible && T.project === P.project) renderBar(T.tasks);
  }
  function backToInput(P) {
    Object.assign(P, { phase: 'input', job: null, rows: null, error: '', busy: false });
    planChanged(P);
    planBody.querySelector('textarea')?.focus();
  }
  async function startPlan(P) {
    if (P.busy || !P.text.trim()) return;
    P.busy = true;
    P.error = '';
    try {
      const r = await api(tasksUrl(P.project, '/plan'), { method: 'POST', body: { text: P.text } });
      Object.assign(P, { phase: 'running', job: r.job, started: new Date().toISOString(), rows: null });
      setTimeout(() => pollPlan(P, r.job), 2000);
    } catch (e) {
      P.error = e.message;
    }
    P.busy = false;
    planChanged(P);
  }
  async function pollPlan(P, job) {
    if (P.phase !== 'running' || P.job !== job) return;
    try {
      const r = await api(tasksUrl(P.project, `/plan/${enc(job)}`));
      if (P.phase !== 'running' || P.job !== job) return;
      if (r.status === 'done') {
        P.rows = (r.proposals || []).map((x) => ({ ...x, desc: x.desc || '', after: [...(x.after || [])] }));
        P.pick = new Set(P.rows.map((x) => x.key));
        P.phase = 'done';
      } else if (r.status === 'failed') {
        P.phase = 'failed';
        P.error = r.error || '拆任务没有完成';
      }
    } catch (e) {
      if (e.status === 404) {
        P.phase = 'failed';
        P.error = e.message;
      }
    }
    if (P.phase === 'running') setTimeout(() => pollPlan(P, job), 2000);
    else planChanged(P);
  }
  async function confirmPlan(P) {
    const picked = P.rows.filter((r) => P.pick.has(r.key));
    P.busy = true;
    P.error = '';
    P.foot?.();
    try {
      const r = await api(tasksUrl(P.project, '/batch'), {
        method: 'POST',
        body: { tasks: picked.map(({ key, title, who, after, desc }) => ({ key, title: title.trim(), who, after, desc })), frozen: P.freeze, text: P.text },
      });
      plans.delete(P.project);
      if (planDlg.dataset.project === P.project) planDlg.close();
      const ids = Object.values(r.ids || {});
      toast(`已加入 ${ids.length} 个任务${P.freeze ? '（已冻结）' : ''}`);
      if (T.project === P.project) {
        f.flash = { ids: new Set(ids), until: Date.now() + 2400 };
        await reload();
        if (ids[0]) reveal(ids[0]);
      }
    } catch (e) {
      P.busy = false;
      P.error = e.message;
      P.foot?.();
    }
  }

  const freezeCheck = (P) => {
    const cb = h('input', { type: 'checkbox', disabled: !!P.busy });
    cb.checked = !!P.freeze;
    cb.addEventListener('change', () => (P.freeze = cb.checked));
    return h('label', { class: 'plan-freeze' }, cb, snowIcon(), '加入后先冻结（项目经理暂不开始）');
  };
  const said = (P) => h('div', { class: 'plan-said', text: P.text });

  function drawPlan(P) {
    planDlg.dataset.project = P.project;
    P.foot = null;
    const head = h('h3', { text: '智能加任务' });
    const close = (text = '关闭') => h('button', { class: 'btn', type: 'button', text, 'data-close': '' });
    const again = (text = '放弃并重写') => h('button', { class: 'link plan-back', type: 'button', text, disabled: !!P.busy, onclick: () => backToInput(P) });
    if (P.phase === 'input') {
      const ta = h('textarea', { rows: '6', maxlength: '4000', placeholder: '比如：首页加一个搜索框，先出两版样稿给我挑，定了再做' });
      ta.value = P.text;
      const go = h('button', { class: 'btn primary', type: 'button', text: '开始拆任务', disabled: !P.text.trim() || !!P.busy, onclick: () => startPlan(P) });
      ta.addEventListener('input', () => {
        P.text = ta.value;
        go.disabled = !ta.value.trim();
      });
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          startPlan(P);
        }
      });
      return fill(planBody, head, h('label', { class: 'field' }, h('span', { text: '说说你想做什么' }), ta), freezeCheck(P), P.error ? h('p', { class: 'form-error', text: P.error }) : null, h('div', { class: 'dlg-actions' }, close('取消'), go));
    }
    if (P.phase === 'running')
      return fill(
        planBody,
        head,
        h('div', { class: 'plan-wait' }, h('span', { class: 'spin' }), h('span', { text: `${pmName()}正在拆任务…` }), h('span', { class: 'plan-clock', 'data-since': P.started, text: `已耗时 ${dur(P.started)}` })),
        said(P),
        h('p', { class: 'plan-hint', text: '关掉窗口也不影响，拆好后再点「智能加任务」查看。' }),
        h('div', { class: 'dlg-actions' }, again(), close('先关闭')),
      );
    if (P.phase === 'failed')
      return fill(
        planBody,
        head,
        h('div', { class: 'plan-fail' }, h('b', { text: '没拆成' }), h('span', { text: /JSON|key|代码块/.test(P.error || '') ? `${pmName()}拆出来的内容格式不对，点「重新拆」再试一次。` : P.error || '拆任务没有完成' })),
        said(P),
        h('div', { class: 'dlg-actions' }, again('修改描述'), close(), h('button', { class: 'btn primary', type: 'button', text: '重新拆', disabled: !!P.busy, onclick: () => startPlan(P) })),
      );
    // 拆好了：每条可以勾选、改标题、改交给谁、改任务描述
    const rows = P.rows;
    const waits = new Map();
    const afterText = (r) =>
      r.after
        .map((k) => {
          const q = rows.find((x) => x.key === k);
          if (q) return `「${q.title.trim() || '未命名'}」`;
          const t = T.tasks.find((x) => x.id === k);
          return t ? `${t.id}「${firstLine(t.title, 24)}」` : k;
        })
        .join('、');
    const drawWaits = () => rows.forEach((r) => waits.get(r.key) && (waits.get(r.key).textContent = `要等：${afterText(r)}`));
    const whoOpts = [{ v: 'user', n: '你' }, ...S.roles.map((r) => ({ v: r.id, n: r.name }))];
    const list = h(
      'ul',
      { class: 'plan-rows' },
      rows.map((r) => {
        const cb = h('input', { type: 'checkbox', 'aria-label': '加入这一项' });
        cb.checked = P.pick.has(r.key);
        const title = h('input', { class: 'pt', value: r.title, maxlength: '120', 'aria-label': '任务名称' });
        const who = h('select', { 'aria-label': '交给谁' }, whoOpts.map((o) => h('option', { value: o.v, text: o.n })));
        who.value = r.who;
        const desc = h('textarea', { rows: '3', 'aria-label': '任务描述' });
        desc.value = r.desc;
        const wait = r.after.length ? h('div', { class: 'pmeta', text: `要等：${afterText(r)}` }) : null;
        if (wait) waits.set(r.key, wait);
        const li = h('li', { class: 'plan-row' + (cb.checked ? '' : ' off') }, cb, h('div', { class: 'pbody' }, h('div', { class: 'ptop' }, title, who), desc, wait, r.why ? h('div', { class: 'pwhy', text: `理由：${r.why}` }) : null));
        cb.addEventListener('change', () => {
          if (cb.checked) P.pick.add(r.key);
          else P.pick.delete(r.key);
          li.classList.toggle('off', !cb.checked);
          drawFoot();
        });
        title.addEventListener('input', () => {
          r.title = title.value;
          drawWaits();
          drawFoot();
        });
        who.addEventListener('change', () => (r.who = who.value));
        desc.addEventListener('input', () => (r.desc = desc.value));
        return li;
      }),
    );
    const foot = h('div', { class: 'plan-foot' });
    const drawFoot = () => {
      const picked = rows.filter((r) => P.pick.has(r.key));
      // 勾了的要等一条没勾的：前置不能悄悄丢，先不让确认
      let gap = '';
      for (const r of picked) {
        const q = r.after.map((k) => rows.find((x) => x.key === k)).find((x) => x && !P.pick.has(x.key));
        if (q) {
          gap = `「${r.title.trim()}」要等「${q.title.trim()}」，请勾选「${q.title.trim()}」或取消「${r.title.trim()}」`;
          break;
        }
      }
      if (!gap && picked.some((r) => !r.title.trim())) gap = '请填写勾选任务的名称';
      if (!picked.length) gap = '请先勾选要加入的任务';
      fill(
        foot,
        freezeCheck(P),
        gap ? h('div', { class: 'plan-gap', text: gap }) : null,
        P.error ? h('p', { class: 'form-error', text: P.error }) : null,
        h(
          'div',
          { class: 'dlg-actions' },
          again(),
          close(),
          h('button', { class: 'btn primary', type: 'button', text: `确认加入（${picked.length}）`, disabled: !picked.length || !!gap || !!P.busy, onclick: () => confirmPlan(P) }),
        ),
      );
    };
    P.foot = drawFoot;
    drawFoot();
    fill(planBody, h('h3', { text: `${pmName()}拆成了 ${rows.length} 个任务` }), said(P), list, foot);
  }

  // 底部一行动态：最新的一条，点「全部动态」看全部
  const ticker = h('div', { class: 'flow-ticker glass' });
  $('view-flow').append(ticker);
  function renderTicker() {
    const [it] = feedItems(MON.events, 1);
    ticker.hidden = !it && !T.tasks.length;
    fill(
      ticker,
      h('span', { class: 'lbl', text: '动态' }),
      it
        ? h('span', { class: 'ev', title: it.line.text }, h('span', { class: 'when', text: hhmm(evTime(it.e)) }), whoAv(it.line.who), `${whoName(it.line.who)}${it.line.to ? ' → ' + whoName(it.line.to) : ''}：${it.line.text}`)
        : h('span', { class: 'ev', text: '暂无动态' }),
      h('button', { class: 'link', type: 'button', text: '全部动态', onclick: () => (select(null), openFeedPanel()) }),
    );
  }

  function syncProject() {
    if (f.project === T.project) return;
    views.flow.reset();
    f.project = T.project;
  }

  async function update() {
    if (!f.visible) return;
    await loadFeed();
    if (!f.visible || f.drag || f.link || f.pan) return;
    syncProject();
    const p = currentProject();
    const sig = JSON.stringify([T.tasks, S.roleAvatars, S.roles.map((r) => [r.id, r.name, r.customAvatar, r.avatarUrl, r.faceUrl, r.crop?.face, r.color]), S.jobs.filter((j) => j.project === T.project).map((j) => [j.id, j.kind, j.coveringFor, j.status, j.outcome, j.mustFix, j.queueReason, j.statusNote, j.retriedBy]), mainAction(p), projectSessions(p).map((s) => [s.session, s.title, s.state, s.action?.text]), MON.events.length, MON.events[MON.events.length - 1]?.t]);
    if (sig === f.sig) {
      historyBtn.querySelectorAll('small').forEach((el, i) => {
        if (!f.L?.done[i]) return;
        const age = doneAge(doneTime(f.L.done[i]));
        if (el.textContent !== age) el.textContent = age;
      });
      return;
    }
    f.sig = sig;
    render();
    if (f.history) renderHistory();
    else if (!panel.contains(document.activeElement) || !f.sel) renderPanel(true);
    if (MON.panel) renderMonPanel();
  }

  views.flow = {
    show() {
      f.visible = true;
      f.sig = '';
      update();
    },
    hide() {
      f.visible = false;
    },
    reset() {
      f.sel = null;
      f.edge = null;
      f.fitted = false;
      f.sig = '';
      f.history = false;
      f.historySig = '';
      f.L = null;
      f.flash = null;
      panel.hidden = true;
    },
    update,
    // 从「现在」「时间轴」或动态里点过来：选中这个任务，挪到看得见的地方
    focus(id) {
      if (!T.tasks.some((t) => t.id === id)) return;
      syncProject();
      if (!f.L || !f.sig) render();
      select(id);
      if (!f.L.pos.has(id)) return;
      // 从别处跳过来的：卡片闪两下，一眼找到（这段时间里重画也带着）
      f.flash = { ids: new Set([id]), until: Date.now() + 2400 };
      const el = nodesEl.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (el) {
        el.classList.remove('flash');
        void el.offsetWidth;
        el.classList.add('flash');
        setTimeout(() => el.classList.remove('flash'), 2600);
      }
    },
    selected(id) {
      if (f.visible || f.sel === id) return;
      f.sel = id;
      f.history = false;
      f.sig = '';
    },
  };
  new ResizeObserver(() => {
    if (!f.visible || !f.L || f.drag || f.link || f.pan) return;
    if (canvas.getBoundingClientRect().width !== f.L.viewport) {
      f.fitted = false;
      render();
      if (f.sel) reveal(f.sel);
    }
    panel.style.top = canvas.offsetTop + 18 + 'px';
  }).observe(canvas);
})();
