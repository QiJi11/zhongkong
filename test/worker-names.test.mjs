import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  assert.equal(run('jobWorker(jobs[0]).id'), 'temp');
  assert.equal(run('jobWorkerName(jobs[0]) + coverText(jobs[0])'), '替班（Gemini）接替后端大师');
  assert.equal(run('jobKindText(jobs[0])'), '写代码（接替后端大师）');
  assert.equal(run('handText(jobs[0])'), '后端大师的活外派给替班（Gemini）（Codex 额度用完了，换替班（Gemini）接着做）');
  assert.equal(run("handText({ ...jobs[0], substituteFor: null, kind: 'claude' })"), '后端大师的活外派给替班');
  assert.equal(run('jobWorkerName({ ...jobs[0], coveringFor: null })'), '后端大师');
  assert.match(run('memberStatus(roles[1], project).text'), /^接替后端大师 · 核对结果 · /);
  assert.equal(run('memberStatus(roles[1], project).cls'), 'busy');
  assert.equal(run('memberStatus(roles[0], project).cls'), 'handed');
  assert.equal(run('memberStatus(roles[0], project).text'), '活外派给替班（Gemini） · 核对结果');
  run("jobs.push({ ...jobs[0], id: 'c' })");
  assert.match(run('memberStatus(roles[1], project).text'), /^2 项外派任务/);
  run("jobs[1].status = 'running'");
  assert.equal(run('memberStatus(roles[0], project).job.id'), 'a');
});

test('派活、提交、采纳和任务进程使用实际干活的人，旧事件保留原来的人', () => {
  const run = page([cover, { ...original }]);
  assert.equal(run("eventLine({ event: 'dispatch', job: 'b', text: '核对结果' }).text"), '接替后端大师 · 核对结果');
  assert.equal(run("eventLine({ event: 'dispatch', job: 'b', text: '核对结果' }, true).text"), '→ 替班（Gemini）（接替后端大师）：核对结果');
  assert.equal(run("eventLine({ event: 'return', job: 'b' }).who.id"), 'temp');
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
  assert.equal(n.title, '甲 · 替班（接替后端大师）写完了「核对结果」');
  assert.equal(n.sender, 'temp');
});

test('动态、任务进程和外派记录保留网络重试时间，接替时显示小时工身份', () => {
  const note = '网络断了，第 2 次自动重试（约 09:03）';
  const run = page([{ ...cover, status: 'failed', networkError: true, retrying: true, netRetryAt: 1, statusNote: note }]);
  assert.equal(run('jobStatus(jobs[0]).text'), note);
  assert.equal(run("eventLine({ event: 'return', job: 'b', netRetryNote: jobs[0].statusNote }).text"), note);
  assert.equal(run("eventLine({ event: 'return', job: 'b', netRetryNote: jobs[0].statusNote }).who.id"), 'temp');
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
