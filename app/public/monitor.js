'use strict';
// 三个监控视图（现在、任务图、时间轴）共用的东西：
// 动态（谁什么时候派了什么、交回了什么）、每件任务的进程、实时记录的最后几行、选中的任务在三个视图之间同步。
const MON = { project: null, events: [], fetched: 0, loading: false, sel: null, tails: new Map(), panel: null };

// ---------- 动态 ----------
async function loadFeed(force) {
  const p = currentProject();
  if (!p) return [];
  if (MON.project !== p.name) {
    MON.project = p.name;
    MON.events = [];
    MON.fetched = 0;
    MON.sel = null;
  }
  if (MON.loading || (!force && Date.now() - MON.fetched < 2500)) return MON.events;
  MON.loading = true;
  try {
    const d = await api(`/api/projects/${enc(p.name)}/feed?limit=800`);
    if (MON.project === p.name) {
      MON.events = d.events || [];
      MON.context = d.context || [];
      MON.fetched = Date.now();
    }
  } catch {
    // 后台旧版本没有这个接口时就当没有动态
  } finally {
    MON.loading = false;
  }
  return MON.events;
}

const evTime = (e) => (typeof e.t === 'number' ? e.t : new Date(e.t).getTime());
const roleRef = (ref) => (ref?.id ? roleById(ref.id) || ref : null);
const jobById = (id) => (id ? S.jobs.find((j) => j.id === id) : null) || null;
const TASK_ST = { todo: '待开始', doing: '进行中', review: '待验收', done: '已完成', blocked: '已卡住' };
const KIND_TEXT = { 'claude:consult': '出建议', 'codex:write': '写代码', 'codex:review': '审查', 'codex:read': '调研', 'gemini:plan': '出方案', 'gemini:copy': '看文案', 'gemini:ask': '咨询' };
// 按位子的干活方式说（接替的外派任务是别家坐上来，干的还是这个位子的活）
const MODE_TEXT = { consult: '出建议', write: '写代码', review: '审查', read: '调研', plan: '出方案', copy: '看文案', ask: '咨询' };
const engineText = (e) => S.engines?.[e]?.label || e || '';
// 接手、顶班的人统称小时工：用职位表里 id 为 temp 的那个职位的名字（用户可能改过名），找不到就写「小时工」。app.js、roles.js、now.js 也用
const tempName = () => roleById('temp')?.name || '小时工';
// 「小时工」或「小时工（Antigravity）」：接手的是 Claude Code 只写名字，别家在括号里带上是哪一家
const standIn = (engine) => (engine && engine !== 'claude' ? `${tempName()}（${engineText(engine)}）` : tempName());
const isCover = (j) => !!j?.coveringFor;
// 归属、统计看 seatRole。jobWorker 只用于显示这次干活的人。
const seatRole = (j) => roleRef(j.role) || roleForJob({ kind: j.coveringFor || j.kind, mode: j.mode });
const seatName = (j, engine) => seatRole(j)?.name || j.role?.name || engineText(engine);
function jobWorker(j) {
  if (!isCover(j)) return roleOnEngine(seatRole(j), j.kind);
  const { avatarUrl, faceUrl, crop, color } = roleOnEngine(roleById('temp') || { id: 'temp' }, j.kind);
  return { id: `stand-in:${j.kind}`, name: standIn(j.kind), engine: j.kind, color, avatarUrl, faceUrl, crop };
}
const jobWorkerName = (j) => jobWorker(j)?.name || seatName(j, j.kind);
const coverLabel = (j) => isCover(j) ? `${standIn(j.kind)}顶班` : '';
const coverText = (j) => (isCover(j) ? `接替${seatName(j, j.coveringFor)}` : '');
const coverSuffix = (j) => (isCover(j) ? `（${coverText(j)}）` : '');
function handText(j) {
  if (!isCover(j)) return '';
  const hand = `${seatName(j, j.coveringFor)}的任务由${jobWorkerName(j)}接替`;
  const prev = jobById(j.substituteFor);
  return prev?.quota?.reason ? `${hand}（${engineText(prev.kind)} ${prev.quota.reason}，换${standIn(j.kind)}接着做）` : hand;
}
const eventJob = (e) => jobById(e.job) || e;
const evWorker = (e) => jobWorker(eventJob(e));
const jobKindBase = (j) => j.mode === 'review' && j.round ? `第 ${j.round} 轮审查` : KIND_TEXT[`${j.kind}:${j.mode}`] || MODE_TEXT[j.mode] || '处理任务';
const jobKindText = (j) => jobKindBase(j) + coverSuffix(j);
// 排队的原因：工具停用 / 额度暂停（历史调用记录只带 statusNote、不带 queueReason，排队中时顺带认出来）
function queueText(j) {
  if (j?.queueReason === 'off') return '排队中：工具停用';
  if (!j?.queueReason && j?.status === 'queued' && j.statusNote) return j.statusNote;
  return '排队中：额度暂停';
}
const byText = (by) => (by === 'user' ? '你' : by === 'zk' || by === 'claude' || !by ? '主控' : whoLabel(by));
// 回复待处理时发问的对话怎样（answered 事件的 delivery，lib/secretary.mjs 的 DELIVERY）
const ANSWER_DELIVERY = {
  working: '主控这一轮做完就收到',
  idle: '主控下次说话时收到',
  quiet: '发问的对话很久没动静了，还开着的话下次说话时收到',
  offline: '发问的对话已经关了，没送到',
};

