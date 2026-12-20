import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { api, fixture } from './fixture.mjs';
import { roleFace } from '../lib/notify.mjs';
import vm from 'node:vm';
import { jobNotice } from '../lib/voices.mjs';

const backend = { id: 'backend', name: '后端大师', engine: 'codex', mode: 'write' };
const temp = { id: 'temp', name: '替班', engine: 'claude' };
const roles = [backend, temp];
const project = { name: '甲', state: 'idle' };
const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const original = { id: 'a', role: backend, project: '甲', taskId: 't20', title: '核对结果', kind: 'codex', mode: 'write', status: 'failed', started: minutesAgo(8), ended: minutesAgo(5), quota: { reason: '额度用完了' } };
const cover = { ...original, id: 'b', kind: 'gemini', coveringFor: 'codex', substituteFor: 'a', status: 'running', started: minutesAgo(4), ended: null, quota: null };

function page(jobs, events = []) {
  const element = { addEventListener() {}, elements: { folder: { addEventListener() {} } } };
  const ctx = vm.createContext({
    document: { querySelector: () => element, getElementById: () => element, querySelectorAll: () => [], addEventListener() {} },
    navigator: { userAgent: '' }, localStorage: { getItem: () => null }, window: { addEventListener() {} }, setInterval() {},
    jobs: structuredClone(jobs), roles, project, events,
  });
  const run = (source) => vm.runInContext(source, ctx);
  for (const file of ['app.js', 'monitor.js', 'now.js']) {
    run(readFileSync(new URL('../app/public/' + file, import.meta.url), 'utf8'));
  }
  run("Object.assign(S, { jobs, roles, engines: { codex: { label: 'Codex' }, gemini: { label: 'Antigravity' } } }); T.project = project.name; MON.events = events;");
  return run;
}

test('接替只看 coveringFor，实际工作的人、接替的位子和换人原因分开显示', () => {
  const run = page([cover, original]);
  assert.notEqual(run('jobWorker(jobs[0]).id'), 'temp');
  assert.equal(run('jobWorker(jobs[0]).engine'), 'gemini');
  assert.equal(run('seatRole(jobs[0]).id'), 'backend');
  assert.equal(run('jobWorkerName(jobs[0]) + coverText(jobs[0])'), '替班（Antigravity）接替后端大师');
  assert.equal(run('jobKindText(jobs[0])'), '写代码（接替后端大师）');
  assert.equal(run('handText(jobs[0])'), '后端大师的任务由替班（Antigravity）接替（Codex 额度用完了，换替班（Antigravity）接着做）');
  assert.equal(run("handText({ ...jobs[0], substituteFor: null, kind: 'claude' })"), '后端大师的任务由替班接替');
  assert.equal(run('jobWorkerName({ ...jobs[0], coveringFor: null })'), '后端大师');
  assert.equal(run('memberStatus(roles[1], project).text'), '空闲');
  assert.equal(run('memberStatus(roles[0], project).cls'), 'busy');
  assert.match(run('memberStatus(roles[0], project).text'), /^替班（Antigravity）顶班 · 核对结果 · /);
  run("jobs[1].status = 'running'");
  assert.match(run('memberStatus(roles[0], project).text'), /^2 项外派任务 · 替班（Antigravity）顶班/);
  assert.equal(run('memberStatus(roles[1], project).cls'), '');
});

