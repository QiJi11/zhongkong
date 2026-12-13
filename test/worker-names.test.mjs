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
  run("Object.assign(S, { jobs, roles, engines: { codex: { label: 'Codex' }, gemini: { label: 'Gemini' } } }); T.project = project.name; MON.events = events;");
  return run;
}

test('接替只看 coveringFor，实际工作的人、接替的位子和换人原因分开显示', () => {
  const run = page([cover, original]);
  assert.notEqual(run('jobWorker(jobs[0]).id'), 'temp');
  assert.equal(run('jobWorker(jobs[0]).engine'), 'gemini');
  assert.equal(run('seatRole(jobs[0]).id'), 'backend');
  assert.equal(run('jobWorkerName(jobs[0]) + coverText(jobs[0])'), '替班（Gemini）接替后端大师');
  assert.equal(run('jobKindText(jobs[0])'), '写代码（接替后端大师）');
  assert.equal(run('handText(jobs[0])'), '后端大师的活外派给替班（Gemini）（Codex 额度用完了，换替班（Gemini）接着做）');
  assert.equal(run("handText({ ...jobs[0], substituteFor: null, kind: 'claude' })"), '后端大师的活外派给替班');
  assert.equal(run('jobWorkerName({ ...jobs[0], coveringFor: null })'), '后端大师');
  assert.equal(run('memberStatus(roles[1], project).text'), '空闲');
  assert.equal(run('memberStatus(roles[0], project).cls'), 'busy');
  assert.match(run('memberStatus(roles[0], project).text'), /^替班（Gemini）顶班 · 核对结果 · /);
  run("jobs[1].status = 'running'");
  assert.match(run('memberStatus(roles[0], project).text'), /^2 项外派任务 · 替班（Gemini）顶班/);
  assert.equal(run('memberStatus(roles[1], project).cls'), '');
});

test('派活、提交、采纳和任务进程使用实际干活的人，旧事件保留原来的人', () => {
  const run = page([cover, { ...original }]);
  assert.equal(run("eventLine({ event: 'dispatch', job: 'b', text: '核对结果' }).text"), '接替后端大师 · 核对结果');
  assert.equal(run("eventLine({ event: 'dispatch', job: 'b', text: '核对结果' }, true).text"), '→ 替班（Gemini）（接替后端大师）：核对结果');
  assert.equal(run("eventLine({ event: 'return', job: 'b' }).who.name"), '替班（Gemini）');
  assert.equal(run("eventLine({ event: 'return', role: roles[0] }).who.id"), 'backend');
  assert.equal(run("eventLine({ event: 'adopt', job: 'b' }).text"), '采纳了替班（Gemini）（接替后端大师）的改动');
  const process = () => run("processSteps({ id: 't20', status: 'done' }).map(s => s.what)").join('\n');
  assert.match(process(), /派给替班（Gemini）（接替后端大师）：写代码/);
  assert.match(process(), /替班（Gemini）在写代码/);
  run("jobs[0] = { ...jobs[0], status: 'failed', quota: { reason: '周期额度用完了' } }");
  assert.match(process(), /替班（Gemini）的 Gemini 周期额度用完了/);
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
  assert.equal(n.title, '甲 · 替班（Gemini）（接替后端大师）写完了「核对结果」');
  assert.equal(n.sender, 'temp');
});

test('动态、任务进程和外派记录保留网络重试时间，接替时显示小时工身份', () => {
  const note = '网络断了，第 2 次自动重试（约 09:03）';
  const run = page([{ ...cover, status: 'failed', networkError: true, retrying: true, netRetryAt: 1, statusNote: note }]);
  assert.equal(run('jobStatus(jobs[0]).text'), note);
  assert.equal(run("eventLine({ event: 'return', job: 'b', netRetryNote: jobs[0].statusNote }).text"), note);
  assert.equal(run("eventLine({ event: 'return', job: 'b', netRetryNote: jobs[0].statusNote }).who.name"), '替班（Gemini）');
  assert.ok(run("processSteps({ id: 't20' }).map(s => s.what)").some(s => s.includes('替班') && s.includes(note)));
  assert.equal(run("dispatchCards(jobs).running[0].j.id"), 'b');
});

test('工单详情按整条链的轮数确认返工，断网续做直接发送 keepRound', async () => {
  for (const networkError of [true, false]) {
    const run = page([{ ...original, sessionId: '外派会话', followRound: 1, networkError }]);
    await run(`
      let sendResume, submitted, confirmations = 0;
      globalThis.clearTimeout = avatar = fill = refresh = () => {};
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
    assert.equal(sub.name, '小时工（Gemini）');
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

// 跑实际成员弹窗，替换 DOM、实时日志和定位用的浏览器接口。
function memberPage(jobs) {
  const run = page(jobs);
  run(`
    S.roles = [roles[0], { ...roles[1], mode: 'self', name: '小时工' }];
    S.projects = [project]; current = project.name;
    S.engines.claude = { label: 'Claude' };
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
  `);
  run(readFileSync(new URL('../app/public/member.js', import.meta.url), 'utf8'));
  return (id) => JSON.parse(run(`window.openMember('${id}'); JSON.stringify(pop.children.slice(1))`))
    .map((section) => JSON.stringify(section.children));
}

test('成员弹窗的在做和最近提交归原职位，小时工保留自己名下的任务，顶班统计只算当前项目', () => {
  const open = memberPage([cover, { ...cover, id: 'c', status: 'done', ended: minutesAgo(1) },
    { ...cover, id: 'd', kind: 'claude', status: 'done', ended: minutesAgo(2) },
    { ...cover, id: 'e', project: '乙' }, original]);
  const [work, , recent] = open('backend');
  assert.match(work, /小时工（Gemini）顶班/);
  assert.match(work, /核对结果/);
  assert.match(recent, /小时工（Gemini）顶班/);
  assert.match(recent, /小时工顶班/);
  const [ownWork, stats, ownRecent] = open('temp');
  assert.match(ownWork, /主控分担/);
  assert.match(ownRecent, /整理说明/);
  assert.doesNotMatch(ownWork + ownRecent, /核对结果|顶班|接替/);
  assert.match(stats, /本项目最近 4 单里顶班 3 次（Gemini 2、Claude 1）/);
  assert.doesNotMatch(memberPage([original])('temp')[1], /顶班 \d+ 次/);
});