// 句子里已经写了任务号（比如派活单开头就是「t82：…」）：句尾不再重复写「（t82）」
const hasTaskId = (text, id) => !!id && new RegExp(`(^|[^A-Za-z0-9])${id}(?![0-9])`).test(String(text || ''));
// 一条动态 → { who: 职位对象 | 'user' | 'main', to?, text, cls }。不想显示的返回 null。
// 文字里模型和后台写的 Markdown 记号（**、反引号、行首 #）在这里去掉，动态、时间轴、主控最近在做的都用它
function eventLine(e, mainRecent = false) {
  const line = eventLineRaw(e, mainRecent);
  if (line?.text) line.text = plainText(line.text);
  return line;
}
function eventLineRaw(e, mainRecent) {
  const main = mainRole();
  const tid = e.taskId ? `（${e.taskId}）` : '';
  switch (e.event) {
    case 'prompt':
      return { who: 'user', text: `${inMainApp('里')}发了消息` };
    case 'stop':
      return { who: main, text: '已完成本轮处理' };
    case 'start':
      return { who: main, text: '开始了新对话' };
    case 'end':
      return { who: main, text: '对话结束了' };
    case 'compact':
      return { who: main, text: '正在整理对话' };
    case 'resume':
      // 等你批准之后接着往下做：让「等你批准」那一条有个下文。
      // relay：这一轮本来要结束了，中控把你在中控的回复递过去（Stop 钩子拦下），主控接着做
      return { who: main, text: e.relay === 'inbox' ? '收到你在中控的回复，继续工作' : '继续工作了' };
    case 'permission':
      return { who: main, text: `等你批准${e.message ? '：' + firstLine(e.message, 60) : ''}`, cls: 'ask' };
    case 'notification':
      return e.waitKind === 'permission' ? { who: main, text: `等你批准${e.message ? '：' + firstLine(e.message, 60) : ''}`, cls: 'ask' } : null;
    case 'dispatch': {
      const j = eventJob(e);
      const to = evWorker(e);
      const text = j?.title || e.text || '';
      const task = e.round ? `第 ${e.round} 轮审查` : mainRecent ? text : firstLine(text, 70);
      const qTag = e.queued ? `（${queueText(e.queueReason ? e : j)}）` : '';
      const tag = hasTaskId(task, e.taskId) ? '' : tid;
      if (mainRecent) return { who: main, text: `→ ${whoName(to)}${coverSuffix(j)}：${task}${qTag}${tag}` };
      return { who: main, to, text: `${isCover(j) ? coverText(j) + ' · ' : ''}${task}${qTag}${tag}` };
    }
    case 'return': {
      const r = evWorker(e);
      if (e.netRetryNote) return { who: r, text: e.netRetryNote + tid, cls: 'ask' };
      if (jobById(e.job)?.needsHuman) return { who: r, text: `需要人工干预${tid}`, cls: 'bad' };
      if (e.status === 'failed' && jobById(e.job)?.quota) {
        // 主语写原职位（顶班单本身额度用完时也写被顶的职位），额度是哪一家的放在后面
        const j = jobById(e.job);
        return { who: r, text: `${seatName(j, j.coveringFor || j.kind)}的 ${engineText(j.kind)} ${j.quota.reason}，没做完${tid}`, cls: 'bad' };
      }
      if (e.status === 'failed') return { who: r, text: `已失败${tid}`, cls: 'bad' };
      if (e.status === 'lost') return { who: r, text: `已中断${tid}`, cls: 'bad' };
      if (e.status === 'stopped') return { who: r, text: `已停止${tid}`, cls: '' };
      const bits = [];
      if (e.mustFix != null) bits.push(e.mustFix ? `${e.mustFix} 项必改` : '没有必改项');
      if (e.suggestions) bits.push(`${e.suggestions} 条建议`);
      if (e.changes) bits.push(`改了 ${e.changes} 个文件`);
      const res = bits.length ? bits.join('，') : firstLine(plainText(e.summary || ''), 70);
      return { who: r, text: `提交了结果${tid}${res ? '：' + res : ''}`, cls: e.mustFix ? 'bad' : 'good' };
    }
    case 'failover':
      // 有人倒下了：同一个位子换一家接着做（没人能接就先停下，进待处理）
    {
      // 主语是职位，额度是哪一家的放在后面当补充；接手的人写小时工
      // 头像用实际倒下的那一家；文字的主语用原职位（倒下的那一单本身是顶班单时，也写被顶的职位）
      const r = evWorker(e);
      const j = eventJob(e);
      const seat = seatName(j, j.coveringFor || e.from);
      const down = `${seat || engineText(e.from)}的 ${engineText(e.from)} ${e.reason || '额度用完了'}`;
      return e.to
        ? { who: r, text: `${down}，换${standIn(e.to)}接着做${tid}`, cls: 'ask' }
        : { who: r, text: `${down}，其他工具均不可用，已暂停等待${tid}`, cls: 'bad' };
    }
    case 'adopt':
    case 'discard': {
      const name = (evWorker(e)?.name || '') + coverSuffix(eventJob(e));
      return e.event === 'adopt'
        ? { who: main, text: `采纳了${name}的改动${tid}`, cls: 'good' }
        : { who: main, text: `放弃了${name}的改动${tid}` };
    }
    case 'task': {
      const who = e.by === 'user' ? 'user' : main;
      if (e.action === 'plan-added') return { who, text: `用「智能加任务」添加了 ${Object.keys(e.ids || {}).length} 个任务` };
      const title = `${e.taskId}「${mainRecent ? e.title || '' : firstLine(e.title, 30)}」`;
      if (e.action === 'freeze') return { who, text: `冻结了 ${title}`, cls: 'cold' };
      if (e.action === 'unfreeze') return { who, text: `解冻了 ${title}` };
      if (e.action === 'add') return { who, text: `新建了任务 ${title}，交给${whoLabel(e.who)}` };
      if (e.action === 'remove') return { who, text: `删除了任务 ${title}` };
      // 新事件记了这次改了哪些（fields）：没改状态就按实际改动说；旧事件没有 fields，照旧按状态说
      const f = e.fields;
      if (f && !f.includes('status')) {
        if (f.includes('after')) return { who, text: (e.after || []).length ? `${title} 现在要等 ${e.after.join('、')}` : `${title} 不再等别的任务` };
        if (f.includes('who')) return { who, text: `${title} 改交给${whoLabel(e.who)}` };
        return { who, text: `改了 ${title}` };
      }
      if (e.status) return { who, text: `${title} → ${TASK_ST[e.status] || e.status}`, cls: e.status === 'done' ? 'good' : e.status === 'blocked' ? 'bad' : '' };
      return null;
    }
    case 'ask':
      return { who: main, to: 'user', text: mainRecent ? e.title || '' : firstLine(e.title, 80), cls: 'ask' };
    case 'answered':
      if (e.auto) return { who: { name: '中控' }, text: `${e.note || '你做完了，自动确认'}：${firstLine(e.title || '', 60)}`, cls: 'good' };
      // 回复了的（页面上回的 by: 'user'，总秘书代回的 by: 'chief-secretary'）：写上回复和当时能不能送到
      if (e.answer) {
        const who = e.by === 'chief-secretary' ? roleById('chief-secretary') || { name: '总秘书' } : 'user';
        const sent = ANSWER_DELIVERY[e.delivery];
        return { who, text: `回复了「${firstLine(e.title || '', 40)}」：${firstLine(e.answer, 60)}${sent ? `（${sent}）` : ''}`, cls: e.delivery === 'offline' ? 'bad' : 'good' };
      }
      return { who: 'user', text: `处理了：${firstLine(e.title || '', 60)}`, cls: 'good' };
    case 'decision': {
      const lv = e.level === 'big' ? '大决定' : '小决定';
      const what = firstLine(e.what || '', 80);
      if (e.action === 'revert') return { who: 'user', text: `撤回了${lv}：${what}`, cls: 'ask' };
      return { who: main, text: `做了${lv}：${what}`, cls: e.level === 'big' ? 'ask' : '' };
    }
    case 'project':
      if (e.action === 'register') return { who: { name: '中控' }, text: e.text || `已自动接入项目：${e.project || ''}`, cls: 'good' };
      return null;
    case 'watchdog': {
      // 进度监控（代码里叫 watchdog）：外派任务的事件带着那一项的职位；主控对话、进程退出的没有，算在「进度监控」名下
      const who = (e.job ? evWorker(e) : roleRef(e.role)) || { name: '进度监控' };
      const why = e.reason ? firstLine(e.reason, 90) : '';
      if (e.action === 'retry') return { who, text: `超时后自动重试了一次${why ? `（${why}）` : ''}`, cls: 'bad' };
      if (e.action === 'report') return { who, text: `检测到异常并已报告给你${why ? '：' + why : ''}`, cls: 'bad' };
      if (e.action === 'remind' && e.kind === 'freeze') return { who, text: `已提醒你解冻${why ? '：' + why : ''}`, cls: 'ask' };
      if (e.action === 'remind') return { who, text: '长时间等待批准，已再次提醒你', cls: 'ask' };
      return null;
    }
    case 'report': {
      // 首席财务官出的日报、最近 7 天报告、旧周报（不属于哪个项目，只在「记录 → 事件日志」里看得到）。id 是那一天或起始日的 YYYY-MM-DD
      const who = roleById('cfo') || main;
      const [y, m, d] = String(e.id || '').split('-').map(Number);
      if (!d) return null;
      const end = new Date(y, m - 1, d + 6);
      const multi = e.kind === '7d' || e.kind === 'weekly';
      const when = multi ? `${m}月${d}日–${end.getMonth() + 1}月${end.getDate()}日` : `${m}月${d}日`;
      const name = e.kind === '7d' ? '最近 7 天报告' : e.kind === 'weekly' ? '周报' : '日报';
      if (e.status === 'done') return { who, text: `已生成 ${when} ${name}${e.headline ? '：' + firstLine(e.headline, 60) : ''}`, cls: 'good' };
      if (e.status === 'closed') return { who, text: `${when} 休市，无业务用量` };
      if (e.status === 'text-failed') return { who, text: `${when} ${name}的文字解读生成失败，已保留数据图表`, cls: 'bad' };
      return null;
    }
    default:
      return null;
  }
}

