'use strict';
// 「时间轴」：按真实时间摆开，每个人一行：谁什么时候干了多久、谁在等谁。点一段看这件事的经过。
(() => {
  const root = $('timeBody');
  const RANGES = { hour: { label: '最近 1 小时', ms: 3600e3 }, today: { label: '今天', ms: null } };
  let range = localStorage.getItem('zk.timeRange') || 'hour';
  let visible = false;
  let sel = null;
  const ROW_H = 46;

  function windowOf() {
    const now = Date.now();
    if (range === 'today') {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return [Math.min(d.getTime(), now - 3600e3), now + 5 * 60e3];
    }
    return [now - RANGES.hour.ms, now + 5 * 60e3];
  }

  // 主控那一行：从钩子事件里拼出「工作中」「等你批准」的时间段（你发消息、批准后接着做，都算开始工作）。
  // 每个对话分开算（一个对话结束不截断另一个对话的时间段），再把同类的时间段合并成一行
  function sessionSpans(events, now) {
    const spans = [];
    let cur = null; // { kind, from }
    const close = (t) => {
      if (cur && t > cur.from) spans.push({ ...cur, to: t });
      cur = null;
    };
    for (const e of events) {
      const t = evTime(e);
      const ev = e.event === 'notification' ? (e.waitKind === 'permission' ? 'permission' : 'idle') : e.event;
      if (ev === 'prompt' || ev === 'resume') {
        if (!cur || cur.kind !== 'work') {
          close(t);
          cur = { kind: 'work', from: t };
        }
      } else if (ev === 'permission') {
        close(t);
        cur = { kind: 'wait', from: t };
      } else if (ev === 'stop' || ev === 'end' || ev === 'idle') close(t);
    }
    if (cur) spans.push({ ...cur, to: now, open: true });
    return spans;
  }
  const HOOK_EVENTS = new Set(['prompt', 'resume', 'permission', 'notification', 'stop', 'end', 'idle']);
  function mainSpans(events, from, now) {
    const bySession = new Map();
    for (const e of events) {
      if (!HOOK_EVENTS.has(e.event)) continue;
      const key = e.session || '';
      if (!bySession.has(key)) bySession.set(key, []);
      bySession.get(key).push(e);
    }
    const out = [];
    for (const kind of ['work', 'wait']) {
      const list = [...bySession.values()].flatMap((evs) => sessionSpans(evs, now)).filter((s) => s.kind === kind).sort((a, b) => a.from - b.from);
      for (const s of list) {
        const last = out.length && out[out.length - 1].kind === kind ? out[out.length - 1] : null;
        if (last && s.from <= last.to) {
          last.to = Math.max(last.to, s.to);
          last.open = last.open || s.open;
        } else out.push({ ...s });
      }
    }
    return out.filter((s) => s.to > from);
  }

  // 小时工、秘书没有工单：按任务图上任务在他们名下「进行中」的那段时间画
  function helperSpans(events, now) {
    const open = new Map();
    const spans = [];
    for (const e of events) {
      if (e.event !== 'task' || !e.taskId) continue;
      const cur = open.get(e.taskId);
      const helping = e.status === 'doing' && isHelperWho(e.who);
      if (cur && (!helping || e.who !== cur.who)) {
        spans.push({ ...cur, to: evTime(e) });
        open.delete(e.taskId);
      }
      if (helping && !open.has(e.taskId)) open.set(e.taskId, { from: evTime(e), who: e.who, taskId: e.taskId, title: e.title });
    }
    for (const s of open.values()) spans.push({ ...s, to: now, open: true });
    return spans;
  }

  // 「你」那一行：主控问你的事，从问到处理完
  function askSpans(events, now) {
    const open = new Map();
    const spans = [];
    for (const e of events) {
      if (e.event === 'ask') open.set(e.inbox, { from: evTime(e), title: e.title });
      else if (e.event === 'answered' && open.has(e.inbox)) {
        spans.push({ ...open.get(e.inbox), to: evTime(e) });
        open.delete(e.inbox);
      }
    }
    for (const s of open.values()) spans.push({ ...s, to: now, open: true });
    return spans;
  }

  function render() {
    const p = currentProject();
    if (!p) return root.replaceChildren();
    const [from, to] = windowOf();
    const now = Date.now();
    const events = MON.events;
    const jobs = S.jobs.filter((j) => j.project === p.name && new Date(j.ended || now).getTime() >= from && new Date(j.started).getTime() <= to);
    const main = mainRole();
    // 行：你、主控，再加这段时间里干过活的职位（按职位表顺序）
    const rows = [{ key: 'user', label: '你', sub: '拍板、回复', av: avatar('user') }, { key: 'main', label: '主控', sub: main?.name || '', av: avatar(main) }];
    const helpers = helperSpans(events, now).filter((s) => s.to >= from);
    let labelWidth = 132;
    for (const r of S.roles) {
      const engines = new Set(jobs.filter((j) => seatRole(j)?.id === r.id).map((j) => j.kind));
      if (helpers.some((s) => roleForWho(s.who)?.id === r.id)) engines.add(r.engine);
      if (engines.size > 1) labelWidth = Math.max(labelWidth, engines.size === 2 ? 196 : 240);
      if (engines.size) rows.push({ key: r.id, label: r.name, sub: [...engines].sort(byEngine).map(engineText).join('、'), av: avatar(r) });
    }
    const rowIdx = new Map(rows.map((r, i) => [r.key, i]));
    const track = h('div', { class: 'tl-track' });
    const wrap = h('div', { class: 'tl', style: { '--tl-label-width': labelWidth + 'px' } });
    const bars = [];
    const marks = [];

    for (const s of mainSpans(events, from, now)) bars.push({ row: 'main', from: s.from, to: s.to, cls: s.kind === 'wait' ? 'waitbar' : 'mainbar' + (s.open ? ' running' : ''), label: s.kind === 'wait' ? '等你批准' : '工作中', tint: s.kind === 'wait' ? 'var(--st-review)' : 'var(--claude)' });
    for (const s of helpers) bars.push({ row: roleForWho(s.who)?.id, from: s.from, to: s.to, cls: s.open ? 'running' : '', label: `${s.taskId} ${firstLine(s.title || '', 24)}`, tint: 'var(--claude)', task: s.taskId });
    for (const s of askSpans(events, now)) bars.push({ row: 'user', from: s.from, to: s.to, cls: 'waitbar' + (s.open ? ' open' : ''), label: `${s.open ? '待处理：' : ''}${firstLine(s.title || '', 30)}`, tint: 'var(--st-review)' });
    for (const e of events) if (e.event === 'prompt' && evTime(e) >= from) marks.push({ row: 'user', at: evTime(e), title: `${hhmm(evTime(e))} 你发了消息` });
    for (const j of jobs) {
      const r = seatRole(j);
      const waiting = j.status === 'queued' || (j.netRetryAt && j.retrying);
      const end = j.status === 'running' || waiting ? now : new Date(j.ended || j.started).getTime();
      const bits = [];
      if (j.mustFix != null) bits.push(j.mustFix ? `${j.mustFix} 项必改` : '没有必改项');
      if (j.changes) bits.push(`改了 ${j.changes.length} 个文件`);
      bars.push({
        row: r?.id,
        from: new Date(j.started).getTime(),
        to: end,
        cls: waiting ? 'waitbar open' : j.status === 'running' ? 'running' : j.needsHuman || j.status === 'failed' || j.status === 'lost' ? 'bad' : '',
        label: `${j.taskId ? j.taskId + ' ' : ''}${[coverLabel(j), networkNote(j) || (waiting ? queueText(j) : jobKindBase(j))].filter(Boolean).join(' · ')}${bits.length ? ' · ' + bits.join('，') : ''}`,
        tint: waiting ? 'var(--st-review)' : ENGINE_COLOR[j.kind] || 'var(--ink3)',
        task: j.taskId,
        job: j,
      });
    }
    const span = to - from;
    const x = (t) => `${((Math.max(from, Math.min(to, t)) - from) / span) * 100}%`;
    const w = (a, b) => `max(6px, calc(${((Math.min(to, b) - Math.max(from, a)) / span) * 100}% - 2px))`;

    // 刻度
    const stepMin = span <= 2 * 3600e3 ? 10 : span <= 6 * 3600e3 ? 30 : 60;
    const ticks = [];
    const first = new Date(from);
    first.setSeconds(0, 0);
    first.setMinutes(Math.ceil(first.getMinutes() / stepMin) * stepMin);
    for (let t = first.getTime(); t <= to; t += stepMin * 60e3) ticks.push(t);

    const axis = h('div', { class: 'tl-axis' }, ticks.map((t) => h('span', { style: { left: x(t) }, text: hhmm(t) })), h('span', { class: 'nowtag', style: { left: x(now) }, text: `现在 ${hhmm(now)}` }));
    const grid = ticks.map((t) => h('span', { class: 'tl-grid', style: { left: x(t) } }));
    const rowEls = rows.map((r) =>
      h(
        'div',
        { class: 'tl-row', style: { height: ROW_H + 'px' } },
        h('div', { class: 'tl-lab' }, r.av, h('div', {}, h('b', { text: r.label }), h('small', { text: r.sub }))),
        h(
          'div',
          { class: 'tl-lane' },
          bars
            .filter((b) => b.row === r.key)
            .map((b) =>
              h(
                'div',
                {
                  class: `tl-bar ${b.cls}${sel && b.task && b.task !== sel ? ' dim' : ''}${sel && b.task === sel ? ' hl' : ''}`,
                  style: { left: x(b.from), width: w(b.from, b.to), '--tint': b.tint },
                  title: `${b.label}\n${hhmm(b.from)}–${hhmm(b.to)}（${dur(new Date(b.from).toISOString(), new Date(b.to).toISOString())}）`,
                  onclick: () => (b.task ? choose(b.task) : b.job ? openJob(b.job.id) : null),
                },
                h('span', { text: b.label }),
              ),
            ),
          marks.filter((m) => m.row === r.key).map((m) => h('span', { class: 'tl-mark', style: { left: x(m.at) }, title: m.title })),
        ),
      ),
    );
    // 派出去（实线）和交回（虚线）：主控那一行和干活的那一行之间连一条竖线
    const links = [];
    const mi = rowIdx.get('main');
    for (const j of jobs) {
      const ri = rowIdx.get(seatRole(j)?.id);
      if (ri == null) continue;
      const hot = sel && j.taskId === sel;
      const top = (a, b) => Math.min(a, b) * ROW_H + ROW_H / 2;
      const height = Math.abs(ri - mi) * ROW_H;
      const st = new Date(j.started).getTime();
      if (st >= from) links.push(h('span', { class: 'tl-link' + (hot ? ' hl' : ''), style: { left: x(st), top: top(ri, mi) + 'px', height: height + 'px' } }));
      if (j.status !== 'running' && j.status !== 'queued' && !(j.retrying && j.netRetryAt) && j.ended) links.push(h('span', { class: 'tl-link back' + (hot ? ' hl' : ''), style: { left: x(new Date(j.ended).getTime()), top: top(ri, mi) + 'px', height: height + 'px' } }));
    }
    wrap.append(axis, h('div', { class: 'tl-body' }, h('div', { class: 'tl-grids' }, grid, h('span', { class: 'tl-now', style: { left: x(now) } }), h('div', { class: 'tl-links' }, links)), rowEls));
    track.append(wrap);

    fill(
      root,
      h(
        'div',
        { class: 'tl-bar-top' },
        h('div', { class: 'seg tiny' }, Object.entries(RANGES).map(([k, v]) => h('button', { type: 'button', class: k === range ? 'on' : '', text: v.label, onclick: () => setRange(k) }))),
        h('span', { class: 'tl-hint', text: '点击任意一段，查看该任务的进程。' }),
      ),
      jobs.length || events.some((e) => evTime(e) >= from)
        ? track
        : range === 'hour'
          ? h('div', { class: 'hud-empty tl-empty' }, '最近 1 小时暂无动态，可切换到', h('button', { class: 'link', type: 'button', text: '「今天」', onclick: () => setRange('today') }), '查看。')
          : h('div', { class: 'hud-empty tl-empty', text: '今天暂无动态，开始对话或派发任务后会在这里记录' }),
      detail(),
    );
  }

  function setRange(k) {
    range = k;
    localStorage.setItem('zk.timeRange', k);
    render();
  }

  function choose(id) {
    sel = id;
    monSelect(id);
    render();
  }

  // 下面：选中的那件事的经过和用时
  function detail() {
    const t = sel && T.tasks.find((x) => x.id === sel);
    if (!t) return h('div', { class: 'tl-detail' }, h('div', { class: 'box2' }, h('div', { class: 'col-h' }, h('span', { text: '最近动态' }), h('button', { class: 'link', type: 'button', text: '全部动态', onclick: openFeedPanel })), feedList(feedItems(MON.events, 8))));
    const jobs = taskJobs(t);
    const byRole = new Map();
    for (const j of jobs) {
      const key = JSON.stringify([seatRole(j)?.id, j.kind]);
      const ms = (j.status === 'running' || j.status === 'queued' ? Date.now() : new Date(j.ended || j.started).getTime()) - new Date(j.started).getTime();
      byRole.set(key, { name: seatName(j, j.coveringFor || j.kind), tint: ENGINE_COLOR[j.kind] || 'var(--ink3)', ms: (byRole.get(key)?.ms || 0) + ms });
    }
    const total = [...byRole.values()].reduce((a, b) => a + b.ms, 0);
    const first = jobs[0] ? new Date(jobs[0].started).getTime() : null;
    return h(
      'div',
      { class: 'tl-detail' },
      h(
        'div',
        { class: 'box2' },
        h('div', { class: 'mp-head' }, h('h3', {}, h('span', { class: 'id', text: t.id + ' ' }), t.title), h('button', { class: 'btn small', type: 'button', text: '取消选中', onclick: () => choose(null) })),
        h('div', { class: 'mp-meta' }, whoAvatar(t.who), h('span', { text: whoLabel(t.who) }), h('span', { class: `st-chip st-${t.status}`, text: TASK_ST[t.status] }), freezeTag(t), first ? h('span', { text: t.status === 'done' ? `从派发到完成 ${dur(new Date(first).toISOString(), t.updated)}` : `从派发至今 ${dur(new Date(first).toISOString())}` }) : null),
        total
          ? h(
              'div',
              {},
              h('div', { class: 'split' }, [...byRole.values()].map((v) => h('i', { style: { flex: String(v.ms), background: v.tint }, title: v.name }))),
              h('div', { class: 'legend2' }, [...byRole.values()].map((v) => h('span', {}, h('i', { style: { background: v.tint } }), `${v.name} ${dur(new Date(0).toISOString(), new Date(v.ms).toISOString())}`))),
            )
          : null,
        h('div', { class: 'block-title', style: { marginTop: '10px' }, text: '进程' }),
        processView(t),
      ),
      h('div', { class: 'box2' }, h('div', { class: 'col-h' }, h('span', { text: '该任务的动态' })), feedList(feedItems(MON.events.filter((e) => e.taskId === t.id), 12), { empty: '该任务暂无动态' })),
    );
  }

  let sig = '';
  let lastPaint = 0;
  async function update() {
    if (!visible) return;
    await loadFeed();
    const p = currentProject();
    const s = JSON.stringify([p?.name, T.tasks, S.jobs.filter((j) => j.project === p?.name).map((j) => [j.id, j.status, j.ended, j.mustFix, j.queueReason, j.statusNote]), MON.events.length, MON.events[MON.events.length - 1]?.t, sel, range]);
    // 跑着的条要跟着时间变长：没变化时也每 15 秒重画一次
    if (s !== sig || Date.now() - lastPaint > 15000) {
      sig = s;
      lastPaint = Date.now();
      render();
    }
  }

  views.time = {
    show() {
      visible = true;
      sel = MON.sel || sel;
      sig = '';
      update();
    },
    hide() {
      visible = false;
    },
    reset() {
      sel = null;
      sig = '';
    },
    update,
    selected(id) {
      sel = id;
    },
  };
})();
