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

  // 规矩：弹窗和右栏那一行（app.js 的 memberStatus）说同一件事。右栏写什么状态，这里的标签就写什么状态；
  // 右栏写工作中，下面的「在做」就不能是空的。
  // 全局页里排队的那句前面拼了项目名（「甲 · 排队中：额度暂停」），所以看单子的状态，不按文字开头认；
  // 下面按文字认的几种（已暂停派活、额度快用完、已停用、未运行）前面都不拼项目名，全局页也认得出
  function statusText(st, r) {
    if (st.cls === 'busy') return '工作中';
    if (st.cls === 'needs') {
      if (st.job?.status === 'queued') return queueText(st.job);
      if (S.cooldowns?.[r.engine] && !r.main) return '额度用完';
      if (st.text.startsWith('已暂停派活')) return '已暂停派活';
      return st.text.startsWith('额度快用完') ? '额度快用完' : '等你批准';
    }
    if (st.text === '未运行' || st.text.endsWith('已停用')) return st.text;
    if (S.covers?.[r.id] && !S.pauses?.[S.covers[r.id].engine]?.paused) return '顶班中';
    return '空闲';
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
      // 先挂它自己认领的；只开着一个对话时，这个项目在做的就算它的。开着几个时对不上就不挂，不硬配到某个对话上。
      // 没给对话号的 mainDoing 按当前项目判断开着几个对话，这里可能是别的项目，所以按这个项目自己的对话数直接挑
      const task = (s.session && mainDoing(tasks, s.session)) || (single ? pickDoing(tasks) : null);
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

  // /api/state 只给最近一批外派，不能据此断言覆盖了整周。all：全局页，按全部项目算
  function coverStats(jobs, all) {
    const covers = jobs.filter(isCover);
    if (!covers.length) return '';
    const counts = new Map();
    for (const j of covers) counts.set(j.kind, (counts.get(j.kind) || 0) + 1);
    const parts = [...counts.keys()].sort(byEngine).map((engine) => `${engineText(engine)} ${counts.get(engine)}`);
    return `${all ? '' : '本项目'}最近 ${jobs.length} 次外派中顶班 ${covers.length} 次（${parts.join('、')}）`;
  }

  function coverNotes(r, jobs, all) {
    const notes = [];
    const cov = S.covers?.[r.id];
    const cool = S.cooldowns?.[r.engine];
    const pause = S.pauses?.[r.engine];
    const low = S.lowQuota?.[r.engine];
    const isOff = (pause?.window === 'off' || !!S.enginesOff?.[r.engine]) && !r.main;
    // 停用、顶班、额度用完、暂停派活、额度快用完是同一件事的几个阶段：只说最要紧的那句，不重复
    if (isOff) {
      notes.push({ text: `${ENGINE_NAME[r.engine]} 已停用，派给它的活会换别家做` });
    } else {
      if (cov && !S.pauses?.[cov.engine]?.paused) notes.push({ text: `现在由${standIn(cov.engine)}顶班，约 ${hhmm(cov.until)} 换回来` });
      if (cool && !r.main) {
        const mins = Math.max(1, Math.ceil((cool.until - Date.now()) / 60000));
        notes.push({ text: `${ENGINE_NAME[r.engine]} 额度用完，约 ${mins} 分钟后恢复${cov ? '' : `，派来的活由${tempName()}接替`}` });
      }
      if (pause?.paused && !r.main && !cool) {
        notes.push({
          text: pause.window === '7d'
            ? `${ENGINE_NAME[r.engine]} 7 天额度已用 ${pause.pct}%，已暂停派活；可在额度栏或「等你处理」里点「继续」`
            : `${ENGINE_NAME[r.engine]} 5 小时额度 ${pause.pct}%，已暂停派活${pause.resetAt ? `，约 ${hhmm(pause.resetAt)} 恢复` : ''}`,
        });
      }
      if (low && r.mode !== 'self' && !cov && !(cool && !r.main) && !(pause?.paused && !r.main)) notes.push({ text: `额度快用完：已用 ${low.used}%${low.resetsAt ? `，约 ${hhmm(low.resetsAt)} 恢复` : ''}` });
    }
    for (const j of jobs) {
      if (j.status !== 'queued' || seatRole(j)?.id !== r.id) continue;
      notes.push({ job: j.id, text: [all ? j.project : '', j.taskId || firstLine(j.title || j.task, 60), coverLabel(j), queueText(j)].filter(Boolean).join(' · ') });
    }
    if (r.id === 'temp') {
      const text = coverStats(jobs, all);
      if (text) notes.push({ text });
    }
    return notes;
  }

  // 与 now.js 的 doneCard 使用相同的结果优先级。
  function resultTag(j) {
    if (j.outcome === 'adopted') return ['done', '已采纳'];
    if (j.outcome === 'discarded') return ['', '已放弃'];
    if (j.needsHuman) return ['bad', '需要人工干预'];
    if (networkNote(j)) return ['wait', j.statusNote];
    if (j.substitutedBy) return ['wait', `已换${standIn(jobById(j.substitutedBy)?.kind)}接着做`];
    if (['failed', 'lost', 'stopped'].includes(j.status)) return [j.status === 'stopped' ? '' : 'bad', JOB_ST[j.status]];
    return j.mode === 'write' ? ['wait', '等主控验收'] : ['done', '已提交'];
  }

  // all：全局页，外派和任务来自全部项目（任务号各项目可能重名，按项目对上），标题前面写项目名
  function submissions(r, jobs, tasks, all) {
    const rows = [];
    const where = (name) => (all && name ? `${name} · ` : '');
    for (const j of jobs) {
      if (j.status === 'running' || j.status === 'queued') continue;
      if (seatRole(j)?.id !== r.id) continue;
      const bits = [];
      if (j.mustFix != null) bits.push(j.mustFix ? `${j.mustFix} 项必改` : '没有必改项');
      if (j.suggestions) bits.push(`${j.suggestions} 条建议`);
      if (j.changes) bits.push(`改了 ${j.changes.length} 个文件`);
      const title = tasks.find((t) => t.id === j.taskId && (!all || t.project === j.project))?.title || firstLine(j.title || j.task, 60) || '外派任务';
      rows.push({
        job: j.id, time: j.ended || j.started, title: where(j.project) + [j.taskId, title].filter(Boolean).join(' '),
        cover: coverLabel(j), result: bits.join('，') || firstLine(plainText(j.summary || ''), 90), tag: resultTag(j),
      });
    }
    for (const t of tasks) {
      if (t.status === 'done' && (r.main ? isMainHat(t.who) : (r.mode === 'self' || r.id === 'temp') && t.who === r.id)) {
        rows.push({ task: t.id, project: all ? t.project : null, time: t.updated, title: `${where(t.project)}${t.id} ${t.title}`, tag: ['done', '已完成'] });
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
  // project：全局页里别的项目的任务，点了先切到那个项目再看进程
  function link(kind, id, cls, ...kids) {
    return h('button', { class: cls, type: 'button', 'data-kind': kind, 'data-id': id }, ...kids);
  }
  function taskLink(id, title, project) {
    const b = link('task', id, 'member-title', project ? `${project} · ` : '', id, ' ', title);
    if (project) b.dataset.project = project;
    return b;
  }
  function processLink(id, project) {
    const b = link('task', id, 'link', '看任务进程');
    if (project) b.dataset.project = project;
    return b;
  }
  function drawWork({ jobs, sessions, tasks }) {
    // 外派任务编号放在卡片的悬停提示里，不在卡片上露出来
    const rows = jobs.map((j) => h('div', { class: 'member-work', title: `外派任务编号：${j.id}` },
      j.task ? taskLink(j.task, j.title, j.project) : h('b', { text: (j.project ? `${j.project} · ` : '') + j.title }),
      h('div', { class: 'member-meta' }, j.kind, ' · ', clock(j.since)),
      tailBox(j.id, 2),
      h('div', { class: 'member-actions' }, link('job', j.id, 'btn small', '看实时记录'), j.task ? processLink(j.task, j.project) : null),
    ));
    for (const s of sessions) rows.push(card(
      h('div', { class: 'member-line' }, h('b', { text: s.title }), pill(s.approval || s.status === '待批准' ? 'needs' : s.status === '工作中' ? 'working' : '', s.status)),
      s.taskId ? taskLink(s.taskId, s.taskTitle, s.project) : null,
      s.action ? h('div', { class: 'member-action', text: s.action }) : null,
      s.approval ? meta(s.approval) : null,
      h('div', { class: 'member-meta' }, clock(s.since), s.since ? ' · ' : '', s.used == null ? '对话容量暂无数据' : `对话容量已用 ${Math.round(s.used)}%`),
    ));
    for (const t of tasks) rows.push(card(taskLink(t.id, t.title, t.project), clock(t.since), t.action ? h('div', { class: 'member-action', text: t.action }) : null));
    return [heading('在做'), ...(rows.length ? rows : [meta('现在空闲')])];
  }

  function drawNotes(notes) {
    return [heading('顶班和接替'), ...notes.map((n) => n.job
      ? link('job', n.job, 'link member-note', n.text, n.since ? ' · ' : '', clock(n.since))
      : h('div', { class: 'member-note', text: n.text }))];
  }
  function drawRecent(rows) {
    return [heading('最近提交'), ...(rows.length ? rows.map((item) => {
      const b = link(item.job ? 'job' : 'task', item.job || item.task, 'member-submission',
        h('span', { class: 'member-line' }, h('b', { text: item.title }), pill(...item.tag)),
        item.result ? h('span', { text: item.result }) : null,
        h('small', { class: 'member-meta', text: [item.cover, item.when].filter(Boolean).join(' · ') }));
      if (item.project) b.dataset.project = item.project;
      return b;
    })
      : [meta('还没有提交过')])];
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

  // 全局页：全部项目的任务（别的项目用总览读过的 /api/overview，当前项目用最新的任务图），每条带上项目名
  function allTasks() {
    const ov = views.overview?.tasks?.() || {};
    const others = [...(ov.doing || []).map((t) => ({ status: 'doing', ...t })), ...(ov.done || []).map((t) => ({ status: 'done', ...t }))].filter((t) => t.project !== T.project);
    return [...others, ...(T.project ? T.tasks.map((t) => ({ ...t, project: T.project })) : [])];
  }
  // 全局页里主控的对话：每个开着的项目一组，标题前面写项目名。tasks 是 allTasks()，每个项目只看它自己的那些
  function allSessionCards(tasks) {
    return S.projects.flatMap((x) =>
      sessionCards(x, tasks.filter((t) => t.project === x.name)).map((c) => ({ ...c, title: `${x.name} · ${c.title}`, project: x.name })));
  }
  // 「在做」里单独成行的任务。项目页：主控兼任的职位和小时工名下进行中的。
  // 全局页：每个职位都列，和右栏按同一份算（doingTasksAll：有外派在做的已经去掉，那些在外派那一段），
  // 主控的只列没挂到对话卡上的（对话已经关了，或者开着几个、对不上是哪个）
  function looseTasks(r, tasks, sessions, all) {
    if (!all) return !r.main && (r.mode === 'self' || r.id === 'temp') ? tasks.filter((t) => t.who === r.id && t.status === 'doing') : [];
    const onCards = new Set(sessions.map((s) => `${s.project}\0${s.taskId}`));
    return doingTasksAll(r).filter((t) => !onCards.has(`${t.project}\0${t.id}`));
  }

  function renderMemberPop() {
    if (selected === null) return;
    const r = roleById(selected);
    const row = rowOf(selected);
    if (!r || !row || team.edit) return closeMember();
    // 口径和右栏一样：项目页只算这个项目；全局页按全部项目算，外派、任务、对话前面写项目名
    const all = hudAll();
    const p = all ? null : currentProject();
    const tasks = all ? allTasks() : p && T.project === p.name ? T.tasks : [];
    const jobs = all ? S.jobs : p ? S.jobs.filter((j) => j.project === p.name) : [];
    const running = jobs.filter((j) => j.status === 'running');
    const st = memberStatus(r, p, all);
    const status = statusText(st, r);
    const pmEng = r.main && S.main?.engine ? S.main.engine : '';
    const engForMeta = pmEng || r.engine;
    const model = [ENGINE_NAME[engForMeta], prettyModel(r.model), r.modeLabel].filter(Boolean).join(' · ');
    row.classList.add('on');
    row.setAttribute('aria-expanded', 'true');
    pop.setAttribute('aria-label', `${r.name}的进度`);
    const scroll = pop.scrollTop;
    const focus = document.activeElement;
    const hadFocus = pop.contains(focus);
    updatePart(head, [r.name, r.faceUrl, r.crop?.face, r.color, model, st.cls, status, pmEng], () => [
      avatar(pmEng ? roleOnEngine(r, pmEng) : r, 'member-portrait'),
      h(
        'div',
        { class: 'member-info' },
        h('h2', { text: r.name }),
        meta(pmEng ? `现在用 ${ENGINE_NAME[pmEng] || pmEng}` : model),
        h(
          'div',
          { class: pmEng ? 'msw-pop-row' : '' },
          pill(st.cls === 'busy' ? 'working' : st.cls, status),
          pmEng
            ? h('button', {
                class: 'btn small msw-pop-btn',
                type: 'button',
                'data-msw-trigger': 'member-pop',
                text: '换一家',
                'aria-label': '给项目经理换一家',
                onclick: (e) => {
                  e.stopPropagation();
                  const anchor = rowOf(r.id);
                  closeMember();
                  window.mainSwitch?.open?.(null, anchor);
                },
              })
            : null,
        ),
      ),
      h('button', { class: 'icon-btn member-close', type: 'button', 'aria-label': '关闭', title: '关闭', text: '×', onclick: closeMember }),
    ]);
    head.dataset.state = st.cls || 'idle';
    const sessions = !r.main ? [] : all ? allSessionCards(tasks) : sessionCards(p, tasks);
    const loose = looseTasks(r, tasks, sessions, all);
    const actions = loose.length && !all ? liveActions(tasks) : new Map();
    const newWork = updatePart(work, {
      jobs: running.filter((j) => seatRole(j)?.id === r.id).map((j) => ({
        id: j.id, task: j.taskId, since: j.started, kind: [jobKindBase(j), coverLabel(j)].filter(Boolean).join(' · '),
        title: tasks.find((t) => t.id === j.taskId && (!all || t.project === j.project))?.title || firstLine(j.title || j.task, 60),
        project: all ? j.project || '' : '',
      })),
      sessions,
      // 全局页的计时和总览那一行用同一个起点
      tasks: loose.map((t) => ({
        id: t.id, title: t.title, since: all ? t.statusSince || t.updated : taskStart(t), action: actions.get(t.id), project: all ? t.project : '',
      })),
    }, drawWork);
    const notes = coverNotes(r, jobs, all);
    cover.hidden = !notes.length;
    updatePart(cover, notes, drawNotes);
    updatePart(recent, submissions(r, jobs, tasks, all), drawRecent);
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
    const id = btn.dataset.id;
    if (btn.dataset.kind === 'job') openJob(id);
    // 全局页里别的项目的任务：先切到那个项目（任务图读回来以后）再看进程
    else if (btn.dataset.project && btn.dataset.project !== current) selectProject(btn.dataset.project).then(() => openProcess(id));
    else {
      if (page !== 'project') showPage('project');
      openProcess(id);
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
