'use strict';
// 任务图：每个职位一行（泳道），按依赖从左往右排成列。可以拖动画布、缩放、把任务拖到别的行换人、
// 从卡片边上的小圆点拉线定先后、点线断开、按任务或按列冻结、点开编辑，也可以让主控把一段需求拆成任务。
(() => {
  const NODE_W = 208;
  const NODE_H = 72;
  const COL_W = 252;
  const ROW_GAP = 12;
  const LANE_PAD = 14;
  const X0 = 186;
  const HEAD_H = 40; // 列头那一条的高度，泳道从它下面开始
  const LABEL_W = 168; // 左边职位名片那一栏
  const EXTRA = 26; // 卡片上多一行（派出去的活、主控正在做的那一步）的高度
  const NS = 'http://www.w3.org/2000/svg';
  const ST = TASK_ST; // 和其他视图同一套说法（monitor.js）
  const ST_ICON = {
    todo: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/>',
    doing: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="6 3"/>',
    review: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6" cy="6" r="1.7" fill="currentColor"/>',
    done: '<circle cx="6" cy="6" r="5" fill="currentColor"/><path d="m3.6 6.1 1.7 1.7 3.2-3.4" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
    blocked: '<circle cx="6" cy="6" r="5" fill="currentColor"/><path d="M6 3.4v3.2M6 8.4v.2" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>',
  };
  // drag：拖卡片换泳道；pan：拖画布；link：从小圆点拉线；edge：选中的那条线 { from, to }（to 要等 from）
  // hideDone：null 表示还没手动选过（已完成超过 20 项时默认收起），true / false 表示用户自己选过并记在 localStorage
  const savedHideDone = localStorage.getItem('zk.flowHideDone');
  const f = { tx: 24, ty: 16, k: 1, sel: null, fitted: false, visible: false, project: null, sig: '', L: null, drag: null, pan: null, link: null, edge: null, flash: null, hideDone: savedHideDone === '1' ? true : savedHideDone === '0' ? false : null };
  const isHideDone = (all = T.tasks) => (f.hideDone !== null ? f.hideDone : all.filter((t) => t.status === 'done').length > 20);

  const canvas = $('flowCanvas');
  if (IS_WIN) canvas.setAttribute('aria-label', canvas.getAttribute('aria-label').replace('Command', 'Ctrl'));
  const world = $('flowWorld');
  const lanesEl = $('flowLanes');
  const edgesEl = $('flowEdges');
  const nodesEl = $('flowNodes');
  const panel = $('flowPanel');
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
    chip.append(ST[s] || s);
    return chip;
  }
  const laneOf = (t) => (t.who === 'user' ? 'user' : roleForWho(t.who)?.id || t.who);
  const flashing = (id) => !!f.flash && Date.now() < f.flash.until && f.flash.ids.has(id);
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
  // 解冻以后：主控闲着时不会自己接着做，要你在桌面软件里说一句
  function thawToast(text) {
    const state = currentProject()?.state;
    if (state === 'working') return toast(text);
    noteToast(state === 'off'
      ? `${text}。主控当前未运行，请在 Claude 桌面软件中打开本项目并发送「继续」。`
      : `${text}。主控当前空闲，请在 Claude 桌面软件中发送「继续」。`, null, 12000);
  }

  // 卡片上的实时信息：派出去的活（最近 3 个）、主控正在做的那一步（live：liveActions 给的，每个对话在做的那张卡写它自己的）、
  // 开着两个及以上对话时被哪个对话认领了（sess）
  function extrasOf(t, live) {
    const jobs = taskJobs(t);
    const chips = t.status === 'done' ? [] : jobs.filter((j) => !j.netRetryAt || !j.retriedBy).slice(-3);
    return { chips, live: live.get(t.id) || '', sess: taskSession(t) };
  }
  const heightOf = (x) => NODE_H + (x.chips.length ? EXTRA : 0) + (x.live ? EXTRA : 0);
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
      return h('span', { class: 'jobchip queued', title: `${name} · ${qt}` }, avatar(r), qt);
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
    return h('span', { class: `jobchip ${cls}`, title: `${name} · ${text}` }, avatar(r), text);
  }

  // all：完整任务图（定列）；tasks：要画出来的（收起已完成时不含已完成的）
  function layout(all, tasks, extras) {
    const level = taskLevels(all);
    // 整列都收起来的列挤掉，剩下的先后不变
    const cols = [...new Set(tasks.map((t) => level.get(t.id)))].sort((a, b) => a - b);
    const colOf = new Map(cols.map((L, i) => [L, i]));
    const keys = [];
    if (tasks.some((t) => t.who === 'user')) keys.push('user');
    for (const r of S.roles) if (tasks.some((t) => laneOf(t) === r.id)) keys.push(r.id);
    for (const t of tasks) if (!keys.includes(laneOf(t))) keys.push(laneOf(t));
    const sorted = [...tasks].sort((a, b) => level.get(a.id) - level.get(b.id) || taskNum(a) - taskNum(b));
    const stack = new Map(); // 泳道|列 → 已经排到的高度
    const need = new Map(keys.map((k) => [k, 0]));
    const off = new Map();
    const hgtOf = new Map();
    for (const t of sorted) {
      const key = laneOf(t) + '|' + level.get(t.id);
      const y0 = stack.get(key) || 0;
      const ht = heightOf(extras.get(t.id));
      off.set(t.id, y0);
      hgtOf.set(t.id, ht);
      stack.set(key, y0 + ht + ROW_GAP);
      need.set(laneOf(t), Math.max(need.get(laneOf(t)), y0 + ht));
    }
    const lanes = [];
    let y = HEAD_H;
    for (const k of keys) {
      const hgt = Math.max(100, need.get(k) + LANE_PAD * 2);
      lanes.push({ key: k, top: y, height: hgt });
      y += hgt;
    }
    const laneTop = new Map(lanes.map((l) => [l.key, l.top]));
    const pos = new Map();
    for (const t of tasks) pos.set(t.id, { x: X0 + colOf.get(level.get(t.id)) * COL_W, y: laneTop.get(laneOf(t)) + LANE_PAD + off.get(t.id), h: hgtOf.get(t.id) });
    return { lanes, pos, cols, level, width: X0 + Math.max(1, cols.length) * COL_W, height: y, byId: new Map(all.map((t) => [t.id, t])) };
  }

  function applyView() {
    world.style.transform = `translate(${f.tx}px, ${f.ty}px) scale(${f.k})`;
    lanesEl.style.transform = `translate(0px, ${f.ty}px) scale(${f.k})`;
    labelsEl.style.transform = `translate(0px, ${f.ty}px) scale(${f.k})`;
  }

  function svgPath(d, cls) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    if (cls) p.setAttribute('class', cls);
    return p;
  }
  // 从 (x1,y1) 往右出、到 (x2,y2) 的曲线，和它中点的位置
  function curve(x1, y1, x2, y2) {
    const dx = Math.max(40, (x2 - x1) / 2);
    const c1 = x1 + dx;
    const c2 = x2 - dx;
    return { d: `M ${x1} ${y1} C ${c1} ${y1}, ${c2} ${y2}, ${x2} ${y2}`, mx: (x1 + 3 * c1 + 3 * c2 + x2) / 8, my: (y1 + y2) / 2 };
  }

  function render() {
    const all = T.tasks;
    const tasks = isHideDone(all) ? all.filter((t) => t.status !== 'done') : all;
    const p = currentProject();
    $('flowEmpty').hidden = !!all.length;
    renderBar(p, all);
    renderFreezeBar(all);
    renderTicker();
    if (!all.length) {
      for (const el of [lanesEl, labelsEl, nodesEl, edgesEl, colsEl, edgeUi]) el.replaceChildren();
      panel.hidden = true;
      f.sel = null;
      f.edge = null;
      fill(
        $('flowEmpty'),
        h(
          'div',
          { class: 'empty-card' },
          h('div', { class: 'empty-faces' }, S.roles.slice(0, 5).map((r) => avatar(r))),
          h('h2', { text: '任务图还是空的' }),
          h('p', { text: '把想法告诉主控，主控会在这里排出每一步：做什么、交给谁、要等哪几步。' }),
          h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '智能加任务', onclick: openPlan }), h('button', { class: 'btn', type: 'button', text: '手动加任务', onclick: addTask })),
        ),
      );
      return;
    }
    const live = liveActions(tasks);
    const extras = new Map(tasks.map((t) => [t.id, extrasOf(t, live)]));
    const L = (f.L = layout(all, tasks, extras));
    // 泳道（底色）和职位名片（单独一层）
    fill(
      lanesEl,
      L.lanes.map((l) => h('div', { class: 'lane', 'data-lane': l.key, style: { top: l.top + 'px', height: l.height + 'px', width: '8000px' } })),
    );
    labelsEl.style.height = L.height + 'px';
    fill(
      labelsEl,
      L.lanes.map((l) => {
        const r = l.key === 'user' ? null : roleById(l.key);
        return h(
          'div',
          { class: 'lane-label', style: { top: l.top + l.height / 2 + 'px' } },
          l.key === 'user' ? avatar('user') : avatar(r),
          h('div', {}, h('b', { text: l.key === 'user' ? '你' : r?.name || '原职位已删除' }), h('small', { text: l.key === 'user' ? '拍板、验收' : r ? `${prettyModel(r.model)}` : '记得把任务改派给别人' })),
        );
      }),
    );
    // 列头
    fill(
      colsEl,
      L.cols.map((lv, i) => colHead(all, L.level, lv, X0 + i * COL_W)),
    );
    // 连线：每条线下面垫一条看不见的粗线，好点中
    edgesEl.setAttribute('width', L.width + 40);
    edgesEl.setAttribute('height', L.height + 40);
    const paths = [];
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 8 4 0 8z" fill="currentColor"/></marker>';
    paths.push(defs);
    let cut = null;
    for (const t of tasks)
      for (const d of t.after || []) {
        const a = L.pos.get(d);
        const b = L.pos.get(t.id);
        if (!a || !b) continue;
        const c = curve(a.x + NODE_W, a.y + a.h / 2, b.x - 4, b.y + b.h / 2);
        const dep = L.byId.get(d);
        const picked = f.edge?.from === d && f.edge?.to === t.id;
        const cls = [];
        if (dep?.status === 'done') cls.push('done');
        if (dep && isFrozen(dep) && dep.status !== 'done') cls.push('cold'); // 从冻结任务出来的线画成虚线
        if (f.sel && (f.sel === t.id || f.sel === d)) cls.push('hot');
        if (picked) cls.push('pick');
        const hit = svgPath(c.d, 'hit');
        hit.dataset.from = d;
        hit.dataset.to = t.id;
        const path = svgPath(c.d, cls.join(' '));
        path.setAttribute('marker-end', 'url(#arr)');
        path.style.color = picked || cls.includes('hot') ? 'var(--accent)' : 'var(--line2)';
        paths.push(hit, path);
        if (picked) cut = { x: c.mx, y: c.my, from: d, to: t.id };
      }
    if (f.edge && !cut) f.edge = null;
    edgesEl.replaceChildren(...paths);
    fill(
      edgeUi,
      cut ? h('button', { class: 'edge-cut', type: 'button', style: { left: cut.x + 'px', top: cut.y + 'px' }, title: `${cut.to} 不再等 ${cut.from}（也可以按 Delete）`, text: '断开', onclick: cutEdge }) : null,
    );
    // 节点
    fill(
      nodesEl,
      tasks.map((t) => {
        const ps = L.pos.get(t.id);
        const ex = extras.get(t.id);
        const blockedBy = (t.after || []).filter((d) => L.byId.get(d) && L.byId.get(d).status !== 'done');
        const fz = freezeTag(t);
        const node = h(
          'div',
          {
            class: `node st-${t.status}${t.status === 'done' ? ' done' : ''}${isFrozen(t) ? ' frozen' : ''}${thawWait(t) ? ' thaw' : ''}${f.sel === t.id ? ' sel' : ''}${flashing(t.id) ? ' flash' : ''}`,
            'data-id': t.id,
            tabindex: '0',
            style: { left: ps.x + 'px', top: ps.y + 'px' },
            title: t.note || t.title,
          },
          h('div', { class: 'nt', text: t.title }),
          h('div', { class: 'nm' }, whoAvatar(t.who), stChip(t.status), fz || (t.status === 'todo' && blockedBy.length ? h('span', { class: 'wait', text: `等 ${blockedBy.join('、')}` }) : null), ex.sess ? h('span', { class: 'sess-tag', text: sessionLabel(ex.sess, 10), title: `${sessionLabel(ex.sess)}在做` }) : null, h('span', { class: 'id', text: t.id })),
          ex.chips.length ? h('div', { class: 'jobs' }, ex.chips.map(jobChip)) : null,
          ex.live ? h('div', { class: 'live' }, h('span', { class: 'spin' }), h('span', { text: ex.live })) : null,
          port(t, 'in'),
          port(t, 'out'),
        );
        node.addEventListener('pointerdown', (e) => nodeDown(e, t, node));
        node.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            select(t.id);
          }
        });
        return node;
      }),
    );
    applyView();
    if (!f.fitted) {
      f.fitted = true;
      requestAnimationFrame(() => fit(true));
    }
  }

  // 卡片左右边缘中间的小圆点：从右边的点拖出去 = 那张卡要等这张；从左边的点拖出去 = 这张卡要等那张
  function port(t, side) {
    const el = h('span', { class: `port ${side}`, title: side === 'out' ? `拖到别的卡片上：让它等 ${t.id} 做完` : `拖到别的卡片上：让 ${t.id} 等它做完` });
    el.addEventListener('pointerdown', (e) => linkStart(e, t, side));
    return el;
  }

  // 列头：第几列，加上「冻结此列」（这一列有待开始的任务时）/「解冻此列」（这一列有冻结的任务时）
  function colHead(all, level, lv, x) {
    const here = all.filter((t) => level.get(t.id) === lv);
    const toFreeze = here.filter((t) => t.status === 'todo' && !isFrozen(t));
    const toThaw = here.filter(isFrozen);
    const name = `第 ${lv + 1} 列`;
    return h(
      'div',
      { class: 'col-head', style: { left: x + 'px' } },
      h('span', { class: 'cn', text: name }),
      toThaw.length
        ? h(
            'button',
            { class: 'col-btn', type: 'button', title: `解冻这一列的 ${toThaw.length} 个任务`, onclick: () => setFrozen(toThaw.map((t) => t.id), false, (n) => `已解冻${name}的 ${n} 个任务`) },
            snowIcon(),
            '解冻此列',
          )
        : null,
      toFreeze.length
        ? h(
            'button',
            { class: 'col-btn', type: 'button', title: `冻结这一列待开始的 ${toFreeze.length} 个任务，正在做的不受影响`, onclick: () => setFrozen(toFreeze.map((t) => t.id), true, (n) => `已冻结${name}的 ${n} 个任务`) },
            snowIcon(),
            '冻结此列',
          )
        : null,
    );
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
        h('span', { class: 'fz-text', text: `${cold.length} 个任务已冻结：主控不会开始，正在做的不受影响；新加的任务也会默认冻结。` }),
        h('button', { class: 'btn small', type: 'button', text: '全部解冻', onclick: () => setFrozen(cold.map((t) => t.id), false, () => '已全部解冻') }),
      );
    // 右边面板从画布顶上开始，不压住提示条
    panel.style.top = canvas.offsetTop + 18 + 'px';
  }

  function renderBar(p, tasks) {
    const count = {};
    for (const t of tasks) count[t.status] = (count[t.status] || 0) + 1;
    const P = plans.get(T.project);
    fill(
      $('flowBar'),
      h(
        'button',
        { class: 'btn small primary', type: 'button', title: P?.phase === 'running' ? `${pmName()}正在拆任务` : P?.phase === 'done' ? '拆好了，点开确认' : P?.phase === 'failed' ? '没拆成，点开看原因' : `说说想做什么，${pmName()}帮你拆成任务`, onclick: openPlan },
        P?.phase === 'running' ? h('span', { class: 'spin light' }) : P?.phase === 'done' || P?.phase === 'failed' ? h('span', { class: 'plan-dot' + (P.phase === 'failed' ? ' bad' : '') }) : null,
        '智能加任务',
      ),
      h('button', { class: 'btn small', type: 'button', text: '手动加任务', onclick: addTask }),
      count.done
        ? h('button', {
            class: 'btn small' + (isHideDone(tasks) ? ' on' : ''),
            type: 'button',
            text: isHideDone(tasks) ? `显示已完成（${count.done}）` : '收起已完成',
            onclick: () => {
              const next = !isHideDone(tasks);
              f.hideDone = next;
              localStorage.setItem('zk.flowHideDone', next ? '1' : '0');
              f.fitted = false;
              f.sig = '';
              update();
            },
          })
        : null,
      h(
        'div',
        { class: 'flow-zoom' },
        h('button', { class: 'btn small', type: 'button', text: '适应窗口', onclick: () => fit(false) }),
        h('button', { class: 'btn small', type: 'button', text: '默认大小', onclick: () => fit(true) }),
        h('button', { class: 'btn small', type: 'button', text: '－', title: '缩小', onclick: () => zoomBy(1 / 1.2) }),
        h('button', { class: 'btn small', type: 'button', text: '＋', title: '放大', onclick: () => zoomBy(1.2) }),
      ),
      h(
        'div',
        { class: 'legend' },
        Object.keys(ST).map((s) => h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, stChip(s), String(count[s] || 0))),
      ),
    );
  }

  // readable=true：开图时用，缩到看得清字为止，横向放不下就拖着看；按钮「适应窗口」才缩到全部放下
  function fit(readable) {
    if (!f.L) return;
    const r = canvas.getBoundingClientRect();
    const availW = r.width - (panel.hidden ? 30 : 330);
    const all = Math.min(1, availW / (f.L.width + 20), (r.height - 30) / (f.L.height + 10));
    const k = readable === true ? Math.max(0.72, Math.min(1, (r.height - 30) / (f.L.height + 10))) : Math.max(0.3, all);
    f.k = k;
    f.tx = 12;
    f.ty = Math.max(12, (r.height - f.L.height * k) / 2);
    applyView();
  }
  function zoomBy(m, cx, cy) {
    const r = canvas.getBoundingClientRect();
    const px = cx ?? r.width / 2;
    const py = cy ?? r.height / 2;
    const k2 = Math.max(0.3, Math.min(2, f.k * m));
    f.tx = px - ((px - f.tx) * k2) / f.k;
    f.ty = py - ((py - f.ty) * k2) / f.k;
    f.k = k2;
    applyView();
  }
  // 卡片不在看得见的地方（被职位名片、右边面板、底部动态挡着也算）就挪过去
  function reveal(id) {
    const ps = f.L?.pos.get(id);
    if (!ps) return;
    const r = canvas.getBoundingClientRect();
    const left = LABEL_W * f.k + 12;
    const right = r.width - (panel.hidden ? 16 : 330);
    const bottom = r.height - (ticker.hidden ? 12 : 56);
    const x1 = ps.x * f.k + f.tx;
    const x2 = (ps.x + NODE_W) * f.k + f.tx;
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
      const r = canvas.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomBy(Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
      else {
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
      else if (!moved && (f.sel || f.edge)) select(null);
    } else if (f.drag) dragEnd(e);
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (f.link) linkEnd(true);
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
    f.drag = { t, node, x: e.clientX, y: e.clientY, moved: false, lane: laneOf(t) };
    canvas.setPointerCapture(e.pointerId);
  }
  function dragMove(e) {
    const d = f.drag;
    const dx = (e.clientX - d.x) / f.k;
    const dy = (e.clientY - d.y) / f.k;
    if (!d.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
    d.moved = true;
    d.node.classList.add('dragging');
    d.node.style.transform = `translate(${dx}px, ${dy}px)`;
    const l = laneAt(e.clientY);
    lanesEl.querySelectorAll('.lane').forEach((el) => el.classList.toggle('drop', !!l && el.dataset.lane === l.key && l.key !== d.lane));
  }
  async function dragEnd(e) {
    const d = f.drag;
    f.drag = null;
    lanesEl.querySelectorAll('.lane.drop').forEach((el) => el.classList.remove('drop'));
    if (!d.moved) return select(d.t.id);
    const l = laneAt(e.clientY);
    d.node.style.transform = '';
    d.node.classList.remove('dragging');
    if (!l || l.key === d.lane) return;
    try {
      await saveTask(d.t.id, { who: l.key });
      toast(`「${d.t.title}」交给了${whoLabel(l.key)}`);
    } catch (err) {
      toast(err.message, true);
    }
  }
  // 拖到泳道之外的空白行：给没有任务的职位开一行
  // （没有任务的职位不显示泳道，要换给它，点开任务在面板里选）

  // ---------- 拉线：B 要等 A ----------
  // 从 A 右边的点拖到 B，或者从 B 左边的点拖到 A，都是「B 要等 A」。成环按完整任务图判断（不管收没收起已完成）
  const linkPair = (origin, side, other) => (side === 'out' ? { src: origin, dep: other } : { src: other, dep: origin });
  function upstreamOf(id, byId) {
    const seen = new Set();
    const stack = [...(byId.get(id)?.after || [])];
    while (stack.length) {
      const x = stack.pop();
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...(byId.get(x)?.after || []));
    }
    return seen;
  }
  function linkProblem(src, dep, byId) {
    if (src === dep) return '不能连自己';
    if ((byId.get(dep)?.after || []).includes(src)) return '已经连着了';
    if (upstreamOf(src, byId).has(dep)) return '会互相等待';
    return '';
  }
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
    const byId = new Map(T.tasks.map((x) => [x.id, x]));
    const why = new Map(
      T.tasks.map((x) => {
        const { src, dep } = linkPair(t.id, side, x.id);
        return [x.id, linkProblem(src, dep, byId)];
      }),
    );
    f.link = { id: t.id, side, ax: side === 'out' ? ps.x + NODE_W : ps.x, ay: ps.y + ps.h / 2, cx: e.clientX, cy: e.clientY, why, over: null };
    canvas.setPointerCapture(e.pointerId);
    canvas.focus({ preventScroll: true });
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
    linkTip.textContent = bad || `${dep} 要等 ${src}`;
    linkTip.className = 'link-tip' + (bad ? ' bad' : '');
    linkTip.style.left = k.cx - r.left + 14 + 'px';
    linkTip.style.top = k.cy - r.top + 16 + 'px';
    linkTip.hidden = false;
  }
  // 拖到画布边上：慢慢往那边移（不移出任务图太远）
  function linkTick() {
    const k = f.link;
    if (!k) return;
    const r = canvas.getBoundingClientRect();
    const right = panel.hidden ? r.right : panel.getBoundingClientRect().left;
    const bottom = ticker.hidden ? r.bottom : ticker.getBoundingClientRect().top;
    const E = 48;
    const V = 11;
    const sp = (d) => (d < E ? ((E - Math.max(0, d)) / E) * V : 0);
    let vx = sp(k.cx - r.left - LABEL_W * f.k) - sp(right - k.cx);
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
      toast(`已连上：${dep} 要等 ${src}`);
    } catch (err) {
      toast(err.message, true);
      render();
    }
  }

  // ---------- 选中线、断开 ----------
  function pickEdge(edge) {
    f.edge = edge;
    canvas.focus({ preventScroll: true });
    render();
  }
  async function cutEdge() {
    const e = f.edge;
    f.edge = null;
    const t = e && T.tasks.find((x) => x.id === e.to);
    if (!t) return render();
    try {
      await saveTask(t.id, { after: (t.after || []).filter((a) => a !== e.from) });
      noteToast(`已断开：${e.to} 不再等 ${e.from}`, {
        label: '撤销',
        run: async () => {
          const cur = T.tasks.find((x) => x.id === e.to);
          if (!cur) return toast(`${e.to} 已经不在任务图里了`, true);
          try {
            await saveTask(cur.id, { after: [...new Set([...(cur.after || []), e.from])] });
            toast(`已恢复：${e.to} 要等 ${e.from}`);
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
    f.sel = id;
    f.edge = null;
    if (id) {
      MON.sel = id;
      closeMonPanel();
    }
    nodesEl.querySelectorAll('.node').forEach((n) => n.classList.toggle('sel', n.dataset.id === id));
    renderPanel(true);
    render();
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
    update();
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
      reveal(t.id);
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
  const pmName = () => mainRole()?.name || '主控';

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
    if (f.visible && T.project === P.project) renderBar(currentProject(), T.tasks);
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
    return h('label', { class: 'plan-freeze' }, cb, snowIcon(), '加入后先冻结（主控暂不开始）');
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

  async function update() {
    if (!f.visible) return;
    await loadFeed();
    if (f.project !== T.project) {
      f.project = T.project;
      f.sel = null;
      f.edge = null;
      f.fitted = false;
      panel.hidden = true;
    }
    if (f.drag || f.link) return; // 拖着卡片、拉着线的时候不重画
    const p = currentProject();
    const sig = JSON.stringify([T.tasks, S.roleAvatars, S.roles.map((r) => [r.id, r.name, r.customAvatar, r.avatarUrl, r.faceUrl, r.crop?.face, r.color]), S.jobs.filter((j) => j.project === T.project).map((j) => [j.id, j.kind, j.coveringFor, j.status, j.outcome, j.mustFix, j.queueReason, j.statusNote, j.retriedBy]), mainAction(p), projectSessions(p).map((s) => [s.session, s.title, s.state, s.action?.text]), MON.events.length, MON.events[MON.events.length - 1]?.t, isHideDone(T.tasks)]);
    if (sig === f.sig) return;
    f.sig = sig;
    render();
    if (f.sel && !panel.contains(document.activeElement)) renderPanel(true);
    if (MON.panel) renderMonPanel();
  }

  views.flow = {
    show() {
      f.visible = true;
      f.sig = '';
      update();
      if (f.L && !f.fitted) fit(true);
    },
    hide() {
      f.visible = false;
    },
    reset() {
      f.sel = null;
      f.edge = null;
      f.fitted = false;
      f.sig = '';
      if (localStorage.getItem('zk.flowHideDone') === null) f.hideDone = null;
      panel.hidden = true;
    },
    update,
    // 从「现在」「时间轴」或动态里点过来：选中这个任务，挪到看得见的地方
    focus(id) {
      if (!T.tasks.some((t) => t.id === id)) return;
      if (isHideDone(T.tasks) && T.tasks.find((t) => t.id === id)?.status === 'done') {
        f.hideDone = false;
        f.sig = '';
        update();
      }
      select(id);
      const ps = f.L?.pos.get(id);
      if (!ps) return;
      const r = canvas.getBoundingClientRect();
      // 放在职位名片那一栏和右边面板之间的正中
      f.tx = Math.min(12, (LABEL_W * f.k + r.width - 330) / 2 - (ps.x + NODE_W / 2) * f.k);
      f.ty = r.height / 2 - (ps.y + ps.h / 2) * f.k;
      applyView();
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
      f.sig = '';
    },
  };
  new ResizeObserver(() => {
    if (f.visible && f.L && f.k) applyView();
  }).observe(canvas);
})();
