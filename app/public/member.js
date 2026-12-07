'use strict';
(() => {
  const head = h('header', { class: 'member-pop-head' });
  const work = h('section');
  const cover = h('section');
  const recent = h('section');
  const pop = h('aside', { id: 'memberPop', class: 'member-pop', role: 'dialog', tabindex: '-1', hidden: true }, head, work, cover, recent);
  document.body.append(pop);
  let selected = null;
  const rowOf = (id) => document.querySelector(`#team .member.clickable[data-role="${CSS.escape(id)}"]`);

  // 外派任务是谁在干：接替的算小时工（monitor.js 的 jobWorker）
  const workerOf = jobWorker;

  function statusText(st, r) {
    if (st.cls === 'handed') return `外派给${st.job ? jobWorkerName(st.job) : tempName()}`;
    if (st.cls === 'needs') {
      if (st.text.startsWith('排队中')) return queueText(st.job);
      if (S.cooldowns?.[r.engine] && !r.main) return '额度用完';
      if (st.text.startsWith('已暂停派活')) return '已暂停派活';
      return st.text.startsWith('额度快用完') ? '额度快用完' : '等你批准';
    }
    if (st.text.endsWith('停用中')) return st.text;
    if (S.covers?.[r.id] && !S.pauses?.[S.covers[r.id].engine]?.paused) return '顶班中';
    return st.cls === 'busy' ? '工作中' : '空闲';
  }

  function sessionCards(p, tasks) {
    if (!p) return [];
    let sessions = projectSessions(p);
    const single = sessions.length <= 1;
    if (single) {
      if (!sessions.length && p.state === 'off' && !p.approvals?.length) return [];
      const s = sessions[0] || {};
      sessions = [{ ...s, state: p.state, since: p.since ?? s.since, action: p.mainAction, approval: p.approvals?.[0], context: p.context || s.context }];
    }
    return sessions.map((s) => {
      const task = mainDoing(tasks, s.session) || (single && mainDoing(tasks));
      return {
        title: s.session ? sessionLabel(s) : '主控对话', status: sessionStateText(s),
        taskId: task?.id, taskTitle: task?.title, since: s.state === 'working' ? s.since : null,
        action: s.state === 'working' ? s.action?.text : '', approval: s.approval?.message, used: s.context?.used,
      };
    });
  }

  function taskStart(t) {
    const e = MON.project === T.project && MON.events.findLast((e) =>
      e.event === 'task' && e.taskId === t.id && e.status === 'doing' &&
      (e.action === 'add' || (e.action === 'update' && (!e.fields || e.fields.includes('status')))));
    return e ? evTime(e) : t.updated;
  }

  function coverNotes(r, running, queued = []) {
    const notes = [];
    const cov = S.covers?.[r.id];
    const cool = S.cooldowns?.[r.engine];
    const pause = S.pauses?.[r.engine];
    const low = S.lowQuota?.[r.engine];
    const isOff = (pause?.window === 'off' || !!S.enginesOff?.[r.engine]) && !r.main;
    // 停用、顶班、额度用完、暂停派活、额度快用完是同一件事的几个阶段：只说最要紧的那句，不重复
    if (isOff) {
      notes.push({ text: `${ENGINE_NAME[r.engine]} 停用中，派给它的活会换别家做` });
    } else {
      if (cov && !S.pauses?.[cov.engine]?.paused) notes.push({ text: `现在由${standIn(cov.engine)}顶班，约 ${hhmm(cov.until)} 换回来` });
      if (cool && !r.main) {
        const mins = Math.max(1, Math.ceil((cool.until - Date.now()) / 60000));
        notes.push({ text: `${ENGINE_NAME[r.engine]} 额度用完，约 ${mins} 分钟后恢复${cov ? '' : `，派来的活由${tempName()}接替`}` });
      }
      if (pause?.paused && !r.main && !cool) {
        notes.push({
          text: pause.window === '7d'
            ? `${ENGINE_NAME[r.engine]} 7 天额度 ${pause.pct}%，已暂停派活，等你说继续`
            : `${ENGINE_NAME[r.engine]} 5 小时额度 ${pause.pct}%，已暂停派活${pause.resetAt ? `，约 ${hhmm(pause.resetAt)} 恢复` : ''}`,
        });
      }
      if (low && r.mode !== 'self' && !cov && !(cool && !r.main) && !(pause?.paused && !r.main)) notes.push({ text: `额度快用完：已用 ${low.used}%${low.resetsAt ? `，约 ${hhmm(low.resetsAt)} 恢复` : ''}` });
    }
    for (const j of queued) {
      if (workerOf(j)?.id === r.id) notes.push({ job: j.id, text: `${j.taskId || firstLine(j.title || j.task, 60)} ${queueText(j)}` });
    }
    for (const j of running) {
      if (!j.coveringFor) continue;
      if (r.id === 'temp') {
        notes.push({ job: j.id, text: `正在接替${seatName(j, j.coveringFor)}${j.taskId ? `（${j.taskId}）` : ''}` });
      } else if (seatRole(j)?.id === r.id) {
        notes.push({ job: j.id, since: j.started, text: `${j.taskId || firstLine(j.title || j.task, 60)} 的活外派给${jobWorkerName(j)}` });
      }
    }
    return notes;
  }

  // 与 now.js 的 doneCard 使用相同的结果优先级。
  function resultTag(j) {
    if (j.outcome === 'adopted') return ['done', '已采纳'];
    if (j.outcome === 'discarded') return ['', '已放弃'];
    if (j.needsHuman) return ['bad', '需要人工干预'];
    if (networkNote(j)) return ['wait', j.statusNote];
    if (j.substitutedBy) return ['wait', `已换${tempName()}接着做`];
    if (['failed', 'lost', 'stopped'].includes(j.status)) return [j.status === 'stopped' ? '' : 'bad', JOB_ST[j.status]];
    return j.mode === 'write' ? ['wait', '等主控验收'] : ['done', '已提交'];
  }

  function submissions(r, jobs, tasks) {
    const rows = [];
    for (const j of jobs) {
      if (j.status === 'running' || j.status === 'queued') continue;
      const covered = j.coveringFor && seatRole(j)?.id === r.id;
      if (!covered && workerOf(j)?.id !== r.id) continue;
      const bits = [];
      if (j.mustFix != null) bits.push(j.mustFix ? `${j.mustFix} 项必改` : '没有必改项');
      if (j.suggestions) bits.push(`${j.suggestions} 条建议`);
      if (j.changes) bits.push(`改了 ${j.changes.length} 个文件`);
      const title = tasks.find((t) => t.id === j.taskId)?.title || firstLine(j.title || j.task, 60) || '外派任务';
      rows.push({
        job: j.id, time: j.ended || j.started, title: [j.taskId, title].filter(Boolean).join(' '),
        cover: j.coveringFor ? `${jobWorkerName(j)}接替` : '', result: bits.join('，') || firstLine(j.summary, 90), tag: resultTag(j),
      });
    }
    for (const t of tasks) {
      if (t.status === 'done' && (r.main ? isMainHat(t.who) : (r.mode === 'self' || r.id === 'temp') && t.who === r.id)) {
        rows.push({ task: t.id, time: t.updated, title: `${t.id} ${t.title}`, tag: ['done', '已完成'] });
      }
    }
    return rows.sort((a, b) => new Date(b.time) - new Date(a.time)).slice(0, 3)
      .map((row) => ({ ...row, when: ago(row.time) }));
  }

  const heading = (text) => h('h3', { text });
  const meta = (text) => h('div', { class: 'member-meta', text });
  const pill = (cls, text) => h('span', { class: `pill2 ${cls}`, text });
  const card = (...kids) => h('div', { class: 'member-work' }, ...kids);
  function clock(start) {
    if (!start) return null;
    // data-clock 是 DOM 字符串，事件和对话的毫秒时间戳先转成 ISO。
    const iso = typeof start === 'number' ? new Date(start).toISOString() : start;
    return h('span', { class: 'member-clock' }, '已做 ', h('span', { 'data-clock': iso, text: dur(iso) }));
  }
  function link(kind, id, cls, ...kids) {
    return h('button', { class: cls, type: 'button', 'data-kind': kind, 'data-id': id }, ...kids);
  }
  const taskLink = (id, title) => link('task', id, 'member-title', id, ' ', title);
  function drawWork({ jobs, sessions, tasks }) {
    const rows = jobs.map((j) => card(
      j.task ? taskLink(j.task, j.title) : h('b', { text: j.title }),
      h('div', { class: 'member-meta' }, j.kind, ' · ', clock(j.since)),
      h('code', { class: 'member-meta', text: j.id, title: '外派任务编号' }),
      tailBox(j.id, 2),
      h('div', { class: 'member-actions' }, link('job', j.id, 'btn small', '看实时记录'),
        j.task ? link('task', j.task, 'link', '看这件事的进程') : null),
    ));
    for (const s of sessions) rows.push(card(
      h('div', { class: 'member-line' }, h('b', { text: s.title }), pill(s.approval || s.status === '待批准' ? 'needs' : s.status === '工作中' ? 'working' : '', s.status)),
      s.taskId ? taskLink(s.taskId, s.taskTitle) : null,
      s.action ? h('div', { class: 'member-action', text: s.action }) : null,
      s.approval ? meta(s.approval) : null,
      h('div', { class: 'member-meta' }, clock(s.since), s.since ? ' · ' : '', s.used == null ? '上下文暂无数据' : `上下文已用 ${Math.round(s.used)}%`),
    ));
    for (const t of tasks) rows.push(card(taskLink(t.id, t.title), clock(t.since), t.action ? h('div', { class: 'member-action', text: t.action }) : null));
    return [heading('在做'), ...(rows.length ? rows : [meta('现在空闲。')])];
  }

  function drawNotes(notes) {
    return [heading('顶班和接替'), ...notes.map((n) => n.job
      ? link('job', n.job, 'link member-note', n.text, n.since ? ' · ' : '', clock(n.since))
      : h('div', { class: 'member-note', text: n.text }))];
  }
  function drawRecent(rows) {
    return [heading('最近提交'), ...(rows.length ? rows.map((item) =>
      link(item.job ? 'job' : 'task', item.job || item.task, 'member-submission',
        h('span', { class: 'member-line' }, h('b', { text: item.title }), pill(...item.tag)),
        item.result ? h('span', { text: item.result }) : null,
        h('small', { class: 'member-meta', text: [item.cover, item.when].filter(Boolean).join(' · ') })))
      : [meta('还没有提交过。')])];
  }

  function updatePart(part, data, draw) {
    const signature = JSON.stringify(data);
    if (part.signature === signature) return false;
    part.signature = signature;
    fill(part, draw(data));
    return true;
  }

  function position() {
    if (selected === null) return;
    const row = rowOf(selected);
    if (!row?.getClientRects().length || !$('jobDetail').hidden) return closeMember();
    const hud = $('hud').getBoundingClientRect();
    const anchor = row.getBoundingClientRect();
    const inside = hud.left < 340;
    pop.style.width = inside ? `${Math.min(320, hud.width - 16)}px` : '';
    pop.style.left = `${inside ? hud.right - pop.offsetWidth - 8 : hud.left - pop.offsetWidth - 8}px`;
    pop.style.top = `${Math.max(8, Math.min(inside ? anchor.bottom + 4 : anchor.top, innerHeight - pop.offsetHeight - 8))}px`;
  }

  function renderMemberPop() {
    if (selected === null) return;
    const r = roleById(selected);
    const row = rowOf(selected);
    if (!r || !row || team.edit) return closeMember();
    const p = currentProject();
    const tasks = p && T.project === p.name ? T.tasks : [];
    const jobs = p ? S.jobs.filter((j) => j.project === p.name) : [];
    const running = jobs.filter((j) => j.status === 'running');
    const queued = jobs.filter((j) => j.status === 'queued');
    const st = memberStatus(r, p);
    const status = statusText(st, r);
    const model = [ENGINE_NAME[r.engine], prettyModel(r.model), r.modeLabel].filter(Boolean).join(' · ');
    row.classList.add('on');
    row.setAttribute('aria-expanded', 'true');
    pop.setAttribute('aria-label', `${r.name}的进度`);
    const scroll = pop.scrollTop;
    const focus = document.activeElement;
    const hadFocus = pop.contains(focus);
    updatePart(head, [r.name, r.faceUrl, r.crop?.face, r.color, model, st.cls, status], () => [
      avatar(r, 'member-portrait'),
      h('div', { class: 'member-info' }, h('h2', { text: r.name }), meta(model), pill(st.cls === 'busy' ? 'working' : st.cls, status)),
      h('button', { class: 'icon-btn member-close', type: 'button', 'aria-label': '关闭', title: '关闭', text: '×', onclick: closeMember }),
    ]);
    head.dataset.state = st.cls || 'idle';
    const self = !r.main && (r.mode === 'self' || r.id === 'temp');
    const actions = self ? liveActions(tasks) : null;
    const newWork = updatePart(work, {
      jobs: running.filter((j) => workerOf(j)?.id === r.id).map((j) => ({
        id: j.id, task: j.taskId, since: j.started, kind: jobKindText(j),
        title: tasks.find((t) => t.id === j.taskId)?.title || firstLine(j.title || j.task, 60),
      })),
      sessions: r.main ? sessionCards(p, tasks) : [],
      tasks: self ? tasks.filter((t) => t.who === r.id && t.status === 'doing').map((t) => ({
        id: t.id, title: t.title, since: taskStart(t), action: actions.get(t.id),
      })) : [],
    }, drawWork);
    const notes = coverNotes(r, running, queued);
    cover.hidden = !notes.length;
    updatePart(cover, notes, drawNotes);
    updatePart(recent, submissions(r, jobs, tasks), drawRecent);
    if (!newWork) refreshTails(work);
    if (hadFocus && !focus.isConnected) {
      const replacement = [...pop.querySelectorAll('button')].find((b) =>
        b.dataset.kind === focus.dataset.kind && b.dataset.id === focus.dataset.id && b.className === focus.className);
      (replacement || pop).focus({ preventScroll: true });
    }
    pop.scrollTop = scroll;
    position();
  }

  function closeMember() {
    if (selected === null) return;
    const row = rowOf(selected);
    // 焦点在弹窗里（Esc、关闭按钮、弹窗里的链接）才还给那一行；点外面关掉时不抢用户刚点的地方的焦点。
    const refocus = pop.contains(document.activeElement);
    selected = null;
    pop.hidden = true;
    row?.classList.remove('on');
    row?.setAttribute('aria-expanded', 'false');
    if (refocus) row?.focus({ preventScroll: true });
  }
  function openMember(id) {
    if (selected === id) return closeMember();
    if (team.edit || !rowOf(id)) return;
    closeMember();
    selected = id;
    pop.hidden = false;
    renderMemberPop();
    pop.scrollTop = 0;
    pop.focus({ preventScroll: true });
  }

  pop.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-kind]');
    if (!btn) return;
    closeMember();
    if (btn.dataset.kind === 'job') openJob(btn.dataset.id);
    else {
      if (page !== 'project') showPage('project');
      openProcess(btn.dataset.id);
    }
  });
  document.addEventListener('click', (e) => {
    if (selected !== null && !pop.contains(e.target) && !e.target.closest('#team .member.clickable')) closeMember();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (selected !== null && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMember();
    }
  }, true);
  $('hudScroll').addEventListener('scroll', position, { passive: true });
  window.addEventListener('resize', position);
  const sizeObserver = new ResizeObserver(position);
  sizeObserver.observe(pop);
  sizeObserver.observe($('hud'));
  // 从通知等其他入口打开外派任务详情，也要收起进度。
  new MutationObserver(position).observe($('jobDetail'), { attributes: true, attributeFilter: ['hidden'] });
  Object.assign(window, { openMember, renderMemberPop, closeMember });
})();
