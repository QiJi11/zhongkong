'use strict';
// 「现在」：先回答现在怎么样了——主控在干嘛、派出去的活到哪了、什么在等你；全部任务压成一条进度线。
const importantEvents = new Set(['dispatch', 'return', 'adopt', 'discard', 'permission', 'ask', 'watchdog', 'failover', 'project']);
function importantEvent(e) {
  if (e.event === 'notification') return e.waitKind === 'permission';
  if (e.event === 'answered') return !!e.auto;
  if (e.event === 'task') return ['freeze', 'unfreeze'].includes(e.action) || (e.status && (!e.fields || e.fields.includes('status')));
  return importantEvents.has(e.event);
}

const recentJob = (j) => Date.now() - new Date(j.ended || j.started).getTime() < 6 * 3600e3;
function dispatchCards(jobs) {
  // 每条引用的两端并入同一组。先连完再收卡片，这样六小时以外的记录也能把前后两段连上。
  const parents = new Map();
  function rootId(id) {
    while (parents.has(id)) id = parents.get(id);
    return id;
  }
  for (const j of jobs) {
    const root = rootId(j.id);
    for (const link of [j.parent, j.substituteFor, j.substitutedBy, j.retriedBy]) {
      if (!link) continue;
      const other = rootId(link);
      if (other !== root) parents.set(other, root);
    }
  }
  const chains = new Map();
  for (const j of jobs) {
    const root = rootId(j.id);
    if (!chains.has(root)) chains.set(root, []);
    chains.get(root).push(j);
  }
  const running = [];
  const recent = [];
  for (const chain of chains.values()) {
    const active = chain.filter((j) => j.status === 'running' || j.status === 'queued' || (j.retrying && j.netRetryAt));
    if (active.length) {
      for (const j of active) running.push({ j, count: chain.length });
    } else {
      // 状态接口按开始时间从新到旧返回，组内保留了这个顺序。
      const j = chain[0];
      if (recentJob(j)) recent.push({ j, count: chain.length });
    }
  }
  recent.sort((a, b) => new Date(b.j.ended || b.j.started) - new Date(a.j.ended || a.j.started));
  return { running, recent: recent.slice(0, 4) };
}

