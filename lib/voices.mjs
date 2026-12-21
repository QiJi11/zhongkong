// Mac 通知的文字：外派任务结束时由那个职位自己报，其余通知按发送者报。只管文字，发通知在 lib/core.mjs（macNotify、notifyJob、noticeArgs）。
// 改文案只改下面三张表（VERBS、VOICES、NOTICES），可以整表替换。
//
// 一种情形写成一串句子：从前往后，用第一句「占位都有值」的（比如没有用时就跳过带 {用时} 的那句）；
// 某一格写成 [句子, 句子…]，就从这几句里随机挑一句。占位后面紧跟「。」时，值本身已经以标点结尾就不再加句号。
// 占位：{任务}（任务简称，自动截到 12 个字左右）、{必改}（必改几处）、{用时}（做了多久）、{单号}、{职位}、{分钟}、{比例}、
// {内容}（要批准的内容、要拍板的事，整段不截）、{议题}（截到 18 个字）、{状态}、{小时}、{头条}、{个数}、{时长}（给毫秒数，自动说成「2 小时 5 分」）、
// {对话}（同一项目开着几个主控对话时是哪个对话：桌面软件里的标题，截到 18 个字）。

import { standIn } from './core.mjs';

// 外派任务结束的标题：「<项目> · <职位名><动词>「<任务简称>」」。做完的动词先按职位、再按工作方式，都没有用 done
export const VERBS = {
  roles: { checker: '核完了', cfo: '算完了', ideas: '想好了', copywriter: '写完了', sage: '看完了' },
  modes: { write: '写完了', review: '审完了', read: '查完了' },
  done: '做完了',
  // 按外派任务的来源：智能拆任务做完写「拆好了」
  sources: { 'task-plan': '拆好了' },
  failed: '没做完',
  lost: '中断了',
  stopped: '停下了',
  'needs-human': '动了文件',
};

// 外派任务结束的正文：每个职位自己的口气。情形：done 做完了、write-done 写代码等验收、review-mustfix 审查有必改、
// review-clean 审查没有必改、failed 失败、lost 中断（进程不在了）、stopped 被停下、needs-human 只读的职位动了文件。
// 职位没写到的情形、找不到职位（标题里职位名写「外派任务」）都用 _兜底。
export const VOICES = {
  sage: {
    done: '想透了，建议已提交。',
    failed: '已失败，没能给出建议。',
    lost: '半途已中断，点开看记录。',
    stopped: '已停下，随时再叫我。',
  },
  backend: {
    done: ['搞定了（{用时}）。', '搞定了，结果已提交。'],
    'write-done': '写妥了，就等主控验收。',
    failed: '已失败，没跑通，点开看。',
    lost: '跑到一半已中断，看记录。',
    stopped: '已收工停下，有活再派。',
  },
  reviewer: {
    done: '已把关，结果已提交。',
    'review-mustfix': '拦下{必改}处必改，点开看。',
    'review-clean': '审完了，无必改，可放行。',
    failed: '审查已失败，点开看原因。',
    lost: '没审完已中断，点开看记录。',
    stopped: '审查已停下，暂未放行。',
  },
  ideas: {
    done: '想出新路子了，点开看看！',
    failed: '这回已失败，点开看卡在哪。',
    lost: '想到一半已中断，点开看。',
    stopped: '先收住了，随时接着聊。',
    'needs-human': '误动了文件，请你检查处理。',
  },
  copywriter: {
    done: '写顺了，稿子已提交。',
    failed: '这稿已失败，点开看原因。',
    lost: '写到一半已中断，看记录。',
    stopped: '先搁笔停下，需要再叫我。',
    'needs-human': '我不小心动了文件，请处理。',
  },
  research: {
    done: '查明白了，出处都在里头。',
    failed: '没查成，已失败，点开看。',
    lost: '查到一半已中断，看记录。',
    stopped: '不查了，已停下，随时再派。',
  },
  checker: {
    done: '逐项核完了，结果已提交。',
    failed: '核对已失败，点开看原因。',
    lost: '核到一半已中断，看记录。',
    stopped: '核对已停下，暂未出结论。',
  },
  cfo: {
    done: '账算清了，明细已提交。',
    failed: '没算成已失败，点开看原因。',
    lost: '算到一半已中断，看记录。',
    stopped: '先停下了，要查账再叫我。',
  },
  _兜底: {
    done: '已完成，结果已提交。',
    'write-done': '已写完，等主控验收。',
    'review-mustfix': '审完，有{必改}处必改。',
    'review-clean': '审完，没有必改项。',
    failed: '已失败，点开看原因。',
    lost: '已中断，点开看记录。',
    stopped: '已停下，点开看详情。',
    'needs-human': '动了文件，需要人工处理。',
  },
};

