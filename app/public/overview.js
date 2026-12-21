'use strict';
// 全局总览首页：打开中控先看所有项目情况，只放三块——等你处理、进行中或已卡住、刚做完的（24 小时内）。
// 待处理就在「等你处理」里处理完：点选项、回复、看全文、去看看 / 看记录、已处理（部件在 app.js，和项目页「当前进展」共用）。
// 所有来自后台和文件的文字一律使用 textContent（h() 的 text），不拼 innerHTML。
(() => {
  const DAY_MS = 24 * 3600000;
  const OVERVIEW_POLL_MS = 10000;

  const st = {
    data: null,
    err: null,
    offline: false,
    fetching: false,
    seenState: false,
    fetchedAt: 0,
    stateHint: '',
  };
  let loadSeq = 0;
  let lastSig = '';
  let revealId = null; // 从通知或链接点进来要看的那条待处理：画出来后滚到眼前，只滚一次

  // 从 /api/state 里抽和任务图相关的变化信号，有变动时立刻重拉 /api/overview，平时按 10 秒节流
  function taskHint() {
    return JSON.stringify([
      (S.projects || []).map((p) => [p.name, p.stage?.id, (p.sessions || []).map((s) => s.doing)]),
      (S.jobs || []).filter((j) => j?.taskId).map((j) => [j.id, j.project, j.taskId, j.status, j.outcome]),
    ]);
  }

  function parseTimeMs(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v) {
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) return ms;
    }
    return null;
  }

  function toIso(v) {
    const ms = parseTimeMs(v);
    return ms != null ? new Date(ms).toISOString() : '';
  }

  function inboxTimeMs(it) {
    return parseTimeMs(it?.createdAt) ?? parseTimeMs(it?.created) ?? parseTimeMs(it?.updated);
  }

  function waitTimeText(ms, now = Date.now()) {
    if (!Number.isFinite(ms)) return '';
    const minutes = Math.max(0, Math.floor((now - ms) / 60000));
    if (minutes < 1) return '刚刚到你这';
    if (minutes < 60) return `${minutes} 分钟前到你这`;
    if (minutes < 1440) {
      const hours = Math.floor(minutes / 60);
      const rem = minutes % 60;
      return rem ? `${hours} 小时 ${rem} 分钟前到你这` : `${hours} 小时前到你这`;
    }
    return `${Math.floor(minutes / 1440)} 天前到你这`;
  }

  function fullTime(v) {
    const ms = parseTimeMs(v);
    return ms != null ? new Date(ms).toLocaleString('zh-CN') : '';
  }

  function rowKeyHandler(onActivate) {
    return (e) => {
      if (e.target !== e.currentTarget && e.target.closest('button, a, input, textarea, select')) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      if (!e.repeat) onActivate(e);
    };
  }

  function buildHead() {
    fill(
      $('ovActs'),
      h('button', {
        class: 'btn small',
        type: 'button',
        text: '刷新',
        onclick: () => {
          lastSig = '';
          refresh();
          load({ force: true });
        },
      }),
    );
  }

  function collectModel(now) {
    const waiting = openInbox()
      .map((it) => ({ it, ts: inboxTimeMs(it) }))
      .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));

    const ovTasks = st.data?.tasks || { blocked: [], doing: [], done: [] };
    const taskMap = new Map();
    for (const list of [ovTasks.blocked || [], ovTasks.doing || [], ovTasks.done || []]) {
      for (const t of list) if (t?.project && t?.id) taskMap.set(`${t.project}\0${t.id}`, t);
    }

    const runningJobs = [];
    const queuedJobs = [];
    const activeTaskKeys = new Set();
    for (const j of S.jobs || []) {
      if (!j || (j.status !== 'running' && j.status !== 'queued')) continue;
      if (j.project && j.taskId) activeTaskKeys.add(`${j.project}\0${j.taskId}`);
      if (j.status === 'running') runningJobs.push(j);
      else queuedJobs.push(j);
    }
    runningJobs.sort((a, b) => (parseTimeMs(b.started) ?? 0) - (parseTimeMs(a.started) ?? 0));
    queuedJobs.sort((a, b) => (parseTimeMs(b.queuedAt || b.started) ?? 0) - (parseTimeMs(a.queuedAt || a.started) ?? 0));

    const blockedTasks = [...(ovTasks.blocked || [])];
    const doingTasks = (ovTasks.doing || []).filter(
      (t) => !(t.project && t.id && activeTaskKeys.has(`${t.project}\0${t.id}`)),
    );

    const runningItems = [
      ...runningJobs.map((j) => ({ kind: 'job-running', j, ts: parseTimeMs(j.started) ?? 0 })),
      ...doingTasks.map((t) => ({ kind: 'task-doing', t, ts: parseTimeMs(t.statusSince || t.updated) ?? 0 })),
    ].sort((a, b) => b.ts - a.ts);

    const activeItems = [
      ...blockedTasks.map((t) => ({ kind: 'task-blocked', t, ts: parseTimeMs(t.statusSince || t.updated) ?? 0 })),
      ...runningItems,
      ...queuedJobs.map((j) => ({ kind: 'job-queued', j, ts: parseTimeMs(j.queuedAt || j.started) ?? 0 })),
    ];

    const doneCutoff = now - DAY_MS;
    const doneTaskKeys = new Set();
    const doneItems = [];
    for (const t of ovTasks.done || []) {
      const ts = parseTimeMs(t.updated || t.statusSince);
      if (ts == null || ts < doneCutoff) continue;
      if (t.project && t.id) doneTaskKeys.add(`${t.project}\0${t.id}`);
      doneItems.push({ kind: 'task-done', t, ts });
    }

    const adoptedJobs = (S.jobs || [])
      .filter((j) => j && j.outcome === 'adopted')
      .map((j) => ({ j, ts: parseTimeMs(j.ended || j.started) }))
      .filter((x) => x.ts != null && x.ts >= doneCutoff)
      .sort((a, b) => b.ts - a.ts);

    const seenWorktrees = new Set();
    for (const { j, ts } of adoptedJobs) {
      if (j.worktree) {
        if (seenWorktrees.has(j.worktree)) continue;
        seenWorktrees.add(j.worktree);
      }
      if (j.project && j.taskId && doneTaskKeys.has(`${j.project}\0${j.taskId}`)) continue;
      doneItems.push({ kind: 'job-adopted', j, ts });
    }
    doneItems.sort((a, b) => b.ts - a.ts);
    const recentDone = doneItems.slice(0, 10);

    return {
      waiting,
      activeItems,
      recentDone,
      taskMap,
      counts: {
        wait: waiting.length,
        running: runningItems.length,
        queued: queuedJobs.length,
        blocked: blockedTasks.length,
      },
      projectCount: (S.projects || []).length,
    };
  }

  function modelSignature(m, now) {
    return JSON.stringify([
      m.projectCount,
      m.waiting.map(({ it, ts }) => [
        it.id,
        it.project,
        it.title,
        it.detail,
        it.relayedAt,
        it.jobId,
        ts != null ? waitTimeText(ts, now) : '',
        (it.choices || []).map((c) => [c.label, c.action, c.kind, c.engine, c.decisionId]),
        !!it.canReply,
        it.options || [],
      ]),
      m.activeItems.map((x) => {
        if (x.kind === 'task-blocked' || x.kind === 'task-doing') {
          const t = x.t;
          return [x.kind, t.project, t.id, t.title, t.who, t.status, t.statusSince || t.updated, t.note];
        }
        const j = x.j;
        const linked = j.project && j.taskId ? m.taskMap.get(`${j.project}\0${j.taskId}`)?.title : '';
        return [
          x.kind,
          j.id,
          j.project,
          j.status,
          j.queueReason,
          j.statusNote,
          j.kind,
          j.coveringFor,
          j.role?.id,
          j.taskId,
          linked,
          j.title,
          j.started,
          j.queuedAt,
        ];
      }),
      m.recentDone.map((x) => {
        if (x.kind === 'task-done') {
          const t = x.t;
          return ['t', t.project, t.id, t.title, t.who, ago(t.updated || t.statusSince)];
        }
        const j = x.j;
        return ['j', j.id, j.project, j.kind, j.coveringFor, j.role?.id, j.taskId, j.title, ago(j.ended || j.started)];
      }),
      S.roleAvatars,
      (S.roles || []).map((r) => [r.id, r.name, r.customAvatar, r.faceUrl, r.crop?.face, r.color]),
      window.onboarding?.overviewSig?.() || '',
    ]);
  }

  function renderSummary(counts) {
    const parts = [];
    if (counts.wait) parts.push(`${counts.wait} 件事等你处理`);
    if (counts.running) parts.push(`${counts.running} 件在跑`);
    if (counts.queued) parts.push(`${counts.queued} 项排队中`);
    if (counts.blocked) parts.push(`${counts.blocked} 项已卡住`);

    const allZero = parts.length === 0;
    // Claude Code 没连上时项目经理开不了工（顶上横条或引导卡已经写了），不能再说「一切正常」
    if (allZero && window.onboarding?.claudeOff?.()) return null;
    const tone = allZero ? 'ok' : counts.blocked ? 'blocked' : counts.wait ? 'wait' : 'running';
    const text = allZero ? '一切正常，没有要你管的事' : parts.join(' · ');

    return h(
      'div',
      { class: `ov-summary tone-${tone}`, role: 'status' },
      h('span', { class: `ov-dot tone-${tone}`, 'aria-hidden': 'true' }),
      h('span', { class: 'ov-summary-text', text }),
    );
  }

  // 等你处理的一条：选项按钮、直接回复（主控问的、不带按钮的，后台给的 canReply）、去看看 / 看记录、已处理都在这一行里
  function renderWaitRow({ it, ts }, now) {
    const waitTxt = ts != null ? waitTimeText(ts, now) : '';
    const flash = inboxFlash(it);
    const acts = [...inboxChoiceButtons(it), inboxLinkButton(it), inboxResolveButton(it)].filter(Boolean);
    return h(
      'li',
      { class: `ov-row is-wait inbox-item${flash?.cls || ''}`, style: flash?.style, 'data-inbox-id': it.id },
      h(
        'div',
        { class: 'ov-main' },
        h(
          'div',
          { class: 'ov-meta' },
          h('span', { class: 'tag', text: it.project || '通用' }),
          waitTxt ? h('span', { class: 'ov-time', text: waitTxt, title: fullTime(ts) }) : null,
          it.relayedAt ? h('span', { class: 'ov-tag-muted', text: '总秘书已转告' }) : null,
        ),
        h('div', { class: 'ov-title', text: it.title || '待处理事项' }),
        inboxDetail(it, 'ov-detail'),
        it.canReply ? inboxReplyBox(it, 'ov') : null,
        acts.length ? h('div', { class: 'ov-acts' }, acts) : null,
      ),
    );
  }

  function renderActiveRow(entry, taskMap) {
    if (entry.kind === 'task-blocked' || entry.kind === 'task-doing') {
      const t = entry.t;
      const blocked = entry.kind === 'task-blocked';
      const sinceIso = toIso(t.statusSince || t.updated);
      const activate = () => goTo({ project: t.project, view: 'flow', task: t.id, flash: true });
      return h(
        'li',
        {
          class: `ov-row ${blocked ? 'is-blocked' : 'is-running'} clickable`,
          tabindex: '0',
          role: 'button',
          title: `点击查看「${t.project}」的任务图`,
          onclick: activate,
          onkeydown: rowKeyHandler(activate),
        },
        whoAvatar(t.who, 'ov-av'),
        h(
          'div',
          { class: 'ov-main' },
          h(
            'div',
            { class: 'ov-meta' },
            blocked
              ? h('span', { class: 'ov-badge is-blocked', text: '已卡住' })
              : h('span', { class: 'ov-badge is-running' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), '进行中'),
            h('span', { class: 'tag', text: t.project }),
            h('span', { class: 'ov-who', text: whoLabel(t.who) }),
          ),
          h('div', { class: 'ov-title' }, h('span', { class: 'ov-id', text: t.id }), t.title),
          t.note ? h('div', { class: 'ov-detail', text: firstLine(t.note, 120) }) : null,
        ),
        sinceIso
          ? h('span', {
              class: `ov-dur ${blocked ? 'is-blocked' : 'is-live'}`,
              'data-clock': sinceIso,
              text: dur(sinceIso),
              title: fullTime(sinceIso),
            })
          : null,
      );
    }

    const j = entry.j;
    const queued = entry.kind === 'job-queued';
    const linked = j.project && j.taskId ? taskMap.get(`${j.project}\0${j.taskId}`) : null;
    const titleText = linked?.title || firstLine(j.title || j.task, 90) || jobKindBase(j);
    const sinceIso = toIso(queued ? j.queuedAt || j.started : j.started);
    const activate = () => goTo({ job: j.id, flash: true });
    return h(
      'li',
      {
        class: `ov-row ${queued ? 'is-queued' : 'is-running'} clickable`,
        tabindex: '0',
        role: 'button',
        title: '点击查看这项外派任务',
        onclick: activate,
        onkeydown: rowKeyHandler(activate),
      },
      avatar(jobWorker(j), 'ov-av'),
      h(
        'div',
        { class: 'ov-main' },
        h(
          'div',
          { class: 'ov-meta' },
          queued
            ? h('span', { class: 'ov-badge is-queued', text: queueText(j) })
            : h('span', { class: 'ov-badge is-running' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), '进行中'),
          h('span', { class: 'tag', text: j.project || '未归属项目' }),
          h('span', { class: 'ov-who', text: jobWorkerName(j) + coverSuffix(j) }),
        ),
        h('div', { class: 'ov-title' }, j.taskId ? h('span', { class: 'ov-id', text: j.taskId }) : null, titleText),
      ),
      sinceIso
        ? h('span', {
            class: `ov-dur ${queued ? 'is-queued' : 'is-live'}`,
            'data-clock': sinceIso,
            text: dur(sinceIso),
            title: fullTime(sinceIso),
          })
        : null,
    );
  }

  function renderDoneRow(entry) {
    if (entry.kind === 'task-done') {
      const t = entry.t;
      const at = t.updated || t.statusSince;
      const activate = () => goTo({ project: t.project, view: 'flow', task: t.id, flash: true });
      return h(
        'li',
        {
          class: 'ov-row is-done clickable',
          tabindex: '0',
          role: 'button',
          title: `点击查看「${t.project}」的任务图`,
          onclick: activate,
          onkeydown: rowKeyHandler(activate),
        },
        whoAvatar(t.who, 'ov-av'),
        h(
          'div',
          { class: 'ov-main' },
          h(
            'div',
            { class: 'ov-meta' },
            h('span', { class: 'ov-badge is-done', text: '已完成' }),
            h('span', { class: 'tag', text: t.project }),
            h('span', { class: 'ov-who', text: whoLabel(t.who) }),
          ),
          h('div', { class: 'ov-title' }, h('span', { class: 'ov-id', text: t.id }), t.title),
        ),
        h('span', { class: 'ov-time', text: ago(at), title: fullTime(at) }),
      );
    }

    const j = entry.j;
    const at = j.ended || j.started;
    const titleText = firstLine(j.title || j.task, 90) || jobKindBase(j);
    const activate = () => goTo({ job: j.id, flash: true });
    return h(
      'li',
      {
        class: 'ov-row is-done clickable',
        tabindex: '0',
        role: 'button',
        title: '点击查看这项外派任务',
        onclick: activate,
        onkeydown: rowKeyHandler(activate),
      },
      avatar(jobWorker(j), 'ov-av'),
      h(
        'div',
        { class: 'ov-main' },
        h(
          'div',
          { class: 'ov-meta' },
          h('span', { class: 'ov-badge is-done', text: '已采纳' }),
          h('span', { class: 'tag', text: j.project || '未归属项目' }),
          h('span', { class: 'ov-who', text: jobWorkerName(j) + coverSuffix(j) }),
        ),
        h('div', { class: 'ov-title' }, j.taskId ? h('span', { class: 'ov-id', text: j.taskId }) : null, titleText),
      ),
      h('span', { class: 'ov-time', text: ago(at), title: fullTime(at) }),
    );
  }

  function renderSection({ cls, title, hint, count, empty, items }) {
    return h(
      'section',
      { class: `ov-sec ${cls || ''}` },
      h(
        'div',
        { class: 'ov-sec-head' },
        h('h2', { text: title }),
        hint ? h('span', { class: 'ov-sec-hint', text: hint }) : null,
        count > 0 ? h('span', { class: 'ov-sec-count', text: String(count) }) : null,
      ),
      items.length
        ? h('ul', { class: 'ov-list' }, ...items)
        : h('div', { class: 'ov-empty', text: empty }),
    );
  }

  // 第一次用、一个项目都没有：告诉他下一步做什么（样子同项目页的空卡片）
  function renderGuide() {
    return h(
      'div',
      { class: 'card-empty' },
      h(
        'div',
        { class: 'empty-card' },
        h('div', { class: 'empty-faces' }, teamFaces()),
        h('h2', { text: '还没有项目' }),
        h('p', { text: '点「新建项目」创建一个，或者直接把已有文件夹加入中控。' }),
        h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '新建项目', onclick: () => openNewProject() })),
      ),
    );
  }

  function render(force = false) {
    if (page !== 'overview') return;
    const body = $('ovBody');
    const sub = $('ovSub');

    if (st.offline && !st.data) {
      lastSig = '';
      // 页面过期了（自动重新载入过还是 403）时说明换成「页面过期了，请重新打开中控」（offlineHint、retryConnect 在 app.js）
      const hint = offlineHint();
      if (sub) sub.textContent = hint;
      fill(
        body,
        h(
          'div',
          { class: 'ov-state' },
          h('b', { text: '未连接到中控后台' }),
          h('span', { text: hint }),
          h('button', {
            class: 'btn small',
            type: 'button',
            text: '重试',
            onclick: async () => {
              if (await retryConnect()) load({ force: true });
            },
          }),
        ),
      );
      return;
    }

    if (st.err && !st.data) {
      lastSig = '';
      if (sub) sub.textContent = '';
      fill(
        body,
        h(
          'div',
          { class: 'ov-state' },
          h('b', { text: '读取总览失败' }),
          h('span', { text: st.err }),
          h('button', { class: 'btn small', type: 'button', text: '重试', onclick: () => load({ force: true }) }),
        ),
      );
      return;
    }

    if (!st.data || !st.seenState) {
      if (sub) sub.textContent = '';
      if (!body.childElementCount) fill(body, h('div', { class: 'ov-state', text: '读取中…' }));
      return;
    }

    // 正在回复框里用输入法选字：先不重画（下一次刷新再画），不然候选字会被打断
    if (replyComposing(body)) return;
    const now = Date.now();
    const m = collectModel(now);
    const sig = modelSignature(m, now);
    if (!force && sig === lastSig) return;
    lastSig = sig;

    if (!m.projectCount && !m.waiting.length && !m.activeItems.length && !m.recentDone.length) {
      if (sub) sub.textContent = '';
      fill(body, window.onboarding?.renderOverviewEmpty?.() || renderGuide());
      return;
    }

    if (sub) sub.textContent = m.projectCount ? `共 ${m.projectCount} 个项目` : '还没有项目';

    const prevScroll = body.scrollTop;
    const obTop = window.onboarding?.renderOverviewTop?.() || null;
    // 重画后光标放回原来那个回复框（打了一半的字在 inboxDrafts 里）
    keepReplyFocus(() => fill(
      body,
      obTop,
      renderSummary(m.counts),
      renderSection({
        cls: 'ov-sec-wait',
        title: '等你处理',
        count: m.waiting.length,
        empty: '没有等你处理的事',
        items: m.waiting.map((w) => renderWaitRow(w, now)),
      }),
      renderSection({
        cls: 'ov-sec-active',
        title: '进行中或已卡住',
        count: m.activeItems.length,
        empty: '当前没有进行中或已卡住的任务',
        items: m.activeItems.map((x) => renderActiveRow(x, m.taskMap)),
      }),
      renderSection({
        cls: 'ov-sec-done',
        title: '刚做完的',
        hint: '最近 24 小时',
        count: m.recentDone.length,
        empty: '最近 24 小时还没有刚做完的事',
        items: m.recentDone.map(renderDoneRow),
      }),
    ));
    const target = revealId && [...body.querySelectorAll('[data-inbox-id]')].find((el) => el.dataset.inboxId === revealId);
    if (target) {
      revealId = null;
      target.scrollIntoView({ block: 'center' });
    } else body.scrollTop = prevScroll;
  }

  // 从通知或链接点进来（goTo 的 inbox）：重画一遍（展开、闪一下），滚到那一条；总览还没读回来就等画出来再滚
  function reveal(id) {
    revealId = id;
    lastSig = '';
    render(true);
  }

  async function load({ force = false } = {}) {
    if (!force && st.fetching) return;
    const seq = ++loadSeq;
    st.fetching = true;
    try {
      const d = await api('/api/overview');
      if (seq !== loadSeq) return;
      st.data = d;
      st.err = null;
      st.offline = false;
      st.fetchedAt = Date.now();
      render();
      // 右栏的成员也看这份任务（全局页按全部项目算）：读到新的马上跟着画，和这里的「N 件在跑」对得上
      if (st.seenState && hudAll()) renderTeam();
    } catch (e) {
      if (seq !== loadSeq) return;
      st.err = e.message;
      if (st.data) st.fetchedAt = Date.now();
      render();
    } finally {
      if (seq === loadSeq) st.fetching = false;
    }
  }

  function enter() {
    lastSig = '';
    if (st.seenState) st.stateHint = taskHint();
    if (st.data && st.seenState) render(true);
    return load({ force: true });
  }

  // 别的全局页（团队、会议室、用量报表、记录）也照样读：右栏按全部项目算，要用各项目的任务；项目页用不到，不读
  function update() {
    st.seenState = true;
    st.offline = false;
    if (!hudAll()) return;
    if (st.data) render();
    const hint = taskHint();
    const hintChanged = st.stateHint !== '' && hint !== st.stateHint;
    st.stateHint = hint;
    if (!st.data || hintChanged || Date.now() - st.fetchedAt >= OVERVIEW_POLL_MS) {
      load();
    }
  }

  function offline() {
    st.offline = true;
    if (page === 'overview' && !st.data) render(true);
  }

  // 新手引导的卡片变了（点开演示、正在打开桌面软件）就马上重画
  function rerender() {
    lastSig = '';
    if (page === 'overview' && st.data && st.seenState) render(true);
  }

  $('overviewBtn').addEventListener('click', () => showPage('overview'));
  buildHead();
  // tasks：各项目任务图里进行中、已卡住、24 小时内做完的（还没读到是 null），右栏和成员弹窗在全局页用
  views.overview = { enter, update, offline, reveal, rerender, tasks: () => st.data?.tasks || null };
})();
