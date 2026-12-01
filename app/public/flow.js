'use strict';
// 任务图：每个职位一行（泳道），按依赖从左往右排。可以拖动画布、缩放、把任务拖到别的行换人、点开编辑。
(() => {
  const NODE_W = 208;
  const NODE_H = 72;
  const COL_W = 252;
  const ROW_GAP = 12;
  const LANE_PAD = 14;
  const X0 = 186;
  const EXTRA = 26; // 卡片上多一行（派出去的活、主控正在做的那一步）的高度
  const ST = TASK_ST; // 和其他视图同一套说法（monitor.js）
  const ST_ICON = {
    todo: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/>',
    doing: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="6 3"/>',
    review: '<circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="6" cy="6" r="1.7" fill="currentColor"/>',
    done: '<circle cx="6" cy="6" r="5" fill="currentColor"/><path d="m3.6 6.1 1.7 1.7 3.2-3.4" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>',
    blocked: '<circle cx="6" cy="6" r="5" fill="currentColor"/><path d="M6 3.4v3.2M6 8.4v.2" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>',
  };
  const f = { tx: 24, ty: 16, k: 1, sel: null, fitted: false, visible: false, project: null, sig: '', L: null, drag: null, pan: null, hideDone: localStorage.getItem('zk.flowHideDone') === '1' };

  const canvas = $('flowCanvas');
  const world = $('flowWorld');
  const lanesEl = $('flowLanes');
  const edgesEl = $('flowEdges');
  const nodesEl = $('flowNodes');
  const panel = $('flowPanel');
  // 职位名片单独一层，浮在任务卡上面：任务往左拖时从名片底下滑过，名片始终看得清
  const labelsEl = h('div', { class: 'flow-labels' });
  canvas.append(labelsEl);

  function stChip(s) {
    const chip = h('span', { class: `st-chip st-${s}` });
    chip.innerHTML = `<svg viewBox="0 0 12 12">${ST_ICON[s] || ST_ICON.todo}</svg>`;
    chip.append(ST[s] || s);
    return chip;
  }
  const laneOf = (t) => (t.who === 'user' ? 'user' : roleForWho(t.who)?.id || t.who);

  // 卡片上的实时信息：派出去的活（最近 3 个）、主控正在做的那一步（只放在主控最近在做的那张卡上）
  function liveTaskId(tasks) {
    if (!mainAction(currentProject())) return null;
    const mine = tasks.filter((t) => t.status === 'doing' && isMainHat(t.who));
    mine.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    return mine[0]?.id || null;
  }
  function extrasOf(t, liveId) {
    const chips = t.status === 'done' ? [] : taskJobs(t).slice(-3);
    return { chips, live: t.id === liveId ? mainAction(currentProject()) : '' };
  }
  const heightOf = (x) => NODE_H + (x.chips.length ? EXTRA : 0) + (x.live ? EXTRA : 0);
  function jobChip(j) {
    const r = roleForJob(j);
    let cls = '';
    let text = jobKindText(j);
    if (j.status === 'running') {
      cls = 'running';
      return h('span', { class: 'jobchip running', title: `${r?.name || ''}在${text}` }, avatar(r), h('span', { class: 'spin' }), h('span', { 'data-clock': j.started, text: dur(j.started) }));
    }
    if (j.mustFix) {
      cls = 'bad';
      text += ` · ${j.mustFix} 项必改`;
    } else if (j.outcome === 'adopted' || j.mustFix === 0) cls = 'ok';
    else if (j.needsHuman || j.status === 'failed' || j.status === 'lost') {
      cls = 'bad';
      text += j.needsHuman ? ' · 需要人工干预' : j.status === 'lost' ? ' · 已中断' : ' · 已失败';
    }
    return h('span', { class: `jobchip ${cls}`, title: `${r?.name || ''} · ${text}` }, avatar(r), text);
  }

  function layout(tasks, extras) {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const level = new Map();
    const visit = (t, stack) => {
      if (level.has(t.id)) return level.get(t.id);
      if (stack.has(t.id)) return 0;
      stack.add(t.id);
      let L = 0;
      for (const d of t.after || []) {
        const dt = byId.get(d);
        if (dt) L = Math.max(L, visit(dt, stack) + 1);
      }
      stack.delete(t.id);
      level.set(t.id, L);
      return L;
    };
    tasks.forEach((t) => visit(t, new Set()));
    const keys = [];
    if (tasks.some((t) => t.who === 'user')) keys.push('user');
    for (const r of S.roles) if (tasks.some((t) => laneOf(t) === r.id)) keys.push(r.id);
    for (const t of tasks) if (!keys.includes(laneOf(t))) keys.push(laneOf(t));
    const sorted = [...tasks].sort((a, b) => level.get(a.id) - level.get(b.id) || parseInt(a.id.slice(1)) - parseInt(b.id.slice(1)));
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
    let y = 0;
    for (const k of keys) {
      const hgt = Math.max(100, need.get(k) + LANE_PAD * 2);
      lanes.push({ key: k, top: y, height: hgt });
      y += hgt;
    }
    const laneTop = new Map(lanes.map((l) => [l.key, l.top]));
    const pos = new Map();
    let maxL = 0;
    for (const t of tasks) {
      const L = level.get(t.id);
      maxL = Math.max(maxL, L);
      pos.set(t.id, { x: X0 + L * COL_W, y: laneTop.get(laneOf(t)) + LANE_PAD + off.get(t.id), h: hgtOf.get(t.id) });
    }
    return { lanes, pos, width: X0 + (maxL + 1) * COL_W, height: y, byId };
  }

  function applyView() {
    world.style.transform = `translate(${f.tx}px, ${f.ty}px) scale(${f.k})`;
    lanesEl.style.transform = `translate(0px, ${f.ty}px) scale(${f.k})`;
    labelsEl.style.transform = `translate(0px, ${f.ty}px) scale(${f.k})`;
  }

  function render() {
    const all = T.tasks;
    const tasks = f.hideDone ? all.filter((t) => t.status !== 'done') : all;
    const p = currentProject();
    $('flowEmpty').hidden = !!all.length;
    renderBar(p, all);
    renderTicker();
    if (!all.length) {
      lanesEl.replaceChildren();
      labelsEl.replaceChildren();
      nodesEl.replaceChildren();
      edgesEl.replaceChildren();
      panel.hidden = true;
      f.sel = null;
      fill(
        $('flowEmpty'),
        h(
          'div',
          { class: 'empty-card' },
          h('div', { class: 'empty-faces' }, S.roles.slice(0, 5).map((r) => avatar(r))),
          h('h2', { text: '任务图还是空的' }),
          h('p', { text: '把想法告诉主控，主控会在这里排出每一步：做什么、交给谁、要等哪几步。' }),
          h('div', { class: 'acts' }, h('button', { class: 'btn', type: 'button', text: '新建任务', onclick: addTask })),
        ),
      );
      return;
    }
    const liveId = liveTaskId(tasks);
    const extras = new Map(tasks.map((t) => [t.id, extrasOf(t, liveId)]));
    const L = (f.L = layout(tasks, extras));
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
    // 连线
    edgesEl.setAttribute('width', L.width + 40);
    edgesEl.setAttribute('height', L.height + 40);
    const NS = 'http://www.w3.org/2000/svg';
    const paths = [];
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 8 4 0 8z" fill="currentColor"/></marker>';
    paths.push(defs);
    for (const t of tasks)
      for (const d of t.after || []) {
        const a = L.pos.get(d);
        const b = L.pos.get(t.id);
        if (!a || !b) continue;
        const x1 = a.x + NODE_W;
        const y1 = a.y + a.h / 2;
        const x2 = b.x - 4;
        const y2 = b.y + b.h / 2;
        const dx = Math.max(40, (x2 - x1) / 2);
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`);
        path.setAttribute('marker-end', 'url(#arr)');
        const dep = L.byId.get(d);
        const cls = [];
        if (dep?.status === 'done') cls.push('done');
        if (f.sel && (f.sel === t.id || f.sel === d)) cls.push('hot');
        path.setAttribute('class', cls.join(' '));
        path.style.color = cls.includes('hot') ? 'var(--accent)' : 'var(--line2)';
        paths.push(path);
      }
    edgesEl.replaceChildren(...paths);
    // 节点
    fill(
      nodesEl,
      tasks.map((t) => {
        const ps = L.pos.get(t.id);
        const ex = extras.get(t.id);
        const blockedBy = (t.after || []).filter((d) => L.byId.get(d) && L.byId.get(d).status !== 'done');
        const node = h(
          'div',
          {
            class: `node st-${t.status}${t.status === 'done' ? ' done' : ''}${f.sel === t.id ? ' sel' : ''}${f.flash?.id === t.id && Date.now() < f.flash.until ? ' flash' : ''}`,
            'data-id': t.id,
            tabindex: '0',
            style: { left: ps.x + 'px', top: ps.y + 'px' },
            title: t.note || t.title,
          },
          h('div', { class: 'nt', text: t.title }),
          h('div', { class: 'nm' }, whoAvatar(t.who), stChip(t.status), t.status === 'todo' && blockedBy.length ? h('span', { text: `等 ${blockedBy.join('、')}` }) : null, h('span', { class: 'id', text: t.id })),
          ex.chips.length ? h('div', { class: 'jobs' }, ex.chips.map(jobChip)) : null,
          ex.live ? h('div', { class: 'live' }, h('span', { class: 'spin' }), h('span', { text: ex.live })) : null,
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

  function renderBar(p, tasks) {
    const count = {};
    for (const t of tasks) count[t.status] = (count[t.status] || 0) + 1;
    fill(
      $('flowBar'),
      h('button', { class: 'btn small', type: 'button', text: '新建任务', onclick: addTask }),
      count.done
        ? h('button', {
            class: 'btn small' + (f.hideDone ? ' on' : ''),
            type: 'button',
            text: f.hideDone ? `显示已完成的 ${count.done} 项` : '收起已完成',
            onclick: () => {
              f.hideDone = !f.hideDone;
              localStorage.setItem('zk.flowHideDone', f.hideDone ? '1' : '0');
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

  // ---------- 拖动、缩放 ----------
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
    },
    { passive: false },
  );
  canvas.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.node') || e.button !== 0) return;
    f.pan = { x: e.clientX, y: e.clientY, tx: f.tx, ty: f.ty, moved: false };
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('panning');
  });
  canvas.addEventListener('pointermove', (e) => {
    if (f.pan) {
      const dx = e.clientX - f.pan.x;
      const dy = e.clientY - f.pan.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) f.pan.moved = true;
      f.tx = f.pan.tx + dx;
      f.ty = f.pan.ty + dy;
      applyView();
    } else if (f.drag) dragMove(e);
  });
  const endPointer = (e) => {
    if (f.pan) {
      if (!f.pan.moved && f.sel) select(null);
      f.pan = null;
      canvas.classList.remove('panning');
    } else if (f.drag) dragEnd(e);
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') select(null);
  });

  function laneAt(clientY) {
    if (!f.L) return null;
    const r = canvas.getBoundingClientRect();
    const wy = (clientY - r.top - f.ty) / f.k;
    return f.L.lanes.find((l) => wy >= l.top && wy < l.top + l.height) || null;
  }
  function nodeDown(e, t, node) {
    if (e.button !== 0) return;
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

  // ---------- 编辑面板 ----------
  function select(id) {
    f.sel = id;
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
      panel.hidden = true;
      return;
    }
    if (!force && !panel.hidden && panel.dataset.id === t.id) return;
    panel.hidden = false;
    panel.dataset.id = t.id;
    const st = { who: t.who, status: t.status, after: new Set(t.after || []) };
    const title = h('input', { value: t.title, maxlength: '120' });
    const note = h('textarea', { placeholder: '要注意什么、做到什么程度算完成' });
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
    fill(
      panel,
      h('h3', {}, `任务 ${t.id}`, h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: () => select(null) })),
      h('div', { class: 'proc-wrap' }, h('div', { class: 'block-title', text: '进程' }), processView(t)),
      h('div', { class: 'edit-fold', text: '编辑任务' }),
      h('label', { class: 'field' }, h('span', { text: '任务名称' }), title),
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
              await api(`/api/projects/${enc(T.project)}/tasks/${enc(t.id)}/delete`, { method: 'POST' });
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
              await saveTask(t.id, { title: title.value.trim() || t.title, who: st.who, status: st.status, note: note.value, after: [...st.after] });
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
    await api(`/api/projects/${enc(T.project)}/tasks/${enc(id)}`, { method: 'POST', body: patch });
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
  async function addTask() {
    try {
      const t = await api(`/api/projects/${enc(T.project || current)}/tasks`, { method: 'POST', body: { title: '新任务' } });
      await reload();
      select(t.id);
      const input = panel.querySelector('input');
      input?.focus();
      input?.select();
    } catch (e) {
      toast(e.message, true);
    }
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
      f.fitted = false;
      panel.hidden = true;
    }
    if (f.drag) return;
    const p = currentProject();
    const sig = JSON.stringify([T.tasks, S.roles.map((r) => [r.id, r.name, r.avatarUrl, r.color]), S.jobs.filter((j) => j.project === T.project).map((j) => [j.id, j.status, j.outcome, j.mustFix]), mainAction(p), MON.events.length, MON.events[MON.events.length - 1]?.t, f.hideDone]);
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
      f.fitted = false;
      f.sig = '';
      panel.hidden = true;
    },
    update,
    // 从「现在」「时间轴」或动态里点过来：选中这个任务，挪到看得见的地方
    focus(id) {
      if (!T.tasks.some((t) => t.id === id)) return;
      if (f.hideDone && T.tasks.find((t) => t.id === id)?.status === 'done') {
        f.hideDone = false;
        f.sig = '';
        update();
      }
      select(id);
      const ps = f.L?.pos.get(id);
      if (!ps) return;
      const r = canvas.getBoundingClientRect();
      f.tx = Math.min(12, (r.width - 330) / 2 - (ps.x + NODE_W / 2) * f.k);
      f.ty = r.height / 2 - (ps.y + ps.h / 2) * f.k;
      applyView();
      // 从别处跳过来的：卡片闪两下，一眼找到（这段时间里重画也带着）
      f.flash = { id, until: Date.now() + 2400 };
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