// 其余通知：标题「<项目，没有就写中控> · <发送者>：<title>」。from 写 @main 是主控那个职位、@<职位 id> 是那个职位
// （用职位现在的名字，通知带上它的头像）；其余照写（比如「进度监控」，不带头像）
export const NOTICES = {
  lost: { from: '进度监控', title: '外派任务已中断', body: ['「{任务}」运行进程已退出，外派任务已中断。点开看记录。', '{单号} 进程已退出，已中断。点开看记录。'] },
  stall: { from: '进度监控', title: '主控可能已卡住', body: '主控已 {分钟} 分钟没动静，可能已卡住。去 Claude 桌面软件看一眼。' },
  'approval-wait': { from: '进度监控', title: '主控还在等批准', body: '主控一直在等你批准，请去 Claude 桌面软件处理。' },
  stuck: { from: '进度监控', title: '外派任务已卡住', body: '{职位}的「{任务}」{分钟} 分钟无动静，重来没好。点开看。' },
  'stuck-no-retry': { from: '进度监控', title: '外派任务已卡住', body: '{职位}的「{任务}」{分钟} 分钟无动静，重来没启动。点开看。' },
  context: { from: '@cfo', title: '对话快满了', body: '对话已用{比例}%，快满会压缩丢细节。做完去 Claude 桌面软件新开对话。' },
  approval: { from: '@main', title: '等你批准', body: ['{内容}。去 Claude 桌面软件批准。', '有操作等你批准，去 Claude 桌面软件确认。'] },
  'main-done': { from: '@main', title: '这轮做完了', body: ['「{对话}」这轮活已处理完，去 Claude 桌面软件看结果。', '这轮活已处理完，去 Claude 桌面软件看结果。'] },
  ask: { from: '@main', title: '需要你拍板', body: '{内容}。点开看选项和建议。' },
  meeting: { from: '@main', title: '紧急会议开场', body: '议题「{议题}」，人齐了，点开进会议室。' },
  'meeting-task': { from: '@main', title: '会议任务待落实', body: '「{任务}」已{状态}超 {小时} 小时，点开看看。' },
  daily: { from: '@cfo', title: '日报已出', body: ['{头条}', '点开看报表。'] },
  '7d': { from: '@cfo', title: '最近 7 天报告已出', body: ['{头条}', '点开看报表。'] },
  weekly: { from: '@cfo', title: '周报已出', body: ['{头条}', '点开看报表。'] },
  'freeze-idle': { from: '@main', title: '有任务等你解冻', body: '前面的活已做完，有 {个数} 个任务还冻着，等你解冻才能往下走。' },
  'freeze-quiet': { from: '@main', title: '别忘了还有冻结', body: '任务已冻结 {时长} 没动过，点开看看要不要解冻，免得耽误进度。' },
  'cover-start': { from: '@main', title: '已安排顶班', body: '{职位}额度快用完了，已按预设换人顶班，约 {时长}后还回去。' },
  // 同一家快用完的职位合成一条，只发一次：三个以上写前两个和一共几个（{个数}），一两个直接写名字
  'cover-ask': { from: '@main', title: '额度快用完了', body: ['{职位}等 {个数} 个职位额度已用 {比例}%，要一起换人顶班吗？点开选。', '{职位}额度已用 {比例}%，要换人顶班吗？点开选。'] },
  'cover-end': { from: '@main', title: '顶班结束', body: '{职位}额度恢复了，已换回原来的人。' },
  failover: { from: '@main', title: '有人倒下，已换人顶上', body: '{职位}额度用完了，「{任务}」已换一家接着做，点开看。' },
  'failover-none': { from: '@main', title: '有人倒下，没人能顶', body: '{职位}额度用完了，别家也接不了，「{任务}」先停下。点开看。' },
  'pause-7d': { from: '@main', title: '7 天额度快满了，已暂停派活', body: '{内容}，点开选「继续」后恢复派活。' },
  decide: { from: '@main', title: '已替你决定', body: '已替你决定：{内容}（可以撤回）' },
  health: { from: '中控自查', title: '发现异常', body: '{内容}。点开看原因和修法。' },
  'quiet-summary': { from: '@main', title: '免打扰结束', body: '免打扰期间有 {个数} 条通知没弹出来，点开看总览。' },
};