// 动态列表（新的在上）。连着几条一样的只留一条
function feedItems(events, n, include, describe = eventLine) {
  const out = [];
  for (let i = events.length - 1; i >= 0 && out.length < n; i--) {
    const e = events[i];
    if (include && !include(e)) continue;
    const line = describe(e);
    if (!line) continue;
    const prev = out[out.length - 1];
    if (prev && prev.e.job === e.job && prev.line.text === line.text && (prev.line.who === line.who || (e.job && prev.e.event === e.event)) && Math.abs(evTime(prev.e) - evTime(e)) < 60000) continue;
    out.push({ e, line });
  }
  return out;
}
const whoAv = (who, cls = '') => (who === 'user' ? avatar('user', cls) : avatar(who, cls));
const whoName = (who) => (who === 'user' ? '你' : who?.main ? '主控' : who?.name || '');
const hhmm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

function feedList(items, { empty = '暂无动态' } = {}) {
  if (!items.length) return h('div', { class: 'hud-empty', text: empty });
  return h(
    'ul',
    { class: 'feed' },
    items.map(({ e, line }) =>
      h(
        'li',
        { class: (line.cls || '') + (e.taskId ? ' clickable' : ''), title: new Date(evTime(e)).toLocaleString('zh-CN'), onclick: e.taskId ? () => openProcess(e.taskId) : null },
        h('span', { class: 'when', text: hhmm(evTime(e)) }),
        whoAv(line.who),
        h('span', { class: 'txt' }, h('b', { text: whoName(line.who) }), line.to ? h('span', { class: 'arrow', text: ' → ' }) : null, line.to ? h('b', { text: whoName(line.to) }) : null, '：', line.text),
      ),
    ),
  );
}

