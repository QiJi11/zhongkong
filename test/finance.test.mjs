import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { platformName } from '../lib/platform.mjs';
import { api, fixture, lines, until, writeCommand } from './fixture.mjs';

const at = (day, hour = 0, minute = 0) => +new Date(2025, 5, day, hour, minute);
const iso = (ms) => new Date(ms).toISOString();
const user = (timestamp, content) => ({ type: 'user', timestamp, message: { content } });
const assistant = (timestamp, id, input_tokens, output_tokens, cache_read_input_tokens = 0, cache_creation_input_tokens = 0, thinking_tokens = 0) =>
  ({ type: 'assistant', timestamp, message: { id, usage: { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
    output_tokens_details: { thinking_tokens } } } });
const cfo = { mood: '平稳', mood_reason: '总用量为 10。', highlights: { overall: '用量为 10。', by_time: '早上有用量。', by_role: '主控完成。',
  by_project: '来自甲。', quota: null }, tips: [], joke_angle: { data_point: '主控用量为 10。', direction: '财务官早收工。' } };
const copy = { mood: '平稳', headline: '主控用得很稳', joke: '财务官可以收起算盘了。', captions: { by_time: '早上开工。', by_role: '主控完成。',
  by_project: '来自甲。', quota: null }, tips: [] };

async function setup(t) {
  const f = await fixture(t);
  const module = (name) => import(pathToFileURL(path.join(f.home, 'lib', name + '.mjs')));
  return { ...f, ...await module('finance'), ...await module('finance-data'), ...await module('finance-text') };
}
function transcript(f, session, project, ...rows) {
  const file = path.join(f.root, session + '.jsonl');
  fs.writeFileSync(file, lines(...rows));
  f.C.appendEvent({ event: 'start', session, project, transcript: file, t: rows[0].timestamp });
  return file;
}
function job(f, id, kind, project, role, started, ended, more, ...log) {
  f.C.saveJob({ id, kind, task: id, project, role: { id: role, name: role }, started: iso(started), ended: iso(ended), status: 'done', ...more });
  if (log.length) fs.writeFileSync(f.C.jobLog(id), lines(...log));
}

test('四种来源跨小时和跨期对账，历史编号、白花、两家额度和周报七桶', async (t) => {
  const f = await setup(t);
  f.config({ claude: { contextWindow: 100 } });
  const sid = 'aaaaaaaa-1111', sid2 = 'bbbbbbbb-2222';
  const msg = assistant(at(2, 1), 'a2', 5, 5, 75);
  const file = transcript(f, sid, '甲', user(at(1, 23), '问甲'), assistant(at(1, 23, 59), 'prev', 7, 2),
    assistant(at(2), 'a1', 10, 4, 3, 2, 1), msg, msg, { type: 'system', subtype: 'compact_boundary', timestamp: at(2, 1, 1) },
    { ...assistant(at(2, 1), 'side', 200, 300), isSidechain: true });
  transcript(f, sid2, '乙', user(at(2), '问乙'), assistant(at(2, 0, 4), 'b1', 4, 6), assistant(at(2, 2), 'b2', 20, 7),
    assistant(at(3), 'next', 47, 3));
  const subdir = path.join(file.slice(0, -6), 'subagents');
  fs.mkdirSync(subdir, { recursive: true });
  const side = { ...assistant(at(2, 1), 's1', 3, 6, 2, 1), isSidechain: true };
  fs.writeFileSync(path.join(subdir, 'agent-1.jsonl'), lines(side, side));
  const cx = (timestamp, input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens) =>
    ({ type: 'turn.completed', timestamp, usage: { input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens } });
  job(f, 'cx-fail', 'codex', '甲', '后端', at(1, 23), at(2, 3), { status: 'failed', context: { used: 80, window: 100 } },
    cx(at(2, 1), 60, 40, 14, 4), cx(at(2, 3), 8, 2, 4, 1));
  const gm = (step_index, timestamp, input_tokens, cache_read_tokens, output_tokens) => ({ step_update: {
    step_index, timestamp, step_type: 'agent_response', state: 'DONE', usage: { input_tokens, cache_read_tokens, output_tokens, thinking_tokens: 2 } } });
  const gm2 = gm(2, at(2, 2), 8, 20, 7); // Antigravity 读缓存可以多于本步的新输入
  job(f, 'gm-retry', 'gemini', null, '文案', at(2, 1), at(2, 3), { status: 'stopped', retriedBy: 'gm-new' },
    gm(1, undefined, 16, 6, 5), gm2, gm2, { event: 'result', result: { usage: { input_tokens: 90000 } } });
  job(f, 'cc-advisor', 'claude', '乙', '顾问', at(2, 3), at(2, 5), {},
    assistant(at(2, 4), 'cc1', 8, 6, 5, 2), assistant(at(2, 5), 'cc2', 6, 2, 3),
    { type: 'result', usage: { input_tokens: 20, cache_creation_input_tokens: 2, cache_read_input_tokens: 8, output_tokens: 8 } });
  job(f, 'cx-lost', 'codex', null, '审查', at(2, 7), at(2, 7), { status: 'lost', usage: { input: 9, cached: 1, output: 1 } });
  const meeting = path.join(f.C.STATE, 'meetings', 'mt-0602-060000-aabb');
  fs.mkdirSync(meeting, { recursive: true });
  f.C.writeJSON(path.join(meeting, 'meta.json'), { started: iso(at(2, 6)), ended: iso(at(3)), project: '乙', seats: [
    { engine: 'codex', calls: 2, usage: { input: 28, cached: 8, output: 8 } },
    { engine: 'gemini', calls: 1, usage: { input: 10, cached: 7, output: 3, thinking: 1 } }] });
  fs.mkdirSync(f.financeDir);
  const labels = { shortLabel: '5 小时', longLabel: '7 天' };
  const snapshot = { at: at(2, 0, 30), short: 25, long: 49, shortResetsAt: at(2, 5), longResetsAt: at(9), ...labels };
  fs.writeFileSync(f.quotaFile, lines({ t: at(2), claude: { five: 65, seven: 15 }, codex: { short: 99, long: 99, ...labels } }, // 旧采样没有数据时间：不画
    { t: at(2, 1), claude: null, codex: { ...snapshot, at: at(1, 23, 50), short: 10 } }, // 数据时间在前一天
    { t: at(2, 2), claude: null, codex: snapshot }, { t: at(2, 3), claude: null, codex: snapshot }, // 同一份快照只画一次
    { t: at(2, 5), claude: { five: 23, seven: 19 }, codex: null },
    { t: at(2, 6), claude: null, codex: { ...snapshot, at: at(2, 5, 30), short: 90, long: 60, longLabel: '每周' } }, // 5 小时窗口已过重置时间
    { t: at(3), claude: { five: 100, seven: 100 } }));

  const r = f.computeReport('daily', at(2));
  assert.deepEqual(r.numbers, { total: 233, cached: 172, cacheRate: 172 / 327, prevTotal: 9, ctxHigh: 2, compacted: 1,
    waste: 89, wasteCount: 3, calls: 15, financeTotal: 0 });
  const hours = [[26, 0, 0], [20, 34, 21], [27, 0, 15], [6, 10, 0], [16, 0, 0], [8, 0, 0], [0, 28, 13], [0, 9, 0]];
  assert.deepEqual(r.series, Array.from({ length: 24 }, (_, h) => {
    const [claude, codex, gemini] = hours[h] || [0, 0, 0];
    return { t: at(2, h), claude, codex, gemini };
  }));
  const roles = [['pm', '项目经理', 'claude', 63], ['后端', '后端', 'codex', 44], ['meeting', '紧急会议', null, 41],
    ['文案', '文案', 'gemini', 36], ['顾问', '顾问', 'claude', 30], ['subtask', '子任务', 'claude', 10], ['审查', '审查', 'codex', 9]];
  assert.deepEqual(r.byRole, roles.map(([id, name, engine, total]) => ({ id, name, engine, total })));
  assert.deepEqual(r.byProject, [{ name: '乙', total: 108 }, { name: '甲', total: 80 }, { name: null, total: 45 }]);
  const topJob = (ref, total, engine, role) => ({ ref, kind: 'job', label: ref, total, engine, role });
  const turn = (session, label, total) => ({ ref: 'cl-' + session.slice(0, 8) + '-1', kind: 'turn', session, turn: 1, label, total, engine: 'claude', role: 'pm' });
  assert.deepEqual(r.top, [topJob('cx-fail', 44, 'codex', '后端'), turn(sid2, '问乙', 37), topJob('gm-retry', 36, 'gemini', '文案'),
    topJob('cc-advisor', 30, 'claude', '顾问'), turn(sid, '问甲', 26)]);
  assert.deepEqual(r.wasteItems, [['cx-fail', 44, 'failed'], ['gm-retry', 36, 'retried'], ['cx-lost', 9, 'lost']]
    .map(([ref, total, reason]) => ({ ref, kind: 'job', label: ref, total, reason })));
  assert.deepEqual(r.quota, {
    claude: { samples: [{ t: at(2), five: 65, seven: 15 }, { t: at(2, 5), five: 23, seven: 19 }],
      peakFive: 65, peakSeven: 19, fiveResets: [], sevenResets: [] },
    codex: { samples: [{ t: at(2, 0, 30), short: 25, long: 49 }, { t: at(2, 5, 30), short: null, long: 60 }],
      peakShort: 25, peakLong: 60, shortLabel: '5 小时', longLabel: '每周', shortResets: [at(2, 5)], longResets: [] },
    gemini: { total: 49 },
  });
  const week = f.computeReport('weekly', at(2));
  assert.deepEqual(week.series.map(({ t, claude, codex, gemini }) => [t, claude + codex + gemini]),
    [233, 50, 0, 0, 0, 0, 0].map((v, i) => [at(2 + i), v]));
  assert.equal(week.numbers.prevTotal, 9);
  assert.equal(week.numbers.total, 283);
});

