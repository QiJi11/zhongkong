'use strict';
// 对话视图：把 Claude Code 的对话记录画成聊天界面，底部是输入框（支持 @职位）。
(() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  if (window.marked) {
    marked.use({
      gfm: true,
      breaks: true,
      renderer: {
        // 模型输出里的 HTML 一律当文字显示
        html({ text }) {
          return esc(text);
        },
        link({ href, title, tokens }) {
          const inner = this.parser.parseInline(tokens);
          if (!/^(https?:|mailto:)/i.test(href || '')) return inner;
          return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"${title ? ` title="${esc(title)}"` : ''}>${inner}</a>`;
        },
        image({ href, text }) {
          return esc(text || href || '');
        },
      },
    });
  }
  function md(text) {
    const el = h('div', { class: 'md' });
    if (window.marked) el.innerHTML = marked.parse(String(text || ''));
    else el.textContent = text;
    return el;
  }

  const MAX_INITIAL = 600;
  const c = {
    project: null,
    session: null,
    next: 0,
    count: 0,
    turnBody: null,
    tools: new Map(), // 工具调用号 → { el, handoff }
    handoffs: [],
    pending: [], // 发出去、还没出现在记录里的消息
    timer: null,
    busy: false,
    visible: false,
  };

  const log = h('div', { class: 'chat-log' });
  const live = h('div', { class: 'chat-live' });
  $('chatCol').append(log, live);

  // ---------- 记录 ----------
  function reset() {
    c.project = null;
    c.session = null;
    c.next = 0;
    c.count = 0;
    c.turnBody = null;
    c.tools.clear();
    c.handoffs = [];
    c.pending = [];
    log.replaceChildren();
    live.replaceChildren();
    composer.ta.value = '';
    autosize();
  }

  async function poll() {
    clearTimeout(c.timer);
    if (!c.visible) return;
    const p = currentProject();
    if (!p) {
      c.timer = setTimeout(poll, 1500);
      return;
    }
    if (c.project !== p.name) {
      reset();
      c.project = p.name;
    }
    if (!c.busy) {
      c.busy = true;
      try {
        const q = new URLSearchParams({ from: String(c.next), session: c.session || '' });
        const d = await api(`/api/projects/${enc(p.name)}/chat?${q}`);
        if (c.project === p.name) ingest(d);
      } catch {}
      c.busy = false;
    }
    c.timer = setTimeout(poll, 1500);
  }

  function ingest(d) {
    const scroller = $('chatScroll');
    const stick = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 90;
    if (d.reset || d.session !== c.session) {
      const keepPending = c.pending;
      log.replaceChildren();
      c.tools.clear();
      c.handoffs = [];
      c.turnBody = null;
      c.count = 0;
      c.session = d.session;
      c.pending = keepPending;
    }
    c.menu = d.menu || null;
    c.screen = d.screen || null;
    c.exited = d.exited || null;
    let entries = d.entries || [];
    if (c.count === 0 && (entries.length > MAX_INITIAL || d.truncated)) {
      if (entries.length > MAX_INITIAL) entries = entries.slice(-MAX_INITIAL);
      log.append(h('div', { class: 'note', text: '更早的对话没有显示，要看可以切到「终端」往上翻。' }));
    }
    for (const e of entries) addEntry(e);
    c.count += entries.length;
    c.next = d.next ?? c.next;
    renderLive();
    if (entries.length && (stick || c.count === entries.length)) scroller.scrollTop = scroller.scrollHeight;
  }

  function mentionText(text) {
    // 把 @职位名 标出来
    const names = S.roles.map((r) => r.name).sort((a, b) => b.length - a.length);
    if (!names.length) return [text];
    const re = new RegExp(`@(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
    const out = [];
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index > last) out.push(text.slice(last, m.index));
      out.push(h('span', { class: 'mention', text: m[0] }));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  function ensureTurn(t) {
    if (c.turnBody) return c.turnBody;
    const main = mainRole();
    const body = h('div', { class: 'body' });
    log.append(
      h(
        'div',
        { class: 'turn' },
        avatar(main),
        h('div', {}, h('div', { class: 'who' }, h('b', { text: main?.name || 'Claude' }), t ? new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : ''), body),
      ),
    );
    c.turnBody = body;
    return body;
  }

  function addEntry(e) {
    if (e.k === 'user') {
      c.turnBody = null;
      const i = c.pending.findIndex((p) => p.text.trim() === String(e.text).trim());
      if (i >= 0) c.pending.splice(i, 1);
      log.append(h('div', { class: 'msg user' }, h('div', { class: 'bubble' }, mentionText(String(e.text || '')))));
    } else if (e.k === 'text') {
      ensureTurn(e.t).append(md(e.text));
    } else if (e.k === 'tool') {
      const body = ensureTurn(e.t);
      const v = toolView(e);
      body.append(v.el);
      c.tools.set(e.id, v);
    } else if (e.k === 'result') {
      const v = c.tools.get(e.toolId);
      if (v) attachResult(v, e);
    } else if (e.k === 'note') {
      c.turnBody = null;
      log.append(h('div', { class: 'note', text: e.text }));
    }
  }

  // ---------- 工具调用 ----------
  function rel(p) {
    const proj = currentProject();
    const s = String(p || '');
    if (proj && s.startsWith(proj.dir + '/')) return s.slice(proj.dir.length + 1);
    return shortPath(s);
  }
  function describe(e) {
    const i = e.input || {};
    switch (e.name) {
      case 'Bash': {
        const cmd = String(i.command || '');
        if (/\bzk\s+wait\b/.test(cmd)) return ['list', '等派出去的活交回来', ''];
        if (/\bzk\s+adopt\b/.test(cmd)) return ['edit', '采纳改动', cmd];
        if (/\bzk\s+discard\b/.test(cmd)) return ['edit', '放弃改动', cmd];
        if (/\bzk\s+task\b/.test(cmd)) return ['list', '更新任务图', cmd.replace(/^.*?\bzk\s+task\s+/, '')];
        if (/\bzk\s+(status|result)\b/.test(cmd)) return ['list', '看派出去的活', ''];
        return ['term', i.description ? i.description : '运行命令', firstLine(cmd, 200)];
      }
      case 'Read':
        return ['file', '读', rel(i.file_path)];
      case 'Write':
        return ['edit', '写', rel(i.file_path)];
      case 'Edit':
      case 'MultiEdit':
      case 'NotebookEdit':
        return ['edit', '改', rel(i.file_path || i.notebook_path)];
      case 'Glob':
        return ['search', '找文件', i.pattern];
      case 'Grep':
        return ['search', '搜', i.pattern];
      case 'WebFetch':
        return ['globe', '打开网页', i.url];
      case 'WebSearch':
        return ['globe', '搜网页', i.query];
      case 'Task':
      case 'Agent':
        return ['list', '派子任务', i.description || ''];
      case 'TodoWrite':
        return ['list', '更新待办', Array.isArray(i.todos) ? `${i.todos.length} 项` : ''];
      default:
        return ['chip', e.name, firstLine(JSON.stringify(i), 120)];
    }
  }
  function cleanTask(rest) {
    const hd = rest.match(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/);
    if (hd) return hd[2];
    let s = rest
      .replace(/\s--(task|round|model|effort|base)\s+\S+/g, '')
      .replace(/\s--\w+/g, '')
      .trim();
    s = s.replace(/^-\s*/, '');
    const q = s.match(/^(['"])([\s\S]*)\1\s*$/);
    return q ? q[2] : s;
  }
  function parseHandoff(cmd) {
    let m;
    let role = null;
    let rest = '';
    if ((m = cmd.match(/\bzk\s+roles?\s+@?(\S+)\s+(\S+)\s*([\s\S]*)/))) {
      if (['list', 'ls'].includes(m[1])) return null;
      role = S.roles.find((r) => r.name === m[1] || r.id === m[1]);
      rest = m[3];
    } else if ((m = cmd.match(/\bcodex-worker\s+(write|review)\s+(\S+)\s*([\s\S]*)/))) {
      role = S.roles.find((r) => r.engine === 'codex' && r.mode === m[1]) || S.roles.find((r) => r.engine === 'codex');
      rest = m[3];
    } else if ((m = cmd.match(/\bagy-ask\s+(plan|copy|ask)\s+(\S+)\s*([\s\S]*)/))) {
      role = S.roles.find((r) => r.engine === 'gemini' && r.mode === m[1]) || S.roles.find((r) => r.engine === 'gemini');
      rest = m[3];
    } else return null;
    if (!role || role.engine === 'claude') return null;
    return { role, task: cleanTask(rest) };
  }
  function toolView(e) {
    if (e.name === 'Bash') {
      const ho = parseHandoff(String(e.input?.command || ''));
      if (ho) {
        const chip = h('span', { class: 'st-chip st-doing' }, '派出中');
        const el = h(
          'div',
          { class: 'handoff', title: '点开看这个活' },
          avatar(ho.role),
          h('div', { class: 'h1' }, icon('plane'), '派给 ', h('b', { text: ho.role.name }), h('span', { text: `· ${prettyModel(ho.role.model)}` })),
          h('div', { class: 'h2', text: firstLine(ho.task, 120) || '（看详情）' }),
          chip,
        );
        el.style.setProperty('--tint', ho.role.color);
        const v = { el, handoff: ho, chip, jobId: null };
        el.addEventListener('click', () => {
          if (v.jobId) openJob(v.jobId);
          else toast('还没拿到工单号');
        });
        c.handoffs.push(v);
        return v;
      }
    }
    const [ic, verb, arg] = describe(e);
    const el = h('details', { class: 'tool' }, h('summary', {}, icon(ic), h('span', { class: 'verb', text: verb }), arg ? h('span', { class: 'arg', text: arg, title: arg }) : null));
    return { el };
  }
  function attachResult(v, e) {
    if (v.handoff) {
      const m = String(e.text || '').match(/工单号[:：]\s*([a-z]{2}-[\w-]+)/);
      if (m) v.jobId = m[1];
      else if (e.error) {
        v.chip.className = 'st-chip st-blocked';
        v.chip.textContent = '没派出去';
        v.el.title = firstLine(e.text, 200);
      }
      updateHandoff(v);
      return;
    }
    if (e.error) v.el.querySelector('summary').append(h('span', { class: 'err', text: '出错' }));
    if (e.text) v.el.append(h('pre', { text: e.text }));
  }
  const HS = { running: ['st-doing', '在做'], done: ['st-review', '交回了'], failed: ['st-blocked', '失败'], stopped: ['st-todo', '停了'], lost: ['st-blocked', '中断'] };
  function updateHandoff(v) {
    if (!v.jobId) return;
    const j = S.jobs.find((x) => x.id === v.jobId);
    if (!j) return;
    const [cls, text] = j.outcome ? (j.outcome === 'adopted' ? ['st-done', '已采纳'] : ['st-todo', '已放弃']) : HS[j.status] || ['st-todo', j.status];
    v.chip.className = 'st-chip ' + cls;
    v.chip.textContent = j.status === 'running' ? `${text} ${dur(j.started)}` : text;
  }

  // ---------- 底部的实时区：批准请求、正在干活 ----------
  const TOOL_ASK = { Bash: '运行命令', Write: '写文件', Edit: '改文件', MultiEdit: '改文件', WebFetch: '打开网页', WebSearch: '搜网页', NotebookEdit: '改文件' };
  function permText(pm) {
    const i = pm.input || {};
    if (pm.tool === 'Bash') return String(i.command || '');
    if (i.file_path) return rel(i.file_path) + (i.content ? `\n\n${String(i.content).slice(0, 1500)}` : i.new_string ? `\n\n改成：\n${String(i.new_string).slice(0, 1500)}` : '');
    if (i.url) return i.url;
    return JSON.stringify(i, null, 2).slice(0, 2000);
  }
  async function decide(pm, decision) {
    try {
      await api(`/api/permissions/${enc(pm.id)}`, { method: 'POST', body: { decision } });
      if (decision === 'terminal') showView('term');
      refresh();
    } catch (e) {
      toast(e.message, true);
      refresh();
    }
  }
  function renderLive() {
    const sc = $('chatScroll');
    const stick = sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 90;
    renderLiveInner();
    if (stick) sc.scrollTop = sc.scrollHeight;
  }
  function renderLiveInner() {
    const p = currentProject();
    if (!p) return live.replaceChildren();
    const kids = [];
    c.pending = c.pending.filter((x) => Date.now() - x.t < 600000);
    for (const pd of c.pending) {
      const stuck = Date.now() - pd.t > 15000 && p.state !== 'working';
      kids.push(
        h(
          'div',
          { class: 'msg user pending', title: 'Claude 手上的事做完就会看到' },
          h('div', { class: 'bubble' }, mentionText(pd.text)),
          stuck
            ? h(
                'div',
                { class: 'pending-note' },
                'Claude 还没收到。',
                h('button', { class: 'link', type: 'button', text: '重新发送', onclick: () => resend(pd) }),
                h('button', { class: 'link', type: 'button', text: '不发了', onclick: () => ((c.pending = c.pending.filter((x) => x !== pd)), renderLive()) }),
              )
            : null,
        ),
      );
    }
    const main = mainRole();
    if (c.exited)
      kids.push(
        h(
          'div',
          { class: 'perm' },
          h('div', { class: 'ph' }, icon('term'), `${main?.name || 'Claude'}已经退出了`),
          h('pre', { text: c.exited }),
          h(
            'div',
            { class: 'acts' },
            h('button', { class: 'btn small primary', type: 'button', text: '重新开始对话', onclick: () => startClaude(p, 'new') }),
            h('button', { class: 'btn small', type: 'button', text: '接着上次的对话', onclick: () => startClaude(p, 'continue') }),
          ),
        ),
      );
    else if (c.menu) kids.push(menuCard(c.menu, main));
    else if (c.screen)
      kids.push(
        h(
          'div',
          { class: 'perm' },
          h('div', { class: 'ph' }, icon('term'), `${main?.name || 'Claude'}还没进入对话，终端里现在是这样：`),
          h('pre', { text: c.screen }),
          h('div', { class: 'acts' }, h('button', { class: 'btn small primary', type: 'button', text: '去终端处理', onclick: () => showView('term') })),
        ),
      );
    for (const pm of S.permissions.filter((x) => x.project === p.name)) {
      const sug = (pm.suggestions || []).length > 0;
      kids.push(
        h(
          'div',
          { class: 'perm' },
          h('div', { class: 'ph' }, icon('shield'), `${main?.name || 'Claude'}想${TOOL_ASK[pm.tool] || '用 ' + pm.tool}，要你批准`),
          h('pre', { text: permText(pm) }),
          h(
            'div',
            { class: 'acts' },
            h('button', { class: 'btn small primary', type: 'button', text: '允许', onclick: () => decide(pm, 'allow') }),
            sug ? h('button', { class: 'btn small', type: 'button', text: '这类以后都允许', onclick: () => decide(pm, 'always') }) : null,
            h('button', { class: 'btn small danger', type: 'button', text: '拒绝', onclick: () => decide(pm, 'deny') }),
            h('button', { class: 'btn small', type: 'button', text: '去终端处理', onclick: () => decide(pm, 'terminal') }),
          ),
        ),
      );
    }
    if (p.state === 'needs' && !c.menu && !c.screen && !c.exited && !S.permissions.some((x) => x.project === p.name))
      kids.push(h('div', { class: 'perm' }, h('div', { class: 'ph' }, icon('shield'), `${main?.name || 'Claude'}在终端里等你批准`), h('div', { class: 'acts', style: { marginTop: '8px' } }, h('button', { class: 'btn small primary', type: 'button', text: '去终端处理', onclick: () => showView('term') }))));
    if (p.state === 'working') kids.push(h('div', { class: 'thinking' }, avatar(main), `${main?.name || 'Claude'}正在干活`, h('span', { class: 'dots' }, h('span'), h('span'), h('span')), p.since ? h('span', { text: dur(p.since) }) : null));
    if (!c.count && !kids.length) kids.push(welcome(p));
    fill(live, kids);
    for (const v of c.handoffs) updateHandoff(v);
  }
  // 终端里的选择菜单 → 卡片。常见的几句翻成中文，原文放在下面
  const MENU_Q = [
    [/trust the files in this folder|safety check|accessing workspace/i, '第一次在这个文件夹里打开 Claude，要你确认这是你信任的项目。选「是」以后 Claude 才能在里面读写文件、运行命令；选「否」它会直接退出。'],
    [/do you want to proceed/i, '要继续吗？'],
    [/do you want to (make this edit|create|write)/i, '要让它改这个文件吗？'],
    [/settings? (error|invalid)/i, 'Claude 的设置文件有问题'],
  ];
  const MENU_OPT = [
    [/^yes, proceed$/i, '信任，继续'],
    [/^yes, i trust this folder$/i, '是，信任这个文件夹'],
    [/^no, exit$/i, '不信任，退出'],
    [/^yes$/i, '是'],
    [/^yes, and don't ask again/i, '是，以后同类不再问'],
    [/^yes, allow all edits/i, '是，这次对话里的改动都允许'],
    [/^no(,| \(| and)/i, '不，换个做法'],
    [/^no$/i, '否'],
  ];
  const zh = (table, s) => table.find(([re]) => re.test(s))?.[1] || null;
  function menuCard(menu, main) {
    const q = zh(MENU_Q, menu.question);
    return h(
      'div',
      { class: 'perm' },
      h('div', { class: 'ph' }, icon('term'), `${main?.name || 'Claude'}在终端里等你选`),
      q ? h('div', { class: 'menu-q', text: q }) : null,
      h('pre', { text: menu.question || '（看不到问题，去终端看看）' }),
      h(
        'div',
        { class: 'acts' },
        menu.options.map((o) => {
          const label = zh(MENU_OPT, o.label);
          // 蓝色按钮给「是 / 允许」那一项（菜单默认选中的往往是「否」）
          const yes = menu.options.find((x) => /^(yes|allow|proceed|continue)/i.test(x.label));
          return h('button', {
            class: 'btn small' + (o === yes ? ' primary' : ''),
            type: 'button',
            title: o.label,
            text: label ? `${label}` : o.label,
            onclick: async (e) => {
              e.currentTarget.disabled = true;
              try {
                await api(`/api/projects/${enc(currentProject().name)}/choose`, { method: 'POST', body: { n: o.n, label: o.label } });
                toast(`已选：${label || o.label}`);
                c.menu = null;
                renderLive();
                setTimeout(poll, 800);
              } catch (err) {
                toast(err.message, true);
              }
            },
          });
        }),
        h('button', { class: 'btn small', type: 'button', text: '去终端处理', onclick: () => showView('term') }),
      ),
    );
  }
  async function resend(pd) {
    const p = currentProject();
    if (!p) return;
    if (c.menu || c.screen || c.exited) return toast('Claude 在终端里等你处理，先把上面那张卡片处理掉再发', true);
    try {
      await api(`/api/projects/${enc(p.name)}/send`, { method: 'POST', body: { text: pd.text } });
      pd.t = Date.now();
      toast('重新发出去了');
      renderLive();
    } catch (e) {
      toast(e.message, true);
    }
  }

  function welcome(p) {
    const faces = teamFaces();
    return h(
      'div',
      { class: 'card-empty', style: { minHeight: '46vh' } },
      h(
        'div',
        { class: 'empty-card' },
        h('div', { class: 'empty-faces' }, faces),
        h('h2', { text: p.state === 'off' ? '团队已就位' : '说说你想做什么' }),
        h('p', { text: p.state === 'off' ? '开始对话后，项目经理会接你的需求，按分工派给其他职位。' : '项目经理会先问清楚，再拆成任务派出去。想点名某个职位，输入 @。' }),
        p.state === 'off'
          ? h(
              'div',
              { class: 'acts' },
              h('button', { class: 'btn primary', type: 'button', text: '开始新对话', onclick: () => startClaude(p, 'new') }),
              h('button', { class: 'btn', type: 'button', text: '接着上次的对话', onclick: () => startClaude(p, 'continue') }),
            )
          : null,
      ),
    );
  }

  // ---------- 输入框 ----------
  const composer = {};
  composer.pop = h('div', { class: 'mention-pop glass', hidden: true, role: 'listbox' });
  composer.ta = h('textarea', { rows: '1', placeholder: '跟项目经理说点什么，输入 @ 点名职位', 'aria-label': '消息' });
  composer.at = h('button', { class: 'icon-btn', type: 'button', title: '点名职位（@）', 'aria-label': '点名职位' }, icon('at'));
  composer.meta = h('div', { class: 'meta' });
  composer.stop = h('button', { class: 'icon-btn', type: 'button', title: '让它停下（Esc）', 'aria-label': '停止' }, icon('stop'));
  composer.send = h('button', { class: 'send-btn', type: 'button', title: '发送（Enter）', 'aria-label': '发送', disabled: true }, icon('send'));
  composer.box = h('div', { class: 'composer' }, composer.pop, composer.ta, h('div', { class: 'bar' }, composer.at, composer.meta, h('span', { class: 'spacer' }), composer.stop, composer.send));
  composer.hint = h('div', { class: 'dock-hint', text: 'Enter 发送 · Shift + Enter 换行 · @ 点名职位' });
  composer.off = h('div', { class: 'composer', style: { padding: '14px 16px', display: 'flex', alignItems: 'center', gap: '10px' } });
  $('chatDock').append(composer.box, composer.off, composer.hint);

  function autosize() {
    const ta = composer.ta;
    ta.style.height = 'auto';
    ta.style.height = Math.min(260, ta.scrollHeight) + 'px';
    composer.send.disabled = !ta.value.trim();
  }
  composer.ta.addEventListener('input', () => {
    autosize();
    checkMention();
  });

  async function send() {
    const p = currentProject();
    const text = composer.ta.value;
    if (!p || !text.trim()) return;
    // Claude 停在终端的菜单上时，发过去的字会被菜单吃掉
    if (c.menu || c.screen || c.exited) return toast('Claude 在终端里等你处理，先把上面那张卡片处理掉再发', true);
    try {
      await api(`/api/projects/${enc(p.name)}/send`, { method: 'POST', body: { text } });
      c.pending.push({ text, t: Date.now() });
      composer.ta.value = '';
      autosize();
      closeMention();
      renderLive();
      const sc = $('chatScroll');
      sc.scrollTop = sc.scrollHeight;
    } catch (e) {
      toast(e.message, true);
    }
  }
  composer.send.addEventListener('click', send);
  composer.stop.addEventListener('click', async () => {
    const p = currentProject();
    if (!p) return;
    await api(`/api/projects/${enc(p.name)}/interrupt`, { method: 'POST' });
    toast('已让它停下');
    setTimeout(refresh, 400);
  });

  // @ 点名
  const m = { open: false, start: -1, items: [], idx: 0 };
  function checkMention() {
    const ta = composer.ta;
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const hit = before.match(/(^|\s)@([^\s@]{0,12})$/);
    if (!hit) return closeMention();
    m.start = pos - hit[2].length - 1;
    openMention(hit[2]);
  }
  function openMention(q) {
    const ql = q.toLowerCase();
    m.items = S.roles.filter((r) => !ql || r.name.toLowerCase().includes(ql) || r.id.includes(ql) || prettyModel(r.model).toLowerCase().includes(ql));
    if (!m.items.length) return closeMention();
    m.idx = Math.min(m.idx, m.items.length - 1);
    m.open = true;
    composer.pop.hidden = false;
    fill(
      composer.pop,
      h('div', { class: 'mh', text: '点名一个职位' }),
      m.items.map((r, i) =>
        h(
          'button',
          {
            type: 'button',
            class: 'mention-item' + (i === m.idx ? ' on' : ''),
            role: 'option',
            onmousedown: (e) => {
              e.preventDefault();
              pick(i);
            },
          },
          avatar(r),
          h('b', { text: r.name }),
          h('span', {}, r.main ? h('span', { class: 'tag main', text: '主控' }) : r.readOnly ? h('span', { class: 'tag', text: '只读' }) : null),
          h('small', { text: `${prettyModel(r.model)} · ${r.engineLabel}` }),
        ),
      ),
    );
    composer.pop.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  }
  function closeMention() {
    m.open = false;
    m.idx = 0;
    composer.pop.hidden = true;
  }
  function pick(i) {
    const r = m.items[i];
    if (!r) return;
    const ta = composer.ta;
    const end = ta.selectionStart;
    ta.value = ta.value.slice(0, m.start) + '@' + r.name + ' ' + ta.value.slice(end);
    const pos = m.start + r.name.length + 2;
    ta.setSelectionRange(pos, pos);
    closeMention();
    autosize();
    ta.focus();
  }
  composer.at.addEventListener('click', () => {
    const ta = composer.ta;
    const pos = ta.selectionStart ?? ta.value.length;
    const pre = ta.value.slice(0, pos);
    const ins = pre && !/\s$/.test(pre) ? ' @' : '@';
    ta.value = pre + ins + ta.value.slice(pos);
    ta.setSelectionRange(pos + ins.length, pos + ins.length);
    ta.focus();
    checkMention();
  });
  composer.ta.addEventListener('keydown', (e) => {
    if (m.open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        m.idx = (m.idx + (e.key === 'ArrowDown' ? 1 : -1) + m.items.length) % m.items.length;
        const q = composer.ta.value.slice(m.start + 1, composer.ta.selectionStart);
        openMention(q);
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
        e.preventDefault();
        pick(m.idx);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeMention();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      send();
    }
  });
  composer.ta.addEventListener('blur', () => setTimeout(closeMention, 120));
  composer.ta.addEventListener('click', checkMention);

  function renderDock() {
    const p = currentProject();
    if (!p) return;
    const on = p.state !== 'off' && p.state !== 'exited';
    composer.box.hidden = !on;
    composer.hint.hidden = !on;
    composer.off.hidden = on || !c.count;
    composer.stop.hidden = p.state !== 'working';
    const main = mainRole();
    const ctx = p.context?.used != null ? ` · 上下文 ${Math.round(p.context.used)}%` : '';
    fill(composer.meta, h('b', { text: main?.name || 'Claude' }), `${prettyModel(main?.model || S.models.claude)} · Claude Code${ctx}`);
    if (!on)
      fill(
        composer.off,
        h('span', { style: { color: 'var(--ink2)', flex: '1' }, text: p.state === 'exited' ? '项目经理已经退出了。' : '项目经理还没上班。' }),
        h('button', { class: 'btn', type: 'button', text: '接着上次的对话', onclick: () => startClaude(p, 'continue') }),
        h('button', { class: 'btn primary', type: 'button', text: '开始新对话', onclick: () => startClaude(p, 'new') }),
      );
  }

  views.chat = {
    show() {
      c.visible = true;
      renderDock();
      renderLive();
      poll();
      setTimeout(() => composer.ta.focus(), 50);
    },
    hide() {
      c.visible = false;
      clearTimeout(c.timer);
    },
    reset,
    update() {
      if (!c.visible) return;
      renderDock();
      renderLive();
    },
  };
})();