// ---------- 任务和派出去的活 ----------
function taskJobs(t) {
  const ids = new Set(t.jobs || []);
  return S.jobs.filter((j) => j.project === T.project && (j.taskId === t.id || ids.has(j.id))).sort((a, b) => String(a.started).localeCompare(String(b.started)));
}
// 主控兼任的 Claude Code 职位（工作方式是「主控处理」）；后台顾问（比如大贤者）是派出去跑的，不算
const isClaudeWho = (who) => who !== 'user' && roleForWho(who)?.mode === 'self';
// 小时工、秘书、总秘书也跑在 Claude Code 上，但不是主控本人：他们手上的活单独算
const HELPER_ROLES = new Set(['temp', 'secretary', 'chief-secretary']);
const isHelperWho = (who) => HELPER_ROLES.has(roleForWho(who)?.id);
const isMainHat = (who) => isClaudeWho(who) && !isHelperWho(who);
// 主控这会儿在做的那件事：主控自己名下进行中的、最近动过的那个；没有就看小时工、秘书名下的（主控兼任它们时也是在这个对话里做）
function pickDoing(tasks) {
  const latest = (pick) => tasks.filter((t) => t.status === 'doing' && pick(t.who)).sort((a, b) => String(b.updated).localeCompare(String(a.updated)))[0];
  return latest(isMainHat) || latest(isHelperWho) || null;
}
// session 给了：只看这个对话认领的（任务上的 session 对得上）。没给：只有一个对话开着时照旧看全部；
// 开着两个及以上时，被某个在线对话认领的归那个对话，这里只看没认领的（没有 session，或认领它的对话已经不在线）
function mainDoing(tasks, session) {
  if (session) return pickDoing(tasks.filter((t) => t.session === session));
  const p = currentProject();
  if (!multiSession(p)) return pickDoing(tasks);
  return pickDoing(tasks.filter((t) => !sessionOf(p, t.session)));
}
// 任务卡上「正在干的那一步」：任务号 → 那一步。只有一个对话时放在主控最近在做的那张卡上；
// 开着两个及以上对话时，每个在干活的对话在它认领的那张卡上写它自己的那一步
function liveActions(tasks) {
  const p = currentProject();
  const out = new Map();
  if (!multiSession(p)) {
    const act = mainAction(p);
    const t = act ? mainDoing(tasks) : null;
    if (t) out.set(t.id, act);
    return out;
  }
  for (const s of projectSessions(p)) {
    const t = s.state === 'working' && s.action?.text ? mainDoing(tasks, s.session) : null;
    if (t && !out.has(t.id)) out.set(t.id, s.action.text);
  }
  return out;
}
// 进行中、被某个在线对话认领的任务是哪个对话的（只有一个对话开着时不标，给 null）
function taskSession(t) {
  const p = currentProject();
  return t.status === 'doing' && t.session && multiSession(p) ? sessionOf(p, t.session) : null;
}