test('08:00 出报，经真实职位入口派两次（模型拿不到原话、提醒照样按编号跳转），重启接续、通知和事件去重，两个接口读同一档案', async (t) => {
  const f = await setup(t);
  const { C } = f;
  const request = await api(f);
  const server = await import(pathToFileURL(path.join(f.home, 'app/server.mjs')));
  C.writeJSON(path.join(f.project, C.PROJECT_META), { code: f.home });
  assert.equal(C.projectOf(f.financeDir), '甲', '代码目录本来会被归到项目，报表派活要显式留空');
  // 提醒指向一项失败的外派任务：模型只拿到它的编号，页面按编号在本地报表里找回原文跳到历史
  const cfoTip = { ...cfo, tips: [{ fact: '一项外派任务失败。', action: '先看失败原因。', ref_id: 'cx-secret' }] };
  const copyTip = { ...copy, tips: [{ text: '有一项失败了，先看原因。', ref_id: 'cx-secret' }] };
  // 两份财务官任务都要跨过第二次 08:00 检查，才能验证重启时从 cfo 推进到 copy。
  const releaseCfo = path.join(f.home, 'release-cfo');
  fs.writeFileSync(releaseCfo, '');
  const codex = writeCommand(path.join(f.home, 'fake-codex.mjs'), `const fs = require('node:fs'), args = process.argv.slice(2);
const prompt = args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : args.at(-1);
const kind = JSON.parse(prompt.split('\\n本期数据\\n')[1]).kind;
fs.writeFileSync('cfo-args-' + kind + '.json', JSON.stringify(args));
fs.writeFileSync('cfo-prompt-' + kind + '.txt', prompt);
fs.writeFileSync(args[args.indexOf('-o')+1], ${JSON.stringify(JSON.stringify(cfoTip))});
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:4}}));
const release = ${JSON.stringify(releaseCfo)};
const watcher = fs.watch(release, () => watcher.close());
if (fs.readFileSync(release, 'utf8') === 'go') watcher.close();`);
  const gemini = writeCommand(path.join(f.home, 'fake-gemini.mjs'), `const fs = require('node:fs'), args = process.argv.slice(2);
const prompt = args.includes('--input-format') ? JSON.parse(fs.readFileSync(0, 'utf8').trim()).message.content : args[args.indexOf('-p') + 1];
const kind = JSON.parse(prompt.split('\\n本期数据\\n')[1]).kind;
fs.writeFileSync('copy-args-' + kind + '.json', JSON.stringify(args));
fs.writeFileSync('copy-prompt-' + kind + '.txt', prompt);
console.log(JSON.stringify({event:'result',result:{response:${JSON.stringify(JSON.stringify(copyTip))}}}));`);
  f.config({ codex: { command: codex }, gemini: { command: gemini } });
  transcript(f, 'ssssssss', '甲', user(at(2, 9), '机密原话：甲方报价'), assistant(at(2, 9), 'a', 6, 4));
  job(f, 'cx-secret', 'codex', '甲', '后端', at(2, 10), at(2, 11), { task: '机密任务：改合同', status: 'failed', usage: { input: 5, output: 1 } });
  const notices = [], stages = [];
  const dispatch = (role, id, prompt) => {
    const { kind, id: period } = JSON.parse(prompt.split('\n本期数据\n')[1]);
    const stage = f.getReport(kind, period);
    stages.push([kind, stage.status, stage.jobs[stage.status]]);
    assert.equal(stage.jobs[stage.status], id, '派出之前编号已在磁盘');
    return server.dispatchReport(role, id, prompt);
  };
  const scheduler = () => f.reportScheduler(dispatch, (...msg) => notices.push(msg));
  let tick = scheduler();
  tick(at(3, 7, 59));
  assert.deepEqual(f.listReports('daily'), []);
  assert.deepEqual(f.listReports('7d'), []);
  tick(at(3, 8));
  const read = () => f.getReport('daily', '2025-06-02');
  const read7d = () => f.getReport('7d', '2025-05-27');
  const daily = read(), recent = read7d();
  assert.equal(daily.status, 'cfo');
  assert.equal(daily.numbers.prevTotal, 0, '前一天先补出了休市的报表');
  assert.equal(recent.status, 'cfo', '每天同时生成最近 7 天报告');
  assert.deepEqual(f.listReports('weekly'), [], '不再生成周报');
  tick(at(3, 8));
  assert.deepEqual([read().status, read7d().status], ['cfo', 'cfo'], '财务官仍在运行，重复检查应停在原阶段');
  fs.writeFileSync(releaseCfo, 'go');
  assert.ok(await until(() => C.getJob(daily.jobs.cfo)?.status === 'done' && C.getJob(recent.jobs.cfo)?.status === 'done'));
  tick = scheduler();
  tick(at(3, 8, 1));
  const text = read(), recentText = read7d();
  assert.equal(text.status, 'copy');
  assert.deepEqual(text.cfo, cfoTip);
  assert.equal(recentText.status, 'copy');
  assert.deepEqual(recentText.cfo, cfoTip);
  assert.ok(await until(() => C.getJob(text.jobs.copy)?.status === 'done' && C.getJob(recentText.jobs.copy)?.status === 'done'));
  tick = scheduler();
  tick(at(3, 8, 2));
  tick(at(3, 8, 3));
  scheduler()(at(3, 8, 4));
  assert.deepEqual(stages, [
    ['daily', 'cfo', daily.jobs.cfo], ['7d', 'cfo', recent.jobs.cfo],
    ['daily', 'copy', text.jobs.copy], ['7d', 'copy', recentText.jobs.copy],
  ]);
  assert.equal(C.readJobs().length, 5);
  for (const [key, id] of Object.entries(text.jobs)) {
    const j = C.getJob(id);
    assert.equal(j.source, 'finance');
    // 页面、历史和通知取派活单第一行当任务名，不能是给模型的说明
    assert.match(j.task.split('\n')[0], /^写日报（.+）的(要点|文字)$/);
    assert.match(j.summary, /^写好了日报（.+）的(要点|文字)$/);
    assert.equal(j.project, null);
    assert.equal(j.cwd, f.financeDir);
    assert.equal(j.role.id, key === 'cfo' ? 'cfo' : 'copywriter');
  }
  for (const [key, id] of Object.entries(recentText.jobs)) {
    const j = C.getJob(id);
    assert.equal(j.source, 'finance');
    assert.match(j.task.split('\n')[0], /^写最近 7 天报告（.+）的(要点|文字)$/);
    assert.match(j.summary, /^写好了最近 7 天报告（.+）的(要点|文字)$/);
    assert.equal(j.project, null);
    assert.equal(j.cwd, f.financeDir);
    assert.equal(j.role.id, key === 'cfo' ? 'cfo' : 'copywriter');
  }
  const args = C.readJSON(path.join(f.financeDir, 'cfo-args-daily.json'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.3-astra');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.deepEqual(C.readJSON(args[args.indexOf('--output-schema') + 1]), f.cfoSchema);
  const payload = (s) => JSON.parse(s.split('\n本期数据\n')[1]);
  const copyArgs = C.readJSON(path.join(f.financeDir, 'copy-args-daily.json'));
  const cfoPrompt = fs.readFileSync(path.join(f.financeDir, 'cfo-prompt-daily.txt'), 'utf8');
  const copyPrompt = fs.readFileSync(path.join(f.financeDir, 'copy-prompt-daily.txt'), 'utf8');
  if (platformName() === 'win') {
    assert.equal(args.at(-1), '-');
    assert.ok(args.includes('windows.sandbox="unelevated"'));
    assert.deepEqual(copyArgs.slice(0, 2), ['--input-format', 'stream-json']);
    assert.ok(!copyArgs.includes('-p'));
  } else {
    assert.equal(args.at(-1), cfoPrompt);
    assert.equal(copyArgs[1], copyPrompt);
  }
  assert.equal(cfoPrompt, C.getJob(daily.jobs.cfo).task);
  assert.equal(copyPrompt, C.getJob(text.jobs.copy).task);
  // 出报表的 Gemini 单也是真只读：plan 模式；工作区不放开到 General
  assert.equal(copyArgs[copyArgs.indexOf('--mode') + 1], 'plan');
  assert.ok(!copyArgs.includes('--add-dir'));
  // 两个派单入口：提示词里都没有提问原话和外派任务原文，只有编号
  for (const prompt of [cfoPrompt, copyPrompt]) assert.doesNotMatch(prompt, /机密/);
  assert.deepEqual(payload(cfoPrompt), f.modelInput(daily));
  assert.deepEqual(payload(cfoPrompt).top.map((x) => Object.keys(x).sort()), daily.top.map(() => ['engine', 'kind', 'ref', 'role', 'total']));
  assert.deepEqual(payload(cfoPrompt).wasteItems, [{ ref: 'cx-secret', kind: 'job', total: 6, reason: 'failed' }]);
  assert.deepEqual(payload(copyPrompt), { kind: daily.kind, id: daily.id, from: daily.from, to: daily.to, cfo: cfoTip });
  // 原文只留在本地报表里，提醒的编号能在里面找到它
  const saved = read();
  assert.deepEqual(saved.copy.tips.map((x) => x.ref_id), ['cx-secret']);
  assert.equal(saved.wasteItems.find((x) => x.ref === 'cx-secret').label, '机密任务：改合同');
  assert.deepEqual(saved.top.find((x) => x.kind === 'turn'), { ref: 'cl-ssssssss-1', kind: 'turn', session: 'ssssssss', turn: 1,
    label: '机密原话：甲方报价', total: 10, engine: 'claude', role: C.loadRoles().find((r) => r.main).id });
  assert.deepEqual(notices, [
    ['中控 · 首席财务官：日报已出', copy.headline, { sender: 'cfo', subtitle: '6月2日', link: 'report=daily%2F2025-06-02&flash=1' }],
    ['中控 · 首席财务官：最近 7 天报告已出', copy.headline, { sender: 'cfo', subtitle: '最近 7 天', link: 'report=7d%2F2025-05-27&flash=1' }],
  ]);
  const events = f.H.historyEvents().filter((e) => e.event === 'report');
  assert.deepEqual(events.map((e) => [e.kind, e.status]), [['daily', 'done'], ['7d', 'done']]);
  assert.deepEqual(events[0], { t: events[0].t, event: 'report', kind: 'daily', id: daily.id, status: 'done', headline: copy.headline,
    role: { id: 'cfo', name: '首席财务官' }, project: null });
  const result = await request('/api/reports/daily/' + daily.id);
  assert.deepEqual(result, { code: 200, body: { ...read(), status: 'done', copy: copyTip } });
  const recentResult = await request('/api/reports/7d/' + recent.id);
  assert.deepEqual(recentResult, { code: 200, body: { ...read7d(), status: 'done', copy: copyTip } });
  const items = (await request('/api/reports?kind=daily')).body.items;
  assert.deepEqual(items[0], { id: daily.id, kind: 'daily', from: at(2), to: at(3), status: 'done', mood: '平稳', headline: copy.headline });
  assert.deepEqual(items.slice(1).map((i) => [i.id, i.status, i.headline]),
    ['06-01', '05-31', '05-30', '05-29', '05-28', '05-27'].map((d) => ['2025-' + d, 'closed', null]), '停机期间缺的六天只补数字');
  const recentItems = (await request('/api/reports?kind=7d')).body.items;
  assert.deepEqual(recentItems[0], { id: recent.id, kind: '7d', from: f.midnight(at(3), -7), to: at(3), status: 'done', mood: '平稳', headline: copy.headline });
  assert.deepEqual(recentItems.slice(1).map((i) => [i.id, i.status, i.headline]),
    ['05-26', '05-25', '05-24', '05-23', '05-22', '05-21'].map((d) => ['2025-' + d, 'closed', null]));
  assert.deepEqual(await request('/api/reports/weekly/2025-05-05'), { code: 404, body: { error: '这一期没有报表' } });
  assert.equal((await request('/api/reports/%2e%2e%2fjobs/2025-06-02')).code, 404);
  assert.equal((await request('/api/reports?kind=other')).code, 400);
  assert.deepEqual((await request('/api/reports?kind=weekly')).body.items, []);
  const call = f.H.callsPage(new URLSearchParams('role=cfo&project=__none__')).items[0];
  assert.deepEqual([call.source, call.project, call.usage.input, call.problems.includes('no-project')], ['finance', null, 4, false]);
  const health = () => f.H.healthChecks({}).checks.find((c) => c.key === 'unassigned');
  assert.equal(health().detail, '0 条事件，0 项外派任务');
  C.saveJob({ id: 'ordinary', kind: 'codex', status: 'done', started: C.now(), project: null });
  C.appendEvent({ event: 'dispatch', job: 'ordinary' });
  assert.equal(health().detail, '1 条事件，1 项外派任务');
  assert.equal(f.H.eventPage(new URLSearchParams('role=cfo&type=report')).events.length, 2);
});

test('重启推进旧 computing，坏 JSON 保留图表，休市与失败均只记一次事件', async (t) => {
  const f = await setup(t);
  transcript(f, 'old', '甲', assistant(at(2), 'no-user', 8, 2));
  const r = f.computeReport('daily', at(2));
  const dir = path.dirname(f.reportFile(r.kind, r.id));
  fs.mkdirSync(dir, { recursive: true });
  f.C.writeJSON(f.reportFile(r.kind, r.id), r);
  const dispatches = [], notices = [];
  const scheduler = () => f.reportScheduler((role, id) => {
    dispatches.push([role, id]);
    f.C.saveJob({ id, kind: 'codex', role: { id: 'cfo' }, status: 'done', started: iso(at(12)), ended: iso(at(12)), source: 'finance' });
    fs.writeFileSync(f.C.jobResult(id), '不是 JSON');
    return { ok: true };
  }, (...msg) => notices.push(msg));
  const tick = scheduler();
  tick(at(12, 7));
  assert.equal(f.getReport(r.kind, r.id).status, 'cfo');
  scheduler()(at(12, 7));
  const failed = f.getReport(r.kind, r.id);
  assert.equal(failed.status, 'text-failed');
  assert.equal(failed.jobs.copy, null);
  assert.equal(failed.cfo, null);
  assert.match(failed.error, /JSON/);
  assert.deepEqual(failed.series, r.series);
  assert.deepEqual(failed.numbers, r.numbers);
  // 6 月 2 日有用量，把时间拨到 6 月 18 日（超出最近 7 天范围）再开。
  tick(at(18, 8));
  scheduler()(at(18, 8, 1));
  assert.equal(dispatches.length, 1);
  assert.deepEqual(notices, []);
  const events = f.H.historyEvents().filter((e) => e.event === 'report');
  assert.deepEqual(events.map((e) => [e.kind, e.id, e.status]), [
    ['daily', '2025-06-02', 'text-failed'], ['daily', '2025-06-17', 'closed'], ['7d', '2025-06-11', 'closed']]);
  assert.deepEqual(f.listReports('daily').map((i) => [i.id, i.status]), [['2025-06-17', 'closed'],
    ...[16, 15, 14, 13, 12, 11].map((d) => ['2025-06-' + d, 'closed']), ['2025-06-02', 'text-failed']]);
  assert.equal(f.getReport('7d', '2025-06-11').status, 'closed');
  assert.deepEqual(f.listReports('weekly'), []);
  assert.equal(f.getReport('daily', '2025-06-17').numbers.cacheRate, null);
  const next = f.computeReport('daily', at(18));
  assert.equal(next.numbers.prevTotal, 0, '上一期休市和没有档案可区分');
});

test('两份交稿的字段、字数、心情、引用、建议顺序及图下说明逐项校验', async (t) => {
  const f = await setup(t);
  const tip = { fact: '上下文偏高。', action: '分开处理。', ref_id: 'cx-ref' };
  const data = { ...cfo, tips: [tip, { ...tip, ref_id: null }] };
  const r = { cfo: data, top: [{ ref: 'cx-ref' }], wasteItems: [], quota: { codex: null, claude: null } };
  const read = (stage, obj) => f.readReportText(r, stage, JSON.stringify(obj));
  assert.deepEqual(read('cfo', data), data);
  for (const bad of [{ ...data, mood: '休市' }, { ...data, mood_reason: '很好' }, { ...data, tips: [{ ...tip, ref_id: '别的号' }] },
    { ...data, tips: Array(4).fill(tip) }, { ...data, tip }, { ...data, highlights: { ...data.highlights, overall: '字'.repeat(41) } }]) {
    assert.equal(read('cfo', bad), null);
  }
  const valid = { ...copy, tips: [{ text: '分开处理。', ref_id: 'cx-ref' }, { text: '分开处理。', ref_id: null }] };
  assert.deepEqual(read('copy', valid), valid);
  for (const bad of [{ ...valid, tips: [] }, { ...valid, tips: [...valid.tips].reverse() }, { ...valid, mood: '忙碌' },
    { ...valid, headline: '字'.repeat(25) }, { ...valid, captions: { ...valid.captions, quota: '没有额度' } }, { ...valid, joke: null }, { ...valid, headline: '工单已完成' }]) {
    assert.equal(read('copy', bad), null);
  }
});

test('额度每小时认领一次：只在 Claude Code 真有用量时探测，探针关掉钩子、到期杀掉、挂住和重启不重起；Codex 按数据时间只记一次', async (t) => {
  const f = await setup(t);
  const file = path.join(f.C.STATE, 'usage-claude.json');
  const before = { model: '本机配置', contexts: { 甲: { session: 's', size: 500 } }, updated: 1, rate_limits: {} };
  f.C.writeJSON(file, before);
  const limits = { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: 0.65, resetsAt: 1796170800 }, seven_day: { utilization: 0.15, resetsAt: 1796709600 } } } };
  const log = path.join(f.financeDir, 'probe.jsonl');
  // 目录里有 hang 文件时，假命令给出额度后一直不退出
  const fake = writeCommand(path.join(f.home, 'fake-haiku.mjs'), `const fs = require('node:fs');
const stdin = process.platform === 'win32' ? fs.readFileSync(0, 'utf8') : null;
fs.appendFileSync('probe.jsonl',JSON.stringify({args:process.argv.slice(2),stdin,cwd:process.cwd(),background:process.env.ZK_BACKGROUND,pid:process.pid})+'\\n');
console.log(JSON.stringify({type:'system'})); console.log(${JSON.stringify(JSON.stringify(limits))});
if (fs.existsSync('hang')) setInterval(() => {}, 1000);`);
  f.config({ claude: { command: fake } });
  const labels = { shortLabel: '5 小时', longLabel: '7 天' };
  const source = () => ({ updated: at(2, 7, 50), short: { used: 42, resetsAt: at(2, 12) }, long: { used: 30, resetsAt: at(9) }, ...labels });
  const probes = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const sample = f.quotaSampler(source);

  // 只有打开、空闲、关闭这类钩子事件，对话里的回复计量在一小时以前；进行中但没有进程号的后台 Claude：都不探测
  const chat = path.join(f.root, 's.jsonl');
  fs.writeFileSync(chat, lines(user(at(2, 5, 50), '早上'), assistant(at(2, 6), 'old', 6, 4)) + '\n');
  for (const [event, minute] of [['start', 10], ['idle', 20], ['end', 50]]) {
    f.C.appendEvent({ t: at(2, 8, minute), session: 's', project: '甲', transcript: chat, event });
  }
  f.C.saveJob({ id: 'cc-nopid', kind: 'claude', status: 'running', started: iso(at(2, 8, 30)) });
  // 活着、但还没有任何计量的后台 Claude 也不算用过
  f.C.saveJob({ id: 'cc-quiet', kind: 'claude', status: 'running', pid: process.pid, started: iso(at(2, 8, 40)) });
  await sample(at(2, 8));
  await sample(at(2, 9));
  await f.quotaSampler(source)(at(2, 9, 30)); // 重启后同一小时不再采
  assert.deepEqual(probes(), []);
  assert.deepEqual(f.C.readJSON(file), before);
  assert.deepEqual(f.quotaSamples(), [
    { t: at(2, 8), claude: null, codex: { at: at(2, 7, 50), short: 42, long: 30, shortResetsAt: at(2, 12), longResetsAt: at(9), ...labels } },
    { t: at(2, 9), claude: null, codex: null }], '同一份 Codex 快照只记一次');

  // 主控对话在这一小时里真有回复计量：探测一次，带上关掉钩子的设置
  f.C.appendEvent({ t: at(2, 9, 35), session: 's', project: '甲', transcript: chat, event: 'prompt' });
  fs.appendFileSync(chat, lines(user(at(2, 9, 35), '再问'), assistant(at(2, 9, 40), 'new', 6, 4)) + '\n');
  await Promise.all([sample(at(2, 10)), sample(at(2, 10, 5))]);
  assert.deepEqual(probes().map(({ pid, ...rest }) => rest), [{ cwd: fs.realpathSync.native(f.financeDir), background: '1',
    stdin: platformName() === 'win' ? '只回答：好' : null,
    args: platformName() === 'win'
      ? ['-p', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
          '--output-format', 'stream-json', '--verbose']
      : ['-p', '只回答：好', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
          '--output-format', 'stream-json', '--verbose'] }]);
  assert.deepEqual(f.quotaSamples().at(-1), { t: at(2, 10), codex: null,
    claude: { five: 65, seven: 15, fiveResetsAt: 1796170800, sevenResetsAt: 1796709600 } });
  assert.deepEqual(f.C.readJSON(file), { ...before, updated: at(2, 10), rate_limits: {
    five_hour: { used_percentage: 65, resets_at: 1796170800 }, seven_day: { used_percentage: 15, resets_at: 1796709600 } } });

  // 已结束的后台 Claude 在这一小时有计量、活着的后台 Claude：都探测
  job(f, 'cc-done', 'claude', '甲', '顾问', at(2, 10, 20), at(2, 10, 40), {}, assistant(at(2, 10, 30), 'cc1', 8, 6));
  await sample(at(2, 11));
  fs.writeFileSync(f.C.jobLog('cc-alive'), lines(assistant(at(2, 11, 45), 'cc2', 5, 3), assistant(at(2, 12, 30), 'cc3', 4, 2)));
  f.C.saveJob({ id: 'cc-alive', kind: 'claude', status: 'running', pid: process.pid, started: iso(at(2, 11, 30)) });
  await sample(at(2, 12));
  assert.equal(probes().length, 3);

  // 探针挂住：到期杀掉，退出前给出的额度照样记下；挂着的时候重启也不会在同一小时再起一份
  fs.writeFileSync(path.join(f.financeDir, 'hang'), '');
  const started = Date.now();
  const hung = f.quotaSampler(source, 300)(at(2, 13));
  await until(() => probes().length === 4);
  await f.quotaSampler(source, 300)(at(2, 13, 1));
  await hung;
  assert.ok(Date.now() - started < 5000);
  assert.equal(probes().length, 4);
  assert.equal(f.C.isAlive(probes().at(-1).pid), false, '到期后探针进程已被杀掉');
  // 紧急会议里的 Claude 代表在这一小时有发言计量也算；只有 Codex 代表发言的不算
  fs.rmSync(path.join(f.financeDir, 'hang'));
  f.C.saveJob({ ...f.C.getJob('cc-alive'), status: 'done', ended: iso(at(2, 12, 10)) });
  const room = path.join(f.C.STATE, 'meetings', 'mt-0602-133000-cccc');
  fs.mkdirSync(room, { recursive: true });
  const seat = (engine, t) => ({ engine, usage: { input: 3, output: 1 }, usageLog: [{ t, ok: true, input: 3, output: 1 }] });
  f.C.writeJSON(path.join(room, 'meta.json'), { started: iso(at(2, 13, 30)), project: null, seats: [seat('codex', at(2, 14, 40)), seat('claude', at(2, 13, 40))] });
  await sample(at(2, 14));
  await sample(at(2, 15));
  assert.equal(probes().length, 5);
  assert.deepEqual(f.quotaSamples().map((s) => [s.t, !!s.claude]), [[at(2, 8), false], [at(2, 9), false], [at(2, 10), true],
    [at(2, 11), true], [at(2, 12), true], [at(2, 13), true], [at(2, 14), true], [at(2, 15), false]]);
  // 探针自己不留外派任务和事件
  assert.deepEqual(f.C.readJobs().map((j) => j.id).sort(), ['cc-alive', 'cc-done', 'cc-nopid', 'cc-quiet']);
  assert.deepEqual(f.H.historyEvents().map((e) => e.event), ['start', 'idle', 'end', 'prompt']);
});

