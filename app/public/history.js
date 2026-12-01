'use strict';
// 历史页：调用记录、技能记录、事件、上下文四个视图，加系统检查和排错详情抽屉。
// 只在打开历史页、改筛选、翻页、点开详情时请求接口，不进每 2 秒一次的刷新。
// 来自文件、模型、工单的文字一律用 textContent（h() 的 text）放进页面。
(() => {
  const DAY = 86400000;
  const RANGES = [
    ['today', '今天'],
    ['7d', '7 天'],
    ['30d', '30 天'],
    ['all', '全部'],
  ];
  const ENGINES = [
    ['claude', 'Claude'],
    ['codex', 'Codex'],
    ['gemini', 'Gemini'],
  ];
  const EVENT_TYPES = [
    ['', '全部类型'],
    ['dispatch,return', '派出和提交结果'],
    ['adopt,discard', '采纳和放弃'],
    ['task', '任务图'],
    ['ask,answered,permission', '待你处理的'],
    ['start,prompt,stop,idle,end', '主控对话'],
    ['watchdog', '看门狗'],
  ];
  const SEARCH_HINT = {
    calls: '搜任务、编号、报错、技能、文件名',
    skills: '搜技能、依据、编号',
    events: '搜事件',
  };
  // 问题代号 → [说法, 红 bad / 黄 warn]
  const PROBLEM = {
    failed: ['失败', 'bad'],
    lost: ['中断', 'bad'],
    exit: ['退出码不是 0', 'bad'],
    'tool-error': ['有步骤出错', 'bad'],
    'skill-failed': ['技能读取出错', 'bad'],
    'gemini-wrote': ['Gemini 动了文件', 'bad'],
    stopped: ['已停止', 'warn'],
    empty: ['没有提交内容', 'warn'],
    warning: ['有警告', 'warn'],
    mustfix: ['审查有必改项', 'warn'],
    'skill-unused': ['点名的技能没用', 'warn'],
    'skill-unauthorized': ['没授权就用了技能', 'warn'],
    compacted: ['上下文被压缩过', 'warn'],
    'ctx-high': ['上下文用了 80% 以上', 'warn'],
    'no-project': ['没归到项目', 'warn'],
    'long-running': ['超过 30 分钟还没完成', 'warn'],
  };
  const SKILL_ST = {
    'used-assigned': ['分给它的，用了', 'ok'],
    'used-asked': ['点名了，用了', 'ok'],
    'asked-unused': ['点名了，但没用', 'warn'],
    'read-failed': ['读了，但出错了', 'bad'],
    unauthorized: ['没分给它，却用了', 'warn'],
    builtin: ['工具自带的', 'plain'],
    'old-record': ['老记录，没法判断', 'plain'],
  };
  const WATCHDOG = { retry: '自动重来了一次', report: '报告给你了', remind: '提醒你了' };

  const st = {
    view: 'calls',
    f: { project: '', role: '', engine: '', range: '7d', q: '', problems: false, types: '', skill: null },
    data: { calls: null, skills: null, events: null, contexts: null },
    health: null,
    healthOpen: false,
    drawer: null, // { stack: [ref], d, err, onlyErr }
  };
  const seqs = { calls: 0, skills: 0, events: 0, contexts: 0 };
  const loadedKey = {};
  let drawerSeq = 0;
  let pendingCall = null;
  const ui = {};

  // ---------- 小工具 ----------
  const pad = (n) => String(n).padStart(2, '0');
  const clock = (t) => {
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const clockSec = (t) => `${clock(t)}:${pad(new Date(t).getSeconds())}`;
  function dayLabel(t) {
    const d = new Date(t);
    const a = new Date(t).setHours(0, 0, 0, 0);
    const b = new Date().setHours(0, 0, 0, 0);
    const diff = Math.round((a - b) / DAY);
    if (diff === 0) return '今天';
    if (diff === -1) return '昨天';
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}年${md}`;
  }
  const whenText = (t) => (dayLabel(t) === '今天' ? clock(t) : `${dayLabel(t)} ${clock(t)}`);
  function msText(ms) {
    const s = Math.max(0, Math.round((ms || 0) / 1000));
    if (s < 60) return `${s} 秒`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} 分 ${s % 60} 秒`;
    return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
  }
  const durText = (c) => (c.ended ? msText(c.durationMs) : `已耗时 ${msText(Date.now() - c.started)}`);
  const tok = (n) => (n == null ? '没记录' : n >= 10000 ? (n / 10000).toFixed(n >= 1000000 ? 0 : 1) + ' 万' : n.toLocaleString('zh-CN'));
  const pctOf = (x) => (x && x.window ? Math.round((x.used / x.window) * 100) : null);
  const ctxColor = (p) => (p >= 90 ? 'var(--q-hot)' : p >= 80 ? 'var(--q-warn)' : 'var(--q-ok)');
  const ctxWord = (p) => (p >= 90 ? '快满了' : p >= 80 ? '偏高' : '');
  const skillName = (id) => (S.skills || []).find((s) => s.id === id)?.name || id;
  const roleOf = (ref) => roleById(typeof ref === 'string' ? ref : ref?.id);
  function qs(obj) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(obj)) if (v !== '' && v != null && v !== false) p.set(k, String(v));
    const s = p.toString();
    return s ? '?' + s : '';
  }
  function since() {
    const r = st.f.range;
    if (r === 'today') return new Date().setHours(0, 0, 0, 0);
    if (r === '7d') return Date.now() - 7 * DAY;
    if (r === '30d') return Date.now() - 30 * DAY;
    return null;
  }
  async function copy(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      return toast(okMsg);
    } catch {}
    // 有的内嵌浏览器不让网页用新的剪贴板接口（测试时遇到过），退回老办法
    const ta = h('textarea', { 'aria-hidden': 'true', style: { position: 'fixed', top: '-1000px', opacity: '0' } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) toast(okMsg);
    else toast('没复制成功：这个窗口不让网页写剪贴板', true);
  }
  function clickable(el, run) {
    el.setAttribute('tabindex', '0');
    el.setAttribute('role', 'button');
    el.addEventListener('click', run);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        run();
      }
    });
    return el;
  }

  // ---------- 一条调用 ----------
  const callRole = (c) => (c.kind === 'turn' ? mainRole() : roleForJob({ role: c.role, kind: c.engine, mode: c.mode }));
  const callName = (c) => (c.kind === 'turn' ? `主控 · 第 ${c.turn} 轮` : callRole(c)?.name || c.role?.name || ENGINE_NAME[c.engine] || '');
  const kindText = (c) => KIND_TEXT[`${c.engine}:${c.mode}`] || c.mode || '';
  function callStatus(c) {
    if (c.kind === 'turn') return c.ended ? { cls: 'done', text: '已完成' } : { cls: 'running', text: '进行中' };
    return jobStatus(c);
  }
  // 行的颜色等级（类名带 s- 前缀，免得和全局的 .warn 撞上）
  const sevOf = (codes) => ((codes || []).some((p) => PROBLEM[p]?.[1] === 'bad') ? 's-bad' : (codes || []).length ? 's-warn' : '');
  function problemText(code, c) {
    if (code === 'exit' && c.exitCode != null) return `退出码 ${c.exitCode}`;
    if (code === 'mustfix' && c.mustFix) return `${c.mustFix} 项必改`;
    if (code === 'tool-error' && c.errorCount) return `${c.errorCount} 步出错`;
    if (code === 'ctx-high' && pctOf(c.context) != null) return `上下文用了 ${pctOf(c.context)}%`;
    return PROBLEM[code]?.[0] || code;
  }
  const ptags = (c) => (c.problems || []).map((p) => h('span', { class: `ptag s-${PROBLEM[p]?.[1] || 'warn'}`, text: problemText(p, c) }));
  const refOf = (c) => ({ kind: c.kind, id: c.id, session: c.session, turn: c.turn });
  const turnRef = (session, turn) => ({ kind: 'turn', id: `cl-${String(session).slice(0, 8)}-${turn}`, session, turn });
  // 找已经读到的调用（列表里的、抽屉里这一轮派出去的）
  function findCall(id) {
    const pools = [st.data.calls?.items, st.drawer?.d?.dispatched];
    for (const p of pools) for (const c of p || []) if (c.id === id) return c;
    if (st.drawer?.d?.call?.id === id) return st.drawer.d.call;
    return null;
  }
  // 只知道编号时：工单号直接用；主控那一轮的编号是 cl-<会话号前 8 位>-<轮次>
  function refOfId(id) {
    const c = findCall(id);
    if (c) return refOf(c);
    const m = /^cl-([^-]+)-(\d+)$/.exec(id || '');
    if (m) return { kind: 'turn', id, session: m[1], turn: Number(m[2]) };
    return { kind: 'job', id };
  }
  function modelEl(c) {
    const want = prettyModel(c.model);
    if (c.kind === 'job' && c.actualModel && c.actualModel !== c.model)
      return h('span', { class: 'hc-model model-diff', title: `派出时要的是 ${want}，实际跑的是 ${prettyModel(c.actualModel)}` }, `实际 ${prettyModel(c.actualModel)}`, h('small', { text: `要的是 ${want}` }));
    return h('span', { class: 'hc-model', text: want });
  }
  function doWhat(c) {
    if (c.kind === 'turn') {
      const bits = [`${c.toolCount || 0} 步操作`];
      if (c.subtasks) bits.push(`开了 ${c.subtasks} 个子任务`);
      return bits.join('，');
    }
    return kindText(c);
  }
  function resultLine(c) {
    if (c.kind === 'turn') {
      if (c.firstError) return { text: `出错：${firstLine(c.firstError, 120)}`, err: true };
      if (c.dispatched?.length) return { text: `派出 ${c.dispatched.join('、')}` };
      return null;
    }
    if (c.summary) return { text: firstLine(c.summary, 140) };
    if (c.firstError) return { text: `出错：${firstLine(c.firstError, 120)}`, err: true };
    return null;
  }

  function callRow(c) {
    const s = callStatus(c);
    const res = resultLine(c);
    const meta = [c.project || '没归属项目', c.taskId, doWhat(c)].filter(Boolean).join(' · ');
    const tags = ptags(c);
    const li = h(
      'li',
      { class: `hc ${sevOf(c.problems)}`, 'data-id': c.id, title: new Date(c.started).toLocaleString('zh-CN') },
      h('span', { class: 'hc-when', text: clock(c.started) }),
      avatar(callRole(c)),
      h(
        'div',
        { class: 'hc-main' },
        h('div', { class: 'hc-l1' }, h('b', { text: callName(c) }), h('span', { class: 'hc-meta', text: meta })),
        c.task ? h('div', { class: 'hc-task', text: firstLine(c.task, 120) }) : null,
        res ? h('div', { class: 'hc-res' + (res.err ? ' err' : ''), text: res.text }) : null,
        tags.length ? h('div', { class: 'hc-tags' }, tags) : null,
      ),
      h('div', { class: 'hc-side' }, h('span', { class: `js ${s.cls}`, text: s.text }), h('span', { class: 'hc-dur', text: durText(c) }), modelEl(c)),
    );
    return clickable(li, () => openCall(refOf(c)));
  }

  // 按天分组的列表（新的在上）
  function dayList(items, timeOf, rowOf) {
    const out = [];
    let last = null;
    for (const it of items) {
      const d = dayLabel(timeOf(it));
      if (d !== last) out.push(h('li', { class: 'hs-day', text: d }));
      last = d;
      out.push(rowOf(it));
    }
    return h('ul', { class: 'hs-list' }, out);
  }
  function moreBtn(view) {
    const d = st.data[view];
    if (!d?.items?.length) return null;
    if (!d.next) return h('div', { class: 'hs-end', text: '没有更早的了' });
    return h('div', { class: 'hs-end' }, h('button', { class: 'btn small', type: 'button', text: d.loadingMore ? '读取中…' : '再看更早的', disabled: !!d.loadingMore, onclick: () => load(view, true) }));
  }
  function stateBox(view, what) {
    const d = st.data[view];
    if (!d || (d.loading && !d.items)) return h('div', { class: 'hs-empty', text: '读取中…' });
    if (d.err)
      return h(
        'div',
        { class: 'hs-empty' },
        h('div', { class: 'warn', text: `${what}读取失败：${d.err}` }),
        h('button', { class: 'btn small', type: 'button', text: '再试一次', onclick: () => load(view) }),
      );
    return null;
  }

  // ---------- 调用记录 ----------
  function callsView() {
    const box = stateBox('calls', '调用记录');
    if (box) return box;
    const items = st.data.calls.items;
    if (!items.length) return h('div', { class: 'hs-empty', text: st.f.problems ? '这段时间没有出问题的调用。' : '这段时间没有调用记录。' });
    return [dayList(items, (c) => c.started, callRow), moreBtn('calls')];
  }
  function callsSummary() {
    const d = st.data.calls;
    if (!d?.items) return null;
    const n = d.items.length;
    const more = !!d.next;
    const bad = d.items.filter((c) => c.problems?.length).length;
    let used = 0;
    let unused = 0;
    for (const c of d.items) for (const u of c.skills || []) u.status === 'asked-unused' ? unused++ : used++;
    const parts = [];
    if (st.f.problems) parts.push(more ? `已列出 ${n} 次出问题的调用，还有更早的` : `${n} 次出问题的调用`);
    else {
      parts.push(more ? `已列出 ${n} 次调用，还有更早的` : `共 ${n} 次调用`);
      parts.push(`${bad} 次出问题`);
    }
    parts.push(`技能用了 ${used} 次（点名了没用的 ${unused} 次）`);
    return { text: parts.join(' · '), problems: st.f.problems ? n : bad, more };
  }

  // ---------- 技能记录 ----------
  const skillKey = (s) => s.id || `builtin:${s.name}`;
  const useRole = (u) => (String(u.callId || '').startsWith('cl-') ? mainRole() : roleOf(u.role));
  const isBadUse = (u) => ['warn', 'bad'].includes(SKILL_ST[u.status]?.[1]);
  function filteredUses() {
    const d = st.data.skills;
    const f = st.f;
    const q = f.q.trim().toLowerCase();
    return (d?.uses || []).filter((u) => {
      const r = useRole(u);
      if (f.role && r?.id !== f.role) return false;
      if (f.engine && r?.engine !== f.engine) return false;
      if (f.problems && !isBadUse(u)) return false;
      if (f.skill && skillKey(u) !== f.skill) return false;
      if (q && ![u.name, u.evidence, u.callId, u.project, r?.name].some((x) => String(x || '').toLowerCase().includes(q))) return false;
      return true;
    });
  }
  function skillCard(s) {
    const on = st.f.skill === skillKey(s);
    const roles = (s.roles || []).map((id) => roleById(id)).filter(Boolean);
    const c = s.counts || {};
    const stat = (label, n, cls) => h('span', { class: n ? `s-${cls}` : 'zero' }, label, ' ', h('b', { text: String(n || 0) }));
    return h(
      'button',
      {
        type: 'button',
        class: 'skc' + (on ? ' on' : ''),
        'aria-pressed': String(on),
        title: on ? '再点一下，看全部技能的记录' : `只看「${s.name}」的记录`,
        onclick: () => setF({ skill: on ? null : skillKey(s) }),
      },
      h('div', { class: 'skc-h' }, h('b', { text: s.name }), h('span', { class: 'tag', text: s.source === 'builtin' ? '工具自带' : '技能库' })),
      h(
        'div',
        { class: 'skc-who' },
        roles.length ? h('span', { class: 'faces' }, roles.slice(0, 4).map((r) => avatar(r))) : null,
        h('span', { text: roles.length ? `分给了${roles.map((r) => r.name).join('、')}` : s.source === 'builtin' ? '工具自带，不用分' : '没分给谁' }),
      ),
      h('div', { class: 'skc-n' }, stat('用了', c.used, 'ok'), stat('点名没用', c.askedUnused, 'warn'), stat('读取出错', c.failed, 'bad'), stat('没授权用了', c.unauthorized, 'warn')),
      s.lastUsed ? h('div', { class: 'skc-last', text: `最近一次：${whenText(s.lastUsed)}` }) : null,
    );
  }
  function useRow(u) {
    const r = useRole(u);
    const [stText, stCls] = SKILL_ST[u.status] || [u.status, 'plain'];
    const isTurn = String(u.callId || '').startsWith('cl-');
    return h(
      'li',
      { class: `su ${stCls === 'bad' || stCls === 'warn' ? 's-' + stCls : ''}`, title: u.t ? new Date(u.t).toLocaleString('zh-CN') : '' },
      h('span', { class: 'hc-when', text: u.t ? clock(u.t) : '' }),
      h(
        'div',
        { class: 'hc-main' },
        h('div', { class: 'hc-l1' }, h('b', { text: u.name }), h('span', { class: 'tag', text: u.source === 'builtin' ? '工具自带' : '技能库' })),
        h(
          'div',
          { class: 'su-who' },
          avatar(r),
          h('span', { text: isTurn ? '主控' : r?.name || '' }),
          h('span', { class: 'hc-meta', text: u.project || '没归属项目' }),
          u.callId ? h('button', { class: 'link mono', type: 'button', text: u.callId, title: '在调用记录里打开这一单', onclick: () => gotoCall(u.callId) }) : null,
        ),
        u.evidence ? h('div', { class: 'su-ev', text: `依据：${u.evidence}` }) : null,
      ),
      h('div', { class: 'hc-side' }, h('span', { class: `ptag s-${stCls}`, text: stText })),
    );
  }
  function skillsView() {
    const box = stateBox('skills', '技能记录');
    if (box) return box;
    const d = st.data.skills;
    const cards = [...(d.skills || [])].sort((a, b) => {
      const bad = (s) => (s.counts?.failed || 0) + (s.counts?.unauthorized || 0) + (s.counts?.askedUnused || 0);
      return bad(b) - bad(a) || (b.counts?.used || 0) - (a.counts?.used || 0);
    });
    const uses = filteredUses();
    const picked = st.f.skill ? cards.find((s) => skillKey(s) === st.f.skill) : null;
    return [
      cards.length ? h('div', { class: 'sk-cards' }, cards.map(skillCard)) : h('div', { class: 'hs-empty', text: '这段时间没有用到技能。' }),
      cards.length
        ? h(
            'div',
            { class: 'hs-sub' },
            h('span', { text: picked ? `「${picked.name}」的每次使用` : '每次使用' }),
            picked ? h('button', { class: 'link', type: 'button', text: '看全部技能', onclick: () => setF({ skill: null }) }) : null,
          )
        : null,
      cards.length ? (uses.length ? dayList([...uses].sort((a, b) => (b.t || 0) - (a.t || 0)), (u) => u.t || 0, useRow) : h('div', { class: 'hs-empty', text: '没有符合筛选的记录。' })) : null,
    ];
  }
  function skillsSummary() {
    if (!st.data.skills?.uses) return null;
    const uses = filteredUses();
    const n = (k) => uses.filter((u) => u.status === k).length;
    const unused = n('asked-unused');
    const bad = uses.filter(isBadUse).length;
    return { text: `技能用了 ${uses.length - unused} 次 · 点名了没用 ${unused} 次 · 读取出错 ${n('read-failed')} 次 · 没授权用了 ${n('unauthorized')} 次`, problems: bad, more: false };
  }

  // ---------- 事件 ----------
  function evLine(e) {
    if (e.event === 'watchdog') {
      // 卡住的是派出去的活就挂在那个职位名下，是主控就挂在主控名下
      const known = e.job && findCall(e.job);
      const who = !e.job ? mainRole() : (known ? callRole(known) : evRole(e)) || { name: '外派任务' };
      return { who, text: `看门狗${WATCHDOG[e.action] || '记了一笔'}${e.reason ? `（${firstLine(e.reason, 90)}）` : ''}`, cls: e.action === 'remind' ? 'ask' : 'bad' };
    }
    const l = eventLine(e);
    if (l) return l;
    if (e.event === 'idle') return { who: mainRole(), text: '停下来等你发消息' };
    if (e.event === 'notification') return { who: mainRole(), text: e.message ? firstLine(e.message, 80) : '发了一条提醒' };
    return { who: mainRole(), text: `记了一条「${e.event}」` };
  }
  const isBadEvent = (e, l) => l.cls === 'bad' || e.event === 'watchdog';
  function filteredEvents() {
    const f = st.f;
    return (st.data.events?.items || [])
      .map((e) => ({ e, l: evLine(e) }))
      .filter(({ e, l }) => {
        // 主控派给某个职位的那一条，也算那个职位的
        const ppl = [l.who, l.to].filter((x) => x && x !== 'user');
        if (f.role && !ppl.some((x) => x.id === f.role)) return false;
        if (f.engine && !ppl.some((x) => x.engine === f.engine)) return false;
        if (f.problems && !isBadEvent(e, l)) return false;
        return true;
      });
  }
  function eventRow({ e, l }) {
    const t = evTime(e);
    const li = h(
      'li',
      { class: `ev ${l.cls || ''}`, title: new Date(t).toLocaleString('zh-CN') },
      h('span', { class: 'hc-when', text: clock(t) }),
      whoAv(l.who),
      h('span', { class: 'ev-txt' }, h('b', { text: whoName(l.who) }), l.to ? h('span', { class: 'arrow', text: ' → ' }) : null, l.to ? h('b', { text: whoName(l.to) }) : null, '：', l.text),
      h('span', { class: 'ev-side' }, e.project ? h('span', { class: 'tag', text: e.project }) : null, e.job ? h('code', { text: e.job }) : null),
    );
    if (!e.job) return li;
    li.classList.add('clickable');
    li.title += ' · 点开看这一单';
    return clickable(li, () => openCall({ kind: 'job', id: e.job }));
  }
  function eventsView() {
    const box = stateBox('events', '事件');
    if (box) return box;
    const list = filteredEvents();
    if (!list.length) return h('div', { class: 'hs-empty', text: st.data.events.items.length ? '没有符合筛选的事件。' : '这段时间没有事件。' });
    return [dayList(list, ({ e }) => evTime(e), eventRow), moreBtn('events')];
  }
  function eventsSummary() {
    const d = st.data.events;
    if (!d?.items) return null;
    const list = filteredEvents();
    const bad = list.filter(({ e, l }) => isBadEvent(e, l)).length;
    const n = list.length;
    return { text: d.next ? `已列出 ${n} 条事件，还有更早的 · ${bad} 条出问题` : `共 ${n} 条事件 · ${bad} 条出问题`, problems: bad, more: !!d.next };
  }

  // ---------- 上下文 ----------
  function ctxRow(x) {
    const p = pctOf(x) ?? x.pct;
    const r = x.kind === 'job' ? roleOf(x.role) : mainRole();
    const word = ctxWord(p);
    const li = h(
      'li',
      { class: 'cx' + (p >= 90 ? ' s-bad' : p >= 80 ? ' s-warn' : '') },
      h(
        'div',
        { class: 'cx-who' },
        avatar(r),
        h(
          'div',
          {},
          h('b', { text: x.kind === 'session' ? '主控对话' : `${r?.name || ''}的外派任务` }),
          h('small', { text: [x.project || '没归属项目', x.kind === 'job' ? x.id : null, x.t ? `${ago(x.t)}的数据` : null].filter(Boolean).join(' · ') }),
        ),
      ),
      h(
        'div',
        { class: 'cx-bar' },
        h('div', { class: 'meter', role: 'img', 'aria-label': `用了 ${p}%` }, h('i', { style: { width: Math.min(100, p) + '%', background: ctxColor(p) } })),
        h('div', { class: 'cx-num' }, h('span', {}, '用了 ', h('b', { text: `${p}%` }), word ? h('span', { class: 'cx-word', text: ` · ${word}` }) : null), h('span', { text: `${tok(x.used)} / ${tok(x.window)}` })),
      ),
    );
    if (x.kind !== 'job') return li;
    li.classList.add('clickable');
    return clickable(li, () => openCall({ kind: 'job', id: x.id }));
  }
  function contextsView() {
    const box = stateBox('contexts', '上下文');
    if (box) return box;
    const items = [...st.data.contexts.items].sort((a, b) => (pctOf(b) ?? b.pct) - (pctOf(a) ?? a.pct));
    if (!items.length) return h('div', { class: 'hs-empty', text: '现在没有开着的对话，也没有进行中的外派任务。' });
    return h('ul', { class: 'hs-list cx-list' }, items.map(ctxRow));
  }
  function contextsSummary() {
    const items = st.data.contexts?.items;
    if (!items) return null;
    const hi = items.filter((x) => (pctOf(x) ?? x.pct) >= 80).length;
    return { text: `${items.length} 个对话和进行中的外派任务 · ${hi} 个用了 80% 以上`, problems: hi, more: false };
  }

  // ---------- 读接口 ----------
  function keyOf(view) {
    const f = st.f;
    if (view === 'calls') return JSON.stringify([f.project, f.role, f.engine, f.range, f.q.trim(), f.problems]);
    if (view === 'skills') return JSON.stringify([f.project, f.range]);
    if (view === 'events') return JSON.stringify([f.project, f.range, f.q.trim(), f.types]);
    return 'contexts';
  }
  function urlFor(view, before) {
    const f = st.f;
    const q = f.q.trim();
    if (view === 'calls') return '/api/history/calls' + qs({ project: f.project, role: f.role, engine: f.engine, since: since(), problems: f.problems ? 1 : '', q, limit: 100, before });
    if (view === 'skills') return '/api/history/skills' + qs({ project: f.project, since: since() });
    if (view === 'events') return '/api/history/events' + qs({ project: f.project, type: f.types, since: since(), q, limit: 200, before });
    return '/api/history/contexts';
  }
  async function load(view, more = false) {
    const my = ++seqs[view];
    const prev = st.data[view];
    if (more) prev.loadingMore = true;
    else {
      loadedKey[view] = keyOf(view);
      st.data[view] = { ...(prev || {}), loading: true, err: null };
    }
    if (st.view === view) render(!more);
    try {
      const d = await api(urlFor(view, more ? prev.next : null));
      if (my !== seqs[view]) return;
      if (view === 'calls') st.data.calls = { items: [...(more ? prev.items : []), ...(d.items || [])], next: d.next ?? null };
      else if (view === 'events') st.data.events = { items: [...(more ? prev.items : []), ...(d.events || [])], next: d.next ?? null };
      else if (view === 'skills') st.data.skills = { skills: d.skills || [], uses: d.uses || [], items: d.uses || [] };
      else st.data.contexts = { items: d.items || [] };
    } catch (e) {
      if (my !== seqs[view]) return;
      if (more) {
        prev.loadingMore = false;
        toast(e.message, true);
      } else st.data[view] = { err: e.message };
    }
    if (st.view === view) render(false);
  }

  // ---------- 画页面 ----------
  function render(toTop) {
    if (page !== 'history') return;
    syncFilters();
    const body = $('histBody');
    const v = st.view;
    const d = st.data[v];
    body.classList.toggle('loading', !!d?.loading && !!d?.items);
    fill(body, v === 'calls' ? callsView() : v === 'skills' ? skillsView() : v === 'events' ? eventsView() : contextsView());
    if (toTop) body.scrollTop = 0;
    const sum = v === 'calls' ? callsSummary() : v === 'skills' ? skillsSummary() : v === 'events' ? eventsSummary() : contextsSummary();
    $('histSum').textContent = sum ? sum.text : '';
    $('histSum').hidden = !sum;
    const n = ui.probN;
    n.hidden = !sum || v === 'contexts';
    if (sum) n.textContent = `${sum.problems}${sum.more ? '+' : ''}`;
    ui.prob.title = sum ? `${sum.more ? '已列出的里面有' : '有'} ${sum.problems} 条出问题` : '';
    markSel();
  }

  function buildFilters() {
    const sel = (label, key, opts) => {
      const s = h('select', { 'aria-label': label, onchange: () => setF({ [key]: s.value }) }, opts);
      return s;
    };
    ui.project = sel('项目', 'project');
    ui.role = sel('职位', 'role');
    ui.engine = sel('工具', 'engine', [h('option', { value: '', text: '全部工具' }), ...ENGINES.map(([v, t]) => h('option', { value: v, text: t }))]);
    ui.type = sel('事件类型', 'types', EVENT_TYPES.map(([v, t]) => h('option', { value: v, text: t })));
    ui.range = h('div', { class: 'seg hs-range', role: 'group', 'aria-label': '时间范围' }, RANGES.map(([v, t]) => h('button', { type: 'button', 'data-range': v, text: t, onclick: () => setF({ range: v }) })));
    let timer = null;
    ui.q = h('input', {
      type: 'search',
      autocomplete: 'off',
      'aria-label': '搜索',
      oninput: () => {
        clearTimeout(timer);
        timer = setTimeout(() => setF({ q: ui.q.value }), 400);
      },
      onkeydown: (e) => {
        if (e.key !== 'Enter') return;
        clearTimeout(timer);
        setF({ q: ui.q.value });
      },
    });
    ui.probN = h('span', { class: 'n', hidden: true });
    ui.prob = h('button', { type: 'button', class: 'hs-prob', 'aria-pressed': 'false', onclick: () => setF({ problems: !st.f.problems }) }, h('span', { class: 'sw', 'aria-hidden': 'true' }), h('span', { text: '只看出问题的' }), ui.probN);
    const pick = (s) => h('label', { class: 'hs-pick' }, s);
    ui.typePick = pick(ui.type);
    fill(
      $('histFilters'),
      pick(ui.project),
      pick(ui.role),
      pick(ui.engine),
      ui.typePick,
      ui.range,
      h('label', { class: 'hs-search' }, icon('search'), ui.q),
      ui.prob,
    );
  }
  // 项目和职位的选项跟着最新的状态（新建了项目、改了职位）重排；没变就不动，免得打断正在选的下拉框
  let optSig = '';
  function buildOptions() {
    const sig = JSON.stringify([S.projects.map((p) => p.name), S.roles.map((r) => [r.id, r.name, r.main])]);
    if (sig === optSig) return;
    optSig = sig;
    const f = st.f;
    const names = S.projects.map((p) => p.name);
    if (f.project && f.project !== '__none__' && !names.includes(f.project)) names.push(f.project);
    fill(ui.project, h('option', { value: '', text: '全部项目' }), names.map((n) => h('option', { value: n, text: n })), h('option', { value: '__none__', text: '没归属项目的' }));
    fill(ui.role, h('option', { value: '', text: '全部职位' }), S.roles.map((r) => h('option', { value: r.id, text: r.main ? `${r.name}（主控）` : r.name })));
  }
  function syncFilters() {
    const f = st.f;
    const v = st.view;
    $('histFilters').hidden = v === 'contexts';
    ui.project.value = f.project;
    ui.role.value = f.role;
    ui.engine.value = f.engine;
    ui.type.value = f.types;
    ui.typePick.hidden = v !== 'events';
    if (document.activeElement !== ui.q) ui.q.value = f.q;
    ui.q.placeholder = SEARCH_HINT[v] || '搜索';
    ui.range.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.range === f.range));
    ui.prob.setAttribute('aria-pressed', String(f.problems));
    document.querySelectorAll('#histTabs button').forEach((b) => {
      b.classList.toggle('on', b.dataset.hv === v);
      b.setAttribute('aria-selected', String(b.dataset.hv === v));
    });
  }
  function setF(patch) {
    Object.assign(st.f, patch);
    if (loadedKey[st.view] !== keyOf(st.view)) load(st.view);
    else render(true);
  }
  function setView(v) {
    if (st.view === v) return;
    st.view = v;
    if (st.drawer) closeDrawer();
    if (loadedKey[v] !== keyOf(v)) load(v);
    else render(true);
  }
  document.querySelectorAll('#histTabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.hv)));

  // ---------- 详情抽屉 ----------
  function markSel() {
    const ref = st.drawer?.stack.at(-1);
    document.querySelectorAll('#histBody .hc').forEach((el) => el.classList.toggle('sel', !!ref && el.dataset.id === ref.id));
  }
  function closeDrawer() {
    st.drawer = null;
    drawerSeq++;
    $('histDrawer').hidden = true;
    markSel();
  }
  async function openCall(ref, push = false) {
    const stack = push && st.drawer ? [...st.drawer.stack, ref] : [ref];
    st.drawer = { stack, d: null, err: null, onlyErr: false };
    await fetchDrawer();
  }
  async function fetchDrawer() {
    const dr = st.drawer;
    const ref = dr.stack.at(-1);
    const my = ++drawerSeq;
    dr.d = null;
    dr.err = null;
    renderDrawer();
    try {
      const url = ref.kind === 'turn' ? `/api/history/detail/turn/${enc(ref.session)}/${enc(ref.turn)}` : `/api/history/detail/job/${enc(ref.id)}`;
      const d = await api(url);
      if (my !== drawerSeq) return;
      dr.d = d;
    } catch (e) {
      if (my !== drawerSeq) return;
      dr.err = e.message;
    }
    renderDrawer();
  }
  function back() {
    const dr = st.drawer;
    if (!dr || dr.stack.length < 2) return;
    dr.stack.pop();
    fetchDrawer();
  }
  // 抽屉里点关联：换成那一条，能返回
  const go = (ref) => openCall(ref, true);

  function section(title, ...kids) {
    return h('section', { class: 'hd-sec' }, h('div', { class: 'block-title', text: title }), ...kids);
  }
  function kv(rows) {
    return h(
      'dl',
      { class: 'hd-kv' },
      rows.filter(Boolean).flatMap(([k, v, cls]) => [h('dt', { text: k }), v instanceof Node ? h('dd', { class: cls || '' }, v) : h('dd', { class: cls || '', text: v ?? '' })]),
    );
  }
  function skillList(ids, none) {
    if (ids == null) return none;
    if (!ids.length) return '没有';
    return ids.map(skillName).join('、');
  }
  function skillUses(list) {
    if (!list?.length) return '没用到技能';
    return h(
      'ul',
      { class: 'hd-skills' },
      list.map((u) => {
        const [t, cls] = SKILL_ST[u.status] || [u.status, 'plain'];
        return h('li', {}, h('b', { text: u.name }), h('span', { class: `ptag s-${cls}`, text: t }), u.evidence ? h('small', { text: u.evidence }) : null);
      }),
    );
  }
  function linkRow(label, ref, extra) {
    const c = findCall(ref.id);
    const r = ref.kind === 'turn' ? mainRole() : c ? callRole(c) : null;
    const name = ref.kind === 'turn' ? `主控 · 第 ${ref.turn} 轮` : c ? `${callName(c)} · ${kindText(c)}` : '外派任务';
    return h(
      'button',
      { class: 'hd-link', type: 'button', title: '在这里打开这一条', onclick: () => go(ref) },
      label ? h('span', { class: 'rel', text: label }) : null,
      avatar(r),
      h('span', { class: 'nm', text: name }),
      extra || null,
      h('code', { text: ref.id }),
    );
  }
  function linksBlock(d) {
    const c = d.call;
    const rows = [];
    if (c.kind === 'turn') {
      for (const j of d.dispatched || []) {
        const s = callStatus(j);
        rows.push(linkRow('派出', refOf(j), h('span', { class: `js ${s.cls}`, text: s.text })));
      }
      return section('这一轮派出的外派任务', rows.length ? h('div', { class: 'hd-links' }, rows) : h('div', { class: 'hd-none', text: '这一轮没有派出外派任务。' }));
    }
    const ch = d.chain || {};
    if (ch.dispatchedBy) rows.push(linkRow('派出它的', turnRef(ch.dispatchedBy.session, ch.dispatchedBy.turn)));
    if (ch.parent) rows.push(linkRow('接着的', refOfId(ch.parent)));
    for (const id of ch.children || []) rows.push(linkRow('续接出来', refOfId(id)));
    for (const id of (ch.sameTask || []).filter((x) => x !== c.id && x !== ch.parent && !(ch.children || []).includes(x))) rows.push(linkRow('同一个任务', refOfId(id)));
    return section('关联', rows.length ? h('div', { class: 'hd-links' }, rows) : h('div', { class: 'hd-none', text: '没有关联的外派任务。' }));
  }
  function stepsBlock(steps, dr) {
    const errs = steps.filter((s) => !s.ok).length;
    const shown = dr.onlyErr ? steps.filter((s) => !s.ok) : steps;
    const cb = h('input', {
      type: 'checkbox',
      disabled: !errs,
      onchange: () => {
        dr.onlyErr = cb.checked;
        renderDrawer(true);
      },
    });
    cb.checked = dr.onlyErr;
    const row = (s) => {
      const line = [h('span', { class: 't', text: s.t ? clockSec(s.t) : '' }), h('span', { class: 'x' }, s.tool ? h('code', { text: s.tool }) : null, h('span', { text: s.text || '' })), h('span', { class: s.ok ? 'ok' : 'no', text: s.ok ? '成功' : '出错' })];
      if (s.ok) return h('li', {}, line);
      return h('li', { class: 'bad' }, h('details', { open: true }, h('summary', {}, line), h('pre', { class: 'hd-err', text: s.error || '（没有记下报错原文）' })));
    };
    return h(
      'section',
      { class: 'hd-sec' },
      h('div', { class: 'block-title' }, h('span', { text: `步骤 · 共 ${steps.length} 步${errs ? `，${errs} 步出错` : ''}` }), h('label', { class: 'hd-only' + (errs ? '' : ' off') }, cb, '只看出错的步骤')),
      shown.length ? h('ul', { class: 'hd-steps' }, shown.map(row)) : h('div', { class: 'hd-none', text: '没有记录到步骤。' }),
    );
  }
  function usageBlock(c) {
    const u = c.usage;
    const cell = (k, v) => h('div', { class: 'hd-u' }, h('small', { text: k }), h('b', { text: v }));
    const p = pctOf(c.context);
    return section(
      '用量',
      h('div', { class: 'hd-usage' }, cell('输入', tok(u?.input)), cell('缓存', tok(u?.cached)), cell('输出', tok(u?.output)), cell('思考', tok(u?.thinking))),
      h(
        'div',
        { class: 'hd-ctx' },
        c.context
          ? [h('div', { class: 'meter' }, h('i', { style: { width: Math.min(100, p) + '%', background: ctxColor(p) } })), h('div', { class: 'cx-num' }, h('span', {}, '上下文用了 ', h('b', { text: `${p}%` }), ctxWord(p) ? ` · ${ctxWord(p)}` : ''), h('span', { text: `${tok(c.context.used)} / ${tok(c.context.window)}` }))]
          : h('div', { class: 'hd-none', text: '上下文没记录' }),
      ),
    );
  }
  function sceneBlock(d) {
    const c = d.call;
    if (c.kind === 'turn')
      return section(
        '运行现场',
        kv([
          ['模型', prettyModel(c.model)],
          ['会话', c.session, 'mono'],
          ['压缩', c.compacted ? '这一轮里上下文被压缩过' : '没有'],
          ['子任务', c.subtasks ? `开了 ${c.subtasks} 个` : '没有'],
          ['用到的技能', skillUses(c.skills)],
        ]),
      );
    const s = d.snapshot || {};
    const want = prettyModel(c.model);
    const real = c.actualModel ? prettyModel(c.actualModel) : null;
    const modelV = h('span', { class: c.actualModel && c.actualModel !== c.model ? 'model-diff' : '' }, `要的：${want}`, h('br'), real ? `实际：${real}` : '实际：没回报');
    const warns = [...new Set([...(s.warnings || []), ...(c.warnings || [])])];
    const tree = s.worktree ? h('span', {}, h('span', { class: 'mono', text: shortPath(s.worktree) }), h('br'), `${s.branch ? `分支 ${s.branch}` : ''}${s.base ? `，从 ${String(s.base).slice(0, 7)} 开出` : ''}`) : '没有（不改文件，或直接在项目里）';
    return section(
      '运行现场',
      warns.length ? h('div', { class: 'hd-warns' }, warns.map((w) => h('div', { class: 'warn', text: w }))) : null,
      kv([
        ['模型', modelV],
        ['思考强度', c.effort ? effortText(c.effort) : '没指定'],
        ['命令', s.command ? h('div', { class: 'hd-code', text: s.command }) : '没记录'],
        ['目录', s.cwd ? shortPath(s.cwd) : '没记录', 'mono'],
        ['工作树', tree],
        ['沙箱', s.sandbox || '没记录'],
        ['分到的技能', skillList(s.assignedSkills, '较早的外派任务，没记下当时的分配')],
        ['点名的技能', skillList(s.askedSkills, '没有')],
        ['用到的技能', skillUses(c.skills)],
      ]),
    );
  }
  function renderDrawer(keepScroll) {
    const box = $('histDrawer');
    const dr = st.drawer;
    if (!dr) return closeDrawer();
    const ref = dr.stack.at(-1);
    const c = dr.d?.call || findCall(ref.id);
    const r = ref.kind === 'turn' ? mainRole() : c ? callRole(c) : null;
    const s = c ? callStatus(c) : null;
    const title = ref.kind === 'turn' ? `主控 · 第 ${ref.turn} 轮` : c ? `${callName(c)} · ${kindText(c)}` : ref.id;
    const sub = c ? [c.kind === 'job' ? c.id : `会话 ${String(c.session || ref.session).slice(0, 8)}`, c.project || '没归属项目', c.taskId].filter(Boolean).join(' · ') : '';
    const prevScroll = box.querySelector('.hd-body')?.scrollTop || 0;
    const head = h(
      'div',
      { class: 'hd-head' },
      dr.stack.length > 1 ? h('button', { class: 'btn small', type: 'button', text: '返回', title: '回到上一条', onclick: back }) : null,
      avatar(r),
      h('div', { class: 'hd-title' }, h('h3', { text: title, title }), h('small', { text: sub, title: sub })),
      s ? h('span', { class: `js ${s.cls}`, text: s.text }) : null,
      h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeDrawer }),
    );
    let bodyKids;
    if (dr.err) bodyKids = [h('div', { class: 'warn', text: `这一条的详情读取失败：${dr.err}` }), h('div', {}, h('button', { class: 'btn small', type: 'button', text: '再试一次', onclick: fetchDrawer }))];
    else if (!dr.d) bodyKids = [h('div', { class: 'hd-none', text: '读取中…' })];
    else {
      const d = dr.d;
      const cc = d.call;
      const acts = [h('button', { class: 'btn small primary', type: 'button', text: '复制排错信息', title: '复制一段排错信息，可以直接贴给主控', onclick: () => copy(d.copyText || '', '排错信息复制好了，可以直接贴给主控') })];
      if (cc.kind === 'job') {
        if (cc.changes || cc.mode === 'review') acts.push(h('button', { class: 'btn small', type: 'button', text: '看改动', onclick: () => showDiff({ id: cc.id, kind: cc.engine, mode: cc.mode, role: cc.role }) }));
        acts.push(h('button', { class: 'btn small', type: 'button', text: cc.status === 'running' ? '打开实时记录' : '打开运行记录', title: '在右边面板打开这一单的记录', onclick: () => openJob(cc.id) }));
      }
      const tags = ptags(cc);
      bodyKids = [
        h('div', { class: 'hd-acts' }, acts),
        h('div', { class: 'hd-when', text: `${whenText(cc.started)} 开始 · ${cc.ended ? '用时 ' + msText(cc.durationMs) : durText(cc)}${cc.toolCount != null ? ` · ${cc.toolCount} 步操作` : ''}` }),
        tags.length ? h('div', { class: 'hc-tags' }, tags) : null,
        cc.task ? h('div', { class: 'box hd-task', text: cc.task }) : null,
        cc.summary ? section('提交的结果', h('div', { class: 'box', text: cc.summary })) : null,
        cc.firstError ? section('第一条报错', h('pre', { class: 'hd-err', text: cc.firstError })) : null,
        sceneBlock(d),
        linksBlock(d),
        stepsBlock(d.steps || [], dr),
        usageBlock(cc),
      ];
    }
    const body = h('div', { class: 'hd-body' }, bodyKids);
    fill(box, head, body);
    box.hidden = false;
    if (keepScroll) body.scrollTop = prevScroll;
    markSel();
  }

  // 从技能记录点「哪一单」：切到调用记录并打开那一条
  function gotoCall(id) {
    const ref = refOfId(id);
    st.view = 'calls';
    if (loadedKey.calls !== keyOf('calls')) load('calls');
    else render(true);
    openCall(ref);
  }

  // ---------- 系统检查 ----------
  async function loadHealth() {
    try {
      st.health = await api('/api/history/health');
    } catch (e) {
      st.health = { err: e.message };
    }
    paintHealthBtn();
    if (st.healthOpen) renderHealth();
  }
  const badChecks = () => (st.health?.checks || []).filter((c) => !c.ok);
  function paintHealthBtn() {
    const n = badChecks().length;
    $('healthDot').hidden = !n;
    $('healthBtn').title = n ? `有 ${n} 项要看看` : st.health?.checks ? '都正常' : '';
    $('healthBtn').setAttribute('aria-label', n ? `系统检查，有 ${n} 项要看看` : '系统检查');
  }
  function healthText() {
    const list = [...(st.health?.checks || [])].sort((a, b) => a.ok - b.ok);
    return [`中控系统检查（${whenText(Date.now())}）`, ...list.map((c) => `【${c.ok ? '正常' : '要看看'}】${c.title}${c.detail ? '：' + c.detail : ''}`)].join('\n');
  }
  function renderHealth() {
    const panel = $('healthPanel');
    const hs = st.health;
    let body;
    if (!hs) body = h('div', { class: 'hd-none', text: '检查中…' });
    else if (hs.err) body = h('div', { class: 'warn', text: `检查不了：${hs.err}` });
    else {
      const list = [...hs.checks].sort((a, b) => a.ok - b.ok);
      body = h(
        'ul',
        { class: 'hk-list' },
        list.map((c) =>
          h(
            'li',
            { class: 'hk ' + (c.ok ? 'ok' : 'bad') },
            h('span', { class: 'hk-ic', 'aria-hidden': 'true', text: c.ok ? '✓' : '!' }),
            h('div', {}, h('div', { class: 'hk-t' }, h('b', { text: c.title }), h('span', { class: 'hk-st', text: c.ok ? '正常' : '要看看' })), c.detail ? h('p', { text: c.detail }) : null),
          ),
        ),
      );
    }
    const n = badChecks().length;
    fill(
      panel,
      h(
        'div',
        { class: 'hk-head' },
        h('div', {}, h('h3', { text: '系统检查' }), h('small', { text: !hs || hs.err ? '' : n ? `${n} 项要看看，其余正常` : '都正常' })),
        h('button', { class: 'btn small', type: 'button', text: '复制检查结果', disabled: !hs?.checks, onclick: () => copy(healthText(), '检查结果复制好了') }),
        h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeHealth }),
      ),
      body,
    );
  }
  function closeHealth() {
    st.healthOpen = false;
    $('healthPanel').hidden = true;
    $('healthBtn').setAttribute('aria-expanded', 'false');
  }
  $('healthBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (st.healthOpen) return closeHealth();
    st.healthOpen = true;
    $('healthPanel').hidden = false;
    $('healthBtn').setAttribute('aria-expanded', 'true');
    renderHealth();
    loadHealth();
  });
  document.addEventListener('click', (e) => {
    if (st.healthOpen && !$('healthPanel').contains(e.target)) closeHealth();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || page !== 'history') return;
    if (document.querySelector('dialog[open]')) return;
    if (st.healthOpen) closeHealth();
    else if (st.drawer) closeDrawer();
  });

  // ---------- 进出 ----------
  // 打开历史页。opts.project：只看这个项目（'' 是全部）；opts.call：顺带打开这一条的详情
  function open(opts = {}) {
    if (opts.project !== undefined) st.f.project = opts.project || '';
    if (opts.call) {
      st.view = 'calls';
      pendingCall = opts.call;
    }
    showPage('history');
  }
  // showPage('history') 调这个：每次进来都按当前筛选重新读
  function enter() {
    buildOptions();
    for (const k of Object.keys(loadedKey)) delete loadedKey[k];
    closeHealth();
    if (pendingCall) {
      const ref = pendingCall;
      pendingCall = null;
      openCall(ref);
    } else if (st.drawer) closeDrawer();
    load(st.view);
    loadHealth();
  }
  $('historyBtn').addEventListener('click', () => open());
  buildFilters();
  // 每 2 秒的刷新只用来更新筛选里的项目和职位，不请求历史接口
  function update() {
    if (page !== 'history') return;
    buildOptions();
    syncFilters();
  }
  views.history = { open, enter, update };
})();