test('派活、提交、采纳和任务进程使用实际干活的人，旧事件保留原来的人', () => {
  const run = page([cover, { ...original }]);
  assert.equal(run("eventLine({ event: 'dispatch', job: 'b', text: '核对结果' }).text"), '接替后端大师 · 核对结果');
  assert.equal(run("eventLine({ event: 'dispatch', job: 'b', text: '核对结果' }, true).text"), '→ 替班（Antigravity）（接替后端大师）：核对结果');
  assert.equal(run("eventLine({ event: 'return', job: 'b' }).who.name"), '替班（Antigravity）');
  assert.equal(run("eventLine({ event: 'return', role: roles[0] }).who.id"), 'backend');
  assert.equal(run("eventLine({ event: 'adopt', job: 'b' }).text"), '采纳了替班（Antigravity）（接替后端大师）的改动');
  const process = () => run("processSteps({ id: 't20', status: 'done' }).map(s => s.what)").join('\n');
  assert.match(process(), /派给替班（Antigravity）（接替后端大师）：写代码/);
  assert.match(process(), /替班（Antigravity）在写代码/);
  run("jobs[0] = { ...jobs[0], status: 'failed', quota: { reason: '周期额度用完了' } }");
  // 顶班单本身额度用完：主语写被顶的原职位，额度是哪一家的放在后面
  assert.match(process(), /后端大师的 Antigravity 周期额度用完了，其他工具均不可用，已暂停等待/);
  assert.equal(run("eventLine({ event: 'return', job: 'b', status: 'failed' }).text"), '后端大师的 Antigravity 周期额度用完了，没做完');
});

test('派活单开头已经写了任务号时，动态句尾不再重复；动态里的 Markdown 记号去掉', () => {
  const run = page([cover, original]);
  assert.equal(run("eventLine({ event: 'dispatch', job: 'x', text: 't82：出方案', taskId: 't82' }, true).text"), '→ ：t82：出方案');
  assert.equal(run("eventLine({ event: 'dispatch', job: 'x', text: '出方案', taskId: 't82' }, true).text"), '→ ：出方案（t82）');
  assert.equal(run("eventLine({ event: 'dispatch', job: 'x', text: 't8 和 t82 一起看', taskId: 't820' }, true).text"), '→ ：t8 和 t82 一起看（t820）');
  assert.equal(run("eventLine({ event: 'ask', title: '## 要不要改用 **SQLite**？看 `db.js`' }).text"), '要不要改用 SQLite？看 db.js');
});