test('Codex 从会话分步计量，跨日续接与重复 token_count 互不串账', async (t) => {
  const f = await setup(t);
  for (const key of ['HOME', 'USERPROFILE']) {
    const old = process.env[key];
    process.env[key] = f.root;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  const dir = path.join(f.root, '.codex/sessions/2025/06/01');
  fs.mkdirSync(dir, { recursive: true });
  const id = 'test-codex-session';
  const row = (timestamp, total_tokens, input_tokens, cached_input_tokens) => ({ timestamp, payload: { type: 'token_count', info: {
    total_token_usage: { total_tokens }, model_context_window: 100,
    last_token_usage: { input_tokens, cached_input_tokens, output_tokens: 10, reasoning_output_tokens: 3 } } } });
  const second = row(at(2), 170, 82, 40);
  fs.writeFileSync(path.join(dir, 'rollout-' + id + '.jsonl'), lines(row(at(1, 20), 40, 30, 7), row(at(1, 23), 78, 28, 20),
    second, { ...second, timestamp: at(2, 0, 5) }, row(at(2, 2), 190, 10, 3)));
  const summary = { type: 'turn.completed', timestamp: at(2, 1), usage: { input_tokens: 140, cached_input_tokens: 67, output_tokens: 30, reasoning_output_tokens: 9 } };
  job(f, 'cx-split', 'codex', '甲', '后端', at(1, 22), at(2, 1), { sessionId: id, resumeSession: id, status: 'failed' }, summary);
  const r = f.computeReport('daily', at(2));
  assert.deepEqual([r.numbers.prevTotal, r.numbers.total, r.numbers.cached, r.numbers.ctxHigh, r.numbers.calls, r.numbers.waste], [18, 52, 40, 1, 1, 52]);
  assert.equal(r.series[0].codex, 52);
  assert.equal(r.top[0].total, 52);
});

test('春秋换时仍有 24 个本地小时栏，重复小时合并、跳过小时为零', async (t) => {
  const f = await setup(t);
  const oldTZ = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => { if (oldTZ === undefined) delete process.env.TZ; else process.env.TZ = oldTZ; });
  const fall = +new Date('2025-11-02T00:00:00-04:00');
  const spring = +new Date('2025-03-09T00:00:00-05:00');
  const emit = (date, n) => assistant(+new Date(date), date, n, 0);
  transcript(f, 'clock', '甲', emit('2025-03-09T01:30:00-05:00', 1), emit('2025-03-09T03:30:00-04:00', 2),
    emit('2025-11-02T01:30:00-04:00', 4), emit('2025-11-02T01:30:00-05:00', 8));
  const a = f.computeReport('daily', spring), b = f.computeReport('daily', fall);
  assert.deepEqual([a.to - a.from, b.to - b.from], [23 * 3600000, 25 * 3600000]);
  assert.deepEqual([a.series.length, b.series.length], [24, 24]);
  assert.deepEqual(a.series.slice(1, 4).map((r) => r.claude), [1, 0, 2]);
  assert.equal(b.series[1].claude, 12);
});