// 只排未完成的任务。正在处理的放在第 0 步，可以直接开始的放在第 1 步。
function taskLevels(tasks) {
  const byId = new Map(tasks.filter((t) => t.status !== 'done').map((t) => [t.id, t]));
  const level = new Map();
  const stack = new Set();
  const visit = (t) => {
    if (level.has(t.id)) return level.get(t.id);
    if (stack.has(t.id)) return 0;
    stack.add(t.id);
    let L = 0;
    if (t.status === 'todo') {
      L = 1;
      for (const d of t.after || []) if (byId.has(d)) L = Math.max(L, 2, visit(byId.get(d)) + 1);
    }
    stack.delete(t.id);
    level.set(t.id, L);
    return L;
  };
  byId.forEach(visit);
  return level;
}
const taskNum = (t) => parseInt(String(t.id || '').slice(1), 10) || 0;
function taskOrder(tasks, level = taskLevels(tasks)) {
  const priority = (t) => t.status === 'blocked' ? 0 : t.status === 'review' ? 1 : t.who === 'user' ? 2 : 3;
  return tasks.filter((t) => level.has(t.id)).sort((a, b) =>
    level.get(a.id) - level.get(b.id) || priority(a) - priority(b) || taskNum(a) - taskNum(b));
}
// 冻结：frozen 是你直接冻结的，waitFor 是上游有冻结、要等它们解冻的（只对待开始的任务算数）
const isFrozen = (t) => !!t.frozen;
const thawWait = (t) => (t.status === 'todo' && !t.frozen && t.waitFor?.length ? t.waitFor : null);
const thawText = (ids) => `等 ${ids.join('、')} 解冻`;
// 前置都做完了、自己还没开始、也没被冻结的
const isReady = (t) => t.status === 'todo' && !t.frozen && !t.waitFor?.length && (t.after || []).every((d) => T.tasks.find((x) => x.id === d)?.status === 'done');
// 雪花小图标（冻结）
const SNOW_D = (() => {
  let d = '';
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 3) * i - Math.PI / 2;
    const [ux, uy] = [Math.cos(a), Math.sin(a)];
    const p = (r, s) => `${(6 + ux * r - uy * s).toFixed(2)} ${(6 + uy * r + ux * s).toFixed(2)}`;
    d += `M6 6L${p(5, 0)}M${p(2.5, 1.5)}L${p(3.8, 0)}L${p(2.5, -1.5)}`;
  }
  return d;
})();
function snowIcon(cls = 'snow') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = `<path d="${SNOW_D}" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>`;
  return svg;
}
// 卡片、面板上的冻结标记：图标加文字，不只靠颜色
function freezeTag(t) {
  if (isFrozen(t)) return h('span', { class: 'fz', title: '主控不会开始，点开卡片可解冻' }, snowIcon(), '已冻结');
  const w = thawWait(t);
  return w ? h('span', { class: 'fz wait', title: thawText(w) }, snowIcon(), thawText(w)) : null;
}

