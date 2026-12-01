import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { api, fixture, lines, until } from './fixture.mjs';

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
  const module = (name) => import(path.join(f.home, 'lib', name + '.mjs'));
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
  const codex = { short: 25, long: 49, shortLabel: '5 小时', longLabel: '7 天' };
  fs.writeFileSync(f.quotaFile, lines({ t: at(2), claude: { five: 65, seven: 15 }, codex },
    { t: at(2, 5), claude: { five: 23, seven: 19 }, codex: null }, { t: at(3), claude: { five: 100, seven: 100 } }));

  const r = f.computeReport('daily', at(2));
  assert.deepEqual(r.numbers, { total: 233, cached: 172, cacheRate: 172 / 327, prevTotal: 9, ctxHigh: 2, compacted: 1,
    waste: 89, wasteCount: 3, calls: 15 });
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
  assert.deepEqual(r.quota, { claude: { samples: [{ t: at(2), five: 65, seven: 15 }, { t: at(2, 5), five: 23, seven: 19 }],
    peakFive: 65, peakSeven: 19 }, codex: { samples: [{ t: at(2), short: 25, long: 49 }], peakShort: 25, peakLong: 49,
    shortLabel: '5 小时', longLabel: '7 天' }, gemini: { total: 49 } });
  const week = f.computeReport('weekly', at(2));
  assert.deepEqual(week.series.map(({ t, claude, codex, gemini }) => [t, claude + codex + gemini]),
    [233, 50, 0, 0, 0, 0, 0].map((v, i) => [at(2 + i), v]));
  assert.equal(week.numbers.prevTotal, 9);
  assert.equal(week.numbers.total, 283);
});

function fakeCommand(f, name, program) {
  const file = path.join(f.home, name);
  fs.writeFileSync(file, '#!/usr/bin/env node\n' + program, { mode: 0o755 });
  return file;
}