test('每天发布最近 7 天报告（不再出周报），认领编号后退出的过一会儿用原编号补派，已记事件的终态不重复通知', async (t) => {
  const f = await setup(t);
  transcript(f, 'week', '甲', user(at(2), '早上'), assistant(at(2), 'a', 6, 4));
  const dispatches = [], notices = [];
  const scheduler = () => f.reportScheduler((role, id) => {
    dispatches.push([role, id]);
    f.C.saveJob({ id, kind: role === 'cfo' ? 'codex' : 'gemini', source: 'finance', status: 'done', started: iso(at(9, 8)), ended: iso(at(9, 8)) });
    fs.writeFileSync(f.C.jobResult(id), JSON.stringify(role === 'cfo' ? cfo : copy));
    return { ok: true };
  }, (...msg) => notices.push(msg));
  const now = at(9, 8);
  scheduler()(now - 1);
  assert.deepEqual(f.listReports('7d'), []);
  assert.deepEqual(f.listReports('weekly'), []);
  const r = f.computeReport('7d', at(2), now);
  const file = f.reportFile('7d', r.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  r.status = 'cfo';
  r.jobs.cfo = f.C.newId('cx');
  f.C.writeJSON(file, r); // 模拟认领了编号、尚未启动命令时退出
  fs.writeFileSync(file.replace(/\.json$/, '.cfo.claim'), JSON.stringify({ job: r.jobs.cfo, at: now }));
  scheduler()(now);
  assert.equal(dispatches.length, 0, '刚认领的可能还在派出途中，先等');
  for (let i = 2; i < 5; i++) scheduler()(now + i * 60000);
  assert.equal(dispatches.length, 2);
  assert.deepEqual(dispatches[0], ['cfo', r.jobs.cfo]);
  assert.deepEqual(notices, [['中控 · 首席财务官：最近 7 天报告已出', copy.headline, { sender: 'cfo', subtitle: '最近 7 天', link: 'report=7d%2F' + r.id + '&flash=1' }]]);
  assert.deepEqual(f.listReports('weekly'), [], '周一也不再生成周报');
  assert.deepEqual(f.listReports('7d').map((i) => [i.id, i.status]), [
    ['2025-06-02', 'done'],
    ...['06-01', '05-31', '05-30', '05-29', '05-28', '05-27'].map((d) => ['2025-' + d, 'numbers-only']),
  ]);
  assert.deepEqual([r.from, r.to], [at(2), at(9)]);
  const done = f.C.readJSON(file);
  f.C.writeJSON(file, { ...done, status: 'copy' }); // 模拟已记事件，终态尚未写回
  scheduler()(now + 300000);
  assert.equal(f.C.readJSON(file).status, 'done');
  assert.equal(f.H.historyEvents().filter((e) => e.event === 'report' && e.kind === '7d').length, 1);
  assert.equal(notices.length, 1);
});

test('仅剩累计快照的续接任务扣去原会话，普通停止不算白花', async (t) => {
  const f = await setup(t);
  const cx = (n) => ({ type: 'turn.completed', usage: { input_tokens: n, output_tokens: 5, cached_input_tokens: 4 } });
  const gm = (n) => ({ event: 'result', result: { usage: { input_tokens: n, output_tokens: 8, thinking_tokens: 3, cache_read_tokens: 20 } } });
  for (const key of ['HOME', 'USERPROFILE']) {
    const old = process.env[key];
    process.env[key] = f.root;
    t.after(() => { if (old == null) delete process.env[key]; else process.env[key] = old; });
  }
  for (const [kind, usage] of [['codex', cx], ['gemini', gm]]) {
    const sessionId = 'session-' + kind, parent = 'old-' + kind;
    job(f, parent, kind, null, kind, at(1, 12), at(1, 13), { sessionId }, usage(30));
    job(f, 'new-' + kind, kind, null, kind, at(2, 8), at(2, 9), { parent, sessionId, resumeSession: sessionId, status: 'stopped' }, usage(40));
  }
  const r = f.computeReport('daily', at(2));
  assert.deepEqual(r.series[8], { t: at(2, 8), claude: 0, codex: 10, gemini: 10 });
  assert.deepEqual([r.numbers.total, r.numbers.calls, r.numbers.cached, r.numbers.wasteCount, r.numbers.prevTotal], [20, 2, 0, 0, 69]);
});

// 假的文字解读：派出就算提交了合格的 JSON。clock() 给出派出的时间，usage 是这项外派任务自己的用量
function instantText(f, dispatches, clock, usage) {
  return (role, id, prompt) => {
    const { kind, id: period } = JSON.parse(prompt.split('\n本期数据\n')[1]);
    dispatches.push([role, kind, period]);
    job(f, id, role === 'cfo' ? 'codex' : 'gemini', null, role, clock(), clock(),
      { source: 'finance', role: { id: role, name: role === 'cfo' ? '首席财务官' : '文案高手' }, ...(usage ? { usage } : {}) });
    fs.writeFileSync(f.C.jobResult(id), JSON.stringify(role === 'cfo' ? cfo : copy));
    return { ok: true };
  };
}

test('出报自己的花销照样进账，但只有它的那一天休市，不再派下一期', async (t) => {
  const f = await setup(t);
  transcript(f, 'biz', '甲', user(at(3, 10), '干活'), assistant(at(3, 10), 'a', 6, 4));
  const dispatches = [];
  let now;
  const tick = f.reportScheduler(instantText(f, dispatches, () => now, { input: 20, output: 5 }), () => {});
  for (const day of [4, 5, 6, 11]) for (const minute of [0, 1, 2]) tick(now = at(day, 8, minute));
  assert.deepEqual(dispatches.filter(([, kind]) => kind === 'daily'), [['cfo', 'daily', '2025-06-03'], ['copywriter', 'daily', '2025-06-03']]);
  assert.deepEqual(dispatches.filter(([, kind]) => kind === '7d'), [
    ['cfo', '7d', '2025-05-28'], ['copywriter', '7d', '2025-05-28'],
    ['cfo', '7d', '2025-05-29'], ['copywriter', '7d', '2025-05-29'],
    ['cfo', '7d', '2025-05-30'], ['copywriter', '7d', '2025-05-30'],
  ]);
  assert.equal(f.getReport('daily', '2025-06-03').status, 'done');
  const own = f.getReport('daily', '2025-06-04');
  assert.equal(own.status, 'closed', '只有出报自己的用量：休市');
  assert.deepEqual([own.numbers.total, own.numbers.financeTotal], [100, 100]);
  assert.deepEqual(own.byRole.map((r) => [r.id, r.total]).sort(), [['cfo', 50], ['copywriter', 50]], '出报的花销照样按职位进账');
  assert.equal(f.getReport('daily', '2025-06-05').status, 'closed');
  const own7d = f.getReport('7d', '2025-06-04');
  assert.equal(own7d.status, 'closed', '最近 7 天窗口里只剩出报自己的用量时同样休市，不无限自触发');
  assert.deepEqual([own7d.numbers.total, own7d.numbers.financeTotal], [200, 200]);
  assert.deepEqual(f.H.historyEvents().filter((e) => e.event === 'report').map((e) => [e.kind, e.id, e.status]), [
    ['daily', '2025-06-03', 'done'], ['7d', '2025-05-28', 'done'],
    ['daily', '2025-06-04', 'closed'], ['7d', '2025-05-29', 'done'],
    ['daily', '2025-06-05', 'closed'], ['7d', '2025-05-30', 'done'],
    ['daily', '2025-06-10', 'closed'], ['7d', '2025-06-04', 'closed'],
  ]);
});

test('两个后台同时推进同一期：同一阶段只派一次、后到的用同一个单号，发布只记一次', async (t) => {
  const f = await setup(t);
  transcript(f, 'race', '甲', user(at(2, 10), '干活'), assistant(at(2, 10), 'a', 6, 4));
  const sent = [], notices = [];
  const finish = instantText(f, [], () => at(3, 8));
  let b;
  // A 派出途中（这项外派任务还没建出来），B 也推进同一期
  const a = f.reportScheduler((role, id, prompt) => { sent.push(['A', role, id]); b(at(3, 8)); return finish(role, id, prompt); },
    (...msg) => notices.push(['A', ...msg]));
  b = f.reportScheduler((role, id, prompt) => { sent.push(['B', role, id]); return finish(role, id, prompt); },
    (...msg) => notices.push(['B', ...msg]));
  a(at(3, 8));
  for (const minute of [1, 2, 3]) { b(at(3, 8, minute)); a(at(3, 8, minute)); }
  const r = f.getReport('daily', '2025-06-02'), r7 = f.getReport('7d', '2025-05-27');
  assert.equal(r.status, 'done');
  assert.equal(r7.status, 'done');
  assert.deepEqual(sent, [
    ['A', 'cfo', r.jobs.cfo], ['B', 'cfo', r7.jobs.cfo],
    ['A', 'copywriter', r7.jobs.copy], ['B', 'copywriter', r.jobs.copy],
  ]);
  assert.equal(f.C.readJobs().length, 4);
  assert.deepEqual(f.H.historyEvents().filter((e) => e.event === 'report').map((e) => [e.kind, e.status]), [['daily', 'done'], ['7d', 'done']]);
  assert.equal(notices.length, 2);

  // 两个真正同时启动的后台进程，各自推进同一期：每期只有一方派出
  const g = await setup(t);
  transcript(g, 'race', '甲', user(at(2, 10), '干活'), assistant(at(2, 10), 'a', 6, 4));
  const log = path.join(g.root, 'dispatch.jsonl'), script = path.join(g.root, 'race.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const [finance, core, log, startAt, now] = process.argv.slice(2);
const F = await import(finance), C = await import(core);
const tick = F.reportScheduler((role, id) => {
  fs.appendFileSync(log, JSON.stringify({ pid: process.pid, role, id }) + '\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); // 派出要一会儿
  C.saveJob({ id, kind: 'codex', status: 'running', source: 'finance', started: new Date(Number(now)).toISOString() });
  return { ok: true };
}, () => {});
while (Date.now() < Number(startAt)) {}
tick(Number(now));`);
  const url = (name) => pathToFileURL(path.join(g.home, 'lib', name + '.mjs')).href;
  const startAt = Date.now() + 1500;
  await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath,
    [script, url('finance'), url('core'), log, String(startAt), String(at(3, 8))])));
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => c.id).sort(),
    [g.getReport('daily', '2025-06-02').jobs.cfo, g.getReport('7d', '2025-05-27').jobs.cfo].sort(),
  );
});

test('中控停了两天、跨过周一后恢复：缺的旧期次只补数字和图，只有最新一期派模型、发通知、记事件', async (t) => {
  const f = await setup(t);
  // 6 月 5 日（周四）到 9 日（周一）每天上午有用量，第 d 天用 d
  transcript(f, 'days', '甲', ...[5, 6, 7, 8, 9].flatMap((d) => [user(at(d, 10), '第' + d + '天'), assistant(at(d, 10), 'm' + d, d, 0)]));
  const dispatches = [], notices = [];
  let now;
  const run = () => f.reportScheduler(instantText(f, dispatches, () => now), (...msg) => notices.push(msg));
  let tick = run();
  for (const minute of [0, 1, 2]) tick(now = at(7, 8, minute)); // 周六早上开着
  tick = run(); // 停到下周二才开
  for (const minute of [0, 1, 2]) tick(now = at(10, 9, minute));
  assert.deepEqual(dispatches, [
    ['cfo', 'daily', '2025-06-06'], ['cfo', '7d', '2025-05-31'],
    ['copywriter', 'daily', '2025-06-06'], ['copywriter', '7d', '2025-05-31'],
    ['cfo', 'daily', '2025-06-09'], ['cfo', '7d', '2025-06-03'],
    ['copywriter', 'daily', '2025-06-09'], ['copywriter', '7d', '2025-06-03'],
  ]);
  const daily = (d) => f.getReport('daily', '2025-06-0' + d);
  assert.deepEqual([5, 6, 7, 8, 9].map((d) => [d, daily(d).status, daily(d).numbers.total, daily(d).numbers.prevTotal]),
    [[5, 'numbers-only', 5, 0], [6, 'done', 6, 5], [7, 'numbers-only', 7, 6], [8, 'numbers-only', 8, 7], [9, 'done', 9, 8]]);
  for (const d of [7, 8]) {
    assert.deepEqual([daily(d).cfo, daily(d).copy, daily(d).jobs], [null, null, { cfo: null, copy: null }]);
    assert.equal(daily(d).series[10].claude, d);
  }
  assert.deepEqual([3, 4].map((d) => daily(d).status), ['closed', 'closed']);
  assert.deepEqual(f.listReports('weekly'), [], '跨过周一也不再生成周报');
  const r7 = f.getReport('7d', '2025-06-03');
  assert.deepEqual([r7.status, r7.numbers.total, r7.numbers.prevTotal], ['done', 35, 0]);
  assert.deepEqual([f.getReport('7d', '2025-06-01').status, f.getReport('7d', '2025-06-02').status], ['numbers-only', 'numbers-only']);
  assert.deepEqual(notices.map((n) => [n[0], n[2].subtitle]), [
    ['中控 · 首席财务官：日报已出', '6月6日'], ['中控 · 首席财务官：最近 7 天报告已出', '最近 7 天'],
    ['中控 · 首席财务官：日报已出', '6月9日'], ['中控 · 首席财务官：最近 7 天报告已出', '最近 7 天'],
  ]);
  assert.deepEqual(f.H.historyEvents().filter((e) => e.event === 'report').map((e) => [e.kind, e.id, e.status]), [
    ['daily', '2025-06-06', 'done'], ['7d', '2025-05-31', 'done'],
    ['daily', '2025-06-09', 'done'], ['7d', '2025-06-03', 'done'],
  ]);
});

test('紧急会议按每次发言结束的时间归到各自那天，跨午夜分开记、失败但有计量的也算；旧会议仍记在开会时刻', async (t) => {
  const f = await setup(t);
  const meeting = (id, meta) => {
    const dir = path.join(f.C.STATE, 'meetings', id);
    fs.mkdirSync(dir, { recursive: true });
    f.C.writeJSON(path.join(dir, 'meta.json'), meta);
  };
  meeting('mt-0601-233000-aaaa', { started: iso(at(1, 23, 30)), ended: iso(at(2, 0, 40)), project: '甲', seats: [
    { engine: 'codex', calls: 3, usage: { input: 40, cached: 10, output: 9 }, usageLog: [
      { t: at(1, 23, 45), ok: true, input: 20, cached: 5, output: 4 },
      { t: at(2, 0, 15), ok: true, input: 12, cached: 5, output: 3 },
      { t: at(2, 0, 30), ok: false, input: 8, output: 2 }] },
    { engine: 'claude', calls: 1, usage: { input: 6, cached: 30, output: 5 }, usageLog: [{ t: at(2, 0, 20), ok: true, input: 6, cached: 30, output: 5 }] },
    { engine: 'gemini', calls: 0, usage: {}, usageLog: [] }] });
  meeting('mt-0602-090000-bbbb', { started: iso(at(2, 9)), ended: iso(at(2, 10)), project: null, seats: [
    { engine: 'gemini', calls: 2, usage: { input: 10, cached: 3, output: 4 } }] }); // 旧会议只有席位累计
  const first = f.computeReport('daily', at(1)), second = f.computeReport('daily', at(2));
  assert.deepEqual([first.numbers.total, first.numbers.calls, first.series[23]], [19, 1, { t: at(1, 23), claude: 0, codex: 19, gemini: 0 }]);
  assert.deepEqual(first.byRole, [{ id: 'meeting', name: '紧急会议', engine: 'codex', total: 19 }]);
  const n = second.numbers;
  assert.deepEqual([n.total, n.calls, n.cached, n.prevTotal], [45, 5, 38, 19]);
  assert.deepEqual([second.series[0], second.series[9]], [{ t: at(2), claude: 11, codex: 20, gemini: 0 }, { t: at(2, 9), claude: 0, codex: 0, gemini: 14 }]);
  assert.deepEqual(second.byRole, [{ id: 'meeting', name: '紧急会议', engine: null, total: 45 }]);
  assert.deepEqual(second.byProject, [{ name: '甲', total: 31 }, { name: null, total: 14 }]);
});

test('不再生成 weekly，每天生成最近 7 天报告（非周一起始七桶顺序正确），已生成的旧 weekly 仍可读且链接正确', async (t) => {
  const f = await setup(t);
  const request = await api(f);
  transcript(f, 'rolling', '甲',
    user(at(4, 10), '周三'), assistant(at(4, 10), 'm1', 10, 0),
    assistant(at(6, 10), 'm2', 20, 0),
    assistant(at(10, 10), 'm3', 30, 0));

  // 非周一起始（6 月 4 日是周三）：7 桶严格按日期顺序落到第 0、2、6 桶
  const midweek = f.computeReport('7d', at(4));
  assert.equal(midweek.id, '2025-06-04');
  assert.deepEqual([midweek.from, midweek.to, midweek.numbers.total], [at(4), at(11), 60]);
  assert.deepEqual(midweek.series.map(({ t, claude }) => [t, claude]),
    [10, 0, 20, 0, 0, 0, 30].map((v, i) => [at(4 + i), v]));

  // 预先放一份已经生成的旧周报：调度不再生成新的 weekly，但这份旧周报仍可读
  const legacy = { ...f.computeReport('weekly', f.midnight(at(2), -7), at(2, 8)), status: 'done', copy };
  const legacyFile = f.reportFile('weekly', legacy.id);
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  f.C.writeJSON(legacyFile, legacy);

  const dispatches = [], notices = [];
  let now;
  const tick = f.reportScheduler(instantText(f, dispatches, () => now), (...msg) => notices.push(msg));
  // 6 月 9 日是周一：不再生成 weekly，只生成 daily 和 7d
  for (const minute of [0, 1, 2]) tick(now = at(9, 8, minute));
  assert.deepEqual(f.listReports('weekly').map((i) => i.id), ['2025-05-26'], '周一也不再生成新周报，保留已有旧周报');
  const recent = f.getReport('7d', '2025-06-02');
  assert.equal(recent.status, 'done');
  assert.equal(recent.numbers.total, 30);
  assert.deepEqual(notices, [[
    '中控 · 首席财务官：最近 7 天报告已出',
    copy.headline,
    { sender: 'cfo', subtitle: '最近 7 天', link: f.C.pageLink({ report: '7d/2025-06-02' }) },
  ]]);
  assert.equal(f.C.pageLink({ report: '7d/2025-06-02' }), 'report=7d%2F2025-06-02&flash=1');
  assert.equal(f.C.pageLink({ report: 'weekly/2025-05-26' }), 'report=weekly%2F2025-05-26&flash=1');

  // 旧周报和新的最近 7 天报告通过函数和 HTTP 接口都可读
  assert.equal(f.getReport('weekly', '2025-05-26')?.status, 'done');
  assert.deepEqual((await request('/api/reports?kind=weekly')).body.items.map((i) => i.id), ['2025-05-26']);
  assert.equal((await request('/api/reports/weekly/2025-05-26')).code, 200);
  assert.equal((await request('/api/reports/7d/2025-06-02')).code, 200);
});

test('额度重置时间统一换算毫秒、按 5 分钟去重并筛到本期范围（供 5 小时/7 天两张图画竖虚线）', async (t) => {
  const f = await setup(t);
  fs.mkdirSync(f.financeDir, { recursive: true });
  const labels = { shortLabel: '5 小时', longLabel: '7 天' };
  fs.writeFileSync(f.quotaFile, lines(
    { t: at(2, 1), claude: { five: 30, seven: 10, fiveResetsAt: Math.floor(at(2, 6) / 1000), sevenResetsAt: Math.floor(at(5, 12) / 1000) },
      codex: { at: at(2, 1), short: 20, long: 40, shortResetsAt: at(2, 5), longResetsAt: at(6, 8), ...labels } },
    { t: at(2, 2), claude: { five: 50, seven: 15, fiveResetsAt: Math.floor(at(2, 6) / 1000) + 3, sevenResetsAt: Math.floor(at(5, 12) / 1000) + 2 },
      codex: null },
  ));
  const daily = f.computeReport('daily', at(2));
  assert.deepEqual(daily.quota.claude.fiveResets, [at(2, 6)]);
  assert.deepEqual(daily.quota.claude.sevenResets, []);
  assert.deepEqual(daily.quota.codex.shortResets, [at(2, 5)]);
  assert.deepEqual(daily.quota.codex.longResets, []);

  const r7 = f.computeReport('7d', at(2));
  assert.deepEqual(r7.quota.claude.fiveResets, [at(2, 6)]);
  assert.deepEqual(r7.quota.claude.sevenResets, [at(5, 12)]);
  assert.deepEqual(r7.quota.codex.shortResets, [at(2, 5)]);
  assert.deepEqual(r7.quota.codex.longResets, [at(6, 8)]);
});

test('顶班与原单合计到同一职位，三家用量和总数仍按实际调用对账', async (t) => {
  const f = await setup(t);
  const rows = [['codex', 6], ['gemini', 4], ['claude', 3]];
  for (const [engine, input] of rows) {
    job(f, 'job-' + engine, engine, '甲', 'backend', at(2, 1), at(2, 2),
      { mode: 'write', usage: { input, output: 1 }, ...(engine === 'codex' ? {} : { coveringFor: 'codex' }) });
  }
  const r = f.computeReport('daily', at(2));
  assert.deepEqual(r.byRole, [{ id: 'backend', name: 'backend', engine: null, total: 16 }]);
  assert.equal(r.numbers.total, 16);
  // 只有整单用量、没有逐步日志时，计入开始所在的小时。
  assert.deepEqual(r.series[1], { t: at(2, 1), codex: 7, gemini: 5, claude: 4 });
});

test('日报和最近 7 天补写：旧调度器只重派失败阶段，重复请求、两个后台不会重复派或发布', async (t) => {
  const f = await setup(t);
  const request = await api(f);
  const { server } = await import(pathToFileURL(path.join(f.home, 'app/server.mjs')));
  const now = at(20, 7);
  transcript(f, 'retry', '甲', user(at(2, 10), '干活'), assistant(at(2, 10), 'a', 6, 4));
  const daily = f.computeReport('daily', at(2)), recent = f.computeReport('7d', at(2));
  const read = (r) => f.getReport(r.kind, r.id);
  const claim = (r, stage) => f.reportFile(r.kind, r.id).replace(/\.json$/, '.' + stage + '.claim');
  const url = (r) => '/api/reports/' + r.kind + '/' + r.id + '/retry';
  for (const r of [daily, recent]) {
    const file = f.reportFile(r.kind, r.id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    f.C.writeJSON(file, r);
  }
  const sent = [], notices = [];
  const finish = instantText(f, sent, () => now);
  let fail = true;
  const dispatch = (role, id, prompt) => {
    const { kind } = JSON.parse(prompt.split('\n本期数据\n')[1]);
    if (fail && (role === 'copywriter' || kind === 'daily')) return { ok: false, out: '派出失败' };
    return finish(role, id, prompt);
  };
  const a = f.reportScheduler(dispatch, (...msg) => notices.push(msg));
  const b = f.reportScheduler(dispatch, (...msg) => notices.push(msg));
  a(now);
  b(now);
  a(now);
  const failed = read(daily), copyFailed = read(recent);
  assert.deepEqual([failed.status, copyFailed.status], ['text-failed', 'text-failed']);
  assert.deepEqual(copyFailed.cfo, cfo);
  const published = [daily, recent].map((r) => f.C.readJSON(claim(r, 'publish')));
  assert.ok(published.every((marker) => marker.status === 'text-failed'));
  const events = () => f.H.historyEvents().filter((e) => e.event === 'report');
  assert.equal(events().length, 2);
  const firstClaim = f.C.readJSON(claim(recent, 'cfo'));
  let code;
  server.emit('request', { method: 'POST', url: url(daily), headers: { host: '127.0.0.1:' + (process.env.ZK_PORT || f.C.loadConfig().port) } },
    { writeHead: (n) => { code = n; }, end() {} });
  assert.equal(code, 403, '缺通行码不能补写');
  assert.deepEqual(read(daily), failed);
  const res = await request(url(daily), 'POST');
  assert.deepEqual(res, { code: 200, body: read(daily) });
  assert.deepEqual([res.body.status, res.body.error, res.body.jobs.cfo], ['cfo', null, null]);
  assert.equal(fs.existsSync(claim(daily, 'cfo')), false);
  const conflict = await request(url(daily), 'POST');
  assert.equal(conflict.code, 409);
  assert.match(conflict.body.error, /只有文字解读生成失败/);
  a(now); // 补写又失败，允许再次请求
  assert.equal(read(daily).status, 'text-failed');
  assert.notEqual(read(daily).jobs.cfo, failed.jobs.cfo);
  fail = false;
  f.retryReportText('daily', daily.id);
  const second = await request(url(recent), 'POST');
  assert.equal(second.code, 200);
  assert.deepEqual(read(recent), { ...copyFailed, status: 'copy', error: null, jobs: { cfo: copyFailed.jobs.cfo, copy: null },
    textRetryAt: second.body.textRetryAt, updated: iso(second.body.textRetryAt) });
  assert.deepEqual(f.C.readJSON(claim(recent, 'cfo')), firstClaim);
  assert.equal(fs.existsSync(claim(recent, 'copy')), false);
  // 后来多出来的用量不能进旧报表
  transcript(f, 'late', '甲', user(at(2, 11), '后来'), assistant(at(2, 11), 'b', 200, 100));
  b(now);
  assert.equal((await request(url(recent), 'POST')).code, 409);
  for (const tick of [a, b, a, b]) tick(now);
  assert.deepEqual(sent, [['cfo', '7d', recent.id], ['cfo', 'daily', daily.id],
    ['copywriter', '7d', recent.id], ['copywriter', 'daily', daily.id]]);
  for (const r of [daily, recent]) {
    const done = read(r);
    assert.deepEqual(done, { ...r, jobs: done.jobs, updated: iso(now), status: 'done', cfo, copy });
    assert.equal((await request(url(r), 'POST')).code, 409);
  }
  assert.notEqual(read(recent).jobs.copy, copyFailed.jobs.copy);
  assert.deepEqual([daily, recent].map((r) => f.C.readJSON(claim(r, 'publish'))), published);
  assert.equal(events().length, 2);
  assert.deepEqual(notices, []);
});

test('补写只接受有效期次的日报和最近 7 天报告，旧周报只读，非失败状态回 409', async (t) => {
  const f = await setup(t);
  const request = await api(f);
  const retry = (suffix) => request('/api/reports/' + suffix + '/retry', 'POST');
  const weekly = { ...f.computeReport('weekly', at(2)), status: 'text-failed' };
  const file = f.reportFile('weekly', weekly.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  f.C.writeJSON(file, weekly);
  for (const suffix of ['weekly/' + weekly.id, 'other/' + weekly.id, 'daily/%2e%2e%2fjobs', '7d/2026-1-1', 'daily/2026-02-30']) {
    const res = await retry(suffix);
    assert.equal(res.code, 400);
    assert.match(res.body.error, /日报/);
  }
  assert.deepEqual(f.getReport('weekly', weekly.id), weekly);
  assert.equal((await retry('daily/2025-06-01')).code, 404);
  const r = f.computeReport('daily', at(2));
  const dailyFile = f.reportFile('daily', r.id);
  fs.mkdirSync(path.dirname(dailyFile), { recursive: true });
  for (const status of ['computing', 'cfo', 'copy', 'closed', 'done', 'numbers-only']) {
    f.C.writeJSON(dailyFile, { ...r, status });
    assert.equal((await retry('daily/' + r.id)).code, 409, status);
    assert.deepEqual(f.getReport('daily', r.id), { ...r, status });
  }
});

test('两个进程共用 state，同时点补写只有一份请求成功、同一阶段只派一单', async (t) => {
  const f = await setup(t);
  transcript(f, 'race-retry', '甲', user(at(2, 10), '干活'), assistant(at(2, 10), 'a', 6, 4));
  const r = f.computeReport('daily', at(2));
  const file = f.reportFile(r.kind, r.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  f.C.writeJSON(file, { ...r, status: 'text-failed', jobs: { cfo: 'cx-old', copy: null }, error: '断网' });
  f.C.writeJSON(file.replace(/\.json$/, '.cfo.claim'), { job: 'cx-old', at: at(3) });
  const log = path.join(f.root, 'sent');
  const script = path.join(f.root, 'retry.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
import { retryReportText, reportScheduler } from './_zk/lib/finance.mjs';
const [id, log, now] = process.argv.slice(2);
const tick = reportScheduler((role, job) => {
  fs.appendFileSync(log, job + '\\n');
  return { ok: true };
}, () => {});
tick(Number(now));
try { retryReportText('daily', id); console.log(200); }
catch (e) { console.log(e.status); }
tick(Number(now));`);
  const results = await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, [script, r.id, log, String(at(20, 7))])));
  assert.deepEqual(results.map((v) => Number(v.stdout)).sort(), [200, 409]);
  const current = f.getReport(r.kind, r.id);
  assert.notEqual(current.jobs.cfo, 'cx-old');
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [current.jobs.cfo]);
});
