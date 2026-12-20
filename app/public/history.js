'use strict';
// 「记录」页的三个分页：执行记录（calls）、事件日志（events）、技能记录（skills），加排错详情抽屉；决定记录那个分页在 decisions.js。
// 只在打开这一页、改筛选、翻页、点开详情时请求接口，不进每 2 秒一次的刷新。
// 系统检查和各项目的对话容量也在这里读和画，显示在设置窗口的「系统检查」分页里（settings.js 调 systemCheck）。
// 来自文件、模型、工单的文字一律用 textContent（h() 的 text）放进页面；派活单和返回结果用 md.js 的 mdView 排版（也只拼文字节点）。
(() => {
  const DAY = 86400000;
  const RANGES = [
    ['today', '今天'],
    ['7d', '7 天'],
    ['30d', '30 天'],
    ['all', '全部'],
  ];
  const ENGINES = Object.entries(ENGINE_NAME);
  const EVENT_TYPES = [
    ['', '全部类型'],
    ['dispatch,return', '派发与提交'],
    ['adopt,discard', '采纳和放弃'],
    ['task', '任务图'],
    ['ask,answered,permission', '待处理与批准'],
    ['start,prompt,stop,idle,end,compact', '主控对话'],
    ['watchdog', '进度监控'],
    ['report', '报表'],
  ];
  const SEARCH_HINT = {
    calls: '搜任务、报错、技能或编号',
    skills: '搜技能、依据或编号',
    events: '搜事件',
  };
  // 问题代号 → [说法, 红 bad / 黄 warn]
  const PROBLEM = {
    failed: ['已失败', 'bad'],
    lost: ['已中断', 'bad'],
    'needs-human': ['需要人工干预', 'bad'],
    exit: ['异常退出', 'bad'],
    'tool-error': ['有步骤出错', 'bad'],
    'skill-failed': ['技能读取出错', 'bad'],
    'gemini-wrote': [`${ENGINE_NAME.gemini} 动了文件`, 'bad'],
    stopped: ['已停止', 'warn'],
    empty: ['没有提交内容', 'warn'],
    warning: ['有警告', 'warn'],
    mustfix: ['审查有必改项', 'warn'],
    'skill-unused': ['指定技能未用', 'warn'],
    'skill-unauthorized': ['使用了未分配技能', 'warn'],
    compacted: ['上下文被压缩过', 'warn'],
    'ctx-high': ['上下文已用 80% 以上', 'warn'],
    'no-project': ['未归属项目', 'warn'],
    'long-running': ['超过 30 分钟还没完成', 'warn'],
  };
  const SKILL_ST = {
    'used-assigned': ['已使用（已分配）', 'ok'],
    'used-asked': ['已使用（已指定）', 'ok'],
    'asked-unused': ['指定但未使用', 'warn'],
    'read-failed': ['读取失败', 'bad'],
    unauthorized: ['未分配却使用', 'warn'],
    builtin: ['工具自带', 'plain'],
    'old-record': ['早期记录（无法判断）', 'plain'],
  };
  // 进度监控（后台的看门狗）记下的三种动作
  const WATCHDOG = { retry: '超时后，进度监控自动重试了一次', report: '进度监控检测到异常，已报告给你', remind: '长时间等待批准，进度监控已再次提醒你' };
  // 外派任务的文件权限（派 Codex 时的沙箱）
  const SANDBOX = { 'read-only': '仅查看（只读）', 'workspace-write': '可修改当前目录文件', 'danger-full-access': '完全访问权限' };

  const VIEWS = ['calls', 'events', 'skills'];
  const st = {
    view: 'calls',
    f: { project: '', role: '', engine: '', range: '7d', q: '', problems: false, types: '', skill: null },
    data: { calls: null, skills: null, events: null },
    drawer: null, // { stack: [ref], d, err, onlyErr }
  };
  const seqs = { calls: 0, skills: 0, events: 0 };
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
  const tok = (n) => (n == null ? '—' : n >= 10000 ? (n / 10000).toFixed(n >= 1000000 ? 0 : 1) + ' 万' : n.toLocaleString('zh-CN'));
  const pctOf = (x) => (x && x.window ? Math.round((x.used / x.window) * 100) : null);
  const ctxColor = (p) => (p >= 90 ? 'var(--q-hot)' : p >= 80 ? 'var(--q-warn)' : 'var(--q-ok)');
  const ctxWord = (p) => (p >= 90 ? '快满了' : p >= 80 ? '偏高' : '');
  const skillName = (id) => (S.skills || []).find((s) => s.id === id)?.name || id;
  // 文字里的主目录写成 ~（读过项目信息才知道主目录，不知道就原样）
  function homeShort(text) {
    const home = infoCache.get('__home');
    if (!home || !text) return text || '';
    return ['/', '\\'].reduce((s, sep) => s.split(home + sep).join('~' + sep), String(text));
  }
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
  // 复制成了返回 true
  async function copy(text, okMsg) {
    try {
      await navigator.clipboard.writeText(text);
      toast(okMsg);
      return true;
    } catch {}
    // 有的内嵌浏览器不让网页用新的剪贴板接口（测试时遇到过），退回老办法；开着弹窗时弹窗外面的框选不中，放进弹窗里
    const ta = h('textarea', { 'aria-hidden': 'true', style: { position: 'fixed', top: '-1000px', opacity: '0' } });
    ta.value = text;
    (document.querySelector('dialog[open]') || document.body).append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (ok) toast(okMsg);
    else toast('复制失败，当前窗口不允许写入剪贴板', true);
    return ok;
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
  // 筛选与统计仍用原职位。单条调用、技能使用和上下文显示实际干活的人。
  const callJob = (c) => ({ role: typeof c.role === 'string' ? { id: c.role } : c.role, kind: c.engine, mode: c.mode, coveringFor: c.coveringFor });
  const callRole = (c) => (c.kind === 'turn' ? mainRole() : jobWorker(callJob(c)));
  const callName = (c) => (c.kind === 'turn' ? `主控 · 第 ${c.turn} 轮` : jobWorkerName(callJob(c)) + coverSuffix(callJob(c)));
  const kindText = (c) => KIND_TEXT[`${c.engine}:${c.mode}`] || MODE_TEXT[c.mode] || c.mode || '';
  function callStatus(c) {
    if (c.kind === 'turn') return c.ended ? { cls: 'done', text: '已完成' } : { cls: 'running', text: '进行中' };
    return jobStatus(c);
  }
  // 最后没做成：失败、中断、异常退出、需要人工干预。只是其中几步工具没成功，人还在做或者已经做完了，不算：
  // 不标红，只写一句灰色小字「有 N 步没成功」，报错原文在详情里看
  const isFailed = (c) => (c.problems || []).some((p) => ['failed', 'lost', 'exit', 'needs-human'].includes(p));
  const stepsOnly = (p, c) => p === 'tool-error' && !isFailed(c);
  const problemsOf = (c) => (c.problems || []).filter((p) => !stepsOnly(p, c));
  // 行的颜色等级（类名带 s- 前缀，免得和全局的 .warn 撞上）
  const sevOf = (codes) => ((codes || []).some((p) => PROBLEM[p]?.[1] === 'bad') ? 's-bad' : (codes || []).length ? 's-warn' : '');
  function problemText(code, c) {
    if (code === 'mustfix' && c.mustFix) return `${c.mustFix} 项必改`;
    if (code === 'tool-error' && c.errorCount) return `${c.errorCount} 步出错`;
    if (code === 'ctx-high' && pctOf(c.context) != null) return `上下文已用 ${pctOf(c.context)}%`;
    return PROBLEM[code]?.[0] || code;
  }
  // 退出代码只放在悬停提示里
  const problemTip = (code, c) => (code === 'exit' && c.exitCode != null ? `退出代码 ${c.exitCode}` : null);
  // 状态旁边写的：状态；需要人工干预的，状态处没写（比如已采纳）就再跟一个
  function statusTexts(c) {
    const s = callStatus(c);
    const human = PROBLEM['needs-human'][0];
    return c.needsHuman && s.text !== human ? [s, { cls: 'needs-human', text: human }] : [s];
  }
  const statusEls = (c) => statusTexts(c).map((s) => h('span', { class: `js ${s.cls}`, text: s.text }));
  // 问题标签不重复状态旁已经写了的（已失败、已中断、已停止、需要人工干预）；几步没成功的灰色小字排在最后
  function ptags(c) {
    const shown = statusTexts(c).map((s) => s.text);
    const tags = problemsOf(c)
      .filter((p) => !shown.includes(problemText(p, c)))
      .map((p) => h('span', { class: `ptag s-${PROBLEM[p]?.[1] || 'warn'}`, text: problemText(p, c), title: problemTip(p, c) }));
    if ((c.problems || []).some((p) => stepsOnly(p, c))) tags.push(h('span', { class: 'hc-note', text: `有 ${c.errorCount || 1} 步没成功` }));
    return tags;
  }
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
      return h('span', { class: 'hc-model model-diff', title: `派出时指定 ${want}，实际运行的是 ${prettyModel(c.actualModel)}` }, `实际 ${prettyModel(c.actualModel)}`, h('small', { text: `指定 ${want}` }));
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
    const error = c.firstError && isFailed(c) ? { text: `出错：${firstLine(c.firstError, 120)}`, err: true } : null;
    if (c.kind === 'turn') return error || (c.dispatched?.length ? { text: `派出 ${c.dispatched.join('、')}` } : null);
    if (c.summary) return { text: firstLine(c.summary, 140) };
    return error;
  }

  // 外派任务写的是派给它的任务；主控那一轮写的是你那句话的第一行（没有文字的那一轮是 null）
  const askOf = (c) => (c.kind === 'turn' ? c.prompt : c.task);
  function callRow(c) {
    const res = resultLine(c);
    const ask = askOf(c);
    const meta = [c.project || '未归属项目', c.taskId, doWhat(c)].filter(Boolean).join(' · ');
    const tags = ptags(c);
    const li = h(
      'li',
      { class: `hc ${sevOf(problemsOf(c))}`, 'data-id': c.id, title: new Date(c.started).toLocaleString('zh-CN') },
      h('span', { class: 'hc-when', text: clock(c.started) }),
      avatar(callRole(c)),
      h(
        'div',
        { class: 'hc-main' },
        h('div', { class: 'hc-l1' }, h('b', { text: callName(c) }), h('span', { class: 'hc-meta', text: meta })),
        ask ? h('div', { class: 'hc-task', text: firstLine(ask, 120) }) : null,
        res ? h('div', { class: 'hc-res' + (res.err ? ' err' : ''), text: res.text }) : null,
        tags.length ? h('div', { class: 'hc-tags' }, tags) : null,
      ),
      h('div', { class: 'hc-side' }, statusEls(c), h('span', { class: 'hc-dur', text: durText(c) }), modelEl(c)),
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
    if (!d.next) return h('div', { class: 'hs-end', text: '已显示全部记录' });
    return h('div', { class: 'hs-end' }, h('button', { class: 'btn small', type: 'button', text: d.loadingMore ? '读取中…' : '加载更早记录', disabled: !!d.loadingMore, onclick: () => load(view, true) }));
  }
  function stateBox(view, what) {
    const d = st.data[view];
    if (!d || (d.loading && !d.items)) return h('div', { class: 'hs-empty', text: '读取中…' });
    if (d.err)
      return h(
        'div',
        { class: 'hs-empty' },
        h('div', { class: 'warn', text: `${what}读取失败：${d.err}` }),
        h('button', { class: 'btn small', type: 'button', text: '重试', onclick: () => load(view) }),
      );
    return null;
  }

  // ---------- 执行记录 ----------
  function callsView() {
    const box = stateBox('calls', '执行记录');
    if (box) return box;
    const items = st.data.calls.items;
    if (!items.length) return h('div', { class: 'hs-empty', text: st.f.problems ? '这段时间没有出问题的调用' : '这段时间没有执行记录' });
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
    parts.push(`技能用了 ${used} 次（指定未用 ${unused} 次）`);
    return { text: parts.join(' · '), problems: st.f.problems ? n : bad, more };
  }

  // ---------- 技能记录 ----------
  const skillKey = (s) => s.id || `builtin:${s.name}`;
  const useRole = (u) => (String(u.callId || '').startsWith('cl-') ? mainRole() : callRole(u));
  const isBadUse = (u) => ['warn', 'bad'].includes(SKILL_ST[u.status]?.[1]);
  // 职位、工具、仅看异常由后台筛好；这里只按点中的技能卡和搜索再筛
  function filteredUses() {
    const d = st.data.skills;
    const f = st.f;
    const q = f.q.trim().toLowerCase();
    return (d?.uses || []).filter((u) => {
      const r = useRole(u);
      if (f.skill && skillKey(u) !== f.skill) return false;
      if (q && ![u.name, u.evidence, u.callId, u.project, r?.name, roleById(u.role)?.name].some((x) => String(x || '').toLowerCase().includes(q))) return false;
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
        h('span', { text: s.source === 'builtin' ? '工具自带，无需分配' : roles.length ? `分配给${roles.map((r) => r.name).join('、')}` : '暂未分配给职位' }),
      ),
      h('div', { class: 'skc-n' }, stat('用了', c.used, 'ok'), stat('指定未用', c.askedUnused, 'warn'), stat('读取出错', c.failed, 'bad'), stat('未分配使用', c.unauthorized, 'warn')),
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
          h('span', { text: isTurn ? '主控' : callName(u) }),
          h('span', { class: 'hc-meta', text: u.project || '未归属项目' }),
          u.callId ? h('button', { class: 'link', type: 'button', text: '查看该次调用', title: `编号：${u.callId}，点击查看详情`, onclick: () => gotoCall(u.callId) }) : null,
        ),
        u.evidence ? h('div', { class: 'su-ev', text: `依据：${homeShort(u.evidence)}` }) : null,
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
      cards.length ? h('div', { class: 'sk-cards' }, cards.map(skillCard)) : h('div', { class: 'hs-empty', text: '这段时间没有用到技能' }),
      cards.length
        ? h(
            'div',
            { class: 'hs-sub' },
            h('span', { text: picked ? `「${picked.name}」的使用明细` : '使用明细' }),
            picked ? h('button', { class: 'link', type: 'button', text: '看全部技能', onclick: () => setF({ skill: null }) }) : h('span', { class: 'hint', text: '点技能卡只看该技能' }),
          )
        : null,
      cards.length ? (uses.length ? dayList([...uses].sort((a, b) => (b.t || 0) - (a.t || 0)), (u) => u.t || 0, useRow) : h('div', { class: 'hs-empty', text: '没有符合筛选的记录' })) : null,
    ];
  }
  function skillsSummary() {
    if (!st.data.skills?.uses) return null;
    const uses = filteredUses();
    const n = (k) => uses.filter((u) => u.status === k).length;
    const unused = n('asked-unused');
    const bad = uses.filter(isBadUse).length;
    return { text: `技能用了 ${uses.length - unused} 次 · 指定未用 ${unused} 次 · 读取出错 ${n('read-failed')} 次 · 未分配使用 ${n('unauthorized')} 次`, problems: bad, more: false };
  }

  // ---------- 事件日志 ----------
  function evLine(e) {
    if (e.event === 'watchdog') {
      // 卡住的是派出去的活就挂在那个职位名下，是主控就挂在主控名下
      const known = e.job && findCall(e.job);
      const who = !e.job ? mainRole() : (known ? callRole(known) : evWorker(e)) || { name: '外派任务' };
      // 冻结提醒不是等批准：直接用它自己的原因
      if (e.kind === 'freeze') return { who, text: `已提醒你解冻${e.reason ? `：${firstLine(e.reason, 90)}` : ''}`, cls: 'ask' };
      return { who, text: `${WATCHDOG[e.action] || '进度监控记了一条'}${e.reason ? `（${firstLine(e.reason, 90)}）` : ''}`, cls: e.action === 'remind' ? 'ask' : 'bad' };
    }
    const l = eventLine(e);
    // 交回的那一单需要人工干预（后台按外派任务补的 needsHuman）：动态那边没写出来的（那一单不在最近的外派记录里）补上
    const human = PROBLEM['needs-human'][0];
    if (l && e.needsHuman && !l.text.includes(human)) return { ...l, text: `${l.text}（${human}）`, cls: 'bad' };
    if (l) return l;
    if (e.event === 'idle') return { who: mainRole(), text: '已暂停，等待你的消息' };
    if (e.event === 'notification') return { who: mainRole(), text: e.message ? firstLine(e.message, 80) : '发了一条提醒' };
    // 没有中文说法的：英文事件名只放在悬停提示里
    return { who: mainRole(), text: '其他系统记录', tip: e.event };
  }
  // 和后台「仅看异常」的判断一致（history.mjs 的 eventBad）
  const isBadEvent = (e, l) => l.cls === 'bad' || e.event === 'watchdog';
  // 职位、工具、类型、搜索、仅看异常都由后台筛完再分页
  const eventItems = () => (st.data.events?.items || []).map((e) => ({ e, l: evLine(e) }));
  function eventRow({ e, l }) {
    const t = evTime(e);
    const li = h(
      'li',
      { class: `ev ${l.cls || ''}`, title: [new Date(t).toLocaleString('zh-CN'), l.tip].filter(Boolean).join(' · ') },
      h('span', { class: 'hc-when', text: clock(t) }),
      whoAv(l.who),
      h('span', { class: 'ev-txt' }, h('b', { text: whoName(l.who) }), l.to ? h('span', { class: 'arrow', text: ' → ' }) : null, l.to ? h('b', { text: whoName(l.to) }) : null, '：', l.text),
      h('span', { class: 'ev-side' }, e.project ? h('span', { class: 'tag', text: e.project }) : null, e.job ? h('code', { text: e.job }) : null),
    );
    if (!e.job) return li;
    li.classList.add('clickable');
    li.title += ' · 点开看这项外派任务';
    return clickable(li, () => openCall({ kind: 'job', id: e.job }));
  }
  function eventsView() {
    const box = stateBox('events', '事件日志');
    if (box) return box;
    const list = eventItems();
    const f = st.f;
    const narrowed = f.role || f.engine || f.problems || f.types || f.q.trim();
    if (!list.length) return h('div', { class: 'hs-empty', text: narrowed ? '没有符合筛选的事件' : '这段时间没有事件' });
    return [dayList(list, ({ e }) => evTime(e), eventRow), moreBtn('events')];
  }
  function eventsSummary() {
    const d = st.data.events;
    if (!d?.items) return null;
    const list = eventItems();
    const bad = list.filter(({ e, l }) => isBadEvent(e, l)).length;
    const n = list.length;
    if (st.f.problems) return { text: d.next ? `已列出 ${n} 条出问题的事件，还有更早的` : `${n} 条出问题的事件`, problems: n, more: !!d.next };
    return { text: d.next ? `已列出 ${n} 条事件，还有更早的 · ${bad} 条出问题` : `共 ${n} 条事件 · ${bad} 条出问题`, problems: bad, more: !!d.next };
  }

  // ---------- 读接口 ----------
  // 筛选条件都传给后台（后台筛完再分页）；技能记录的搜索和点中的技能卡在页面上筛
  function keyOf(view) {
    const f = st.f;
    const common = [f.project, f.role, f.engine, f.range, f.problems];
    if (view === 'skills') return JSON.stringify(common);
    if (view === 'events') return JSON.stringify([...common, f.q.trim(), f.types]);
    return JSON.stringify([...common, f.q.trim()]);
  }
  function urlFor(view, before) {
    const f = st.f;
    const q = f.q.trim();
    const common = { project: f.project, role: f.role, engine: f.engine, since: since(), problems: f.problems ? 1 : '' };
    if (view === 'skills') return '/api/history/skills' + qs(common);
    if (view === 'events') return '/api/history/events' + qs({ ...common, type: f.types, q, limit: 200, before });
    return '/api/history/calls' + qs({ ...common, q, limit: 100, before });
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
      if (view === 'skills') st.data.skills = { skills: d.skills || [], uses: d.uses || [], items: d.uses || [] };
      else st.data[view] = { items: [...(more ? prev.items : []), ...((view === 'events' ? d.events : d.items) || [])], next: d.next ?? null };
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
    fill(body, v === 'skills' ? skillsView() : v === 'events' ? eventsView() : callsView());
    if (toTop) body.scrollTop = 0;
    const sum = v === 'skills' ? skillsSummary() : v === 'events' ? eventsSummary() : callsSummary();
    $('histSum').textContent = sum ? sum.text : '';
    $('histSum').hidden = !sum;
    const n = ui.probN;
    n.hidden = !sum;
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
    ui.prob = h('button', { type: 'button', class: 'hs-prob', 'aria-pressed': 'false', onclick: () => setF({ problems: !st.f.problems }) }, h('span', { class: 'sw', 'aria-hidden': 'true' }), h('span', { text: '仅看异常' }), ui.probN);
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
    fill(ui.project, h('option', { value: '', text: '全部项目' }), names.map((n) => h('option', { value: n, text: n })), h('option', { value: '__none__', text: '未归属项目' }));
    fill(ui.role, h('option', { value: '', text: '全部职位' }), S.roles.map((r) => h('option', { value: r.id, text: r.main ? `${r.name}（主控）` : r.name })));
  }
  function syncFilters() {
    const f = st.f;
    const v = st.view;
    ui.project.value = f.project;
    ui.role.value = f.role;
    ui.engine.value = f.engine;
    ui.type.value = f.types;
    ui.typePick.hidden = v !== 'events';
    if (document.activeElement !== ui.q) ui.q.value = f.q;
    ui.q.placeholder = SEARCH_HINT[v] || '搜索';
    ui.range.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.range === f.range));
    ui.prob.setAttribute('aria-pressed', String(f.problems));
  }
  function setF(patch) {
    Object.assign(st.f, patch);
    if (loadedKey[st.view] !== keyOf(st.view)) load(st.view);
    else render(true);
  }
  // 换分页（页顶的分页按钮在 app.js，两边共用）：条件没变、读过的直接画出来，不重新读
  function setView(v) {
    const changed = st.view !== v;
    st.view = v;
    if (changed && st.drawer) closeDrawer();
    syncRecTabs();
    if (loadedKey[v] !== keyOf(v)) load(v);
    else if (changed) render(true);
  }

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
        return h('li', {}, h('b', { text: u.name }), h('span', { class: `ptag s-${cls}`, text: t }), u.evidence ? h('small', { text: homeShort(u.evidence) }) : null);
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
      for (const j of d.dispatched || []) rows.push(linkRow('派出', refOf(j), statusEls(j)));
      return section('这一轮派出的外派任务', rows.length ? h('div', { class: 'hd-links' }, rows) : h('div', { class: 'hd-none', text: '这一轮没有派出外派任务' }));
    }
    const ch = d.chain || {};
    if (ch.dispatchedBy) rows.push(linkRow('派发来源', turnRef(ch.dispatchedBy.session, ch.dispatchedBy.turn)));
    if (ch.parent) rows.push(linkRow('上一轮', refOfId(ch.parent)));
    for (const id of ch.children || []) rows.push(linkRow('后续补充', refOfId(id)));
    for (const id of (ch.sameTask || []).filter((x) => x !== c.id && x !== ch.parent && !(ch.children || []).includes(x))) rows.push(linkRow('同一任务', refOfId(id)));
    return section('关联', rows.length ? h('div', { class: 'hd-links' }, rows) : h('div', { class: 'hd-none', text: '没有关联的外派任务' }));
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
      // 工具的英文名只放在悬停提示里
      const title = s.tool || '';
      const line = [h('span', { class: 't', text: s.t ? clockSec(s.t) : '' }), h('span', { class: 'x', text: homeShort(s.text) }), h('span', { class: s.ok ? 'ok' : 'no', text: s.ok ? '成功' : '出错' })];
      if (s.ok) return h('li', { title }, line);
      return h('li', { class: 'bad', title }, h('details', { open: true }, h('summary', {}, line), h('pre', { class: 'hd-err', text: s.error || '（未记录报错详情）' })));
    };
    return h(
      'section',
      { class: 'hd-sec' },
      h('div', { class: 'block-title' }, h('span', { text: `步骤 · 共 ${steps.length} 步${errs ? `，${errs} 步出错` : ''}` }), h('label', { class: 'hd-only' + (errs ? '' : ' off') }, cb, '只看出错的步骤')),
      shown.length ? h('ul', { class: 'hd-steps' }, shown.map(row)) : h('div', { class: 'hd-none', text: '暂无操作步骤记录' }),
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
        p != null
          ? [h('div', { class: 'meter' }, h('i', { style: { width: Math.min(100, p) + '%', background: ctxColor(p) } })), h('div', { class: 'cx-num' }, h('span', {}, '上下文已用 ', h('b', { text: `${p}%` }), ctxWord(p) ? ` · ${ctxWord(p)}` : ''), h('span', { text: `${tok(c.context.used)} / ${tok(c.context.window)}` }))]
          : h('div', { class: 'hd-none', text: '暂无上下文记录' }),
      ),
    );
  }
  function sceneBlock(d) {
    const c = d.call;
    if (c.kind === 'turn')
      return section(
        '运行信息',
        kv([
          ['模型', prettyModel(c.model) || '未记录'],
          ['对话编号', c.session, 'mono'],
          ['上下文压缩', c.compacted ? '本轮对话较长，系统自动压缩过上下文' : '没有'],
          ['子任务', c.subtasks ? `开了 ${c.subtasks} 个` : '没有'],
          ['用到的技能', skillUses(c.skills)],
        ]),
      );
    const s = d.snapshot || {};
    const want = prettyModel(c.model);
    const real = c.actualModel ? prettyModel(c.actualModel) : null;
    const modelV = h('span', { class: c.actualModel && c.actualModel !== c.model ? 'model-diff' : '' }, `指定：${want || '未记录'}`, h('br'), real ? `实际：${real}` : '实际：未返回');
    const warns = [...new Set([...(s.warnings || []), ...(c.warnings || [])])];
    const base = s.base ? `基于版本 ${String(s.base).slice(0, 7)}` : '';
    const tree = s.worktree
      ? h('span', {}, h('span', { class: 'mono', text: shortPath(s.worktree) }), h('br'), [s.branch ? `分支 ${s.branch}` : '', base].filter(Boolean).join('，'))
      : '未创建（只读或直接在项目目录中运行）';
    return section(
      '运行信息',
      warns.length ? h('div', { class: 'hd-warns' }, warns.map((w) => h('div', { class: 'warn', text: w }))) : null,
      kv([
        ['模型', modelV],
        ['思考强度', c.effort ? effortText(c.effort) : '未指定'],
        ['启动命令', s.command ? h('div', { class: 'hd-code', text: s.command }) : '未记录'],
        ['运行目录', s.cwd ? shortPath(s.cwd) : '未记录', 'mono'],
        ['隔离副本', tree],
        ['文件权限', s.sandbox ? SANDBOX[s.sandbox] || s.sandbox : '未记录'],
        ['分配的技能', skillList(s.assignedSkills, '早期记录，未记下当时的分配')],
        ['指定的技能', skillList(s.askedSkills, '没有')],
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
    const title = ref.kind === 'turn' ? `主控 · 第 ${ref.turn} 轮` : c ? `${callName(c)} · ${kindText(c)}` : ref.id;
    const sub = c ? [c.kind === 'job' ? c.id : `对话 ${String(c.session || ref.session).slice(0, 8)}`, c.project || '未归属项目', c.taskId].filter(Boolean).join(' · ') : '';
    const prevScroll = box.querySelector('.hd-body')?.scrollTop || 0;
    const head = h(
      'div',
      { class: 'hd-head' },
      dr.stack.length > 1 ? h('button', { class: 'btn small', type: 'button', text: '返回', title: '回到上一条', onclick: back }) : null,
      avatar(r),
      h('div', { class: 'hd-title' }, h('h3', { text: title, title }), h('small', { text: sub, title: sub })),
      c ? statusEls(c) : null,
      h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeDrawer }),
    );
    let bodyKids;
    if (dr.err) bodyKids = [h('div', { class: 'warn', text: `这一条的详情读取失败：${dr.err}` }), h('div', {}, h('button', { class: 'btn small', type: 'button', text: '重试', onclick: fetchDrawer }))];
    else if (!dr.d) bodyKids = [h('div', { class: 'hd-none', text: '读取中…' })];
    else {
      const d = dr.d;
      const cc = d.call;
      const acts = [h('button', { class: 'btn small primary', type: 'button', text: '复制排错信息', title: '复制排错信息，可直接粘贴发给主控', onclick: () => copy(d.copyText || '', '已复制排错信息，可直接粘贴发给主控') })];
      if (cc.kind === 'job') {
        if (d.hasDiff) acts.push(h('button', { class: 'btn small', type: 'button', text: '看改动', onclick: () => showDiff({ id: cc.id, kind: cc.engine, mode: cc.mode, role: cc.role, coveringFor: cc.coveringFor }) }));
        acts.push(h('button', { class: 'btn small', type: 'button', text: cc.status === 'running' ? '看实时记录' : '看运行记录', title: '在右边面板打开这项外派任务的运行记录', onclick: () => openJob(cc.id) }));
      }
      const tags = ptags(cc);
      bodyKids = [
        h('div', { class: 'hd-acts' }, acts),
        h('div', { class: 'hd-when', text: `${whenText(cc.started)} 开始 · ${cc.ended ? '用时 ' + msText(cc.durationMs) : durText(cc)}${cc.toolCount != null ? ` · ${cc.toolCount} 步操作` : ''}` }),
        tags.length ? h('div', { class: 'hc-tags' }, tags) : null,
        // 派活单排版；主控那一轮是用户自己说的话，原样显示
        askOf(cc) ? h('div', { class: 'box hd-task' }, cc.kind === 'job' ? mdView(askOf(cc)) : askOf(cc)) : null,
        cc.summary ? section('返回结果', h('div', { class: 'box' }, mdView(cc.summary))) : null,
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

  // 从技能记录点「查看该次调用」：切到执行记录并打开那一条
  function gotoCall(id) {
    const ref = refOfId(id);
    setView('calls');
    openCall(ref);
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || page !== 'history' || !st.drawer) return;
    if (!document.querySelector('dialog[open]')) closeDrawer();
  });

  // ---------- 系统检查、各项目的对话容量（画在设置窗口的「系统检查」分页里） ----------
  const SYS_URL = { checks: '/api/history/health', contexts: '/api/history/contexts' };
  const sys = { box: null, leave: null, sig: '', checks: null, contexts: null }; // checks、contexts：{ items, err }，还没读到时 items 是 null
  // settings.js 点开那个分页时调，每次都重新读一遍。box：画在哪；leave：点了外派任务要去「记录」页时先关掉设置窗口，不想离开就返回 false
  function systemCheck(box, leave) {
    sys.box = box;
    sys.leave = leave;
    loadSys('checks');
    loadSys('contexts');
  }
  // 那个分页开着时每 2 秒调一次：正在影响使用的问题（S.health）变了才重画，不请求接口
  function systemSync() {
    if (sys.sig !== JSON.stringify(S.health || [])) paintSys();
  }
  async function loadSys(what) {
    const mine = (sys[what] = { items: sys[what]?.items || null });
    paintSys();
    let next;
    try {
      const d = await api(SYS_URL[what]);
      next = { items: (what === 'checks' ? d.checks : d.items) || [] };
    } catch (e) {
      next = { items: null, err: e.message };
    }
    // 读的途中又重新读过：只认最后那次
    if (sys[what] !== mine) return;
    sys[what] = next;
    paintSys();
  }
  // 排最前面的是正在影响使用的问题（/api/state 带的 S.health，左栏「设置」上的红点看的就是它），后面是检查清单，需留意的在前
  const checkItems = () => [...(S.health || []).map((x) => ({ ...x, ok: false })), ...[...(sys.checks?.items || [])].sort((a, b) => a.ok - b.ok)];
  function healthText() {
    const line = (c) => [`【${c.ok ? '正常' : '需留意'}】${c.title}${c.detail ? '：' + c.detail : ''}`, c.fix ? `处理办法：${c.fix}` : '', c.cmd].filter(Boolean).join('\n');
    return [`中控系统检查（${whenText(Date.now())}）`, ...checkItems().map(line)].join('\n');
  }
  const checkRow = (c) =>
    h(
      'li',
      { class: 'hk ' + (c.ok ? 'ok' : 'bad') },
      h('span', { class: 'hk-ic', 'aria-hidden': 'true', text: c.ok ? '✓' : '!' }),
      h(
        'div',
        {},
        h('div', { class: 'hk-t' }, h('b', { text: c.title }), h('span', { class: 'hk-st', text: c.ok ? '正常' : '需留意' })),
        c.detail ? h('p', { text: c.detail }) : null,
        c.fix ? h('p', { text: c.fix }) : null,
      ),
    );
  // 一条对话容量：每个项目最近的一个主控对话（不管还开没开着），或者进行中的外派任务
  function ctxRow(x) {
    const p = pctOf(x) ?? x.pct;
    const job = x.kind === 'job';
    const word = ctxWord(p);
    const li = h(
      'li',
      { class: 'cx' + (p >= 90 ? ' s-bad' : p >= 80 ? ' s-warn' : ''), title: job ? `编号：${x.id}，点击查看详情` : null },
      h(
        'div',
        { class: 'cx-who' },
        avatar(job ? callRole(x) : mainRole()),
        h(
          'div',
          {},
          h('b', { text: x.project || '未归属项目' }),
          h('small', { text: [job ? `${callName(x)}的外派任务` : '主控对话', x.t ? `${ago(x.t)} 更新` : null].filter(Boolean).join(' · ') }),
        ),
      ),
      h(
        'div',
        { class: 'cx-bar' },
        p == null
          ? h('div', { class: 'hd-none', text: '暂无上下文记录' })
          : [
              h('div', { class: 'meter', role: 'img', 'aria-label': `已用 ${p}%` }, h('i', { style: { width: Math.min(100, p) + '%', background: ctxColor(p) } })),
              h('div', { class: 'cx-num' }, h('span', {}, '已用 ', h('b', { text: `${p}%` }), word ? h('span', { class: 'cx-word', text: ` · ${word}` }) : null), h('span', { text: `${tok(x.used)} / ${tok(x.window)}` })),
            ],
      ),
    );
    if (!job) return li;
    li.classList.add('clickable');
    return clickable(li, async () => {
      if ((await sys.leave?.()) !== false) open({ call: { kind: 'job', id: x.id } });
    });
  }
  // 分组的样子和偏好设置里的一样（st-sec，见 settings.css）
  const sysSection = (title, note, act, ...kids) =>
    h('section', { class: 'st-sec' }, h('div', { class: 'st-sec-head st-sec-bar' }, h('div', {}, h('h4', { text: title }), note ? h('p', { class: 'st-sec-desc', text: note }) : null), act), ...kids);
  const sysFail = (text, what) => h('div', { class: 'warn st-fail' }, h('span', { text }), h('button', { class: 'btn small', type: 'button', text: '重试', onclick: () => loadSys(what) }));
  function paintSys() {
    if (!sys.box?.isConnected) return;
    sys.sig = JSON.stringify(S.health || []);
    const { checks, contexts } = sys;
    const rows = checkItems();
    const bad = rows.filter((c) => !c.ok).length;
    // 复制成没成功写在按钮上：提示条在弹窗底下，看不清
    const copyBtn = h('button', {
      class: 'btn small',
      type: 'button',
      text: '复制检查结果',
      disabled: !checks?.items,
      onclick: async () => {
        copyBtn.textContent = (await copy(healthText(), '已复制检查结果')) ? '已复制' : '复制失败';
        setTimeout(() => (copyBtn.textContent = '复制检查结果'), 1800);
      },
    });
    // 用得多的在前，没记录的排在最后
    const list = [...(contexts?.items || [])].sort((a, b) => (pctOf(b) ?? -1) - (pctOf(a) ?? -1));
    const high = list.filter((x) => pctOf(x) >= 80).length;
    fill(
      sys.box,
      sysSection(
        '检查清单',
        checks?.items ? (bad ? `${bad} 项需留意，其余正常` : '全部正常') : '',
        copyBtn,
        rows.length ? h('ul', { class: 'hk-list' }, rows.map(checkRow)) : null,
        checks?.err ? sysFail(`检查失败：${checks.err}`, 'checks') : checks?.items ? null : h('div', { class: 'hd-none', text: '检查中…' }),
      ),
      sysSection(
        '对话容量',
        contexts?.items ? `各项目最近的对话和进行中的外派任务，共 ${list.length} 个 · ${high} 个用量偏高（≥ 80%）` : '',
        null,
        contexts?.err
          ? sysFail(`读取失败：${contexts.err}`, 'contexts')
          : !contexts?.items
            ? h('div', { class: 'hd-none', text: '读取中…' })
            : list.length
              ? h('ul', { class: 'cx-list' }, list.map(ctxRow))
              : h('div', { class: 'hd-none', text: '暂无对话和外派任务的上下文记录' }),
      ),
    );
  }

  // ---------- 进出 ----------
  // 打开「记录」页里的这三个分页。opts.view：哪一个（calls / events / skills，不写就是上次看的那个）；
  // opts.project：只看这个项目（'' 是全部）；opts.call：到执行记录，顺带打开这一条的详情
  function open(opts = {}) {
    if (opts.project !== undefined) st.f.project = opts.project || '';
    const v = opts.call ? 'calls' : VIEWS.includes(opts.view) ? opts.view : st.view;
    // 已经在这几个分页里、只是换一个：不用整页重来
    if (page === 'history' && !opts.call) return setView(v);
    st.view = v;
    pendingCall = opts.call || null;
    showPage('history');
  }
  // showPage('history') 调这个：每次进来都按当前筛选重新读
  function enter() {
    buildOptions();
    for (const k of Object.keys(loadedKey)) delete loadedKey[k];
    if (pendingCall) {
      const ref = pendingCall;
      pendingCall = null;
      openCall(ref);
    } else if (st.drawer) closeDrawer();
    load(st.view);
  }
  buildFilters();
  // 每 2 秒的刷新只用来更新筛选里的项目和职位，不请求历史接口
  function update() {
    if (page !== 'history') return;
    buildOptions();
    syncFilters();
  }
  views.history = { open, enter, update, tab: () => st.view, systemCheck, systemSync };
})();