test('08:00 出报，经真实职位入口派两次，重启接续、通知和事件去重，两个接口读同一档案', async (t) => {
  const f = await setup(t);
  const { C } = f;
  const request = await api(f);
  const server = await import(path.join(f.home, 'app/server.mjs'));
  C.writeJSON(path.join(f.project, C.PROJECT_META), { code: f.home });
  assert.equal(C.projectOf(f.financeDir), '甲', '代码目录本来会被归到项目，报表派活要显式留空');
  // 默认职位表里已经有首席财务官：换成测试用的这一份
  C.saveRoles([...C.loadRoles().filter((r) => r.id !== 'cfo' && r.name !== '首席财务官'), { id: 'cfo', name: '首席财务官', engine: 'codex', mode: 'read', model: 'gpt-6.2-astra' }]);
  const codex = fakeCommand(f, 'fake-codex', `const fs = require('node:fs'), args = process.argv.slice(2);
fs.writeFileSync('cfo-args.json', JSON.stringify(args));
fs.writeFileSync(args[args.indexOf('-o')+1], ${JSON.stringify(JSON.stringify(cfo))});
console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:4}}));`);
  const gemini = fakeCommand(f, 'fake-gemini', `const fs = require('node:fs'), args = process.argv.slice(2);
fs.writeFileSync('copy-args.json', JSON.stringify(args));
console.log(JSON.stringify({event:'result',result:{response:${JSON.stringify(JSON.stringify(copy))}}}));`);
  f.config({ codex: { command: codex }, gemini: { command: gemini } });
  transcript(f, 'ssssssss', '甲', user(at(2, 9), '问题'), assistant(at(2, 9), 'a', 6, 4));
  const notices = [], stages = [];
  const dispatch = (role, id, prompt) => {
    const stage = f.getReport('daily', '2025-06-02');
    stages.push([stage.status, stage.jobs[stage.status]]);
    assert.equal(stage.jobs[stage.status], id, '派出之前编号已在磁盘');
    return server.dispatchReport(role, id, prompt);
  };
  const scheduler = () => f.reportScheduler(dispatch, (...msg) => notices.push(msg));
  let tick = scheduler();
  tick(at(3, 7, 59));
  assert.deepEqual(f.listReports('daily'), []);
  tick(at(3, 8));
  const read = () => f.getReport('daily', '2025-06-02');
  const daily = read();
  assert.equal(daily.status, 'cfo');
  assert.equal(daily.numbers.prevTotal, null);
  assert.equal(f.getReport('weekly', '2025-05-26').status, 'closed', '周一未开，周二只补最近一周');
  tick(at(3, 8));
  assert.ok(await until(() => C.getJob(daily.jobs.cfo)?.status === 'done'));
  tick = scheduler();
  tick(at(3, 8, 1));
  const text = read();
  assert.equal(text.status, 'copy');
  assert.deepEqual(text.cfo, cfo);
  assert.ok(await until(() => C.getJob(text.jobs.copy)?.status === 'done'));
  tick = scheduler();
  tick(at(3, 8, 2));
  tick(at(3, 8, 3));
  scheduler()(at(3, 8, 4));
  assert.deepEqual(stages, [['cfo', daily.jobs.cfo], ['copy', text.jobs.copy]]);
  assert.equal(C.readJobs().length, 2);
  for (const [key, id] of Object.entries(text.jobs)) {
    const j = C.getJob(id);
    assert.equal(j.source, 'finance');
    assert.equal(j.project, null);
    assert.equal(j.cwd, f.financeDir);
    assert.equal(j.role.id, key === 'cfo' ? 'cfo' : 'copywriter');
  }
  const args = C.readJSON(path.join(f.financeDir, 'cfo-args.json'));
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6.2-astra');
  assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
  assert.deepEqual(C.readJSON(args[args.indexOf('--output-schema') + 1]), f.cfoSchema);
  const payload = (s) => JSON.parse(s.split('\n本期数据\n')[1]);
  const { cfo: unusedCfo, copy: unusedCopy, jobs: unusedJobs, ...input } = daily;
  assert.deepEqual(payload(args.at(-1)), input);
  assert.deepEqual(payload(C.readJSON(path.join(f.financeDir, 'copy-args.json'))[1]), { kind: daily.kind, id: daily.id, from: daily.from, to: daily.to, cfo });
  assert.deepEqual(notices, [['中控 · 6月2日 日报已出', copy.headline]]);
  const events = f.H.historyEvents().filter((e) => e.event === 'report');
  assert.deepEqual(events.map((e) => e.status), ['closed', 'done']);
  assert.deepEqual(events[1], { t: events[1].t, event: 'report', kind: 'daily', id: daily.id, status: 'done', headline: copy.headline,
    role: { id: 'cfo', name: '首席财务官' }, project: null });
  const result = await request('/api/reports/daily/' + daily.id);
  assert.deepEqual(result, { code: 200, body: { ...read(), status: 'done', copy } });
  assert.deepEqual(await request('/api/reports?kind=daily'), { code: 200, body: { items: [
    { id: daily.id, kind: 'daily', from: at(2), to: at(3), status: 'done', mood: '平稳', headline: copy.headline }] } });
  assert.deepEqual(await request('/api/reports/weekly/2025-05-05'), { code: 404, body: { error: '这一期没有报表' } });
  assert.equal((await request('/api/reports/%2e%2e%2fjobs/2025-06-02')).code, 404);
  assert.equal((await request('/api/reports?kind=other')).code, 400);
  assert.deepEqual((await request('/api/reports?kind=weekly')).body.items.map((i) => [i.status, i.headline, i.mood]), [['closed', null, null]]);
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
  // 6 月 2 日有用量，最近的周报也会派出一次，这里将时间拨到下一周再开。
  tick(at(18, 8));
  scheduler()(at(18, 8, 1));
  assert.equal(dispatches.length, 1);
  assert.deepEqual(notices, []);
  const events = f.H.historyEvents().filter((e) => e.event === 'report');
  assert.deepEqual(events.map((e) => [e.kind, e.id, e.status]), [
    ['daily', '2025-06-02', 'text-failed'], ['daily', '2025-06-17', 'closed'], ['weekly', '2025-06-09', 'closed']]);
  assert.deepEqual(f.listReports('daily').map((i) => i.id), ['2025-06-17', '2025-06-02']);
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

test('额度每小时采一次，闲时不探测；钩子和跨小时的后台 Claude 都能刷新额度圈', async (t) => {
  const f = await setup(t);
  const file = path.join(f.C.STATE, 'usage-claude.json');
  const before = { model: '本机配置', contexts: { 甲: { session: 's', size: 500 } }, updated: 1, rate_limits: {} };
  f.C.writeJSON(file, before);
  const limits = { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: 0.65, resetsAt: 1796170800 }, seven_day: { utilization: 0.15, resetsAt: 1796709600 } } } };
  const log = path.join(f.financeDir, 'probe.jsonl');
  const fake = fakeCommand(f, 'fake-haiku', `const fs = require('node:fs');
fs.appendFileSync('probe.jsonl',JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),background:process.env.ZK_BACKGROUND})+'\\n');
console.log(JSON.stringify({type:'system'})); console.log(${JSON.stringify(JSON.stringify(limits))});`);
  f.config({ claude: { command: fake } });
  const source = () => ({ short: { used: 42 }, long: { used: 30 }, shortLabel: '5 小时', longLabel: '7 天' });
  const sample = f.quotaSampler(source);
  await sample(at(2, 8));
  f.C.appendEvent({ t: at(2, 8, 40), session: 's', event: 'prompt' });
  await f.quotaSampler(source)(at(2, 8, 59));
  assert.equal(fs.existsSync(log), false);
  assert.deepEqual(f.C.readJSON(file), before);
  await Promise.all([sample(at(2, 9)), sample(at(2, 9, 5))]);
  await f.quotaSampler(source)(at(2, 9, 55));
  const invocation = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(invocation(), [{ cwd: fs.realpathSync(f.financeDir), background: '1',
    args: ['-p', '只回答：好', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose'] }]);
  assert.deepEqual(f.quotaSamples(), [8, 9].map((h) => ({ t: at(2, h), codex: { short: 42, long: 30, shortLabel: '5 小时', longLabel: '7 天' },
    claude: h === 8 ? null : { five: 65, seven: 15, fiveResetsAt: 1796170800, sevenResetsAt: 1796709600 } })));
  assert.deepEqual(f.C.readJSON(file), { ...before, updated: at(2, 9), rate_limits: {
    five_hour: { used_percentage: 65, resets_at: 1796170800 }, seven_day: { used_percentage: 15, resets_at: 1796709600 } } });
  f.C.saveJob({ id: 'cc-active', kind: 'claude', started: iso(at(2, 7)), ended: iso(at(2, 9, 30)), status: 'done' });
  await sample(at(2, 10));
  await sample(at(2, 11));
  assert.equal(invocation().length, 2);
  assert.deepEqual(f.C.readJobs().map((j) => j.id), ['cc-active']);
  assert.deepEqual(f.H.historyEvents().map((e) => e.event), ['prompt']);
  assert.equal(f.computeReport('daily', at(2)).numbers.total, 0);
  assert.equal(f.quotaSamples().at(-1).claude, null);
});

test('Codex 从会话分步计量，跨日续接与重复 token_count 互不串账', async (t) => {
  const f = await setup(t);
  const oldHome = process.env.HOME;
  process.env.HOME = f.root;
  t.after(() => { process.env.HOME = oldHome; });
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

test('周一只发布上周周报，预留编号后重启用原编号派出，已记事件的终态不重复通知', async (t) => {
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
  assert.deepEqual(f.listReports('weekly'), []);
  const r = f.computeReport('weekly', at(2), now);
  const file = f.reportFile('weekly', r.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  r.status = 'cfo';
  r.jobs.cfo = f.C.newId('cx');
  f.C.writeJSON(file, r); // 模拟预留编号、尚未启动命令时退出
  for (let i = 0; i < 3; i++) scheduler()(now + i * 60000);
  assert.equal(dispatches.length, 2);
  assert.deepEqual(dispatches[0], ['cfo', r.jobs.cfo]);
  assert.deepEqual(notices, [['中控 · 上周周报已出', copy.headline]]);
  assert.deepEqual(f.listReports('weekly').map((i) => [i.id, i.from, i.to]), [['2025-06-02', at(2), at(9)]]);
  const done = f.C.readJSON(file);
  f.C.writeJSON(file, { ...done, status: 'copy' }); // 模拟已记事件，终态尚未写回
  scheduler()(now + 180000);
  assert.equal(f.C.readJSON(file).status, 'done');
  assert.equal(f.H.historyEvents().filter((e) => e.event === 'report' && e.kind === 'weekly').length, 1);
  assert.equal(notices.length, 1);
});

test('仅剩累计快照的续接任务扣去原会话，普通停止不算白花', async (t) => {
  const f = await setup(t);
  const cx = (n) => ({ type: 'turn.completed', usage: { input_tokens: n, output_tokens: 5, cached_input_tokens: 4 } });
  const gm = (n) => ({ event: 'result', result: { usage: { input_tokens: n, output_tokens: 8, thinking_tokens: 3, cache_read_tokens: 20 } } });
  const oldHome = process.env.HOME;
  process.env.HOME = f.root;
  t.after(() => { process.env.HOME = oldHome; });
  for (const [kind, usage] of [['codex', cx], ['gemini', gm]]) {
    const sessionId = 'session-' + kind, parent = 'old-' + kind;
    job(f, parent, kind, null, kind, at(1, 12), at(1, 13), { sessionId }, usage(30));
    job(f, 'new-' + kind, kind, null, kind, at(2, 8), at(2, 9), { parent, sessionId, resumeSession: sessionId, status: 'stopped' }, usage(40));
  }
  const r = f.computeReport('daily', at(2));
  assert.deepEqual(r.series[8], { t: at(2, 8), claude: 0, codex: 10, gemini: 10 });
  assert.deepEqual([r.numbers.total, r.numbers.calls, r.numbers.cached, r.numbers.wasteCount, r.numbers.prevTotal], [20, 2, 0, 0, 69]);
});
