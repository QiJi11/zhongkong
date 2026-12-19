'use strict';
// 紧急会议：开会弹窗、会议室（顶栏、公屏、输入区、右栏的参会席 / 后台纸条 / 本场消耗）、散会纪要、往期会议。
// 接口见 lib/meeting.mjs。实时消息用 fetch 读事件流（要带口令，EventSource 带不了请求头）；断了先补读一遍，再用 after 接上。
// 来自模型、文件、用户的文字一律用 textContent（h() 的 text）放进页面；代表只显示正文，不显示任何思考过程。
// 新出的字按读得过来的速度一点点显示（积压多了才加快），用户能一直读下去，不会一下冒出一大堆字。
// 开着的会每 10 秒（和切页时）读一次，用来点亮左边栏的小点和项目页的「回到会议」；不进每 2 秒一次的刷新。
(() => {
  // ---------- 常量 ----------
  // 默认 5 席（席位号和后台一致）。名字、副标照文案稿；项目经理必选
  const SEATS = [
    { seat: 'content', name: '内容与设计代表', sub: '主编 + 前端设计师', front: true },
    { seat: 'backend', name: '后端代表', sub: '后端大师', front: true },
    { seat: 'ideas', name: '点子王', sub: '多出主意、提新方向', front: true },
    { seat: 'gate', name: '把关代表', sub: '审查官 + 核查员 · 后台写纸条给经理', front: false },
    { seat: 'pm', name: '项目经理', sub: '后台听会 · 关键时刻提醒你、散会写纪要', front: false, must: true },
  ];
  // 开会弹窗里的头像：内容与设计代表在内容项目由主编出任，其余由前端设计师出任（和后台一致）
  const seatRoleId = (seat, type) => ({ content: type === 'content' ? 'editor' : 'designer', backend: 'backend', ideas: 'ideas', gate: 'reviewer', pm: 'pm' })[seat];
  // 默认 5 席已经代表了的职位不再单独列；小时工、秘书不参会（名单在 app.js，职位页也用）
  const COVERED = MEETING_COVERED;
  const NO_JOIN = MEETING_NO_JOIN;
  const IMP = {
    key: { text: '重要', tip: '这位代表认为这句话会直接影响方向、结果或风险，建议优先看' },
    suggest: { text: '建议', tip: '提出具体做法或改进方案，供你参考' },
    extra: { text: '补充', tip: '补充背景、细节或顺着前面往下说' },
  };
  const ACTIVE = new Set(['speaking', 'reading']);
  const IMG_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const IMG_MAX_MB = 8;
  const IMG_MAX_N = 6;
  const POLL_MS = 10000;
  const INTRO = (n, topic) => `紧急会议已开始。到齐 ${n} 席，大家全程只看不改文件。现在开始围绕「${topic}」讨论，你随时可以发话打断。`;

  const ui = {
    view: $('meetingView'),
    head: $('meetHead'),
    lobby: $('meetLobby'),
    room: $('meetRoom'),
    net: $('meetNet'),
    paused: $('meetPaused'),
    screen: $('meetScreen'),
    flow: $('meetFlow'),
    tail: $('meetTail'),
    status: $('meetStatus'),
    newBtn: $('meetNewMsg'),
    compose: $('meetCompose'),
    drop: $('meetDrop'),
    side: $('meetSideBody'),
    dlg: $('meetDlg'),
    form: $('meetForm'),
    seats: $('meetSeats'),
    pauseNote: $('meetPauseNote'),
    exists: $('meetExists'),
    err: $('meetError'),
    submit: $('meetSubmit'),
  };

  // 开着的会（左边栏小点、项目页按钮用）、往期列表、现在要看的是哪里；
  // draft：页面重新载入前发言框里没发出去的字 { room, text }，打开那一间时放回去（putBackDraft）
  const M = { open: [], openSig: null, list: null, listErr: '', want: null, draft: null };
  let R = null; // 当前会议室

  // ---------- 小工具 ----------
  const pad = (n) => String(n).padStart(2, '0');
  const clock = (t) => {
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  function whenText(t) {
    const d = new Date(t);
    const today = new Date().toDateString() === d.toDateString();
    return today ? `今天 ${clock(t)}` : `${d.getMonth() + 1}月${d.getDate()}日 ${clock(t)}`;
  }
  const tok = (n) => (n >= 10000 ? (n / 10000).toFixed(n >= 1000000 ? 0 : 1) + ' 万' : Number(n).toLocaleString('zh-CN'));
  const trimDot = (s) => String(s || '').replace(/[。．.！!\s]+$/, '');
  function friendlyErr(err) {
    const status = err?.status;
    const msg = String(err?.message || '').trim();
    if (!msg || /^请求失败（\d+）$/.test(msg) || !/[\u4e00-\u9fff]/.test(msg)) {
      return status >= 500 ? '中控后台暂时出错，请稍后重试' : '连不上中控后台，请确认中控正在运行后重试';
    }
    return msg;
  }
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mApi = (id, sub = '', opts) => api(`/api/meetings/${enc(id)}${sub}`, opts);
  // 只在内容变了的时候重画（不打断正在点的按钮）
  function patch(el, sig, build) {
    if (el._sig === sig) return false;
    el._sig = sig;
    fill(el, build());
    return true;
  }

  // ---------- 会议室里的席位和消息 ----------
  const seatOf = (id) => R?.meta?.seats?.find((s) => s.seat === id) || null;
  const seatName = (id) => (id === 'user' ? '你' : seatOf(id)?.name || SEATS.find((s) => s.seat === id)?.name || id);
  function seatAvatar(id, cls = '') {
    if (id === 'user') return avatar('user', cls);
    const seat = seatOf(id);
    return avatar(roleOnEngine(roleById(seat?.roleId), seat?.engine), cls, seatName(id));
  }
  const atCandidates = () => {
    const seats = R?.meta?.seats || [];
    return [...seats.filter((s) => s.front), ...seats.filter((s) => s.seat === 'pm')];
  };
  const isSys = (m) => !!m.system || m.from === 'system';
  // 代表这次没回应：后台记成一条系统消息（刷新后也在）
  const isSeatErr = (m) => m.kind === 'seat-error';
  const allMsgs = () => R.order.map((s) => R.msgs.get(s));
  const notesList = () => allMsgs().filter((m) => m.channel === 'note');
  const countPublic = () => allMsgs().filter((m) => m.channel !== 'note' && !m.pass && !isSys(m)).length;
  const mark = (m) => m.updatedSeq || m.seq;
  function replyName(x) {
    if (!x) return '';
    if (x === 'user' || x === '你') return '你';
    return seatOf(x)?.name || x;
  }
  function phase() {
    if (!R?.meta) return 'loading';
    const m = R.meta;
    if (m.status === 'ended') return 'ended';
    if (R.endReq || m.ending) return 'ending';
    return 'open';
  }
  const isBusy = () => !!R && phase() === 'open' && (R.running || (R.meta.seats || []).some((s) => ACTIVE.has(s.state)));
  // 建议任务定完了没有：看第一次确认（decision）而且都写进了任务图；老会议没有这个字段，照旧看 accepted / reportedTasks
  function decided(m) {
    if (m.decision) return (m.decision.keys || []).every((k) => m.accepted?.[k]);
    return !!(m.accepted && Object.keys(m.accepted).length) || m.reportedTasks != null;
  }
  // 散会没走完：这次请求失败，或后台重启时散会到一半（endError）。你接着聊以后不再挂着
  function endFail() {
    if (R.endErr) return `散会没走完（${R.endErr}）。讨论记录都完整留着，不会丢失。`;
    const e = R.meta.endError;
    if (!e || e === R.endErrSeen) return '';
    // 后台重启写的那句已经说了散会没走完；别的原因（比如刷新前散会出错）补上前半句
    return `${/散会/.test(e) ? trimDot(e) : `散会没走完（${trimDot(e)}）`}。讨论记录都完整留着，不会丢失。`;
  }
  // 每席最近一条「没回应」、而且之后这一席没再成功说过话（也没跳过）：只有这一条能重试
  function retryable() {
    const out = new Map();
    if (phase() !== 'open') return out;
    const seen = new Set();
    const msgs = allMsgs();
    for (let i = msgs.length - 1; i >= 0; i--) {
      const x = msgs[i];
      if (isSeatErr(x)) {
        if (!seen.has(x.seat)) out.set(x.seat, x.seq);
        seen.add(x.seat);
      } else if (!isSys(x)) seen.add(x.from);
    }
    for (const seat of [...out.keys()]) {
      const s = seatOf(seat);
      if (!s || !(s.state === 'error' || ACTIVE.has(s.state))) out.delete(seat);
    }
    return out;
  }

  function newRoom(id) {
    return {
      id,
      meta: null,
      msgs: new Map(), // seq → 消息（纸条被经理核实后同一个 seq 会再来一次）
      order: [],
      lastSeq: 0, // 重连从这里接（消息的 updatedSeq 或 seq 里最大的）
      views: new Map(), // seq → 公屏上的那一块
      live: new Map(), // 席位 → 正在说的气泡
      said: {}, // 席位 → 这一次发言出过字没有
      deaf: new Set(), // 重连时正说到一半的席位：前半段丢了，等整条消息来了再出字
      act: {}, // 席位 → 「正在看 …」
      flash: {}, // 席位 → 「无补充」闪到什么时候
      skipped: new Set(),
      fresh: new Set(), // 刚来的纸条
      hl: null,
      usage: null,
      running: false,
      loaded: false,
      err: '',
      endReq: false,
      endErr: '',
      endErrSeen: null, // 后台记的 endError：你接着聊以后不再挂着
      endSince: null,
      retrying: new Set(), // 点了重试、还没等到回音的席位
      sumReq: false, // 正在请项目经理重新生成纪要
      sumPoll: false,
      pausedOpen: false,
      interruptMark: false,
      pick: null,
      taskBusy: false,
      taskErr: '',
      cmp: null,
      ac: null,
      tries: 0,
      net: 'ok',
      timers: new Set(),
    };
  }
  function later(fn, ms) {
    const room = R;
    const t = setTimeout(() => {
      room?.timers.delete(t);
      if (room === R) fn();
    }, ms);
    room?.timers.add(t);
  }
  function store(m) {
    if (!m || m.seq == null) return null;
    const had = R.msgs.get(m.seq);
    if (mark(m) > R.lastSeq) R.lastSeq = mark(m);
    if (had) {
      if (JSON.stringify(had) === JSON.stringify(m)) return 'same';
      R.msgs.set(m.seq, m);
      return 'update';
    }
    R.msgs.set(m.seq, m);
    R.order.push(m.seq);
    if (R.order.length > 1 && m.seq < R.order[R.order.length - 2]) R.order.sort((a, b) => a - b);
    return 'new';
  }

  // ---------- 逐字显示 ----------
  // 排队：前一条还没显示完，后面的先藏着；正在说的那条（还没定稿）停在队头等新字。
  const RV = { q: [], timer: null, last: 0, carry: 0 };
  function enqueue(v) {
    RV.q.push(v);
    if (RV.q.length > 1) v.el.hidden = true;
    v.render();
    if (!RV.timer) {
      RV.last = performance.now();
      RV.timer = setInterval(tick, 40);
    }
  }
  function tick() {
    const now = performance.now();
    const dt = Math.min(0.25, (now - RV.last) / 1000);
    RV.last = now;
    // 不在会议室、窗口在后台时直接全部显示，回来就是最新的
    const instant = page !== 'meeting' || document.hidden || !R;
    const backlog = RV.q.reduce((a, v) => a + Math.max(0, v.full.length - v.shown), 0);
    const cps = backlog > 1200 ? 600 : backlog > 500 ? 160 : backlog > 200 ? 70 : 34;
    let budget = instant ? Infinity : RV.carry + cps * dt;
    let changed = false;
    while (RV.q.length) {
      const v = RV.q[0];
      if (v.el.hidden) {
        v.el.hidden = false;
        changed = true;
      }
      const left = v.full.length - v.shown;
      if (left > 0 && budget >= 1) {
        const n = Math.min(left, Math.floor(budget));
        v.shown += n;
        budget -= n;
        v.render();
        changed = true;
      }
      if (v.final && v.shown >= v.full.length) {
        RV.q.shift();
        v.render();
        changed = true;
        continue;
      }
      break;
    }
    RV.carry = budget === Infinity ? 0 : Math.min(budget, 3);
    if (changed) {
      stickScroll();
      if (!RV.q.length) drawTail();
    }
    if (!RV.q.length) {
      clearInterval(RV.timer);
      RV.timer = null;
    }
  }
  function flushReveal() {
    for (const v of RV.q) {
      v.shown = v.full.length;
      v.el.hidden = false;
      v.render();
    }
    RV.q = RV.q.filter((v) => !v.final);
  }
  function unqueue(v) {
    RV.q = RV.q.filter((x) => x !== v);
    if (RV.q[0]) RV.q[0].el.hidden = false;
  }

  // ---------- 公屏上的一块 ----------
  // 台前代表、项目经理 → 你：可以边出字边显示；你的消息、系统提示：一次显示
  function speechView(from) {
    const v = { kind: from === 'pm' ? 'pm' : 'seat', from, full: '', shown: 0, final: false, live: false, imp: null, why: '', reply: '', round: null };
    const txt = document.createTextNode('');
    const caret = h('span', { class: 'mt-caret', 'aria-hidden': 'true' });
    const body = h('div', { class: 'mt-text' }, txt, caret);
    const tags = h('span', { class: 'mt-tags' });
    const time = h('time', { class: 'mt-time' });
    const why = h('div', { class: 'mt-why', hidden: true });
    const actEl = h('div', { class: 'mt-act', hidden: true });
    if (v.kind === 'pm') {
      v.verified = h('button', { class: 'link mt-verified', type: 'button', hidden: true, onclick: () => showNotes(v.round) });
      v.el = h('article', { class: 'mt-msg pm' }, h('div', { class: 'mt-pmhead' }, seatAvatar('pm', 'mt-av'), h('b', { text: '项目经理 → 你' }), tags, time), why, body, actEl, v.verified);
    } else {
      v.skip = h('button', { class: 'link mt-skip', type: 'button', text: '跳过这一棒', hidden: true, onclick: (e) => skipSeat(from, e.currentTarget) });
      v.el = h(
        'article',
        { class: 'mt-msg seat' },
        seatAvatar(from, 'mt-av'),
        h('div', { class: 'mt-bub' }, h('div', { class: 'mt-meta' }, h('b', { text: seatName(from) }), tags, time, v.skip), why, body, actEl),
      );
    }
    v.info = (imp, whyText, reply) => {
      v.imp = imp || null;
      v.why = whyText || '';
      v.reply = reply || '';
      fill(
        tags,
        v.imp && IMP[v.imp] ? h('span', { class: `mt-imp ${v.imp}`, text: IMP[v.imp].text, title: IMP[v.imp].tip }) : null,
        v.reply ? h('span', { class: 'mt-reply', text: `回应 ${v.reply}` }) : null,
      );
      for (const k of Object.keys(IMP)) v.el.classList.toggle('imp-' + k, v.imp === k);
      // 标了重要却没写为什么：不显示空的那一行
      why.hidden = !(v.imp === 'key' && v.why);
      if (!why.hidden) fill(why, h('b', { text: '为什么重要：' }), v.why);
    };
    v.render = () => {
      txt.data = v.full.slice(0, v.shown);
      const typing = !v.final || v.shown < v.full.length;
      body.hidden = !v.shown && v.live;
      caret.hidden = !typing || !v.shown;
      // 还没出字：「正在看 …」「正在组织发言…」；说到一半又去看文件：在正文下面加一句
      const a = R?.act[from];
      const say = v.live ? (a ? a + '…' : !v.shown ? (R?.deaf.has(from) ? '正在说话…' : '正在组织发言…') : '') : '';
      actEl.hidden = !say;
      if (say) fill(actEl, h('span', { class: 'spin' }), say);
      if (v.skip) v.skip.hidden = !(v.live && phase() === 'open');
      v.el.classList.toggle('typing', typing);
      if (v.verified) v.verified.hidden = typing || !v.verifiedN;
    };
    v.finish = (m) => {
      v.final = true;
      v.live = false;
      v.round = m.round;
      v.info(m.importance, m.why, replyName(m.replyTo));
      v.full = String(m.text || '');
      v.shown = Math.min(v.shown, v.full.length);
      time.textContent = clock(m.t);
      time.title = new Date(m.t).toLocaleString('zh-CN');
      v.verify?.();
      v.render();
    };
    v.verify = () => {
      if (!v.verified) return;
      v.verifiedN = notesList().filter((x) => x.round === v.round && x.verification?.verdict).length;
      v.verified.hidden = !v.verifiedN || !v.final || v.shown < v.full.length;
      v.verified.textContent = `已核实 ${v.verifiedN} 条把关纸条`;
    };
    return v;
  }
  function plainView(el) {
    return { kind: 'plain', el, full: '', shown: 0, final: true, render() {} };
  }
  function sysView(text, btns = [], cls = '') {
    return plainView(
      h('div', { class: 'mt-sys ' + cls }, h('span', { text }), btns.map((b) => h('button', { class: 'btn small', type: 'button', text: b.text, onclick: b.run }))),
    );
  }
  // 台前代表、项目经理这次没回应：公屏系统提示 + 重试（只有这一席最近一条、之后没再说过话时才有按钮）
  function errView(m) {
    const pm = m.seat === 'pm';
    const why = m.reason ? `（${trimDot(m.reason)}）` : '';
    const text = pm ? '项目经理这一轮暂时没回应。' : `${seatName(m.seat)}这次暂时没回应${why}。已先跳过，下一位继续。`;
    const btn = h('button', { class: 'btn small', type: 'button', text: pm ? '重试' : '让他重试', onclick: () => retrySeat(m.seat) });
    const v = plainView(h('div', { class: 'mt-sys warn' }, h('span', { text }), btn));
    v.sync = (rt) => {
      btn.hidden = rt.get(m.seat) !== m.seq;
      const busy = isBusy();
      btn.disabled = busy || R.retrying.has(m.seat);
      btn.title = busy ? '等这一轮说完就能重试' : '';
    };
    v.sync(retryable());
    return v;
  }
  // 会前简报：中控根据主控对话、共享上下文和任务图整理，参会代表拿它当前情。放在会议室第一条，正文可以折叠展开
  function briefView(m) {
    const notes = [];
    if (m.fallback) notes.push('没来得及压缩，下面是原文摘录');
    if (m.missing?.length) notes.push('缺了：' + m.missing.join('、'));
    return plainView(
      h(
        'details',
        { class: 'mt-brief', open: !m.fallback },
        h('summary', {}, h('b', { text: '会前简报' }), h('span', { class: 'mt-brief-sub', text: '中控根据主控对话、团队共享上下文和任务图整理，参会代表都看过' })),
        notes.map((text) => h('div', { class: 'mt-brief-note', text })),
        h('div', { class: 'mt-text', text: String(m.text || '') }),
      ),
    );
  }
  function userView(m) {
    const imgs = (m.images || []).map((f) => thumb(f));
    return plainView(
      h(
        'article',
        { class: 'mt-msg user' },
        h(
          'div',
          { class: 'mt-bub' },
          m.text ? h('div', { class: 'mt-text' }, mentionNodes(m.text)) : null,
          imgs.length ? h('div', { class: 'mt-imgs' }, imgs) : null,
          h('time', { class: 'mt-time', text: clock(m.t), title: new Date(m.t).toLocaleString('zh-CN') }),
        ),
        avatar('user', 'mt-av'),
      ),
    );
  }
  function mentionNodes(text) {
    const names = atCandidates()
      .map((s) => s.name)
      .sort((a, b) => b.length - a.length);
    if (!names.length) return [text];
    const re = new RegExp('@(' + names.map(escRe).join('|') + ')', 'g');
    const out = [];
    let last = 0;
    let mm;
    while ((mm = re.exec(text))) {
      if (mm.index > last) out.push(text.slice(last, mm.index));
      out.push(h('span', { class: 'mt-mention', text: mm[0] }));
      last = mm.index + mm[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  // 图片要带口令才读得到，读成本地地址再放进 img；刚贴的直接用本地地址
  // 回 403 是中控后台重启过、通行码换了：交给 reloadIfStale（app.js）检查并重新载入页面
  const imgCache = new Map();
  function imgSrc(id, file) {
    const key = id + '/' + file;
    if (!imgCache.has(key)) {
      const p = fetch(`/api/meetings/${enc(id)}/files/${enc(file)}`, { headers: { 'X-ZK-Token': TOKEN } })
        .then((r) => {
          if (r.status === 403) reloadIfStale();
          if (!r.ok) throw new Error(String(r.status));
          return r.blob();
        })
        .then((b) => URL.createObjectURL(b));
      p.catch(() => imgCache.delete(key));
      imgCache.set(key, p);
    }
    return imgCache.get(key);
  }
  function thumb(file) {
    const img = h('img', { alt: '' });
    const b = h('button', { class: 'mt-img', type: 'button', title: '点击查看大图', 'aria-label': '点击查看大图' }, img);
    const bad = () => b.replaceWith(h('span', { class: 'mt-img-bad', text: '图片没能显示' }));
    img.addEventListener('error', bad, { once: true });
    imgSrc(R.id, file)
      .then((src) => {
        img.src = src;
        b.addEventListener('click', () => lightbox(src));
      })
      .catch(bad);
    return b;
  }
  let lb = null;
  function lightbox(src) {
    if (!lb) {
      lb = h('dialog', { class: 'mt-lightbox', 'aria-label': '大图' }, h('img', { alt: '' }));
      lb.addEventListener('click', () => lb.close());
      document.body.append(lb);
    }
    lb.querySelector('img').src = src;
    lb.showModal();
  }

  // ---------- 公屏 ----------
  function viewFor(m) {
    if (m.from === 'user') return userView(m);
    if (m.kind === 'brief') return briefView(m);
    if (isSeatErr(m)) return errView(m);
    if (isSys(m)) return sysView(m.text, [], 'warn');
    const v = speechView(m.from);
    v.finish(m);
    return v;
  }
  // animate：新来的一条按读的速度出字；整页重画、补读时也排队，只是积压多了会加快
  function placeMsg(m, animate) {
    // 纸条、把关代表没回应：在右栏，不上公屏
    if (m.channel === 'note' || m.pass || (isSeatErr(m) && m.seat === 'gate')) return;
    // 会前简报：不管什么时候到，都放在开场那句后面（会议室第一条），一次显示
    if (m.kind === 'brief') {
      const v = viewFor(m);
      const intro = ui.flow.firstElementChild;
      if (intro) intro.after(v.el);
      else ui.flow.append(v.el);
      R.views.set(m.seq, v);
      return;
    }
    if (m.from === 'user') {
      // 你一发话，上一轮没说完的就停了：没说完的气泡收起，排着的一次显示完，你的话马上出现
      for (const seat of [...R.live.keys()]) dropLive(seat);
      flushReveal();
    }
    let v = !isSys(m) && R.live.get(m.from);
    if (v) {
      R.live.delete(m.from);
      v.finish(m);
    } else {
      v = viewFor(m);
      ui.flow.append(v.el);
      if (animate && m.from !== 'user') enqueue(v);
      else {
        v.shown = v.full.length;
        v.render();
      }
    }
    R.views.set(m.seq, v);
  }
  function addSys(text, btns, cls) {
    const v = sysView(text, btns, cls);
    ui.flow.append(v.el);
    enqueue(v);
    stickScroll();
  }
  function ensureLive(seat) {
    let v = R.live.get(seat);
    if (v) return v;
    v = speechView(seat);
    v.live = true;
    R.live.set(seat, v);
    ui.flow.append(v.el);
    enqueue(v);
    stickScroll();
    return v;
  }
  function dropLive(seat) {
    const v = R.live.get(seat);
    if (!v) return;
    R.live.delete(seat);
    unqueue(v);
    v.el.remove();
    drawTail();
  }
  function flowReset() {
    RV.q = [];
    R.views.clear();
    R.live.clear();
    fill(ui.flow, sysView(INTRO((R.meta.seats || []).length, R.meta.topic), [], 'intro').el);
    for (const m of allMsgs()) placeMsg(m, false);
    resumeLive();
    ui.tail._sig = null;
    drawAll();
    toBottom();
  }
  // 打开或重连时有人正说到一半：前半段已经错过，先显示「正在说话…」，等整条消息来了再出字
  function resumeLive() {
    if (phase() !== 'open') return;
    for (const s of R.meta.seats || []) {
      if (s.state !== 'speaking' || !s.front) continue;
      R.deaf.add(s.seat);
      ensureLive(s.seat);
    }
  }

  // ---------- 滚动 ----------
  let stick = true;
  ui.screen.addEventListener('scroll', () => {
    stick = ui.screen.scrollHeight - ui.screen.scrollTop - ui.screen.clientHeight < 60;
    if (stick) ui.newBtn.hidden = true;
  });
  function stickScroll() {
    if (page !== 'meeting' || !inRoom()) return;
    if (stick) ui.screen.scrollTop = ui.screen.scrollHeight;
    else ui.newBtn.hidden = false;
  }
  function toBottom() {
    stick = true;
    ui.screen.scrollTop = ui.screen.scrollHeight;
    ui.newBtn.hidden = true;
  }
  ui.newBtn.addEventListener('click', toBottom);

  // ---------- 实时消息 ----------
  async function connect(room) {
    if (room !== R || room.ac) return;
    const ac = new AbortController();
    room.ac = ac;
    try {
      if (room.tries > 0) await pull(room); // 重连前先把断开这段时间的变化补齐
      if (room !== R || ac.signal.aborted) return;
      const r = await fetch(`/api/meetings/${enc(room.id)}/stream?after=${room.lastSeq}`, {
        headers: { 'X-ZK-Token': TOKEN, Accept: 'text/event-stream' },
        signal: ac.signal,
      });
      // 中控后台重启过、通行码换了：检查并重新载入页面（reloadIfStale 在 app.js），正在重新载入就不再重连
      if (r.status === 403 && (await reloadIfStale()) === 'reload') return;
      if (!r.ok || !r.body) throw new Error(`请求失败（${r.status}）`);
      if (room.tries > 0) toast('已重新连上会议室，最新消息已补齐');
      room.tries = 0;
      room.net = 'ok';
      drawNet();
      await readStream(r.body, (ev, data) => {
        if (room === R) onEvent(ev, data);
      });
    } catch {
      // 断了、连不上：下面统一重连
    } finally {
      if (room.ac === ac) room.ac = null;
    }
    if (room !== R || ac.signal.aborted || phase() === 'ended') return;
    room.tries++;
    if (room.tries > 6) {
      room.net = 'fail';
      drawNet();
      return;
    }
    room.net = 'retry';
    drawNet();
    later(() => connect(room), Math.min(8000, 800 * 2 ** (room.tries - 1)));
  }
  function stopStream(room) {
    room?.ac?.abort();
    if (room) room.ac = null;
  }
  async function readStream(body, on) {
    const reader = body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true }).replace(/\r\n?/g, '\n');
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let ev = 'message';
        const data = [];
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          const c = line.indexOf(':');
          const k = c < 0 ? line : line.slice(0, c);
          let val = c < 0 ? '' : line.slice(c + 1);
          if (val.startsWith(' ')) val = val.slice(1);
          if (k === 'event') ev = val;
          else if (k === 'data') data.push(val);
        }
        if (!data.length) continue;
        let d;
        try {
          d = JSON.parse(data.join('\n'));
        } catch {
          continue;
        }
        on(ev, d);
      }
    }
  }
  function onEvent(ev, d) {
    switch (ev) {
      case 'message':
        return onMessage(d);
      case 'delta':
        return onDelta(d);
      case 'activity':
        return onActivity(d);
      case 'seat':
        return onSeat(d);
      case 'usage':
        R.usage = d;
        if (Number.isFinite(d.round)) R.meta.round = d.round;
        return drawAll();
      case 'round':
        if (Number.isFinite(d.round)) R.meta.round = d.round;
        R.running = d.state === 'start';
        return drawAll();
      case 'meta':
        return onMeta(d);
      case 'ended':
        return onEnded(d);
    }
  }
  // 散会进度、纪要、暂停和恢复的结果、建议任务的决定变了：后台推整个 meta
  function onMeta(meta) {
    if (!meta || (meta.id && meta.id !== R.id)) return;
    const was = phase();
    R.meta = { ...R.meta, ...meta };
    if (was === 'open' && phase() === 'ending') {
      // 别处点了散会：正在说的停下，排着的一次显示完
      R.endSince = Date.now();
      flushReveal();
      for (const seat of [...R.live.keys()]) dropLive(seat);
    }
    drawAll();
  }
  function onMessage(m) {
    const kind = store(m);
    if (!kind || kind === 'same') return;
    if (m.channel === 'note') {
      // 新纸条闪一下；经理核实后同一条会再来一次，按原来的 seq 更新
      if (kind === 'new') {
        R.fresh.add(m.seq);
        later(() => {
          R.fresh.delete(m.seq);
          drawSide();
        }, 2600);
      }
      for (const v of R.views.values()) v.verify?.();
      return drawAll();
    }
    if (kind === 'update') {
      const v = R.views.get(m.seq);
      if (v?.finish) v.finish(m);
      return drawAll();
    }
    placeMsg(m, true);
    if (m.from === 'user' && R.interruptMark) {
      R.interruptMark = false;
      addSys('你发出了新消息，已按你的新话重新开始这一轮讨论。');
    }
    stickScroll();
    drawAll();
  }
  // 后台只推已经进了正文的字（标记都去掉了）；把关代表的字是纸条，不上公屏
  function onDelta(d) {
    if (phase() !== 'open' || !d.seat || !seatOf(d.seat)) return;
    const first = !R.said[d.seat];
    R.said[d.seat] = true;
    if (d.seat === 'gate') return first && drawSide();
    if (R.deaf.has(d.seat)) return;
    delete R.act[d.seat];
    const v = ensureLive(d.seat);
    if (d.importance !== undefined) v.info(d.importance, d.why, replyName(d.replyTo));
    v.full += d.text || '';
    v.render();
    if (first) drawSide();
  }
  function onActivity(d) {
    if (!seatOf(d.seat)) return;
    R.act[d.seat] = d.text || '';
    R.live.get(d.seat)?.render();
    drawSide();
    drawStatus();
    if (phase() === 'ending') drawTail();
  }
  function onSeat(d) {
    const s = seatOf(d.seat);
    if (!s) return;
    const prev = s.state;
    Object.assign(s, d);
    const now = d.state;
    if (!ACTIVE.has(now)) delete R.act[d.seat];
    if (ACTIVE.has(now) && !ACTIVE.has(prev)) {
      // 新的一次发言：上一次没等来整条消息的气泡收起
      const old = R.live.get(d.seat);
      if (old && !old.final) dropLive(d.seat);
      R.said[d.seat] = false;
      R.deaf.delete(d.seat);
      R.skipped.delete(d.seat);
    }
    if (phase() === 'open') {
      if (now === 'speaking' && s.front) ensureLive(d.seat);
      if (!ACTIVE.has(now)) {
        R.deaf.delete(d.seat);
        const v = R.live.get(d.seat);
        // 空闲后整条消息紧跟着就到；等一下，没等来（打断了）再收起
        if (v && now === 'idle') later(() => R.live.get(d.seat) === v && dropLive(d.seat), 1500);
        else if (v) dropLive(d.seat);
      }
      if (now === 'passed' && prev !== 'passed' && !R.skipped.has(d.seat)) {
        R.flash[d.seat] = Date.now() + 3000;
        later(drawSide, 3100);
      }
    }
    drawAll();
  }
  async function onEnded(meta) {
    const room = R;
    if (meta?.id) R.meta = { ...R.meta, ...meta };
    R.meta.status = 'ended';
    R.endReq = false;
    R.endErr = '';
    stopStream(room);
    try {
      await pull(room);
    } catch {}
    if (room !== R) return;
    // 自动接上的（新派的、或这场会已经派过的）；已经手动接着做的不算
    const res = R.meta.resumeResults;
    const n = res ? res.filter((r) => r.ok && r.how !== 'manual').length : (R.meta.resumedJobs || []).length;
    if (n && !R.toldResume) toast(`已自动恢复开会前暂停的 ${n} 项外派任务`);
    R.toldResume = true;
    poll();
  }

  // ---------- 读一场会 ----------
  async function pull(room) {
    const d = await mApi(room.id);
    if (room !== R) return;
    room.meta = { ...(d.meta || {}) };
    room.summary = d.summary ?? null;
    if (d.usage) room.usage = d.usage;
    const fresh = [];
    for (const m of d.messages || []) {
      const k = store(m);
      if (k === 'new') fresh.push(m);
      else if (k === 'update') room.views.get(m.seq)?.finish?.(m);
    }
    for (const v of room.views.values()) v.verify?.();
    if (!room.loaded) {
      room.loaded = true;
      return flowReset();
    }
    // 重连补读：说到一半的气泡收起（前半段丢了），漏掉的整条消息按顺序补上
    for (const seat of [...room.live.keys()]) dropLive(seat);
    room.deaf.clear();
    for (const m of fresh) placeMsg(m, true);
    resumeLive();
    drawAll();
  }
  async function loadRoom(id, seed) {
    closeRoom();
    R = newRoom(id);
    const room = R;
    if (seed) R.meta = { ...seed };
    fill(ui.flow, h('div', { class: 'mt-sys', text: '读取中…' }));
    fill(ui.tail);
    ui.tail._sig = null;
    ui.head._sig = null;
    drawAll();
    try {
      await pull(room);
    } catch (e) {
      if (room !== R) return;
      room.err = friendlyErr(e);
      fill(
        ui.flow,
        h(
          'div',
          { class: 'mt-sys' },
          h('div', { class: 'warn', text: `会议读取失败：${room.err}` }),
          h('button', { class: 'btn small', type: 'button', text: '重试', onclick: () => loadRoom(id) }),
        ),
      );
      return;
    }
    if (room !== R) return;
    if (phase() !== 'ended') connect(room);
    if (M.want?.focus) R.cmp?.ta.focus();
  }
  function closeRoom() {
    if (!R) return;
    stopStream(R);
    for (const t of R.timers) clearTimeout(t);
    clearInterval(R.endTimer);
    R = null;
    RV.q = [];
    clearInterval(RV.timer);
    RV.timer = null;
  }

  // ---------- 按钮 ----------
  async function act(name, body) {
    if (!R) return false;
    try {
      await mApi(R.id, '/' + name, { method: 'POST', body: body || {} });
      if (name === 'again' || name === 'pm') clearEndErr();
      return true;
    } catch (e) {
      toast(friendlyErr(e), true);
      return false;
    }
  }
  function clearEndErr() {
    if (!R || (!R.endErr && (!R.meta?.endError || R.meta.endError === R.endErrSeen))) return;
    R.endErr = '';
    R.endErrSeen = R.meta?.endError || null;
    drawAll();
  }
  function skipSeat(seat, btn) {
    if (btn) btn.disabled = true;
    R.skipped.add(seat);
    act('skip', { seat });
  }
  // 没回应的重试：项目经理照旧请他收一下；台前代表只请这一位再说一次；把关代表重新写纸条
  async function retrySeat(seat) {
    const room = R;
    room.retrying.add(seat);
    drawAll();
    await (seat === 'pm' ? act('pm') : act('retry', { seat }));
    room.retrying.delete(seat);
    if (room === R) drawAll();
  }
  async function confirmEnd() {
    const n = (R.meta.pausedJobs || []).length;
    let text = n ? `散会后，项目经理会整理会议纪要和建议加入的任务；之前暂停的 ${n} 项外派任务会自动恢复。` : '散会后，项目经理会整理会议纪要和建议加入的任务，等你勾选确认。';
    if (isBusy()) text += '\n当前正在说的这条发言会直接停下。';
    const cancel = $('confirmDlg').querySelector('[data-close]');
    cancel.textContent = '再聊一会儿';
    const ok = await confirmDlg('现在散会吗？', text, '确认散会');
    cancel.textContent = '取消';
    if (ok) endMeeting();
  }
  // 散会要等写完纪要、接上暂停的外派任务才返回（纪要没写出来也照样散会）；这段时间公屏底下显示进度
  async function endMeeting() {
    const room = R;
    room.endReq = true;
    room.endErr = '';
    room.endSince = Date.now();
    flushReveal();
    for (const seat of [...room.live.keys()]) dropLive(seat);
    drawAll();
    try {
      const meta = await mApi(room.id, '/end', { method: 'POST' });
      if (room !== R) return;
      if (meta?.status === 'ended') return await onEnded(meta);
      room.endReq = false;
      if (meta?.id) room.meta = { ...room.meta, ...meta };
    } catch (e) {
      if (room !== R) return;
      room.endReq = false;
      room.endErr = trimDot(friendlyErr(e)) || '没有收到回复';
      try {
        await pull(room);
      } catch {}
    }
    if (room === R) drawAll();
  }
  // 纪要没生成出来：请项目经理重新写一次（讨论记录都在）
  async function regenSummary() {
    const room = R;
    if (room.sumReq) return;
    room.sumReq = true;
    drawTail();
    let err = null;
    try {
      const meta = await mApi(room.id, '/summary', { method: 'POST' });
      if (room === R && meta?.id) room.meta = { ...room.meta, ...meta };
    } catch (e) {
      err = e;
    }
    if (room !== R) return;
    try {
      await pull(room);
    } catch {}
    if (room !== R) return;
    room.sumReq = false;
    room.pick = null;
    // 没生成出来的原因后台会写进 summaryError，纪要卡上已经有了；别的出错（比如已经有纪要了）才单独提示
    if (err && !room.meta.summaryError) toast(friendlyErr(err), true);
    drawAll();
  }
  // 别处在重新生成纪要（或刷新时还没写完）：隔几秒读一次，写完为止
  function watchSummary() {
    if (R.sumPoll || R.sumReq) return;
    const room = R;
    room.sumPoll = true;
    later(async () => {
      try {
        await pull(room);
      } catch {}
      room.sumPoll = false;
      if (room === R) drawAll();
    }, 3000);
  }
  async function acceptTasks(keys) {
    const room = R;
    room.taskBusy = true;
    room.taskErr = '';
    drawTail();
    try {
      const meta = await mApi(room.id, '/tasks', { method: 'POST', body: { accept: keys } });
      if (room !== R) return;
      room.meta = { ...room.meta, ...meta };
      if (!keys.length && room.meta.reportedTasks == null) room.meta.reportedTasks = 0;
      refresh();
    } catch (e) {
      if (room !== R) return;
      if (e.status === 409) {
        // 已经确认过了（比如在别的窗口）：重新读一遍，显示已经定下的结果
        toast(trimDot(friendlyErr(e)), true);
        try {
          await pull(room);
        } catch {}
        if (room !== R) return;
        room.pick = null;
      } else room.taskErr = trimDot(friendlyErr(e));
    }
    room.taskBusy = false;
    drawTail();
  }
  // 外派任务详情在项目页右栏：先回到那个项目再打开
  function showJob(id) {
    const project = jobById(id)?.project || R?.meta?.project;
    if (project) selectProject(project);
    openJob(id);
  }
  async function toTaskGraph() {
    const m = R.meta;
    const first = Object.values(m.accepted || {})[0];
    selectProject(m.project);
    showView('flow');
    await refresh();
    if (first) views.flow?.focus?.(first);
  }

  // ---------- 顶栏 ----------
  function drawHead() {
    if (!inRoom()) {
      // 没有开着的会时，空白页中间已经有「发起紧急会议」，顶栏不再放一个
      const hasOpen = (M.list || M.open).some((x) => x.status !== 'ended');
      return patch(ui.head, 'lobby' + hasOpen, () => [
        h('div', { class: 'head-title' }, h('h1', { text: '紧急会议' })),
        h('div', { class: 'head-acts' }, hasOpen ? h('button', { class: 'btn primary', type: 'button', text: '发起紧急会议', onclick: () => startDialog() }) : null),
      ]);
    }
    const m = R?.meta;
    if (!m) return patch(ui.head, 'loading', () => [h('div', { class: 'head-title' }, h('h1', { text: '紧急会议' }))]);
    const ph = phase();
    patch(ui.head, JSON.stringify([R.id, ph, m.topic, m.project]), () => headParts(m, ph));
    // 会变的部分原地改，不重画按钮
    const u = ui.head._parts || {};
    const busy = isBusy();
    if (u.count) u.count.textContent = `已聊 ${m.round || 0} 轮 · ${countPublic()} 条发言`;
    if (u.net) u.net.hidden = R.net !== 'retry';
    if (u.again) {
      u.again.disabled = busy;
      u.again.title = busy ? '等这一轮说完就能继续' : '你先不发言，让台前代表围绕现有话题再自由接力一轮';
    }
    if (u.pm) u.pm.disabled = ACTIVE.has(seatOf('pm')?.state);
  }
  function headParts(m, ph) {
    const st = ph === 'ended' ? ['done', '已散会'] : ph === 'ending' ? ['ending', '正在整理纪要'] : ['live', '开会中'];
    const p = {};
    p.count = h('span', { class: 'mt-count', title: '查看右边栏「本场消耗」了解各模型调用情况' });
    p.net = h('span', { class: 'mt-net', hidden: true }, h('span', { class: 'spin' }), '和会议室的连接断开了，正在自动重连…');
    const acts = [];
    const toProject = () => selectProject(m.project);
    if (ph === 'open') {
      p.again = h('button', { class: 'btn small', type: 'button', text: '再聊一轮', onclick: () => act('again') });
      p.pm = h('button', { class: 'btn small', type: 'button', text: '请经理收一下', title: '只让项目经理看一眼现在的讨论，需要你拍板时会向你汇报', onclick: () => act('pm') });
      acts.push(p.again, p.pm, h('button', { class: 'btn small mt-end', type: 'button', text: '散会', title: '结束讨论，让项目经理整理纪要和待办任务', onclick: confirmEnd }));
    }
    if (ph === 'ended') {
      if (m.project) acts.push(h('button', { class: 'btn small', type: 'button', text: '返回项目', onclick: toProject }));
      acts.push(h('button', { class: 'btn small', type: 'button', text: '往期会议纪要', onclick: () => go({ lobby: true }) }));
    } else {
      const more = h('button', { class: 'icon-btn', type: 'button', title: '更多', 'aria-label': '会议的更多操作' }, icon('more'));
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        const items = [];
        if (m.project) items.push({ label: '返回项目', run: toProject });
        items.push({ label: '往期会议纪要', run: () => go({ lobby: true }) });
        openMenu(items, more);
      });
      acts.push(more);
    }
    ui.head._parts = p;
    return [
      h(
        'div',
        { class: 'meet-title' },
        h('div', { class: 'mt-l1' }, h('h1', { text: m.topic, title: m.topic }), h('span', { class: `pill meet-st ${st[0]}` }, h('span', { class: 'mdot' }), st[1])),
        h(
          'div',
          { class: 'mt-l2' },
          m.project ? h('span', { class: 'mt-proj', text: m.project }) : null,
          h('span', { class: 'mt-ro', title: '会议期间所有代表只看不改，不会动你的项目文件' }, icon('shield'), '只讨论不改文件'),
          p.count,
          p.net,
        ),
      ),
      h('div', { class: 'head-acts' }, acts),
    ];
  }
  function drawNet() {
    drawHead();
    const fail = R?.net === 'fail';
    ui.net.hidden = !fail;
    patch(ui.net, fail ? 'fail' : 'ok', () =>
      fail
        ? [
            h('span', { text: '一直没能连上中控后台，请确认中控正在运行后点「重新连接」。' }),
            h('button', {
              class: 'btn small',
              type: 'button',
              text: '重新连接',
              onclick: () => {
                R.tries = 1;
                R.net = 'retry';
                drawNet();
                connect(R);
              },
            }),
          ]
        : [],
    );
  }

  // ---------- 暂停提示条 ----------
  const jobById = (id) => S.jobs.find((j) => j.id === id) || null;
  const jobName = (id, n = 40) => {
    const j = jobById(id);
    return j ? firstLine(j.title || j.task, n).replace(/[：:，,、；;\s]+$/, '') : id;
  };
  const jobLabel = (id) => {
    const j = jobById(id);
    return `${(j && jobWorkerName(j) + coverSuffix(j)) || '外派任务'} · ${jobName(id)}`;
  };
  function drawPaused() {
    const m = R?.meta;
    const ph = phase();
    const paused = m?.pausedJobs || [];
    const rows = [];
    // 会前简报还在整理：你照常能发言，第一轮等它好了再开始
    if (m && ph !== 'ended' && m.briefStatus === 'making') rows.push(['brief', '正在整理会前简报，大约半分钟']);
    if (m && ph !== 'ended' && paused.length) {
      rows.push(['row', `已为你暂停 ${paused.length} 项正在进行的外派任务，散会后会自动接着做。`, true]);
      if (R.pausedOpen) for (const id of paused) rows.push(['job', jobLabel(id)]);
    }
    // 开会时没能暂停的（后台记了原因）：它们还在跑
    const failed = (m && ph === 'open' && m.pauseFailed) || [];
    if (failed.length)
      rows.push(['warn', `有 ${failed.length} 项外派任务没能暂停（${failed.map((f) => jobName(f.job, 24) + (f.reason ? `：${trimDot(f.reason)}` : '')).join('；')}），它们仍在后台运行。`]);
    ui.paused.hidden = !rows.length;
    patch(ui.paused, JSON.stringify([rows, R?.pausedOpen]), () => {
      const out = [];
      const list = [];
      for (const [kind, text, toggle] of rows) {
        if (kind === 'job') list.push(h('li', {}, h('span', { text }), h('span', { class: 'tag', text: '已暂停' })));
        else
          out.push(
            h(
              'div',
              { class: 'mb-row' + (kind === 'warn' ? ' warn-row' : '') },
              kind === 'brief' ? h('span', { class: 'spin' }) : null,
              h('span', { text }),
              toggle
                ? h('button', {
                    class: 'link',
                    type: 'button',
                    text: R.pausedOpen ? '收起' : '查看哪几项',
                    onclick: () => {
                      R.pausedOpen = !R.pausedOpen;
                      drawPaused();
                    },
                  })
                : null,
            ),
          );
      }
      // 暂停清单紧跟在「已为你暂停」那一行后面
      if (list.length) out.splice(rows.findIndex((r) => r[2]) + 1, 0, h('ul', { class: 'mb-list' }, list));
      return out;
    });
  }

  // ---------- 公屏底部：后台在做什么 ----------
  function drawStatus() {
    let text = '';
    if (R?.meta && phase() === 'open') {
      const pm = seatOf('pm');
      const gate = seatOf('gate');
      if (pm && ACTIVE.has(pm.state) && !R.live.has('pm')) text = '项目经理正在核实纸条并听会…';
      else if (gate && ACTIVE.has(gate.state)) text = '把关代表正在核对本轮讨论…';
    }
    ui.status.hidden = !text;
    patch(ui.status, text, () => [h('span', { class: 'spin' }), text]);
  }

  // ---------- 公屏底部：等你说话 / 整理纪要 / 纪要卡 ----------
  function drawTail() {
    if (!R?.meta || !R.loaded) return;
    const ph = phase();
    if (ph === 'ending') {
      if (!R.endTimer) R.endTimer = setInterval(() => R && phase() === 'ending' && drawTail(), 1000);
    } else if (R.endTimer) {
      clearInterval(R.endTimer);
      R.endTimer = null;
    }
    let sig;
    let build;
    if (ph === 'ending') {
      const a = R.act.pm;
      const since = R.endSince || (R.endSince = Date.now());
      const line = [a ? a + '…' : '', `已耗时 ${dur(since)}`].filter(Boolean).join(' · ');
      sig = 'ending' + line;
      build = () =>
        h(
          'div',
          { class: 'mt-card mt-ending' },
          h('div', { class: 'mt-ending-l' }, h('span', { class: 'spin' }), h('b', { text: '会议已结束，项目经理正在整理会议纪要和待办任务…' })),
          h('div', { class: 'mt-ending-s', text: line }),
        );
    } else if (ph === 'open' && endFail()) {
      const text = endFail();
      sig = 'failed' + text;
      build = () => h('div', { class: 'mt-card mt-fail' }, h('div', { text }), h('div', { class: 'row-acts' }, h('button', { class: 'btn small', type: 'button', text: '重试', onclick: endMeeting })));
    } else if (ph === 'ended') {
      const m = R.meta;
      if (m.summarizing && !R.sumReq) watchSummary();
      const resume = (m.resumeResults || []).map((r) => [r.job, r.ok, r.how, r.newJob, r.reason, jobLabel(r.job)]);
      sig = JSON.stringify([
        'ended',
        R.summary,
        m.proposals,
        m.accepted,
        m.reportedTasks,
        m.decision,
        m.summarizing,
        m.summaryError,
        m.summaryPath,
        m.summaryCopyError,
        resume,
        [...(R.pick || [])],
        R.taskBusy,
        R.taskErr,
        R.sumReq,
        S.roles.length,
      ]);
      build = summaryCard;
    } else if (ph === 'open' && !isBusy() && !RV.q.length && R.meta.round >= 1) {
      const last = R.meta.round;
      const said = allMsgs().some((m) => m.round === last && m.channel !== 'note' && !isSys(m) && seatOf(m.from)?.front);
      const allPassed = !said && (R.meta.seats || []).some((s) => s.front && s.state === 'passed');
      sig = 'wait' + allPassed + last;
      build = () =>
        allPassed
          ? sysView('这一轮台前代表都没有新补充了。你可以提出新问题，或点「散会」整理纪要。').el
          : sysView('这一轮大家先说到这里。你可以直接发话，或者点「再聊一轮」。', [{ text: '再聊一轮', run: () => act('again') }]).el;
    } else {
      sig = '';
      build = () => [];
    }
    if (patch(ui.tail, sig, build)) stickScroll();
  }

  function parseSummary(md) {
    const out = { decided: [], disputes: [] };
    let cur = null;
    for (const raw of String(md || '').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (/^#/.test(line)) {
        cur = /已经定下的事/.test(line) ? 'decided' : /还有分歧/.test(line) ? 'disputes' : null;
        continue;
      }
      const item = line.replace(/^(?:[-*•]|\d+[.、)])\s*/, '');
      if (cur && item && !/^无[。.]?$/.test(item)) out[cur].push(item);
    }
    return out;
  }
  // 散会后暂停的外派任务：没能自动恢复的逐项列出原因，已经手动接着做的说一声；每项都能点开外派任务详情
  function resumeBlock(m) {
    const res = m.resumeResults || [];
    const failed = res.filter((r) => !r.ok);
    const manual = res.filter((r) => r.ok && r.how === 'manual');
    if (!failed.length && !manual.length) return null;
    const item = (r, text, open) =>
      h('li', {}, h('button', { class: 'link', type: 'button', text: jobLabel(r.job), onclick: () => showJob(open) }), text ? h('span', { text: '：' + text }) : null);
    return h(
      'div',
      { class: 'mt-resume' },
      failed.length
        ? h('div', { class: 'mt-resume-fail' }, h('b', { text: `有 ${failed.length} 项暂停的外派任务没能自动恢复` }), h('ul', {}, failed.map((r) => item(r, r.reason ? trimDot(r.reason) : '', r.job))))
        : null,
      manual.length ? h('ul', { class: 'mt-resume-manual' }, manual.map((r) => item(r, '已手动接着做，没有重复派', r.newJob || r.job))) : null,
    );
  }
  function summaryCard() {
    const m = R.meta;
    const sub = [m.project, m.topic, m.ended ? `用时 ${dur(m.started, m.ended)}` : null].filter(Boolean).join(' · ');
    const card = (...kids) => h('div', { class: 'mt-card mt-sum' }, h('h3', { text: '会议纪要' }), h('div', { class: 'sub', text: sub }), resumeBlock(m), ...kids);
    if (m.summarizing || R.sumReq) return card(h('div', { class: 'mt-sum-wait' }, h('span', { class: 'spin' }), '项目经理正在整理会议纪要…'));
    if (m.summaryError && !m.summaryPath)
      return card(
        h(
          'div',
          { class: 'mt-sum-fail' },
          h('span', { text: `项目经理刚才没能生成纪要（${trimDot(m.summaryError)}）。讨论记录都完整留着，不会丢失。` }),
          h('button', { class: 'btn small', type: 'button', text: '重新生成纪要', onclick: regenSummary }),
        ),
      );
    const sm = parseSummary(R.summary);
    const props = m.proposals || [];
    // 第一次确认过、但任务没写完（写到一半出错）：只能按那次的选择补完
    const dec = m.decision;
    const done = decided(m);
    const locked = !!dec && !done;
    if (!R.pick || locked) R.pick = new Set(locked ? dec.keys : props.map((p) => p.key));
    const pickN = props.filter((p) => R.pick.has(p.key)).length;
    const keys = () => props.filter((p) => R.pick.has(p.key)).map((p) => p.key);
    // 勾了要等别的建议的、而那条没勾：前置不能悄悄丢，确认按钮先不让点
    let gap = '';
    for (const p of props) {
      if (!R.pick.has(p.key)) continue;
      const q = (p.after || []).map((k) => props.find((x) => x.key === k)).find((x) => x && !R.pick.has(x.key));
      if (q) {
        gap = `「${p.title}」要等「${q.title}」，请一起勾选或取消「${p.title}」`;
        break;
      }
    }
    const sec = (title, items, empty) =>
      h('section', { class: 'mt-sum-sec' }, h('h4', { text: title }), items.length ? h('ul', {}, items.map((t) => h('li', { text: t }))) : h('p', { class: 'mt-empty', text: empty }));
    const afterNames = (p) =>
      (p.after || []).map((k) => props.find((x) => x.key === k)?.title || (T.project === m.project && T.tasks.find((t) => t.id === k)?.title) || k);
    const propRow = (p) => {
      const meta = [`交给：${whoLabel(p.who)}`];
      const wait = afterNames(p);
      if (wait.length) meta.push(`要先等：${wait.join('、')}`);
      const newId = m.accepted?.[p.key];
      const kids = [
        h('span', { class: 'pt', text: p.title }),
        h('span', { class: 'pmeta', text: meta.join(' · ') }),
        p.why ? h('span', { class: 'pwhy', text: p.why }) : null,
      ];
      if (done)
        return h('li', { class: 'mt-prop done' + (newId ? ' added' : '') }, h('span', { class: 'pid' }, newId ? h('code', { text: newId }) : null), ...kids);
      const box = h('input', {
        type: 'checkbox',
        checked: R.pick.has(p.key),
        disabled: R.taskBusy || locked,
        onchange: (e) => {
          if (e.target.checked) R.pick.add(p.key);
          else R.pick.delete(p.key);
          drawTail();
        },
      });
      return h('li', {}, h('label', { class: 'mt-prop' }, box, ...kids));
    };
    const tasksPart = [];
    if (!props.length) tasksPart.push(h('p', { class: 'mt-empty', text: '这次会议没有需要新增的任务。' }));
    else {
      if (!done) tasksPart.push(h('p', { class: 'mt-sum-hint', text: '勾选你要落实的任务，确认后才会写进任务图，项目经理会盯着推进。' }));
      tasksPart.push(h('ul', { class: 'mt-props' }, props.map(propRow)));
      if (!done) {
        const still = R.taskBusy || locked;
        tasksPart.push(
          h(
            'div',
            { class: 'mt-sum-foot' },
            h(
              'div',
              { class: 'mt-sum-all' },
              h('button', { class: 'link', type: 'button', text: '全选', disabled: still, onclick: () => ((R.pick = new Set(props.map((p) => p.key))), drawTail()) }),
              h('button', { class: 'link', type: 'button', text: '全不选', disabled: still, onclick: () => ((R.pick = new Set()), drawTail()) }),
            ),
            h(
              'div',
              { class: 'row-acts' },
              h('button', { class: 'btn small', type: 'button', text: '暂不加入', disabled: still, onclick: () => acceptTasks([]) }),
              h('button', {
                class: 'btn small primary',
                type: 'button',
                text: pickN ? `加入任务图（${pickN}）` : '加入任务图',
                disabled: !pickN || !!gap || R.taskBusy,
                onclick: () => acceptTasks(keys()),
              }),
            ),
            gap ? h('div', { class: 'mt-sum-gap', text: gap }) : null,
          ),
        );
        if (R.taskErr)
          tasksPart.push(
            h(
              'div',
              { class: 'mt-sum-err' },
              h('span', { text: `任务没能写进任务图：${R.taskErr}。勾选内容已保留。` }),
              h('button', { class: 'btn small', type: 'button', text: '重新加入', disabled: !!gap || R.taskBusy, onclick: () => acceptTasks(keys()) }),
            ),
          );
      } else {
        const added = Object.values(m.accepted || {});
        tasksPart.push(
          added.length
            ? h(
                'div',
                { class: 'mt-done' },
                h('span', { text: `已把 ${added.length} 项任务加入任务图。主控下次收到你的消息时会一并收到会议纪要，项目经理会盯着落实并向你汇报。` }),
                m.project ? h('button', { class: 'btn small primary', type: 'button', text: '去任务图看看', onclick: toTaskGraph }) : null,
              )
            : h('div', { class: 'mt-done none', text: '未新增任务。会议纪要已保留，主控下次收到你的消息时会一并收到。' }),
        );
      }
    }
    return card(
      m.summaryCopyError ? h('p', { class: 'mt-sum-note', text: `纪要没能存进项目的「会议纪要」文件夹（${trimDot(m.summaryCopyError)}），中控里保留了一份。` }) : null,
      sec('已经定下的事', sm.decided, '这次讨论还没有拍板的决定。'),
      sec('还有分歧的地方', sm.disputes, '各方没有未解决的分歧。'),
      h('section', { class: 'mt-sum-sec' }, h('h4', { text: '建议加入任务图' }), ...tasksPart),
    );
  }

  // ---------- 右栏：参会席、后台纸条、本场消耗 ----------
  function seatStatus(s) {
    const ph = phase();
    if (ph === 'ended') return { cls: '', text: '' };
    if (s.state === 'error') return { cls: 'err', text: '没回应', title: s.error || '' };
    if ((R.flash[s.seat] || 0) > Date.now()) return { cls: 'pass', text: '无补充' };
    if (s.state === 'passed' && R.skipped.has(s.seat)) return { cls: '', text: '已跳过' };
    if (ACTIVE.has(s.state)) {
      const a = R.act[s.seat];
      if (a) return { cls: 'busy', text: a, title: a };
      if (s.seat === 'pm') return { cls: 'busy', text: ph === 'ending' ? '正在整理纪要' : '正在核实' };
      if (s.seat === 'gate') return { cls: 'busy', text: R.said.gate ? '正在写纸条' : '正在核对' };
      return { cls: 'busy', text: R.said[s.seat] ? '正在说话' : '正在组织发言' };
    }
    return { cls: '', text: s.front ? '等待中' : '正在听' };
  }
  // 每席调用次数和用量；拿不到的不显示
  function usageOf(s) {
    const u = (R.usage?.seats || []).find((x) => x.seat === s.seat) || { calls: s.calls, ...(s.usage || {}) };
    const bits = [];
    if (Number.isFinite(u.input)) bits.push(`输入 ${tok(u.input)}`);
    if (Number.isFinite(u.cached)) bits.push(`缓存 ${tok(u.cached)}`);
    if (Number.isFinite(u.output)) bits.push(`输出 ${tok(u.output)}`);
    return { calls: Number.isFinite(u.calls) ? `${u.calls} 次` : '', toks: bits.join(' · ') };
  }
  function verdictOf(m) {
    const v = m.verification?.verdict;
    if (!v) return { cls: 'wait', text: '待经理核实' };
    if (v === '误报') return { cls: 'no', text: '已核实 · 属于误报' };
    if (v === '暂不急') return { cls: 'later', text: '已核实 · 暂不影响大局' };
    const told = allMsgs().some((x) => x.from === 'pm' && x.channel === 'public' && !isSys(x) && x.round === m.round && x.seq > m.seq);
    return { cls: 'yes', text: told ? '已核实 · 已在公屏提醒你' : '已核实 · 属实' };
  }
  function drawSide() {
    if (!inRoom()) return;
    if (!R?.meta) return patch(ui.side, 'loading', () => h('div', { class: 'hud-empty', style: { padding: '12px 0' }, text: '读取中…' }));
    const seats = R.meta.seats || [];
    const notes = notesList().slice().reverse();
    const ph = phase();
    const st = seats.map((s) => [s.seat, s.name, s.model, s.roleId, seatStatus(s), usageOf(s)]);
    const hl = R.hl && R.hl.until > Date.now() ? R.hl.round : null;
    // 把关代表没回应：在纸条区提示，能重新核对（这一轮还在进行时先不让点）
    const gateErr = retryable().has('gate');
    const gateWait = gateErr && isBusy();
    const gateBusy = gateWait || (gateErr && R.retrying.has('gate'));
    const sig = JSON.stringify([ph, st, notes.map((n) => [n.seq, n.verification, ago(n.t), R.fresh.has(n.seq)]), verdictSig(), hl, gateErr, gateWait, gateBusy, R.meta.round, countPublic(), S.roleAvatars, S.roles.map((r) => [r.customAvatar, r.avatarUrl, r.faceUrl, r.crop?.face])]);
    patch(ui.side, sig, () => {
      const row = (s) => {
        const x = seatStatus(s);
        const showSkip = x.cls === 'busy' && s.front && ph === 'open' && s.state === 'speaking';
        return h(
          'li',
          { class: `mt-seat ${x.cls}`, title: x.title || '' },
          seatAvatar(s.seat),
          h('div', { class: 'ms-n' }, h('b', { text: s.name }), h('small', { text: prettyModel(s.model) })),
          x.text || showSkip
            ? h(
                'div',
                { class: 'ms-s' },
                h('span', { text: x.text }),
                showSkip ? h('button', { class: 'link', type: 'button', text: '跳过这一棒', onclick: (e) => skipSeat(s.seat, e.currentTarget) }) : null,
              )
            : null,
        );
      };
      const group = (label, list) => (list.length ? [h('div', { class: 'mt-grp', text: label }), h('ul', { class: 'mt-seats' }, list.map(row))] : []);
      const noteCard = (m) => {
        const v = verdictOf(m);
        return h(
          'li',
          { class: `mt-note v-${v.cls}${R.fresh.has(m.seq) ? ' fresh' : ''}${hl != null && m.round === hl ? ' hl' : ''}`, 'data-round': String(m.round) },
          h('div', { class: 'nt-head' }, h('span', { text: '把关代表 → 项目经理' }), h('time', { text: ago(m.t), title: new Date(m.t).toLocaleString('zh-CN') })),
          m.noteId || m.type ? h('div', { class: 'nt-tags' }, m.noteId ? h('span', { class: 'nt-no', text: m.noteId }) : null, m.type ? h('span', { class: 'nt-type', text: m.type }) : null) : null,
          m.target ? h('div', { class: 'nt-line' }, h('b', { text: '对象：' }), m.target) : null,
          m.basis ? h('div', { class: 'nt-line' }, h('b', { text: '依据：' }), m.basis) : null,
          h('div', { class: 'nt-text', text: m.text }),
          h(
            'div',
            { class: `nt-verdict ${v.cls}` },
            h('span', { class: 'nt-chip', text: v.text }),
            m.verification?.reason ? h('div', { class: 'nt-reason' }, h('b', { text: '经理：' }), m.verification.reason) : null,
          ),
        );
      };
      const useRows = [
        ['已聊轮数', `${R.meta.round || 0} 轮`],
        ['公屏发言', `${countPublic()} 条`],
        ['后台纸条', `${notes.length} 条`],
      ];
      const seatUse = seats.map((s) => [s.name, usageOf(s)]).filter(([, u]) => u.calls || u.toks);
      return [
        h('section', { class: 'hud-sec' }, h('div', { class: 'hud-title' }, h('span', { text: '参会席' })), group('台前', seats.filter((s) => s.front)), group('后台', seats.filter((s) => !s.front))),
        // 没请把关代表、也没有纸条：整块不显示
        !seatOf('gate') && !notes.length
          ? null
          : h(
              'section',
              { class: 'hud-sec', id: 'meetNotes' },
              h(
                'div',
                { class: 'hud-title' },
                h('span', { title: '把关代表写给项目经理的提醒，不打断公屏，你随时可以点开看' }, '后台纸条', notes.length ? h('span', { class: 'mt-badge' + (R.fresh.size ? ' pulse' : ''), text: String(notes.length) }) : null),
              ),
              gateErr
                ? h(
                    'div',
                    { class: 'warn mt-gate-err' },
                    h('span', { text: '把关代表这一轮暂时没回应，没能完成核对。' }),
                    h('button', {
                      class: 'btn small',
                      type: 'button',
                      text: '重新核对',
                      disabled: gateBusy,
                      title: gateWait ? '等这一轮说完就能重试' : '',
                      onclick: () => retrySeat('gate'),
                    }),
                  )
                : null,
              notes.length ? h('ul', { class: 'mt-notes' }, notes.map(noteCard)) : h('div', { class: 'hud-empty', text: '还没有纸条。把关代表发现事实错误、风险或和现有代码、规矩冲突时，会在这里写给项目经理。' }),
            ),
        h(
          'section',
          { class: 'hud-sec' },
          h('div', { class: 'hud-title' }, h('span', { title: '只统计这场会议的发言和模型调用，方便你随时留意开销', text: '本场消耗' })),
          h('dl', { class: 'mt-usage' }, useRows.flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
          seatUse.length
            ? h(
                'ul',
                { class: 'mt-useseats' },
                seatUse.map(([name, u]) => h('li', {}, h('span', { class: 'n', text: name }), h('span', { class: 'c', text: u.calls }), u.toks ? h('small', { text: u.toks }) : null)),
              )
            : null,
        ),
      ];
    });
  }
  // 纸条「已在公屏提醒你」要看经理后来说没说话
  const verdictSig = () => allMsgs().filter((x) => x.from === 'pm' && !isSys(x)).map((x) => x.seq);
  function showNotes(round) {
    R.hl = { round, until: Date.now() + 2500 };
    drawSide();
    const el = ui.side.querySelector(`.mt-note[data-round="${round}"]`) || $('meetNotes');
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    later(drawSide, 2600);
  }

  // ---------- 输入区 ----------
  function drawCompose() {
    if (!R?.meta || !R.loaded) {
      ui.compose.hidden = true;
      return;
    }
    const ph = phase();
    if (ph === 'open') {
      if (!R.cmp) R.cmp = buildCompose();
      if (ui.compose.firstChild !== R.cmp.el) fill(ui.compose, R.cmp.el);
      ui.compose.hidden = false;
      putBackDraft(R.cmp);
      return syncCompose();
    }
    if (ph === 'ended') {
      ui.compose.hidden = false;
      return patch(ui.compose, 'ended', () =>
        h(
          'div',
          { class: 'mc-ended' },
          h('span', { text: '这场会议已经散会，不能再发言。如需继续讨论，可以重新发起一场紧急会议。' }),
          h('button', { class: 'btn small', type: 'button', text: '再开一场', onclick: () => startDialog(R.meta.project) }),
        ),
      );
    }
    ui.compose.hidden = true;
  }
  // 中控后台重启、页面重新载入前发言框里没发出去的字（app.js 存进 sessionStorage，载入后交给 restore）：打开那一间会议室时放回框里
  function putBackDraft(c) {
    if (!M.draft || M.draft.room !== R?.id) return;
    const typed = c.ta.value;
    c.ta.value = M.draft.text + (typed ? '\n' + typed : '');
    M.draft = null;
    autosize(c);
  }
  // 重新载入前要存的（app.js 的 saveForReload 调）：正在看哪一间会议室、发言框里没发出去的字（正在发的那句也算，和发送失败时放回去的顺序一样）；
  // 载入后还没来得及放回去的接着带上。贴的图不存，载入后要重新贴
  function snapshot() {
    const c = R?.cmp;
    const text = c ? [c.sending ? c.flying : '', c.ta.value].filter((s) => s && s.trim()).join('\n') : '';
    return {
      room: page === 'meeting' && M.want?.room ? M.want.room : null,
      draft: text ? { room: R.id, text } : M.draft,
    };
  }
  // 载入后放回去（app.js 启动时调，在切到会议页之前）：回到原来那一间会议室，发言框里的字等这一间的输入区画出来时放回去
  function restore(saved) {
    const d = saved?.draft;
    if (d && typeof d.room === 'string' && typeof d.text === 'string' && d.text.trim()) M.draft = { room: d.room, text: d.text };
    if (typeof saved?.room === 'string' && saved.room) M.want = { room: saved.room };
  }
  function buildCompose() {
    // flying：正在发的那句（发的时候框先清空了）
    const c = { pending: [], sending: false, flying: '', at: null };
    c.ta = h('textarea', { class: 'mc-input', rows: '1', 'aria-label': '发言' });
    c.thumbs = h('div', { class: 'mc-thumbs', hidden: true });
    c.err = h('div', { class: 'mc-err', hidden: true });
    c.stop = h('button', { class: 'btn small', type: 'button', text: '打断', title: '停下当前这一轮', onclick: () => act('interrupt') });
    c.send = h('button', { class: 'btn primary mc-send', type: 'button', onclick: send });
    c.menu = h('div', { class: 'mc-at', hidden: true, role: 'listbox', 'aria-label': '点名谁来回应' });
    c.el = h('div', { class: 'mc' }, c.menu, c.thumbs, h('div', { class: 'mc-box' }, c.ta, h('div', { class: 'mc-acts' }, c.stop, c.send)), c.err);
    c.ta.addEventListener('input', () => {
      autosize(c);
      showErr(c, '');
      onAtInput(c);
    });
    c.ta.addEventListener('keydown', (e) => {
      if (c.at) {
        const n = c.at.items.length;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          c.at.i = (c.at.i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
          return drawAt(c);
        }
        if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
          e.preventDefault();
          return pickAt(c, c.at.i);
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          return closeAt(c);
        }
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        send();
      }
    });
    c.ta.addEventListener('blur', () => setTimeout(() => closeAt(c), 150));
    c.ta.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (!files.length) return;
      if (!e.clipboardData.getData('text/plain')) e.preventDefault();
      addImages(files);
    });
    return c;
  }
  function syncCompose() {
    const c = R?.cmp;
    if (!c) return;
    const busy = isBusy();
    c.ta.placeholder = busy ? '代表正在发言，直接输入并发送就会打断当前轮次，按你的新话接着聊…' : '输入你的想法、问题或拍板意见，输入 @ 可点名某位代表，也可粘贴或拖入截图…';
    c.send.textContent = busy ? '打断并发送' : '发送';
    c.send.title = busy ? '停下当前这一轮，让代表围绕你的新话重新讨论' : '发送消息（回车发送，Shift + 回车换行）';
    c.send.disabled = c.sending || c.pending.some((x) => x.up);
    c.stop.hidden = !busy;
  }
  function autosize(c) {
    c.ta.style.height = 'auto';
    c.ta.style.height = Math.min(c.ta.scrollHeight, 180) + 'px';
    c.ta.style.overflowY = c.ta.scrollHeight > 180 ? 'auto' : 'hidden';
  }
  function showErr(c, text) {
    c.err.hidden = !text;
    c.err.textContent = text;
  }
  async function send() {
    const c = R?.cmp;
    if (!c || phase() !== 'open' || c.sending || c.pending.some((x) => x.up)) return;
    const text = c.ta.value.trim();
    const images = c.pending.filter((x) => x.file).map((x) => x.file);
    if (!text && !images.length) return;
    const mentions = atCandidates()
      .filter((s) => text.includes('@' + s.name))
      .map((s) => s.seat);
    const room = R;
    const pending = c.pending;
    c.sending = true;
    c.flying = text;
    // 先清空，发送途中接着打的字不会被清掉；没发出去再放回来。
    // 发送途中碰上后台重启（回 403）：views.meeting.unsent 看 sending，页面先不自动重新载入，下面的 catch 照常把字和图放回去
    c.ta.value = '';
    c.pending = [];
    autosize(c);
    drawThumbs(c);
    syncCompose();
    showErr(c, '');
    // 你的消息从事件流里回来时，如果打断了别人，就在它后面补一句
    room.interruptMark = isBusy();
    try {
      await mApi(room.id, '/say', { method: 'POST', body: { text, images, mentions } });
      if (room === R) {
        clearEndErr();
        toBottom();
      }
    } catch (e) {
      room.interruptMark = false;
      if (room !== R) return;
      const typed = c.ta.value;
      c.ta.value = text + (typed ? '\n' + typed : '');
      c.pending = [...pending, ...c.pending];
      autosize(c);
      drawThumbs(c);
      showErr(c, `这条消息没发出去（${trimDot(friendlyErr(e))}），文字还留在输入框里，请再点一次发送。`);
    } finally {
      c.sending = false;
      c.flying = '';
      syncCompose();
    }
  }

  // 贴图：先传上去拿到文件名，发言时带上
  function addImages(files) {
    const c = R?.cmp;
    if (!c) return;
    const list = [...files].filter((f) => f && f.type?.startsWith('image/'));
    if (!list.length) return;
    const ok = list.filter((f) => IMG_TYPES.has(f.type) && f.size <= IMG_MAX_MB * 1024 * 1024);
    const room = IMG_MAX_N - c.pending.length;
    if (ok.length < list.length || ok.length > room) showErr(c, `只支持常见图片格式（PNG、JPG、WebP、GIF），单张不超过 ${IMG_MAX_MB} MB，一次最多附 ${IMG_MAX_N} 张。`);
    for (const f of ok.slice(0, Math.max(0, room))) {
      const it = { url: URL.createObjectURL(f), file: null, up: true };
      c.pending.push(it);
      upload(c, it, f);
    }
    drawThumbs(c);
    syncCompose();
  }
  async function upload(c, it, f) {
    const room = R;
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(new Error('读不了这张图'));
        r.readAsDataURL(f);
      });
      const d = await mApi(room.id, '/upload', { method: 'POST', body: { dataUrl } });
      it.file = d.file;
      imgCache.set(room.id + '/' + d.file, Promise.resolve(it.url));
    } catch (e) {
      c.pending = c.pending.filter((x) => x !== it);
      toast(`截图没传上去：${trimDot(friendlyErr(e))}`, true);
    }
    it.up = false;
    if (room === R) {
      drawThumbs(c);
      syncCompose();
    }
  }
  function drawThumbs(c) {
    c.thumbs.hidden = !c.pending.length;
    fill(
      c.thumbs,
      c.pending.map((it) =>
        h(
          'div',
          { class: 'mc-thumb' + (it.up ? ' up' : '') },
          h('img', { src: it.url, alt: '' }),
          it.up ? h('span', { class: 'spin' }) : null,
          h('button', {
            class: 'mc-x',
            type: 'button',
            title: '移除这张截图',
            'aria-label': '移除这张截图',
            text: '×',
            onclick: () => {
              c.pending = c.pending.filter((x) => x !== it);
              drawThumbs(c);
              syncCompose();
            },
          }),
        ),
      ),
    );
  }
  // 拖图进会议室
  let dragN = 0;
  const canDrop = (e) => R?.cmp && phase() === 'open' && [...(e.dataTransfer?.types || [])].includes('Files');
  ui.room.addEventListener('dragenter', (e) => {
    if (!canDrop(e)) return;
    e.preventDefault();
    dragN++;
    ui.drop.hidden = false;
  });
  ui.room.addEventListener('dragover', (e) => {
    if (!canDrop(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  ui.room.addEventListener('dragleave', () => {
    if (dragN && --dragN === 0) ui.drop.hidden = true;
  });
  ui.room.addEventListener('drop', (e) => {
    dragN = 0;
    ui.drop.hidden = true;
    if (!canDrop(e)) return;
    e.preventDefault();
    addImages(e.dataTransfer.files);
    R.cmp.ta.focus();
  });

  // @ 点名：只列台前代表和项目经理
  function onAtInput(c) {
    const pos = c.ta.selectionStart;
    const mm = /@([^\s@，。,.！？!?]{0,10})$/.exec(c.ta.value.slice(0, pos));
    if (!mm) return closeAt(c);
    const items = atCandidates().filter((s) => !mm[1] || s.name.includes(mm[1]));
    if (!items.length) return closeAt(c);
    c.at = { start: pos - mm[0].length, end: pos, items, i: 0 };
    drawAt(c);
  }
  function drawAt(c) {
    fill(
      c.menu,
      h('div', { class: 'mc-at-title', text: '点名谁来回应' }),
      c.at.items.map((s, k) =>
        h(
          'button',
          {
            type: 'button',
            class: 'mc-at-item' + (k === c.at.i ? ' on' : ''),
            role: 'option',
            'aria-selected': String(k === c.at.i),
            onmousedown: (e) => {
              e.preventDefault();
              pickAt(c, k);
            },
          },
          seatAvatar(s.seat),
          h('span', { class: 'n', text: s.name }),
          h('small', { text: s.seat === 'pm' ? '直接向你汇报或小结' : '优先回应你' }),
        ),
      ),
    );
    c.menu.hidden = false;
  }
  function pickAt(c, k) {
    const s = c.at?.items[k];
    if (!s) return;
    const v = c.ta.value;
    const ins = `@${s.name} `;
    c.ta.value = v.slice(0, c.at.start) + ins + v.slice(c.at.end);
    const caret = c.at.start + ins.length;
    closeAt(c);
    c.ta.focus();
    c.ta.setSelectionRange(caret, caret);
    autosize(c);
  }
  function closeAt(c) {
    c.at = null;
    c.menu.hidden = true;
  }

  // ---------- 全部重画（各块自己判断要不要动） ----------
  function drawAll() {
    if (!R) return;
    drawHead();
    drawPaused();
    drawStatus();
    drawSide();
    drawTail();
    drawCompose();
    for (const v of R.live.values()) v.render();
    // 公屏上「没回应」的重试按钮：该不该有、能不能点
    const rt = retryable();
    for (const v of R.views.values()) v.sync?.(rt);
  }

  // ---------- 往期会议 ----------
  async function drawLobby(load) {
    drawHead();
    if (load) {
      if (!M.list) fill(ui.lobby, h('div', { class: 'hs-empty', text: '读取中…' }));
      try {
        const d = await api('/api/meetings');
        M.list = d.meetings || [];
        M.listErr = '';
      } catch (e) {
        M.listErr = friendlyErr(e);
      }
      ui.lobby._sig = null;
    }
    if (inRoom()) return;
    drawHead();
    const list = M.list || [];
    const open = list.filter((x) => x.status !== 'ended');
    const past = list.filter((x) => x.status === 'ended');
    const row = (x) =>
      h(
        'li',
        { class: 'ml-row', tabindex: '0', role: 'button', onclick: () => go({ room: x.id }), onkeydown: (e) => e.key === 'Enter' && go({ room: x.id }) },
        h('div', { class: 'ml-main' }, h('b', { text: x.topic }), h('small', { text: [x.project, whenText(x.started), x.ended ? `用时 ${dur(x.started, x.ended)}` : null].filter(Boolean).join(' · ') })),
        x.status === 'ended' ? h('span', { class: 'pill', text: '已散会' }) : h('span', { class: 'pill meet-st live' }, h('span', { class: 'mdot' }), '开会中'),
      );
    patch(ui.lobby, JSON.stringify([list, M.listErr]), () => [
      open.length
        ? h('ul', { class: 'ml-list' }, open.map(row))
        : h(
            'div',
            { class: 'empty-card ml-empty' },
            h('div', { class: 'empty-faces' }, teamFaces(5)),
            h('h2', { text: '现在没有进行中的紧急会议' }),
            h('p', { text: '遇到拿不准的方向或突发问题，可以把各方代表拉进会议室一起聊。' }),
            h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '发起紧急会议', onclick: () => startDialog() })),
          ),
      M.listErr
        ? h('div', { class: 'hs-empty' }, h('div', { class: 'warn', text: `会议列表读取失败：${M.listErr}` }), h('button', { class: 'btn small', type: 'button', text: '重试', onclick: () => drawLobby(true) }))
        : null,
      past.length ? h('div', { class: 'ml-label', text: '往期会议纪要' }) : null,
      past.length ? h('ul', { class: 'ml-list' }, past.map(row)) : null,
    ]);
  }

  // ---------- 开会弹窗 ----------
  const dlg = { picks: new Set(), extra: [], adding: false };
  function startDialog(project) {
    const f = ui.form;
    f.reset();
    dlgErr('');
    const sel = f.elements.project;
    fill(sel, h('option', { value: '', disabled: true, text: '选择一个项目' }), S.projects.map((p) => h('option', { value: p.name, text: p.name })));
    sel.value = project || (S.projects.some((p) => p.name === current) ? current : '');
    dlg.picks = new Set(SEATS.map((s) => s.seat));
    dlg.extra = [];
    dlg.adding = false;
    drawDlg();
    ui.dlg.showModal();
    setTimeout(() => f.elements.topic.focus(), 30);
  }
  function dlgErr(text) {
    ui.err.textContent = text;
  }
  function drawDlg() {
    const name = ui.form.elements.project.value;
    const p = S.projects.find((x) => x.name === name);
    const opt = (key, nm, sub, role, on, change, must) =>
      h(
        'label',
        { class: 'ms-opt' + (must ? ' must' : '') },
        h('input', {
          type: 'checkbox',
          checked: on,
          disabled: !!must,
          onchange: (e) => {
            dlgErr('');
            change(e);
          },
        }),
        avatar(role),
        h('span', { class: 'ms-t' }, h('b', { text: nm }), h('small', { text: sub })),
      );
    const seatOpt = (s) =>
      opt(s.seat, s.name, s.sub, roleById(seatRoleId(s.seat, p?.type)), s.must || dlg.picks.has(s.seat), (e) => {
        if (e.target.checked) dlg.picks.add(s.seat);
        else dlg.picks.delete(s.seat);
      }, s.must);
    const extraOpt = (x) => {
      const r = roleById(x.id);
      return opt(x.id, r?.name || x.id, firstLine(r?.desc, 36), r, x.on, (e) => {
        x.on = e.target.checked;
      });
    };
    const can = S.roles.filter((r) => !COVERED.has(r.id) && !NO_JOIN.has(r.id) && !r.main && !dlg.extra.some((x) => x.id === r.id));
    fill(
      ui.seats,
      h('div', { class: 'ms-grp', text: '台前发言' }),
      h('div', { class: 'ms-pick' }, SEATS.filter((s) => s.front).map(seatOpt), dlg.extra.map(extraOpt)),
      can.length
        ? h(
            'div',
            { class: 'ms-add' },
            h('button', {
              class: 'link',
              type: 'button',
              text: dlg.adding ? '收起' : '＋ 添加参会职位',
              onclick: () => {
                dlg.adding = !dlg.adding;
                drawDlg();
              },
            }),
            dlg.adding
              ? h(
                  'div',
                  { class: 'ms-chips' },
                  can.map((r) =>
                    h(
                      'button',
                      {
                        class: 'ms-chip',
                        type: 'button',
                        title: r.desc,
                        onclick: () => {
                          dlg.extra.push({ id: r.id, on: true });
                          drawDlg();
                        },
                      },
                      avatar(r),
                      r.name,
                    ),
                  ),
                )
              : null,
          )
        : null,
      h('div', { class: 'ms-grp', text: '后台听会' }),
      h('div', { class: 'ms-pick' }, SEATS.filter((s) => !s.front).map(seatOpt)),
    );
    const running = p?.runningJobs || 0;
    ui.pauseNote.hidden = !running;
    ui.pauseNote.textContent = running ? `开会后会先暂停本项目正在进行的 ${running} 项外派任务，散会后自动接着做。` : '';
    const live = M.open.find((x) => x.project === name);
    ui.exists.hidden = !live;
    fill(
      ui.exists,
      live
        ? [
            h('span', { text: `「${name}」正在开紧急会议，请先回到那场会议，或散会后再开新的。` }),
            h('button', {
              class: 'btn small',
              type: 'button',
              text: '回到会议室',
              onclick: () => {
                ui.dlg.close();
                go({ room: live.id });
              },
            }),
          ]
        : [],
    );
  }
  ui.form.elements.project.addEventListener('change', () => {
    dlgErr('');
    drawDlg();
  });
  ui.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = ui.form.elements;
    const project = f.project.value;
    const topic = f.topic.value.trim();
    if (!project) return dlgErr('请先选一个要讨论的项目');
    if (!topic) return dlgErr('请先写一句这次要聊什么');
    // 席位号和后台一致；从职位表加进台前的，直接传职位号（排在默认台前席后面、后台席前面）
    const picked = (front) => SEATS.filter((s) => s.front === front && (s.must || dlg.picks.has(s.seat))).map((s) => s.seat);
    const extra = dlg.extra.filter((x) => x.on).map((x) => x.id);
    const seats = [...picked(true), ...extra, ...picked(false)];
    if (!picked(true).length && !extra.length) return dlgErr('至少选 1 位台前发言的代表才能开会');
    dlgErr('');
    ui.submit.disabled = true;
    try {
      const meta = await api('/api/meetings', { method: 'POST', body: { project, topic, seats } });
      ui.dlg.close();
      M.open = [meta, ...M.open.filter((x) => x.id !== meta.id)];
      M.openSig = null;
      renderSide();
      renderHead();
      go({ room: meta.id, seed: meta, focus: true });
    } catch (err) {
      dlgErr(`没能开成会议：${trimDot(friendlyErr(err))}。请稍后再试。`);
    } finally {
      ui.submit.disabled = false;
    }
  });

  // ---------- 进出 ----------
  function inRoom() {
    return !!M.want?.room;
  }
  function pickDefault() {
    const o = M.open.find((x) => x.project === current) || M.open[0];
    return o ? { room: o.id } : { lobby: true };
  }
  function go(want) {
    M.want = want;
    if (page !== 'meeting') showPage('meeting');
    else enter();
  }
  // showPage('meeting') 调这个
  function enter() {
    if (!M.want) M.want = pickDefault();
    ui.lobby.hidden = inRoom();
    ui.room.hidden = !inRoom();
    syncSide();
    if (inRoom()) {
      if (R?.id !== M.want.room) loadRoom(M.want.room, M.want.seed);
      else {
        ui.head._sig = null;
        drawAll();
        stickScroll();
        if (R.net === 'fail' || (!R.ac && R.loaded && phase() !== 'ended' && !R.tries)) connect(R);
      }
    } else {
      ui.head._sig = null;
      drawLobby(true);
    }
  }
  function leave() {
    flushReveal();
    if (R?.cmp) closeAt(R.cmp);
  }
  // 每 2 秒的刷新：只重画用到 S 的部分（外派任务名、头像），不请求会议接口
  function update() {
    if (page !== 'meeting' || !R?.meta) return;
    drawPaused();
    drawSide();
    drawTail();
  }
  async function poll() {
    let list;
    try {
      list = (await api('/api/meetings?status=open')).meetings || [];
    } catch {
      list = []; // 后台连不上：不亮点
    }
    M.open = list;
    const sig = JSON.stringify(list.map((x) => [x.id, x.project, x.topic]));
    if (sig === M.openSig) return;
    M.openSig = sig;
    renderSide();
    renderHead();
    if (page === 'meeting' && !inRoom()) drawLobby(true);
  }
  $('meetingBtn').addEventListener('click', () => go(pickDefault()));
  setInterval(() => {
    if (!document.hidden) poll();
  }, POLL_MS);

  views.meeting = {
    enter,
    leave,
    update,
    poll,
    inRoom: () => page === 'meeting' && inRoom(),
    openList: () => M.open,
    openFor: (name) => M.open.find((x) => x.project === name) || null,
    openRoom: (id) => go({ room: id }),
    startDialog,
    // 发言框里还有没发出去的东西（打了字、贴了图，或者正在发：发的时候框先清空了）：
    // app.js 的 hasUnsavedInput 看这个，后台重启时先不自动重新载入，免得这段话和图丢了
    unsent: () => !!(R?.cmp && (R.cmp.sending || R.cmp.pending.length || R.cmp.ta.value.trim())),
    snapshot,
    restore,
  };
})();