test('实时记录的简洁视图：三家的工具调用写成同一种中文说法，英文工具名和 Markdown 记号不露出来', () => {
  const run = page([]);
  const log = [
    '# 2026-12-16T03:00:00.000Z 运行：agy',
    JSON.stringify({ step_update: { step_index: 1, tool_name: 'read_file', state: 'DONE', tool_info: { parameters: { AbsolutePath: '/x/app/public/app.js' } } } }),
    JSON.stringify({ step_update: { step_index: 2, tool_name: 'grep_search', state: 'ERROR', tool_info: { parameters: { Query: 'inboxPanel' } } } }),
    JSON.stringify({ step_update: { step_type: 'agent_response', text_delta: '## 结论\n改用 **新写法**，见 `app.js`' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: "bash -lc 'node --test'", exit_code: 1 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: '/x/a.js' }, { path: '/x/b.css' }] } }),
    JSON.stringify({ type: 'turn.failed', error: {} }),
    JSON.stringify({ type: 'some.unknown_event' }),
    JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '先看 `now.js`' }, { type: 'tool_use', id: 'u1', name: 'Read', input: { file_path: '/x/now.js' } }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u2', name: 'Edit', input: { file_path: '/x/style.css' } }, { type: 'tool_use', id: 'u3', name: 'Bash', input: { command: 'ls' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u2', is_error: true, content: 'File has not been read yet' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', duration_ms: 61000 }),
  ].join('\n');
  const rows = JSON.parse(run(`JSON.stringify(prettyLog(${JSON.stringify(log)}))`));
  const text = rows.map(([, t]) => t).join('\n');
  assert.deepEqual(rows.filter(([cls]) => cls !== 'meta'), [
    ['cmd', '看 app.js'],
    ['err', '搜 inboxPanel（出错）'],
    ['say', '结论\n改用 新写法，见 app.js'],
    ['cmd', '运行命令（没成功）'],
    ['file', '改 a.js、b.css'],
    ['err', '执行出错（可切到「原始日志」查看详情）'],
    ['say', '先看 now.js'],
    ['cmd', '看 now.js'],
    ['cmd', '改 style.css'],
    ['cmd', '运行命令'],
    ['err', '改 style.css（出错）：File has not been read yet'],
  ]);
  assert.doesNotMatch(text, /read_file|grep_search|command_execution|some\.unknown_event|\*\*|`|##/);
  assert.match(text, /会话开始：Opus 5\.5/);
  assert.match(text, /结束：已完成，61 秒/);
});

test('最近六小时按接力关联合并，进行中的链只列在进行中，同任务的独立外派分开', () => {
  const jobs = [
    { ...cover, id: 'd', parent: 'c', substituteFor: null },
    { ...cover, id: 'c', status: 'failed', substituteFor: 'b' },
    { ...cover, id: 'b', substituteFor: null, status: 'failed' },
    { ...original, substitutedBy: 'b', started: minutesAgo(500), ended: minutesAgo(490) },
    { ...original, id: 'retry', status: 'done' },
    { ...original, id: 'independent', retriedBy: 'retry' },
    { ...original, id: 'expired', started: minutesAgo(500), ended: minutesAgo(361) },
  ];
  const run = page(jobs);
  assert.equal(run("dispatchCards(jobs).running.map(x => x.j.id + '/' + x.count).join()"), 'd/4');
  assert.equal(run("dispatchCards(jobs).recent.map(x => x.j.id + '/' + x.count).join()"), 'retry/2');
  run("jobs[0].status = 'done'; jobs[0].ended = new Date().toISOString()");
  assert.equal(run("dispatchCards(jobs).recent.map(x => x.j.id + '/' + x.count).join()"), 'd/4,retry/2');
});

test('现在页过滤日常对话，全部动态保留；接替任务的结束通知也换发送者', () => {
  const events = ['start', 'prompt', 'stop', 'resume', 'end', 'dispatch', 'permission'].map((event, t) => ({ event, t, role: backend }));
  const run = page([], events);
  assert.equal(run("feedItems(events, 20, importantEvent).map(x => x.e.event).join()"), 'permission,dispatch');
  assert.equal(run('feedItems(events, 20).length'), events.length);
  const n = jobNotice({ ...cover, status: 'done', task: '核对结果' }, undefined, { roles });
  assert.equal(n.title, '甲 · 替班（Antigravity）（接替后端大师）写完了「核对结果」');
  assert.equal(n.sender, 'temp');
});

test('动态、任务进程和外派记录保留网络重试时间，接替时显示小时工身份', () => {
  const note = '网络断了，第 2 次自动重试（约 09:03）';
  const run = page([{ ...cover, status: 'failed', networkError: true, retrying: true, netRetryAt: 1, statusNote: note }]);
  assert.equal(run('jobStatus(jobs[0]).text'), note);
  assert.equal(run("eventLine({ event: 'return', job: 'b', netRetryNote: jobs[0].statusNote }).text"), note);
  assert.equal(run("eventLine({ event: 'return', job: 'b', netRetryNote: jobs[0].statusNote }).who.name"), '替班（Antigravity）');
  assert.ok(run("processSteps({ id: 't20' }).map(s => s.what)").some(s => s.includes('替班') && s.includes(note)));
  assert.equal(run("dispatchCards(jobs).running[0].j.id"), 'b');
});

test('工单详情按整条链的轮数确认返工，断网续做直接发送 keepRound', async () => {
  for (const networkError of [true, false]) {
    const run = page([{ ...original, sessionId: '外派会话', followRound: 1, networkError }]);
    await run(`
      let sendResume, submitted, confirmations = 0;
      globalThis.clearTimeout = globalThis.mdView = avatar = fill = refresh = () => {};
      h = (tag, attrs = {}) => {
        if (tag === 'button' && attrs.text === '发送') sendResume = attrs.onclick;
        return { value: '继续' };
      };
      confirmDlg = async () => { confirmations++; return true; };
      api = async (url, opts) => {
        if (url.endsWith('/resume')) submitted = opts.body;
        else if (url.includes('/log?')) return { text: '', next: 0 };
        else return { job: jobs[0], maxFollowRound: 2 };
      };
      openJobId = jobs[0].id;
      renderJobDetail()
    `);
    await run('sendResume()');
    assert.equal(run('confirmations'), networkError ? 0 : 1);
    assert.deepEqual({ ...run('submitted') }, networkError ? { text: '继续', keepRound: true } : { text: '继续', force: true });
  }
});

test('动态、换人预览、侧边栏和通知按实际工具选图，顶班用小时工图，临时换家用原职位图', async (t) => {
  const f = await fixture(t);
  const dir = path.join(f.home, 'avatars');
  mkdirSync(dir);
  const files = {
    'ai-gemini.webp': { engine: 'gemini', face: [145, 48, 12] },
    'ai-claude-temp.webp': {}, 'ai-chatgpt-backend.webp': {},
  };
  f.C.writeJSON(path.join(dir, 'library.json'), files);
  for (const file of Object.keys(files)) writeFileSync(path.join(dir, file), file);
  f.C.saveJob(cover);
  f.C.saveJob({ ...cover, id: 'gm-override', coveringFor: undefined, engineOverride: true });
  const request = await api(f);
  const run = page([]);
  const check = async (tempFile, backendFile) => {
    const { roles, roleAvatars, avatarLibrary, jobs } = (await request('/api/state')).body;
    run(`Object.assign(S, ${JSON.stringify({ roles, roleAvatars, avatarLibrary, jobs })})`);
    const sub = run("eventLine({ event: 'dispatch', job: 'b' }).to");
    assert.equal(sub.name, '小时工（Antigravity）');
    assert.equal(sub.faceUrl, '/avatars/' + tempFile);
    assert.equal(run("jobWorker({ ...jobById('b'), kind: 'claude' }).faceUrl"), '/avatars/ai-claude-temp.webp');
    const worker = run("eventLine({ event: 'return', job: 'gm-override' }).who");
    assert.equal(worker.name, '后端大师');
    assert.equal(worker.faceUrl, '/avatars/' + backendFile);
    assert.equal(run("roleOnEngine(roleById('backend'), 'gemini').faceUrl"), worker.faceUrl);
    assert.equal(run("roleById('backend').faceUrl"), '/avatars/ai-chatgpt-backend.webp');
    assert.equal(run("roleById('temp').faceUrl"), '/avatars/ai-claude-temp.webp');
    const side = (await request('/api/sidebar')).body.working;
    for (const [id, sender, person] of [['b', 'temp', sub], ['gm-override', 'backend', worker]]) {
      const row = side.find((x) => x.id === id);
      assert.equal(row.roleId, 'backend');
      assert.equal(row.face.url, person.faceUrl);
      const face = roleFace(sender, f.home, 'gemini');
      assert.equal(path.basename(face.file), path.basename(person.faceUrl));
      assert.deepEqual(face.crop, row.face.crop);
    }
  };
  await check('ai-gemini.webp', 'ai-gemini.webp');
  writeFileSync(path.join(dir, 'ai-gemini-temp.webp'), 'temp');
  writeFileSync(path.join(dir, 'ai-gemini-backend.webp'), 'backend');
  await check('ai-gemini-temp.webp', 'ai-gemini-backend.webp');
  run("Object.assign(roleById('backend'), { customAvatar: true, faceUrl: '/avatars/role-own.png' })");
  assert.equal(run("jobWorker(jobById('gm-override')).faceUrl"), '/avatars/role-own.png');
});

// 跑实际成员弹窗，替换 DOM、实时日志和定位用的浏览器接口。setup：在页面里再改几样数据（职位、项目、任务、额度）
function memberPage(jobs, initPage = 'project', setup = '') {
  const run = page(jobs);
  run(`
    page = ${JSON.stringify(initPage)};
    S.roles = [roles[0], { ...roles[1], mode: 'self', name: '小时工' }];
    S.projects = [project, { name: '乙', state: 'idle' }]; current = project.name;
    S.engines.claude = { label: 'Claude Code' };
    const CSS = { escape: x => x }, innerHeight = 800;
    class ResizeObserver { observe() {} }
    const MutationObserver = ResizeObserver;
    const element = {
      classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, contains: () => false,
      getClientRects: () => [1], getBoundingClientRect: () => ({}), focus() {}, hidden: true,
      replaceChildren(...kids) { this.children = kids; }
    };
    document.querySelector = document.getElementById = () => element;
    let pop;
    document.body = { append(el) { pop = el; } };
    h = (tag, attrs, ...children) => ({ ...element, tag, attrs, children, style: {}, dataset: {} });
    avatar = tailBox = refreshTails = () => null;
    T.tasks = [{ id: 't9', who: 'temp', status: 'doing', title: '主控分担' },
      { id: 't8', who: 'temp', status: 'done', title: '整理说明', updated: new Date().toISOString() }];
    ${setup}
  `);
  run(readFileSync(new URL('../app/public/member.js', import.meta.url), 'utf8'));
  const open = (id) => JSON.parse(run(`window.openMember('${id}'); JSON.stringify(pop.children.slice(1))`))
    .map((section) => JSON.stringify(section.children));
  return Object.assign(open, { run });
}

// 点开一个成员，把右栏那一行（memberStatus）和弹窗放在一起：label 是弹窗的状态标签；
// work 是「在做」里的每一行，写成 [对话标题, 项目/任务号]（没有的那一半不写）；idle 是「在做」写着「现在空闲」。
// 顺带核对定下的规矩：右栏写什么状态，标签就写什么状态；右栏写工作中，「在做」就不能是空的
function compare({ run }, id) {
  const seen = JSON.parse(run(`
    (() => {
      const nodes = (el) => [el, ...(el.children || []).flat(9).filter((x) => x && typeof x === 'object').flatMap(nodes)];
      const has = (cls) => (n) => (n.attrs?.class || '').split(' ').includes(cls);
      const line = memberStatus(roleById('${id}'), hudAll() ? null : currentProject(), hudAll());
      window.openMember('${id}');
      const [head, work] = pop.children;
      return JSON.stringify({
        cls: line.cls,
        line: line.text,
        label: nodes(head).find(has('pill2')).attrs.text,
        work: nodes(work).filter(has('member-work')).map((row) => [
          ...nodes(row).filter((n) => n.tag === 'b').map((n) => n.attrs.text),
          ...nodes(row).filter(has('member-title')).map((n) => n.dataset.project + '/' + n.attrs['data-id']),
        ]),
        idle: nodes(work).some((n) => n.attrs?.text === '现在空闲'),
      });
    })()
  `));
  if (seen.cls === 'busy') {
    assert.equal(seen.label, '工作中', `右栏写「${seen.line}」`);
    assert.ok(seen.work.length, `右栏写「${seen.line}」，「在做」不能是空的`);
  } else assert.ok(seen.line.includes(seen.label), `右栏写「${seen.line}」，弹窗写「${seen.label}」`);
  assert.equal(seen.idle, !seen.work.length);
  return seen;
}
const later = Date.now() + 3600000;
const mainSeat = { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true };
// 总览读过的各项目任务：/api/overview 的任务带项目名，不带 session
const overviewDoing = (...tasks) => `views.overview = { tasks: () => (${JSON.stringify({ blocked: [], doing: tasks, done: [] })}) };`;

test('成员弹窗的在做和最近提交归原职位，小时工保留自己名下的任务，顶班统计只算当前项目', () => {
  const open = memberPage([cover, { ...cover, id: 'c', status: 'done', ended: minutesAgo(1) },
    { ...cover, id: 'd', kind: 'claude', status: 'done', ended: minutesAgo(2) },
    { ...cover, id: 'e', project: '乙' }, original]);
  const [work, , recent] = open('backend');
  assert.match(work, /小时工（Antigravity）顶班/);
  assert.match(work, /核对结果/);
  assert.match(recent, /小时工（Antigravity）顶班/);
  assert.match(recent, /小时工顶班/);
  const [ownWork, stats, ownRecent] = open('temp');
  assert.match(ownWork, /主控分担/);
  assert.match(ownRecent, /整理说明/);
  assert.doesNotMatch(ownWork + ownRecent, /核对结果|顶班|接替/);
  assert.match(stats, /本项目最近 4 次外派中顶班 3 次（Claude Code 1、Antigravity 2）/);
  assert.doesNotMatch(memberPage([original])('temp')[1], /顶班 \d+ 次/);
});

test('全局页成员弹窗按全部项目汇总，外派带项目名且顶班统计不限本项目', () => {
  const open = memberPage([cover, { ...cover, id: 'c', status: 'done', ended: minutesAgo(1) },
    { ...cover, id: 'd', kind: 'claude', status: 'done', ended: minutesAgo(2) },
    { ...cover, id: 'e', project: '乙', taskId: 't30', title: '修导航' }, original], 'overview');
  const [work] = open('backend');
  assert.match(work, /甲 · /);
  assert.match(work, /乙 · /);
  assert.match(work, /修导航/);
  const [, stats] = open('temp');
  assert.match(stats, /最近 5 次外派中顶班 4 次（Claude Code 1、Antigravity 3）/);
  assert.doesNotMatch(stats, /本项目/);
});

test('全局页成员弹窗：排队中的职位写排队原因，不写「等你批准」「额度用完」；别的状态也和右栏写的一样', () => {
  const queued = { ...original, id: 'q', project: '乙', taskId: 't31', title: '修导航', status: 'queued', queueReason: 'pause', ended: null, quota: null };
  const cooling = `S.cooldowns = { codex: { until: ${later} } };`;
  const wait = compare(memberPage([queued], 'overview', overviewDoing() + cooling), 'backend');
  assert.equal(wait.line, '乙 · 排队中：额度暂停 · 修导航');
  assert.deepEqual([wait.cls, wait.label, wait.work], ['needs', '排队中：额度暂停', []]);
  const off = compare(memberPage([{ ...queued, queueReason: 'off' }], 'overview', overviewDoing() + 'S.enginesOff = { codex: {} };'), 'backend');
  assert.equal(off.label, '排队中：工具停用');

  // 其余几种状态逐个核对一遍（compare 里比对）。onlyA：加上主控这个职位，只有甲一个项目、任务图是空的
  const onlyA = (p) => `S.roles = [${JSON.stringify(mainSeat)}, ...S.roles]; S.projects = [${JSON.stringify({ name: '甲', ...p })}]; T.tasks = [];`;
  for (const [id, label, setup, where = 'overview'] of [
    ['backend', '空闲', ''],
    ['backend', '额度用完', cooling],
    ['backend', 'Codex 已停用', 'S.enginesOff = { codex: {} };'],
    ['backend', '顶班中', `S.covers = { backend: { engine: 'gemini', until: ${later} } };`],
    ['backend', '已暂停派活', `S.pauses = { codex: { paused: true, window: '5h', pct: 92, resetAt: ${later} } };`],
    ['backend', '额度快用完', `S.lowQuota = { codex: { used: 88, resetsAt: ${later} } };`],
    ['pm', '等你批准', onlyA({ state: 'working', approvals: [{ since: minutesAgo(1), message: '运行命令' }] })],
    ['pm', '工作中', onlyA({ state: 'working' })],
    ['pm', '空闲', onlyA({ state: 'idle' })],
    ['pm', '未运行', onlyA({ state: 'off' })],
    ['pm', '未运行', onlyA({ state: 'off' }), 'project'],
  ]) assert.equal(compare(memberPage([], where, overviewDoing() + setup), id).label, label);
});

test('全局页成员弹窗：后端大师名下有进行中任务、没有外派在跑时，「在做」列出这件任务；有外派或小时工在做的不重复', () => {
  const task = { project: '乙', id: 't20', title: '核对结果', who: 'backend', status: 'doing', updated: minutesAgo(5) };
  const own = { project: '甲', id: 't9', title: '主控分担', who: 'temp', status: 'doing', updated: minutesAgo(3) };
  // 外派断网等重试：任务还是进行中，那一项外派已经是失败
  const open = memberPage([{ ...original, project: '乙' }], 'overview', overviewDoing(task, own));
  const alone = compare(open, 'backend');
  assert.deepEqual([alone.cls, alone.line], ['busy', '乙 · 在做：核对结果']);
  assert.deepEqual(alone.work, [['乙/t20']]);
  assert.deepEqual(compare(open, 'temp').work, [['甲/t9']], '小时工自己名下的只列一次');
  // 外派正在做这件任务：只在外派那一段列一次
  const running = compare(memberPage([{ ...cover, project: '乙' }], 'overview', overviewDoing(task, own)), 'backend');
  assert.match(running.line, /^乙 · 小时工（Antigravity）顶班 · 核对结果/);
  assert.deepEqual(running.work, [['乙/t20']]);
});

test('全局页成员弹窗：主控在别的项目有进行中任务时「在做」里看得到，对话关了也不写「现在空闲」，对不上是哪个对话时单列一行', () => {
  const nav = { project: '乙', id: 't5', title: '改导航', who: 'pm', status: 'doing', updated: minutesAgo(6) };
  const layout = { project: '甲', id: 't7', title: '排总览', who: 'pm', status: 'doing', updated: minutesAgo(2) };
  const talk = (id, title, state) => ({ session: id, short: id, title, state, since: minutesAgo(2) });
  // 当前项目是甲：a、b 是甲、乙两个项目的状态，mine 是甲的任务图（带 session）
  const open = (a, b, { mine = [], doing = [nav] } = {}) => compare(memberPage([], 'overview', `
    S.roles = [${JSON.stringify(mainSeat)}, ...S.roles];
    S.projects = ${JSON.stringify([{ name: '甲', ...a }, { name: '乙', ...b }])};
    T.tasks = ${JSON.stringify(mine)};
    ${overviewDoing(...doing)}
  `), 'pm');

  // 乙开着一个对话：任务挂在这个对话上
  const single = open({ state: 'off' }, { state: 'working', sessions: [talk('s-1', '导航', 'working')] });
  assert.equal(single.line, '乙 · 在做：改导航');
  assert.deepEqual(single.work, [['乙 · 导航', '乙/t5']]);

  // 乙的对话关了：没有对话卡可挂，单独列一行
  const closed = open({ state: 'off' }, { state: 'off' });
  assert.deepEqual([closed.cls, closed.line], ['busy', '乙 · 在做：改导航']);
  assert.deepEqual(closed.work, [['乙/t5']]);

  // 乙开着两个对话：任务不带 session，不硬配到某一个上，单独列一行
  const two = open({ state: 'off' }, { state: 'working', sessions: [talk('s-1', '导航', 'working'), talk('s-2', '文案', 'idle')] });
  assert.deepEqual(two.work, [['乙 · 导航'], ['乙 · 文案'], ['乙/t5']]);

  // 当前项目甲开着两个对话：任务带 session，挂在认领它的那个上，不再单列；乙按自己开着几个对话算，不受甲影响
  const both = open(
    { state: 'working', sessions: [talk('s-3', '接口', 'idle'), talk('s-4', '总览', 'working')] },
    { state: 'working', sessions: [talk('s-1', '导航', 'working')] },
    { mine: [{ ...layout, session: 's-4' }], doing: [layout, nav] },
  );
  assert.equal(both.line, '2 个项目工作中');
  assert.deepEqual(both.work, [['甲 · 接口'], ['甲 · 总览', '甲/t7'], ['乙 · 导航', '乙/t5']]);
});