// 职位找不到时 @ 发送者用的名字
const FROM_FALLBACK = { '@main': '项目经理', '@cfo': '首席财务官' };

// ---------- 下面是怎么用这几张表 ----------

const cut = (s, max) => {
  const chars = Array.from(String(s ?? '').trim());
  return chars.length > max ? chars.slice(0, max).join('') + '…' : chars.join('');
};

// 任务简称：先用任务图里的标题，没有就用派活单；取第一行有内容的，「目标：」这类开头去掉，「任务图改版后台：冻结……」取冒号前，
// 到第一个括号、逗号、句号为止，截到 max 个字
const GENERIC_HEAD = /^(目标|任务|背景|说明|要求|用户原话|派活单)$/;
export function shortTask(text, max = 12) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.replace(/^[\s#>*-]+/, '').trim()).filter(Boolean);
  let s = lines.find((l) => !GENERIC_HEAD.test(l.replace(/[：:]$/, ''))) || '';
  const colon = s.search(/[：:]/);
  if (colon >= 0) {
    const head = s.slice(0, colon).trim();
    s = Array.from(head).length >= 3 && !GENERIC_HEAD.test(head) ? head : s.slice(colon + 1).trim();
  }
  s = s.split(/[（(，,。；;！!？?]/)[0].replace(/[「」『』"“”]/g, '').trim();
  return cut(s, max);
}

// 一段时间（毫秒）说成「12 分钟」「2 小时 5 分」
export function span(ms) {
  if (!(ms >= 0)) return '';
  const min = Math.round(ms / 60000);
  if (min < 1) return '不到 1 分钟';
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时${min % 60 ? ` ${min % 60} 分` : ''}`;
}

const keysOf = (line) => [...line.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]);
const filled = (v) => v != null && String(v).trim() !== '';
const prepare = (vars) => {
  const v = { ...vars };
  if (filled(v.任务)) v.任务 = shortTask(v.任务);
  if (filled(v.议题)) v.议题 = cut(v.议题, 18);
  if (filled(v.对话)) v.对话 = cut(v.对话, 18);
  if (typeof v.时长 === 'number') v.时长 = span(v.时长);
  return v;
};
function fill(line, vars) {
  return line.replace(/\{([^{}]+)\}(。?)/g, (_, k, stop) => {
    const v = String(vars[k]).trim();
    return v + (stop && !/[。.！!？?…]$/.test(v) ? stop : '');
  });
}
function pick(lines, vars, rand) {
  if (lines == null) return null;
  for (const cell of Array.isArray(lines) ? lines : [lines]) {
    const ok = (Array.isArray(cell) ? cell : [cell]).filter((l) => keysOf(l).every((k) => filled(vars[k])));
    if (ok.length) return fill(ok[Math.floor(rand() * ok.length)], vars);
  }
  return null;
}

// 这个职位这种情形的一句话（职位没写到就用 _兜底）
export function voiceLine(roleId, kind, vars = {}, rand = Math.random) {
  const v = prepare(vars);
  return pick(VOICES[roleId]?.[kind], v, rand) ?? pick(VOICES._兜底[kind], v, rand) ?? pick(VOICES._兜底.done, v, rand) ?? '';
}

// 外派任务结束算哪种情形
export function jobKind(job) {
  if (job.status === 'done') {
    if (job.mode === 'review' && typeof job.mustFix === 'number') return job.mustFix ? 'review-mustfix' : 'review-clean';
    return job.mode === 'write' ? 'write-done' : 'done';
  }
  return ['failed', 'lost', 'stopped'].includes(job.status) ? job.status : 'done';
}

function titleVerb(role, mode, kind) {
  if (['done', 'write-done', 'review-mustfix', 'review-clean'].includes(kind)) return (role && VERBS.roles[role.id]) || VERBS.modes[mode] || VERBS.done;
  return VERBS[kind] || VERBS.done;
}

// 外派任务结束的通知：{ title, body, sender }。roles 是现在的职位表；taskTitle 是任务图里的标题；
// files 是只读职位动过的文件清单（needs-human 时整段附在正文后面）。找不到职位的中断改由进度监控报
export function jobNotice(job, kind, { roles = [], taskTitle = null, files = null, rand = Math.random } = {}) {
  kind ||= jobKind(job);
  const role = job.role?.id ? roles.find((r) => r.id === job.role.id) || null : null;
  // 智能拆任务的任务名是「拆任务：原话」：标题取原话，正文直接说拆成了几个
  const plan = job.source === 'task-plan';
  const task = shortTask(plan ? String(taskTitle || job.task).replace(/^拆任务[：:]/, '') : taskTitle || job.task);
  if (!role && !job.coveringFor && kind === 'lost') return notice('lost', { 项目: job.project, 任务: task, 单号: job.id }, roles, rand);
  const seat = role?.name || job.role?.name || '';
  const worker = job.coveringFor ? { id: 'temp', name: standIn(job.kind, roles) } : role;
  const name = job.coveringFor ? (seat ? `${worker.name}（接替${seat}）` : worker.name) : role?.name || '外派任务';
  const ended = job.ended ? Date.parse(job.ended) : Date.now();
  const vars = { 必改: job.mustFix, 用时: span(ended - Date.parse(job.started)) };
  let body = plan && kind === 'done' && job.summary ? job.summary : voiceLine(worker?.id, kind, vars, rand);
  if (kind === 'needs-human' && files?.length) body += '\n' + files.join('\n');
  return {
    title: `${job.project || '中控'} · ${name}${(plan && kind === 'done' && VERBS.sources['task-plan']) || titleVerb(role, job.mode, kind)}${task ? `「${task}」` : ''}`,
    body,
    sender: worker?.id,
  };
}

// 项目经理在哪个软件里说话。上面几张表和别处都照 Claude 写，项目经理换到别家时用 forMainApp 换成那家的名字
const MAIN_APPS = { claude: 'Claude 桌面软件', codex: 'Codex', gemini: 'Antigravity' };
export function forMainApp(text, engine) {
  const app = MAIN_APPS[engine];
  if (!app || engine === 'claude') return text;
  // 英文名后面接中文时补一个空格：「去 Codex 看一眼」
  return String(text).replace(/Claude 桌面软件(?=([\u4e00-\u9fff])?)/g, (_, next) => (next ? app + ' ' : app));
}

// 其余通知：{ title, body, sender }。vars.项目 没有就写「中控」；vars.engine 是出事的那个对话用的哪家，没有就按现在的项目经理算
export function notice(kind, vars = {}, roles = [], rand = Math.random) {
  const n = NOTICES[kind];
  if (!n) throw new Error(`没有这种通知：${kind}`);
  const role = n.from === '@main' ? roles.find((r) => r.main) : n.from.startsWith('@') ? roles.find((r) => r.id === n.from.slice(1)) : null;
  const from = role?.name || FROM_FALLBACK[n.from] || n.from;
  const body = forMainApp(pick(n.body, prepare(vars), rand) ?? '', vars.engine || roles.find((r) => r.main)?.engine);
  return { title: `${vars.项目 || '中控'} · ${from}：${n.title}`, body, sender: role?.id };
}