// 主控这会儿在干嘛（后台从对话记录里读出的一句话）
function mainAction(p) {
  return p?.state === 'working' && p.mainAction?.text ? p.mainAction.text : '';
}

// ---------- 实时记录的最后几行 ----------
async function loadTail(jobId) {
  const c = MON.tails.get(jobId) || { raw: '', next: 0, at: 0 };
  if (Date.now() - c.at < 2500) return c;
  c.at = Date.now();
  MON.tails.set(jobId, c);
  try {
    const more = await api(`/api/jobs/${enc(jobId)}/log?from=${c.next}`);
    c.raw = (c.raw + more.text).slice(-200000);
    c.next = more.next;
  } catch {}
  return c;
}
// 把实时记录的最后几行画进 box；读回来后原地更新，不重画整页
function paintTail(box, c) {
  const n = Number(box.dataset.n) || 3;
  const lines = prettyLog(c.raw)
    .filter(([cls]) => cls === 'say' || cls === 'cmd' || cls === 'file' || cls === 'err')
    .slice(-n)
    .map(([cls, text]) => h('div', { class: cls, text: firstLine(text, 140) }));
  fill(box, lines.length ? lines : [h('div', { class: 'meta', text: '刚开始，还没有记录' })]);
}
function tailBox(jobId, n = 3) {
  const box = h('div', { class: 'logbox', 'data-tail': jobId, 'data-n': String(n) });
  const cached = MON.tails.get(jobId);
  if (cached) paintTail(box, cached);
  else box.append(h('div', { class: 'meta', text: '读取中…' }));
  loadTail(jobId).then((c) => paintTail(box, c));
  return box;
}
function refreshTails(scope) {
  scope.querySelectorAll('[data-tail]').forEach((box) => loadTail(box.dataset.tail).then((c) => box.isConnected && paintTail(box, c)));
}