(() => {
  const root = $('nowBody');
  let visible = false;

  function sentence(p, running, waitCount) {
    const main = mainRole();
    const parts = [];
    const cur = mainDoing(T.tasks);
    const asks = p.approvals || [];
    // 开着两个及以上对话：一个个说（最多 3 个），「项目经理开着 2 个对话：「甲」在做「t5 登录页」，正在运行测试；「乙」空闲」
    if (multiSession(p)) {
      const ss = projectSessions(p);
      parts.push(`${main?.name || '主控'}开着 ${ss.length} 个对话：`);
      ss.slice(0, 3).forEach((s, i) => {
        if (i) parts.push('；');
        parts.push(h('span', { class: 'hi', text: `「${sessionLabel(s, 16)}」`, title: sessionLabel(s) }));
        if (s.approval) return parts.push(h('span', { class: 'wt', text: '在等你批准' }));
        if (s.state !== 'working') return parts.push('空闲');
        const t = mainDoing(T.tasks, s.session);
        parts.push(t ? `在做「${t.id} ${firstLine(t.title, 20)}」` : '在工作');
        if (s.action?.text) parts.push(`，正在${firstLine(s.action.text, 30)}`);
      });
      if (ss.length > 3) parts.push(`；还有 ${ss.length - 3} 个对话`);
    } else if (asks.length) parts.push(h('span', { class: 'wt', text: `项目经理${inMainApp('里')}等你批准${asks.length > 1 ? `（${asks.length} 处）` : ''}` }));
    else if (p.state === 'working') {
      parts.push(cur && isHelperWho(cur.who) ? `主控以${whoLabel(cur.who)}的身份在` : '主控在');
      parts.push(cur ? h('span', { class: 'hi', text: `做「${firstLine(cur.title, 24)}」` }) : h('span', { class: 'hi', text: '工作' }));
      const act = mainAction(p);
      if (act) parts.push(`，正在${firstLine(act, 30)}`);
    } else if (p.state === 'idle') parts.push('主控当前空闲');
    else parts.push(window.onboarding?.offTitle?.(p) || '主控当前未运行');
    parts.push('。');
    const out = [h('div', { class: 'say' }, ...parts)];
    if (running.length) {
      const lines = running.slice(0, 2).map((j) =>
        j.retrying && j.netRetryAt ? `${jobWorkerName(j)}：${j.statusNote}` : j.status === 'queued'
          ? `${jobWorkerName(j)}${coverSuffix(j)}（${queueText(j)}${j.taskId ? `，${j.taskId}` : ''}）`
          : `${jobWorkerName(j)}${coverSuffix(j)}正在${jobKindBase(j)}${j.taskId ? `（${j.taskId}）` : ''}`,
      );
      if (running.length > 2) lines.push(`还有 ${running.length - 2} 项外派任务在进行或排队`);
      out.push(h('div', { class: 'say-sub', text: `外派：${lines.join('；')}。` }));
    }
    if (waitCount) out.push(h('div', { class: 'say-sub wt', text: `有 ${waitCount} 件事等你处理。` }));
    if (p.state === 'off') {
      const talk = window.onboarding?.renderTalkBlock?.(p, { where: 'now' });
      out.push(talk || h('div', { class: 'say-sub', text: `下一步：${inMainApp('中')}打开本项目文件夹并开始对话，项目经理就会自动接入。` }));
    }
    return out;
  }

  // 进度线：一排最多放这么多个，再多就分几行；任务多时已完成的先收起成一个，点开再看
  const PER_ROW = 18;
  let showDone = false;
  function route(tasks) {
    if (!tasks.length) return h('div', { class: 'route-empty', text: '任务图还是空的：主控开工后会在这里排任务。' });
    const active = taskOrder(tasks);
    const done = tasks.filter((t) => t.status === 'done');
    const fold = tasks.length > PER_ROW && done.length > 1;
    // 进度线从左往右走：做完的在左，接着是正在做的，最后是没轮到的
    const shown = fold && !showDone ? active : done.concat(active);
    const n = Math.max(1, Math.ceil(shown.length / PER_ROW));
    const per = Math.ceil(shown.length / n); // 几行尽量一样长
    const rows = [];
    for (let i = 0; i < shown.length; i += per) rows.push(shown.slice(i, i + per));
    const toggle = fold
      ? h('button', {
          class: 'route-fold',
          type: 'button',
          title: done.map((t) => t.id).join('、'),
          text: showDone ? '收起已完成' : `已完成 ${done.length} 项 ▾`,
          onclick: () => {
            showDone = !showDone;
            render();
          },
        })
      : null;
    return h(
      'div',
      { class: 'route' + (rows.length > 1 ? ' multi' : '') },
      toggle,
      rows.length ? rows.map((row) => rail(row, rows.length > 1 ? per : row.length)) : h('div', { class: 'route-empty', text: '任务都已完成。' }),
      rows.length === 1 && !fold ? h('div', { class: 'ends' }, h('span', { text: firstLine(shown[0].title, 16) }), h('span', { text: firstLine(shown[shown.length - 1].title, 16) })) : null,
    );
  }

  // 一排：slots 是这一排按多少个位置排（分几行时每排一样宽，最后一排短的靠左）
  function rail(row, slots) {
    const pos = (i) => (slots === 1 ? 50 : (i / (slots - 1)) * 100);
    let lastDone = -1;
    row.forEach((t, i) => t.status === 'done' && (lastDone = i));
    // 冻结的待开始任务：圆点里一个雪花；等上游解冻的：虚线圈
    const cold = (t) => (t.status === 'todo' && isFrozen(t) ? 'frozen' : thawWait(t) ? 'thaw' : '');
    const stops = row.map((t, i) =>
      h(
        'button',
        {
          class: `stop ${t.status}${cold(t) ? ' ' + cold(t) : ''}${MON.sel === t.id ? ' sel' : ''}`,
          type: 'button',
          style: { left: pos(i) + '%' },
          title: `${t.id} ${t.title} · ${whoLabel(t.who)} · ${TASK_ST[t.status]}${cold(t) === 'frozen' ? ' · 已冻结' : cold(t) ? ' · ' + thawText(thawWait(t)) : ''}`,
          onclick: () => openProcess(t.id),
        },
        h('i', {}, cold(t) === 'frozen' ? snowIcon() : null),
        h('span', { text: t.id }),
      ),
    );
    // 正在做、已卡住、已冻结的任务在线下面标一句。挨得近的合成一个标签（「t7、t21 主控在做」），合完还挤就错开成两行
    const live = row
      .map((t, i) => ({ t, i }))
      .filter(({ t }) => t.status === 'doing' || t.status === 'blocked' || cold(t) === 'frozen')
      .map(({ t, i }) => {
        if (cold(t) === 'frozen') return { id: t.id, pos: pos(i), what: '已冻结', cold: true };
        const job = taskJobs(t).find((j) => j.status === 'running');
        const qJob = !job && taskJobs(t).find((j) => j.status === 'queued');
        if (qJob && t.status !== 'blocked') return { id: t.id, pos: pos(i), what: queueText(qJob) };
        // 开着几个对话时，主控名下的写是哪个对话在做
        const sess = taskSession(t);
        const who = t.status === 'blocked' ? '' : job ? jobWorkerName(job) : isMainHat(t.who) ? (sess ? `「${sessionLabel(sess, 8)}」` : '主控') : whoLabel(t.who);
        return { id: t.id, pos: pos(i), what: t.status === 'blocked' ? '已卡住' : `${who}在做`, bad: t.status === 'blocked' };
      });
    const groups = [];
    for (const c of live) {
      const g = groups[groups.length - 1];
      if (g && c.pos - g.items[g.items.length - 1].pos < 14) g.items.push(c);
      else groups.push({ items: [c] });
    }
    const ends = [-100, -100]; // 两行各自排到哪了
    const caps = groups.map((g) => {
      // 同一句话的合在一起说：「t7、t21 主控在做 · t10 小时工在做」
      const byWhat = new Map();
      for (const c of g.items) byWhat.set(c.what, [...(byWhat.get(c.what) || []), c.id]);
      const text = [...byWhat].map(([what, ids]) => `${ids.join('、')} ${what}`).join(' · ');
      const half = Math.min(40, text.length * 0.9); // 估算标签占的宽度（百分比的一半）
      const edge = Math.max(12, half); // 长标签往里让，别被两边切掉
      const center = Math.min(100 - edge, Math.max(edge, g.items.reduce((a, c) => a + c.pos, 0) / g.items.length));
      let r = ends.findIndex((end) => center - half >= end);
      if (r < 0) r = ends[0] <= ends[1] ? 0 : 1;
      ends[r] = center + half;
      const tone = g.items.some((c) => c.bad) ? ' bad' : g.items.every((c) => c.cold) ? ' cold' : '';
      return h('span', { class: 'cap' + tone + (r ? ' row2' : ''), style: { left: center + '%' }, text, title: text });
    });
    return h(
      'div',
      { class: 'rail', style: { '--end': pos(row.length - 1) + '%' } },
      h('span', { class: 'fill', style: { width: (lastDone < 0 ? 0 : pos(lastDone)) + '%' } }),
      ...stops,
      ...caps,
    );
  }

  const taskBtn = (t) => h('button', { class: 'ttl', type: 'button', onclick: () => openProcess(t.id) }, h('span', { class: 'id', text: t.id }), t.title, isHelperWho(t.who) ? `（${whoLabel(t.who)}）` : '');

  // 开着两个及以上对话时主控那一栏每个对话一行：标题、状态、在做的任务、正在干的那一步、上下文用量
  function sessionRow(s) {
    const mine = T.tasks.filter((t) => t.status === 'doing' && t.session === s.session);
    const first = mainDoing(mine, s.session);
    const list = first ? [first, ...mine.filter((t) => t !== first)] : mine;
    const c = s.context?.used != null ? s.context : null;
    return h(
      'li',
      { class: 'sess' + (s.approval ? ' ask' : s.state === 'working' ? ' live' : '') },
      h(
        'div',
        { class: 'sess-h' },
        h('b', { text: sessionLabel(s, 20), title: sessionLabel(s) }),
        c ? h('small', { text: `对话容量 ${Math.round(c.used)}%` }) : null,
        h('span', { class: `pill2 ${s.approval ? 'needs' : s.state}`, text: sessionStateText(s) }),
      ),
      ...list.slice(0, 2).map(taskBtn),
      s.approval?.message ? h('div', { class: 'meta', text: firstLine(s.approval.message, 80) }) : null,
      s.state === 'working' && s.action?.text ? h('div', { class: 'act' }, h('span', { class: 'spin' }), h('span', { text: s.action.text })) : null,
    );
  }

  function mainBox(p) {
    const main = mainRole();
    // 主控自己名下进行中的；没有、而主控正在干活时，列它兼任小时工、秘书在做的那件
    const mineDoing = T.tasks.filter((t) => t.status === 'doing' && isMainHat(t.who));
    const doingMine = mineDoing.length ? mineDoing : p.state === 'working' ? [mainDoing(T.tasks)].filter(Boolean) : [];
    const act = mainAction(p);
    const asks = p.approvals || [];
    const stText = asks.length ? '待批准' : { working: '工作中', idle: '空闲', off: '未运行' }[p.state] || p.state;
    const mine = feedItems(
      MON.events, 4,
      (e) => ['dispatch', 'adopt', 'discard', 'ask'].includes(e.event) || (e.event === 'task' && e.by !== 'user' && e.by !== 'zk'),
      (e) => eventLine(e, true),
    );
    const pmEng = S.main?.engine || '';
    const pmEngName = pmEng ? ENGINE_NAME[pmEng] || pmEng : '';
    const mainAv = pmEng ? roleOnEngine(main, pmEng) : main;
    const subEl = pmEng
      ? h(
          'button',
          {
            class: 'msw-card-eng',
            type: 'button',
            'data-msw-trigger': 'now',
            style: { '--eng': ENGINE_COLOR[pmEng] || 'var(--claude)' },
            title: '点击切换项目经理用哪家',
            'aria-label': `项目经理现在用 ${pmEngName}，点击换一家`,
            onclick: (e) => {
              e.stopPropagation();
              window.mainSwitch?.open?.(null, e.currentTarget);
            },
          },
          h('span', { class: 'msw-dot', 'aria-hidden': 'true' }),
          `现在用 ${pmEngName}`,
        )
      : h('small', { text: `主控 · ${prettyModel(main?.model || '')}` });
    return h(
      'div',
      { class: 'box2' + (asks.length ? ' ask' : p.state === 'working' ? ' live' : '') },
      h('div', { class: 'who' }, avatar(mainAv), h('div', {}, h('b', { text: main?.name || (pmEng ? '项目经理' : '主控') }), subEl), h('span', { class: `pill2 ${asks.length ? 'needs' : p.state}`, text: stText })),
      ...(multiSession(p)
        ? [h('ul', { class: 'sess-list' }, projectSessions(p).map(sessionRow))]
        : [
            ...doingMine.slice(0, 3).map(taskBtn),
            act ? h('div', { class: 'act' }, h('span', { class: 'spin' }), h('span', { text: act })) : null,
          ]),
      mine.length
        ? h(
            'ul',
            { class: 'recent main-recent' },
            mine.map(({ e, line }) => {
              const text = (line.to ? `→ ${whoName(line.to)}：` : '') + line.text;
              return h('li', { title: text }, h('span', { class: 'when', text: hhmm(evTime(e)) }), h('span', { class: 'entry', text }));
            }),
          )
        : null,
    );
  }

  const cardMeta = (j, count, ...extra) => [jobKindBase(j), coverText(j), ...extra, count > 1 ? `前后派了 ${count} 次` : ''].filter(Boolean).join(' · ');

  function jobCard(j, count) {
    const t = j.taskId ? T.tasks.find((x) => x.id === j.taskId) : null;
    const hand = handText(j);
    if (j.status === 'queued' || (j.retrying && j.netRetryAt)) {
      return h(
        'div',
        { class: 'box2 ask' },
        h('div', { class: 'who' }, avatar(jobWorker(j)), h('div', {}, h('b', { text: jobWorkerName(j) }), h('small', { text: cardMeta(j, count) })), h('span', { class: 'pill2 needs', text: j.netRetryAt ? '等网络重试' : queueText(j) })),
        h('div', { class: 'ttl static' }, t ? h('span', { class: 'id', text: t.id }) : null, t ? t.title : firstLine(j.title || j.task, 80)),
        h('div', { class: 'meta', text: networkNote(j) || '额度恢复或你点「继续」后会自动派出。' }),
        h(
          'div',
          { class: 'acts' },
          h('button', { class: 'btn small', type: 'button', text: '看详情', onclick: () => openJob(j.id) }),
          t ? h('button', { class: 'btn small', type: 'button', text: '看任务进程', onclick: () => openProcess(t.id) }) : null,
        ),
      );
    }
    return h(
      'div',
      { class: 'box2 live' },
      h('div', { class: 'who' }, avatar(jobWorker(j)), h('div', {}, h('b', { text: jobWorkerName(j) }), h('small', { text: cardMeta(j, count) })), h('span', { class: 'tm', 'data-clock': j.started, text: dur(j.started) })),
      h('div', { class: 'ttl static' }, t ? h('span', { class: 'id', text: t.id }) : null, t ? t.title : firstLine(j.title || j.task, 80)),
      hand ? h('div', { class: 'hand', title: hand, text: hand }) : null,
      tailBox(j.id, 3),
      h(
        'div',
        { class: 'acts' },
        h('button', { class: 'btn small', type: 'button', text: '看实时记录', onclick: () => openJob(j.id) }),
        t ? h('button', { class: 'btn small', type: 'button', text: '看任务进程', onclick: () => openProcess(t.id) }) : null,
      ),
    );
  }

  // 小时工、秘书手上的活：没有工单，按任务图上记在他们名下、正在做的算
  function helperCard(t) {
    const r = roleForWho(t.who);
    return h(
      'button',
      { class: 'box2 live', type: 'button', onclick: () => openProcess(t.id) },
      h('div', { class: 'who' }, avatar(r), h('div', {}, h('b', { text: r?.name || '' }), h('small', { text: `${ago(t.updated)} 更新` })), h('span', { class: 'pill2 working', text: '进行中' })),
      h('div', { class: 'ttl static' }, h('span', { class: 'id', text: t.id }), t.title),
    );
  }

  function doneCard(j, count) {
    const meta = cardMeta(j, count, j.taskId, `${ago(j.ended || j.started)} ${j.status === 'done' ? '提交' : '结束'}`);
    const bits = [];
    if (j.mustFix != null) bits.push(j.mustFix ? `${j.mustFix} 项必改` : '没有必改项');
    if (j.suggestions) bits.push(`${j.suggestions} 条建议`);
    if (j.changes) bits.push(`改了 ${j.changes.length} 个文件`);
    const st =
      j.outcome === 'adopted'
        ? ['done', '已采纳']
        : j.outcome === 'discarded'
          ? ['', '已放弃']
          : j.needsHuman
            ? ['bad', '需要人工干预']
            : networkNote(j) ? ['wait', j.statusNote]
            : j.substitutedBy
            ? ['wait', `已换${standIn(jobById(j.substitutedBy)?.kind)}接着做`]
            : j.status === 'queued'
            ? ['wait', queueText(j)]
            : j.status === 'failed'
            ? ['bad', '已失败']
            : j.status === 'lost'
            ? ['bad', '已中断']
            : j.status === 'stopped'
              ? ['', '已停止']
              : j.mode === 'write'
                ? ['wait', '等主控验收']
                : ['done', '已提交'];
    return h(
      'button',
      { class: 'box2 mini', type: 'button', onclick: () => (j.taskId ? openProcess(j.taskId) : openJob(j.id)) },
      h('div', { class: 'who' }, avatar(jobWorker(j)), h('div', {}, h('b', { text: jobWorkerName(j) }), h('small', { text: meta })), h('span', { class: `pill2 ${st[0]}`, text: st[1] })),
      bits.length || j.summary ? h('div', { class: 'meta', text: bits.length ? bits.join('，') : firstLine(plainText(j.summary), 90) }) : null,
    );
  }

  function waitCol(p) {
    const items = [];
    for (const a of p.approvals || []) {
      // 开着几个对话时写是哪个对话在等
      const s = multiSession(p) ? sessionOf(p, a.session) : null;
      items.push(h('div', { class: 'box2 ask' }, h('div', { class: 'who' }, avatar(mainRole()), h('div', {}, h('b', { text: '项目经理等你批准' }), h('small', { text: `${s ? `「${sessionLabel(s, 16)}」 · ` : ''}${inMainApp('里')}批准 · ${ago(a.since)}` }))), a.message ? h('div', { class: 'meta', text: firstLine(a.message, 120) }) : null));
    }
    // 「主控等你批准」的待处理和上面的待批准是同一件事，不重复列；其余复用 app.js 共用部件，项目里也能直接点按钮、回复、展开全文
    for (const it of openInbox().filter((i) => i.project === p.name && !String(i.key || '').startsWith('claude-wait:'))) {
      const acts = [...inboxChoiceButtons(it), inboxLinkButton(it, true), inboxResolveButton(it)].filter(Boolean);
      items.push(
        h(
          'div',
          { class: 'box2 ask inbox-item', 'data-inbox-id': it.id },
          h('div', { class: 'who' }, avatar(mainRole()), h('div', {}, h('b', { text: it.source === 'zk' ? '中控提醒你' : '主控问你' }), h('small', { text: ago(it.createdAt || it.created) + (it.relayedAt ? ' · 总秘书已转告' : '') }))),
          h('div', { class: 'ttl static', text: it.title }),
          inboxDetail(it, 'meta'),
          it.canReply ? inboxReplyBox(it, 'now') : null,
          acts.length ? h('div', { class: 'acts' }, ...acts) : null,
        ),
      );
    }
    // 任务图里交给你的事：点卡片看进程，做完了自己点「标为已完成」
    for (const t of T.tasks.filter((t) => t.who === 'user' && (t.status === 'doing' || isReady(t))))
      items.push(
        h(
          'div',
          { class: 'box2 mini ask clickable', onclick: () => openProcess(t.id) },
          h('div', { class: 'who' }, avatar('user'), h('div', {}, h('b', { text: t.title }), h('small', { text: `${t.id} · 需要你完成` }))),
          h('div', { class: 'acts' }, userDoneBtn(p.name, t)),
        ),
      );
    return items;
  }

  // 交接记录（原共享上下文）：每项外派任务结束记一条，谁接手（包括额度用完换上来的）都从这里接着做
  function sharedContext() {
    const rows = (MON.context || []).slice(-6).reverse();
    if (!rows.length) return h('div', { class: 'hud-empty', text: '外派任务做完一项就记一条，换人接着做时从这里接上' });
    return h(
      'ul',
      { class: 'recent' },
      rows.map((e) => {
        if (e.kind === 'handoff') {
          const who = roleRef(e.role)?.name || e.role?.name || engineText(e.engine);
          const handoff = plainText(e.handoff || '').trim().replace(/。；还剩/g, '；还剩');
          return h('li', { title: handoff }, h('span', { class: 'when', text: hhmm(e.t) }), h('span', { text: `${who}写了交接：${firstLine(handoff, 60)}` }));
        }
        const j = { ...e, kind: e.engine };
        const who = isCover(j) ? jobWorkerName(j) + coverSuffix(j) : roleRef(e.role)?.name || e.role?.name || engineText(e.engine);
        const sum = plainText(e.summary || '').trim().replace(/[。；;]+$/, '');
        const open = plainText(e.open || '').trim();
        const tail = [sum, open ? '还剩：' + open : ''].filter(Boolean).join('；').replace(/。；还剩/g, '；还剩');
        return h('li', { title: tail }, h('span', { class: 'when', text: hhmm(e.t) }),
          h('span', { text: `${who}「${firstLine(plainText(e.task), 24)}」${e.status === 'done' ? '完成' : '没做完'}${tail ? '：' + firstLine(tail, 60) : ''}` }));
      }),
    );
  }

  function nextList() {
    const order = taskOrder(T.tasks);
    const list = order.filter((t) => t.status === 'todo' && t.who !== 'user').slice(0, 4);
    if (!list.length) return null;
    const titles = new Map(order.map((t) => [t.id, t.title]));
    return h(
      'ul',
      { class: 'next' },
      list.map((t) => {
        const thaw = thawWait(t);
        const wait = (thaw || t.after || []).map((id) => titles.get(id)).filter(Boolean);
        const suffix = thaw ? '解冻' : '';
        const label = wait.length > 1 ? `等 ${wait.length} 件` : wait.length ? `等「${firstLine(wait[0], 8)}」` : '';
        const note = isFrozen(t) ? '已冻结' : wait.length ? label + suffix : '可以开始';
        const tip = isFrozen(t) ? '已冻结' : wait.length ? wait.map((title) => `等「${title}」${suffix}`).join('\n') : '可以开始';
        const cold = isFrozen(t) || thaw;
        return h('li', { onclick: () => openProcess(t.id) }, whoAvatar(t.who), h('span', { class: 'id', text: t.id }), h('span', { class: 'nt', text: t.title }),
          h('small', { class: cold ? 'cold' : '', title: tip, style: { maxWidth: '45%' } }, cold ? snowIcon() : null, h('span', { text: note, style: { overflow: 'hidden', textOverflow: 'ellipsis' } })));
      }),
    );
  }

  function render() {
    const p = currentProject();
    if (!p) return root.replaceChildren();
    const jobs = S.jobs.filter((j) => j.project === p.name);
    const { running, recent } = dispatchCards(jobs);
    const helpers = T.tasks.filter((t) => t.status === 'doing' && isHelperWho(t.who) && !taskJobs(t).some((j) => j.status === 'running' || j.status === 'queued'));
    const waits = waitCol(p);
    const done = T.tasks.filter((t) => t.status === 'done').length;
    const next = nextList();
    keepReplyFocus(() => fill(
      root,
      h('div', { class: 'now-banner' }, h('div', { class: 'now-say' }, sentence(p, running.map(({ j }) => j), waits.length)), T.tasks.length ? h('div', { class: 'frac' }, h('b', { text: `${done} / ${T.tasks.length}` }), h('small', { text: '任务已完成' })) : null),
      route(T.tasks),
      h(
        'div',
        { class: 'now-cols' },
        h(
          'section',
          {},
          h('div', { class: 'col-h' }, h('span', { text: '主控' })),
          mainBox(p),
          h('div', { class: 'col-h', style: { marginTop: '14px' } }, h('span', { text: '交接记录' }), h('span', { text: MON.context?.length ? `最近 ${Math.min(6, MON.context.length)} 件` : '' })),
          sharedContext(),
        ),
        h(
          'section',
          { class: 'dispatch-col' },
          h('div', { class: 'col-h' }, h('span', { text: '外派任务' }), h('span', { text: running.length + helpers.length ? `${running.length + helpers.length} 项进行中` : '' })),
          running.length || helpers.length ? h('h3', { class: 'dispatch-heading', text: '进行中' }) : null,
          ...running.map(({ j, count }) => jobCard(j, count)),
          ...helpers.map(helperCard),
          recent.length ? h('h3', { class: 'dispatch-heading', text: '最近 6 小时' }) : null,
          ...recent.map(({ j, count }) => doneCard(j, count)),
          running.length || helpers.length || recent.length ? null : h('div', { class: 'hud-empty', text: '暂无外派任务' }),
        ),
        h(
          'section',
          {},
          h('div', { class: 'col-h' }, h('span', { text: '等你处理' }), h('span', { text: waits.length ? `${waits.length} 件` : '' })),
          ...(waits.length ? waits : [h('div', { class: 'hud-empty', text: '没有等你处理的事' })]),
          next ? h('div', { class: 'col-h', style: { marginTop: '14px' } }, h('span', { text: '接下来' })) : null,
          next,
        ),
      ),
      h(
        'section',
        { class: 'now-feed' },
        h('div', { class: 'col-h' }, h('span', { text: '动态' }), h('button', { class: 'link', type: 'button', text: '全部动态', onclick: openFeedPanel })),
        feedList(feedItems(MON.events, 10, importantEvent)),
      ),
    ));
  }

  let sig = '';
  async function update(force) {
    if (!visible) return;
    await loadFeed();
    if (replyComposing(root)) return;
    const p = currentProject();
    const jobs = S.jobs.filter((j) => j.project === p?.name).map((j) => [j.id, j.kind, j.coveringFor, j.status, j.outcome, j.mustFix, j.quota?.reason, j.parent, j.substituteFor, j.substitutedBy, j.retriedBy, j.queueReason, j.statusNote, recentJob(j)]);
    const waits = openInbox().filter((i) => i.project === p?.name).map((i) => [i.id, i.title, i.detail, i.relayedAt, i.jobId, !!i.canReply, i.options || [], (i.choices || []).map((c) => [c.label, c.action, c.kind, c.engine])]);
    const s = JSON.stringify([p?.name, p?.state, p?.approvals, p?.mainAction?.text, projectSessions(p).map((x) => [x.session, x.title, x.state, x.action?.text, x.approval, Math.round(x.context?.used ?? -1)]), T.tasks, jobs, waits, MON.events.length, MON.events[MON.events.length - 1]?.t, MON.context?.length, MON.context?.[MON.context.length - 1]?.t, MON.sel, S.roleAvatars, S.roles.map((r) => [r.id, r.name, r.customAvatar, r.avatarUrl, r.faceUrl, r.crop?.face]), S.main?.engine || '', window.onboarding?.nowSig?.(p) || '']);
    if (s !== sig || force) {
      sig = s;
      render();
    } else refreshTails(root);
    if (MON.panel) renderMonPanel();
  }

  views.now = {
    show() {
      visible = true;
      sig = '';
      update();
    },
    hide() {
      visible = false;
    },
    reset() {
      sig = '';
    },
    rerender() {
      if (visible) {
        sig = '';
        render();
      }
    },
    update,
    selected() {
      if (visible) render();
    },
  };
})();