// ---------- 一件任务的进程 ----------
function processSteps(t) {
  const steps = [];
  const main = mainRole();
  for (const j of taskJobs(t)) {
    const name = jobWorkerName(j);
    const start = new Date(j.started).getTime();
    steps.push({ t: start, cls: 'done', what: `${j.parent ? '接着让' : '派给'}${name}${coverSuffix(j)}：${jobKindBase(j)}` });
    if (j.status === 'queued') {
      steps.push({ t: start, cls: 'warn', what: `${name} · ${queueText(j)}`, job: j });
      continue;
    }
    if (j.status === 'running') {
      steps.push({ t: start, cls: 'doing', what: `${name}在${jobKindBase(j)}`, clock: j.started, job: j, live: true });
      continue;
    }
    const end = j.ended ? new Date(j.ended).getTime() : start;
    if (networkNote(j)) {
      steps.push({ t: end, cls: 'warn', what: `${name}：${j.statusNote}`, job: j });
      continue;
    }
    const bits = [];
    if (j.mustFix != null) bits.push(j.mustFix ? `${j.mustFix} 项必改` : '没有必改项');
    if (j.suggestions) bits.push(`${j.suggestions} 条建议`);
    if (j.changes) bits.push(`改了 ${j.changes.length} 个文件`);
    const bad = j.status === 'failed' || j.status === 'lost' || !!j.needsHuman;
    steps.push({
      t: end,
      cls: bad || j.mustFix ? 'warn' : 'done',
      what: j.needsHuman ? `${name}的外派任务需要人工干预` : j.quota ? `${seatName(j, j.coveringFor || j.kind)}的 ${engineText(j.kind)} ${j.quota.reason}，${j.substitutedBy ? `换${standIn(jobById(j.substitutedBy)?.kind)}接着做` : '其他工具均不可用，已暂停等待'}` : j.status === 'failed' ? `${name}的外派任务已失败` : j.status === 'lost' ? `${name}的外派任务已中断` : j.status === 'stopped' ? `${name}已停止` : `${name}提交了结果`,
      span: [start, end],
      res: bits.length ? bits.join('，') : j.summary ? firstLine(plainText(j.summary), 90) : '',
      bad: bad || !!j.mustFix,
      job: j,
    });
    if (j.outcome) {
      const ev = MON.events.find((e) => (e.event === 'adopt' || e.event === 'discard') && e.job === j.id);
      steps.push({ t: ev ? evTime(ev) : null, cls: j.outcome === 'adopted' ? 'done' : '', what: j.outcome === 'adopted' ? `${main?.name || '主控'}采纳了改动` : `${main?.name || '主控'}放弃了这份改动` });
    }
  }
  // 任务图上的状态变化（谁标的）、冻结和解冻
  for (const e of MON.events) {
    if (e.event !== 'task' || e.taskId !== t.id) continue;
    if (e.action === 'freeze' || e.action === 'unfreeze') {
      steps.push({ t: evTime(e), cls: '', what: `${byText(e.by)}${e.action === 'freeze' ? '冻结了这个任务' : '解冻了这个任务'}` });
      continue;
    }
    if (!e.status || e.action === 'add') continue;
    if (e.fields && !e.fields.includes('status')) continue; // 拉线、改描述这类不算状态变化
    if (e.by === 'zk') continue; // 派活和交回自动改的状态，上面已经有了
    steps.push({ t: evTime(e), cls: e.status === 'done' ? 'done' : '', what: `${byText(e.by)}将状态改为「${TASK_ST[e.status] || e.status}」` });
  }
  // 采纳、放弃的事件可能已经不在动态里（t 为空）：留在它那一单后面，不参与排序
  steps.forEach((s, i) => (s.i = i));
  steps.sort((a, b) => (a.t ?? b.t ?? 0) - (b.t ?? a.t ?? 0) || a.i - b.i);
  if (t.status !== 'done') {
    const wait = (t.after || []).filter((d) => T.tasks.find((x) => x.id === d)?.status !== 'done');
    if (t.status === 'review') steps.push({ cls: 'next', what: '待验收' });
    else if (t.status === 'todo' && isFrozen(t)) steps.push({ cls: 'next frozen', what: '已冻结：主控不会开始，只有你能在任务图里解冻' });
    else if (t.status === 'todo' && thawWait(t)) steps.push({ cls: 'next frozen', what: thawText(thawWait(t)) });
    else if (t.status === 'todo') steps.push({ cls: 'next', what: wait.length ? `等 ${wait.join('、')} 做完` : '可以开始了' });
    else if (t.status === 'doing' && isClaudeWho(t.who)) {
      const act = liveActions(T.tasks).get(t.id) || '';
      const s = taskSession(t);
      steps.push({ cls: 'doing', what: `${whoLabel(t.who)}在做${s ? `（${sessionLabel(s, 16)}）` : ''}`, res: act ? `正在：${act}` : '' });
    } else if (t.status === 'blocked') steps.push({ cls: 'warn', what: '已卡住', res: t.note || '', bad: true });
  }
  return steps;
}

function processView(t) {
  const steps = processSteps(t);
  if (!steps.length) return h('div', { class: 'hud-empty', text: '还没开始' });
  return h(
    'ul',
    { class: 'proc' },
    steps.map((s) => {
      const when = s.span ? `${hhmm(s.span[0])}–${hhmm(s.span[1])} · ${dur(new Date(s.span[0]).toISOString(), new Date(s.span[1]).toISOString())}` : s.t ? hhmm(s.t) : '';
      const acts = [];
      if (s.job && !s.live) acts.push(h('button', { class: 'link', type: 'button', text: s.job.status === 'queued' ? '看详情' : s.job.changes || s.job.diffFile ? '看改动和结果' : '看结果', onclick: () => openJob(s.job.id) }));
      if (s.live) acts.push(h('button', { class: 'link', type: 'button', text: '看实时记录', onclick: () => openJob(s.job.id) }));
      return h(
        'li',
        { class: s.cls || '' },
        h('span', { class: 'mk' }),
        when || s.clock ? h('span', { class: 'when' }, when, s.clock ? h('span', { 'data-since': s.clock, text: `已耗时 ${dur(s.clock)}` }) : null) : null,
        h('span', { class: 'what', text: s.what }),
        s.res ? h('span', { class: 'res' + (s.bad ? ' bad' : ''), text: s.res }) : null,
        acts.length ? h('span', { class: 'acts' }, acts) : null,
        s.live ? tailBox(s.job.id, 3) : null,
      );
    }),
  );
}

// 交给你的任务：做完了自己标（当前进展的「待你处理」和进程面板里都有）
function userDoneBtn(project, t) {
  const btn = h('button', {
    class: 'btn small',
    type: 'button',
    text: '标为已完成',
    onclick: async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      try {
        await api(`/api/projects/${enc(project)}/tasks/${enc(t.id)}`, { method: 'POST', body: { status: 'done' } });
        toast(`已把 ${t.id} 标为已完成`);
        await refresh();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    },
  });
  return btn;
}

// ---------- 选中同步 + 进程面板（现在、时间轴用；任务图有自己的面板） ----------
function monSelect(id) {
  MON.sel = id;
  for (const v of Object.values(views)) v.selected?.(id);
}

function openProcess(taskId) {
  if (view === 'flow') return views.flow?.focus?.(taskId);
  const t = T.tasks.find((x) => x.id === taskId);
  if (!t) return;
  monSelect(taskId);
  MON.panel = { kind: 'task', id: taskId };
  renderMonPanel();
}
function openFeedPanel() {
  MON.panel = { kind: 'feed' };
  renderMonPanel();
}
function closeMonPanel() {
  MON.panel = null;
  $('monPanel').hidden = true;
}
function renderMonPanel() {
  const panel = $('monPanel');
  const m = MON.panel;
  if (!m) return (panel.hidden = true);
  if (m.kind === 'feed') {
    fill(
      panel,
      h('div', { class: 'mp-head' }, h('h3', { text: '全部动态' }), h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeMonPanel })),
      feedList(feedItems(MON.events, 200)),
    );
    panel.hidden = false;
    return;
  }
  const t = T.tasks.find((x) => x.id === m.id);
  if (!t) return closeMonPanel();
  fill(
    panel,
    h('div', { class: 'mp-head' }, h('h3', { text: t.title }), h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: closeMonPanel })),
    h('div', { class: 'mp-meta' }, whoAvatar(t.who), h('span', { text: whoLabel(t.who) }), h('span', { class: `st-chip st-${t.status}`, text: TASK_ST[t.status] || t.status }), freezeTag(t), h('code', { text: t.id }), t.after?.length ? h('span', { text: `等待 ${t.after.join('、')}` }) : null),
    t.note ? h('div', { class: 'mp-note', text: t.note }) : null,
    h('div', { class: 'block-title', text: '进程' }),
    processView(t),
    h(
      'div',
      { class: 'mp-acts' },
      t.who === 'user' && t.status !== 'done' ? userDoneBtn(T.project, t) : null,
      h('button', { class: 'btn small', type: 'button', text: '在任务图里看', onclick: () => (closeMonPanel(), showView('flow'), views.flow?.focus?.(t.id)) }),
    ),
  );
  panel.hidden = false;
}

// 跑着的计时每秒跳一下
setInterval(() => {
  document.querySelectorAll('[data-since]').forEach((el) => (el.textContent = `已耗时 ${dur(el.dataset.since)}`));
  document.querySelectorAll('[data-clock]').forEach((el) => (el.textContent = dur(el.dataset.clock)));
}, 1000);
