import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  parseCodex, parseGemini, parseClaude, skillUses, problemCodes, copyText,
  contextWindow, latestClaudeContext, watchdogSessions, transcriptAction,
} from '../lib/history.mjs';
import { projectSessionList } from '../lib/feed.mjs';
import * as C from '../lib/core.mjs';
import { fixture, lines, writeCommand } from './fixture.mjs';
const library = ['a', 'b', 'c', 'd'].map((id) => ({ id, name: '技能' + id, file: '/team/skills/' + id + '/SKILL.md' }));
const scope = { library, root: '/team/skills', assigned: ['a'], asked: ['b','d'], t: 100 };
const item = (id, command, exit_code, aggregated_output = '') => ({ type: 'item.completed',
  item: { id, type: 'command_execution', command, exit_code, aggregated_output } });
const agent = (id, content, usage = {}, more = {}) => ({ type: 'assistant', timestamp: 200,
  message: { id, model: 'claude-opus', usage, content }, ...more });
const tool = (id, name, input) => ({ type: 'tool_use', id, name, input });
const user = (timestamp, content, more = {}) => ({ type: 'user', timestamp, message: { content }, ...more });
const result = (id, content, is_error = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error });

test('Codex 合并命令事件，保留退出错误与技能读取证据', () => {
  const a = item('a', "/bin/zsh -lc 'cat /team/skills/a/SKILL.md'", 0, '文件正文');
  const log = lines('# 2026-12-01T00:00:00Z 运行：codex exec --sandbox read-only', '# 目录：/team',
    { type: 'thread.started', thread_id: 'session' }, { ...a, type: 'item.started' }, a,
    item('b', 'node --test', 1, '失败'.repeat(2500)), { type: 'item.completed', item: { type: 'agent_message', text: '不显示回复' } },
    { type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 8, output_tokens: 5, reasoning_output_tokens: 2 } });
  const parsed = parseCodex(log);
  assert.equal(parsed.steps.length, 2);
  assert.equal(parsed.steps[1].error.length, 4000);
  assert.equal(parsed.steps[0].ok, true);
  assert.deepEqual(parsed.usage, { input: 20, cached: 8, output: 5, thinking: 2 });
  assert.equal(parsed.actualModel, null);
  assert.equal(parsed.header.cwd, '/team');
  assert.equal(skillUses(parsed.steps, scope)[0].status, 'used-assigned');
  assert.doesNotMatch(JSON.stringify(parsed), /文件正文|不显示回复/);
  assert.equal(parseCodex('').usage, null);
});

test('Antigravity 合并步骤，只加本单 DONE 助手用量，保留 ERROR 和 read_file', () => {
  const step = (step_index, state, step_type, fields) => ({ event: 'step_update', step_update: { step_index, state, step_type, ...fields } });
  const usage = { input_tokens: 20, cache_read_tokens: 10, output_tokens: 8, thinking_tokens: 3 };
  const read = { tool_name: 'read_file', tool_info: { parameters: { Path: library[1].file } } };
  const err = { tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'false' }, error: { message: '原始错误' } } };
  const done = step(2, 'DONE', 'agent_response', { usage });
  const parsed = parseGemini(lines({ event: 'init', init: { model: '实际模型' } },
    step(1, 'ACTIVE', 'tool', read), step(1, 'DONE', 'tool', read), step(2, 'ACTIVE', 'agent_response', { usage }),
    done, done, step(3, 'ERROR', 'tool', err), step(4, 'ERROR', 'agent_response', { usage }), step(5, 'DONE', 'agent_response', { usage }),
    { event: 'result', result: { usage: { input_tokens: 99000 } } }));
  assert.equal(parsed.actualModel, '实际模型');
  assert.deepEqual(parsed.usage, { input: 40, cached: 20, output: 16, thinking: 6 });
  assert.deepEqual(parsed.steps.map((s) => [s.ok,s.error]), [[true,null],[false,'原始错误'],[false,'步骤状态 ERROR']]);
  assert.equal(skillUses(parsed.steps, scope)[0].status, 'used-asked');
  assert.equal(parseGemini(lines({ event: 'result', result: { usage } })).usage, null);
  for (const tool_name of ['read_url_content', 'open_browser_url', 'search_web']) {
    const web = parseGemini(lines(step(1, 'DONE', 'tool', { tool_name })));
    assert.equal(web.steps[0].text, '查网页', tool_name);
  }
});

test('技能区分点名、分配、未读、未授权、读取报错、内置和旧记录', () => {
  const parsed = parseCodex(lines(...[
    ['cat /team/skills/a/SKILL.md', 0], ['head /team/skills/b/SKILL.md', 0], ['cat /team/skills/c/SKILL.md', 0],
    ['cat /team/skills/a/SKILL.md', 1], ['cat "/builtin/技能 X/SKILL.md"', 0],
    ['echo /team/skills/d/SKILL.md', 0], ['rg --files -g SKILL.md', 0],
  ].map(([cmd,code],i) => item(i,cmd,code))));
  const uses = skillUses(parsed.steps, scope);
  assert.deepEqual(uses.map((s) => s.status), ['used-assigned','used-asked','unauthorized','read-failed','builtin','asked-unused']);
  assert.equal(uses[4].id, null);
  assert.equal(uses[4].name, '技能 X');
  assert.equal(skillUses(parsed.steps, { ...scope, assigned: null })[0].status, 'old-record');
});

test('Claude Code 以真实用户消息切轮，去重用量，关联工具结果、压缩和子任务', () => {
  const usage = { input_tokens: 9, cache_creation_input_tokens: 2, cache_read_input_tokens: 8, output_tokens: 4, output_tokens_details: { thinking_tokens: 3 } };
  const content = [tool('t1', 'Read', { file_path: library[0].file })];
  const parsed = parseClaude(lines(user(10, '<system-reminder>\n提醒正文\n</system-reminder>\n\n  用户原话第一行\n第二行原话'), agent('a', content, usage),
    agent('a', [tool('t2', 'Bash', { command: 'zk role 开发 . -' }), tool('t3', 'Agent', { prompt: '秘密子任务' })], usage),
    user(220, [result('t1', '权限被拒绝', true), result('t2', '已派出：开发\n工单号：cx-1234-111111-1234\n等结果：…')]),
    user(230, '钩子消息', { isMeta: true }), user(240, '摘要', { isCompactSummary: true }),
    user(250, '子任务', { isSidechain: true, agentId: '子甲' }), agent('side', [], usage, { isSidechain: true, agentId: '子甲' }),
    { type: 'system', subtype: 'compact_boundary', timestamp: 260 }, user(300, [{ type: 'text', text: '第二句秘密' }]),
    agent('b', [{ type: 'text', text: '秘密助手原话' }], usage, { timestamp: 330 })));
  assert.equal(parsed.length, 2);
  // 历史页保留用户那句话的第一行（去掉系统提醒）
  assert.deepEqual(parsed.map((r) => r.prompt), ['用户原话第一行', '第二句秘密']);
  assert.deepEqual(parsed[0].usage, { input: 11, cached: 8, output: 4, thinking: 3 });
  assert.equal(parsed[0].used, 19);
  assert.deepEqual(parsed.map((r) => [r.turn,r.started,r.compacted,r.subtasks]), [[1,10,true,1],[2,300,false,0]]);
  assert.deepEqual(parsed[0].dispatched, ['cx-1234-111111-1234']);
  assert.equal(parsed[0].steps[0].error, '权限被拒绝');
  assert.equal(skillUses(parsed[0].steps, scope)[0].status, 'read-failed');
  const copy = copyText({ ...parsed[0], kind: 'turn', session: 'abc123', durationMs: 260, skills: [] }, parsed[0].steps, null, '/tmp/transcript.jsonl');
  assert.match(copy, /权限被拒绝/);
  assert.match(copy, /主控对话 abc123 第 1 轮\n用户的话：用户原话第一行/);
  // 助手正文、子任务的提示词、钩子消息、系统提醒和第二行以后不留
  assert.doesNotMatch(JSON.stringify(parsed) + copy, /秘密子任务|秘密助手原话|钩子消息|提醒正文|第二行原话/);
  // 只有图片、没有文字的一轮没有 prompt；计量没记录时是 null，不算成 0
  const image = parseClaude(lines(user(10, [{ type: 'image', source: {} }]), agent('a', [], null)));
  assert.deepEqual([image[0].prompt, image[0].usage], [null, null]);
  // 后台任务完成的通知那一轮没有用户的话；贴进来的内容只去掉标签；200 字封顶
  assert.deepEqual(parseClaude(lines(user(10, '<task-notification>\n<task-id>x</task-id>\n</task-notification>'),
    user(20, [{ type: 'text', text: '\n\n<pasted_content id="a1">\n贴进来的第一行\n第二行\n</pasted_content id="a1">\n' }]),
    user(30, '长'.repeat(300)))).map((r) => r.prompt), [null, '贴进来的第一行', '长'.repeat(200)]);
});

test('旧工单的只读写入警告和新警告都归为 gemini-wrote', () => {
  for (const name of ['Gemini', 'Antigravity']) {
    const warnings = [`${name} 动了文件（应该只读），需要人工干预。a.js`];
    assert.ok(problemCodes({ warnings }).includes('gemini-wrote'), name);
    assert.ok(!problemCodes({ warnings: [`${name} 试过改文件，但没改成（应该只读）：a.js`] }).includes('gemini-wrote'), name);
  }
});

test('问题代号与阈值按实际值计算，复制最多五条原始错误', () => {
  const c = { kind: 'job', status: 'failed', exitCode: 9, summary: '', warnings: ['Antigravity 动了文件'], mustFix: 1, errorCount: 6,
    skills: ['asked-unused','read-failed','unauthorized'].map((status) => ({ status })), context: { used: 80, window: 100 } };
  assert.deepEqual(problemCodes(c), ['failed','exit','empty','warning','gemini-wrote','mustfix','tool-error','skill-unused','skill-failed','skill-unauthorized','ctx-high','no-project']);
  assert.deepEqual(problemCodes({ ...c, status: 'lost' }).slice(0,1), ['lost']);
  assert.deepEqual(problemCodes({ status:'stopped',project:'甲' }), ['stopped']);
  assert.deepEqual(problemCodes({ status:'running',durationMs:1800000,project:'甲' }), ['long-running']);
  assert.deepEqual(problemCodes({ compacted:true,project:'甲',context:{used:79,window:100} }), ['compacted']);
  const copy = copyText(c, Array.from({ length: 6 }, () => ({ text:'运行测试', ok:false, error:'错'.repeat(1000) })), {}, '/tmp/工单.log');
  assert.equal(copy.match(/出错步骤/g).length, 5);
  assert.equal(copy.match(/错{800}/g).length, 5);
  assert.doesNotMatch(copy, /错{801}/);
});

test('同一次批准只提醒一次，停滞要求钩子和对话记录都沉默', () => {
  const thresholds = { mainSilentMin: 30, permissionRemindMin: 10 };
  const e = (event, t, extra) => ({ event, t, project: '甲', session: 's', transcript: '/log', ...extra });
  const check = (events, min, changed = 1) => watchdogSessions(events, thresholds, min * 60000, () => changed)[0];
  const prompt = e('prompt', 100), permission = e('permission', 200);
  assert.equal(check([prompt], 31, 20 * 60000).stalled, false);
  assert.equal(check([prompt], 31).report, true);
  assert.equal(check([prompt,e('watchdog', 31 * 60000, { action: 'report' })], 32).report, false);
  assert.equal(check([permission,e('permission', 8 * 60000)], 11).remind, true);
  assert.equal(check([permission,e('watchdog', 11 * 60000, { action: 'remind' })], 12).remind, false);
  assert.equal(check([permission,e('stop', 12 * 60000),e('permission', 13 * 60000)], 24).remind, true);
  // 没有会话号、记录文件不在了、超过 7 天的对话都不看
  assert.equal(check([e('prompt', 100, { session: undefined })], 31), undefined);
  assert.equal(check([prompt], 31, 0), undefined);
  assert.equal(check([prompt], 8 * 24 * 60), undefined);
});

test('主控和工单的静默按单调时钟算：电脑睡眠（墙上时钟往前跳）不算没动静', () => {
  // 工单的输出计时
  let mono = 0;
  const meter = C.silenceMeter(30 * 60000, () => mono);
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5 * 3600000; // 睡了 5 小时
    assert.equal(meter.silent(), false);
    mono = 29 * 60000;
    assert.equal(meter.silent(), false);
    meter.touch();
    mono += 30 * 60000;
    assert.equal(meter.silent(), true);
  } finally { Date.now = realNow; }
  // 后台的主控检查：第一次见到按墙上时钟估，之后只按单调时钟
  let wall = 100 * 60000, clock = 0;
  const quiet = C.quietTracker(() => clock, () => wall);
  assert.equal(quiet('s', 90 * 60000), 10 * 60000);
  wall += 3 * 3600000; // 睡了 3 小时，单调时钟没走
  assert.equal(quiet('s', 90 * 60000), 10 * 60000);
  clock += 25 * 60000;
  assert.equal(quiet('s', 90 * 60000), 35 * 60000);
  assert.equal(quiet('s', wall), 0); // 有新动静就从这一刻重新算
  // 看门狗用传进来的计时：墙上时钟早就超过 30 分钟，单调时钟算才 10 分钟，不算卡住
  const ev = { event: 'prompt', t: 0, project: '甲', session: 's', transcript: '/log' };
  const [state] = watchdogSessions([ev], { mainSilentMin: 30, permissionRemindMin: 10 }, 5 * 3600000, () => 1, () => 10 * 60000);
  assert.deepEqual([state.stalled, state.report], [false, false]);
  assert.equal(C.monotonicMs() <= performance.now(), true);
});

test('轮换保留同分钟多个档案和旧版 .old，按毫秒翻页不漏同刻事件', async (t) => {
  const { C,H } = await fixture(t);
  fs.writeFileSync(C.EVENTS + '.old', lines({ event:'old', t:1 }) + '\n');
  for (let i=0; i<2; i++) {
    fs.appendFileSync(C.EVENTS, lines({ event:'large', project:'甲', t:2, text:'x'.repeat(5*1024*1024) }) + '\n');
    C.appendEvent({ event:'next', t:3+i });
  }
  assert.equal(fs.readdirSync(C.STATE).filter((f) => /^events-/.test(f)).length, 2);
  const q = new URLSearchParams('limit=1&before=3');
  const a = H.eventPage(q);
  assert.deepEqual(a.events.map((e) => e.event), ['large','large']);
  assert.equal(a.next, 2);
  q.set('before', String(a.next));
  assert.deepEqual(H.eventPage(q), { events:[{event:'old',t:1}],next:null });
});

test('上下文按状态栏、配置、模型选窗口，两个阈值处理后仍不重复', async (t) => {
  const { C,root,zk } = await fixture(t);
  assert.deepEqual([contextWindow('Opus',null,null), contextWindow('sonnet',null,null),contextWindow('opus',null,800),contextWindow('opus',100,800)],
    [1000000,200000,800,100]);
  const transcript = path.join(root,'transcript.jsonl');
  // 状态栏记下的窗口大小只在会话号对得上时用
  C.writeJSON(path.join(C.STATE,'usage-claude.json'),{contexts:{甲:{size:100,session:'other-s'}}});
  const input = JSON.stringify({session_id:'test-s', transcript_path: transcript});
  fs.writeFileSync(transcript,lines(agent('a',[],{input_tokens:10,cache_read_input_tokens:60,cache_creation_input_tokens:10}),
    {type:'attachment',padding:'文'.repeat(90000)}));
  assert.deepEqual(latestClaudeContext(transcript,100,null),{used:80,window:100});
  zk(['hook','stop'],input);
  assert.deepEqual(C.listInbox(), [], '别的会话的窗口大小不能用：按模型推是 100 万，用量才 80');
  C.writeJSON(path.join(C.STATE,'usage-claude.json'),{contexts:{甲:{size:100,session:'test-s'}}});
  zk(['hook','stop'],input);
  assert.deepEqual(C.listInbox().map((i) => i.key), ['ctx80:test-s']);
  C.resolveInbox('ctx80:test-s');
  fs.appendFileSync(transcript,'\n' + lines(agent('b',[],{input_tokens:90})));
  zk(['hook','prompt'],input);
  zk(['hook','stop'],input);
  assert.deepEqual(C.listInbox().map((i) => i.key), ['ctx90:test-s']);
  assert.equal(C.listInbox(true).length,2);
});

test('看门狗停掉沉默的进程，只自动派一次；续接和重派保留任务、技能和统计', async (t) => {
  const {C,H,home,project,config,zk} = await fixture(t);
  const libDir = path.join(home,'skills','a');
  fs.mkdirSync(libDir,{ recursive:true });
  fs.writeFileSync(path.join(libDir,'SKILL.md'),'---\nname: 技能甲\n---\n');
  const roles = C.loadRoles();
  roles.find((r) => r.id === 'research').skills = ['a'];
  C.writeJSON(C.ROLES_FILE,roles);
  const fake = path.join(home,'fake-engine.mjs');
  writeCommand(fake, [
    "if (!process.argv.join(' ').includes('无会话')) console.error(JSON.stringify({ type: 'thread.started', thread_id: 'fake-session' }));",
    'setTimeout(() => {}, 6000);',
  ].join('\n'), { promptInArgs: true });
  config({watchdog:{jobSilentMin:.03}, codex:{command:fake}});
  for (const task of ['有会话','无会话']) {
    const taskId = C.addTask('甲',{title:task}).id;
    const output = zk(['role','research',project,task,'--task',taskId,'--skill','a']);
    const id = output.match(/工单号：(\S+)/)[1];
    let child, entry;
    for (let i=0; i<600 && !entry; i++) {
      await new Promise((r) => setTimeout(r,30));
      child = C.readJobs().find((j) => j.parent === id);
      entry = child && C.listInbox().find((i) => i.key === 'watchdog:'+child.id);
    }
    assert.ok(entry, '自动重来的工单应当报告');
    assert.deepEqual([C.getJob(id).status,child.status,child.autoRetry,child.taskId],['stopped','stopped',true,taskId]);
    assert.deepEqual([C.getJob(id).retriedBy,C.getJob(id).retrying],[child.id,undefined]);
    assert.equal(child.resumeSession ?? null, task === '有会话' ? 'fake-session' : null, C.readText(C.jobLog(id)));
    assert.deepEqual(child.askedSkills,['a']);
    assert.deepEqual(child.assignedSkills,['a']);
    assert.equal(child.skills[0].status,'asked-unused');
    assert.equal(child.actualModel,null);
    assert.equal(child.usage,null);
    assert.equal(child.toolCount,0);
    assert.ok(C.loadTasks('甲').tasks.find((v) => v.id === taskId).jobs.includes(child.id));
    assert.equal(C.readJobs().filter((j) => j.parent === child.id).length,0);
    assert.equal(entry.detail,H.jobCopyText(child));
    assert.deepEqual(H.historyEvents().filter((e) => [id,child.id].includes(e.job) && e.event === 'watchdog').map((e) => e.action),['retry','report']);
  }
});

test('老工单按需解析，详情、筛选、技能汇总和派活链共用同一条调用', async (t) => {
  const { C, H, project, root, home } = await fixture(t);
  const session = 'abc12345-session';
  const file = path.join(root, 'claude.jsonl'), id = 'gm-0111-111111-1111';
  fs.writeFileSync(file, lines(user(100, '用户正文'), agent('a', [tool('dispatch', 'Bash', { command: 'zk role 测试 . -' })]),
    user(210, [result('dispatch', '已派出：测试\n工单号：' + id)])));
  C.appendEvent({ event:'prompt', t:100, project:'甲', session, transcript:file });
  C.appendEvent({ event:'stop', t:230, project:'甲', session, transcript:file });
  const job = { id, kind:'gemini', mode:'copy', project:'甲', role:{id:'copywriter',name:'文案'}, cwd:project,
    started:201, ended:229, status:'done', model:'requested', task:'检查文案', taskId:'t1', askedSkills:['a'], warnings:[] };
  C.saveJob(job);
  const other = { ...job, id:'gm-child', parent:id, mode:'ask', project:null, started:300, taskId:null };
  C.saveJob(other);
  fs.writeFileSync(C.jobResult(id),'## 结果\n可以交付');
  fs.writeFileSync(C.jobLog(id), lines('# 2026-12-01T00:00:00Z 运行：agy -p 问题', '# 目录：'+project,
    { event:'init', init:{model:'actual'} }, { event:'step_update',step_update:{step_index:1,state:'DONE',step_type:'tool',
      tool_name:'read_file',tool_info:{parameters:{Path:path.join(home,'skills/a/SKILL.md')}}} }));
  const q = (s) => new URLSearchParams(s);
  const detail = H.historyDetail('job',id);
  assert.equal(detail.call.actualModel,'actual');
  assert.equal(detail.call.summary,'可以交付');
  assert.equal(detail.call.usage,null);
  assert.equal(detail.snapshot.assignedSkills,null);
  assert.deepEqual(detail.chain,{parent:null,children:['gm-child'],sameTask:[],dispatchedBy:{session,turn:1}});
  assert.deepEqual(H.historyDetail('turn',session,1).dispatched,[detail.call]);
  assert.equal(H.callsPage(q('project=甲&role=copywriter&engine=gemini&q=文案')).items[0].id,id);
  assert.deepEqual(H.callsPage(q('project=__none__&problems=1&since=250')).items.map((c) => c.id),['gm-child']);
  assert.deepEqual(H.skillsPage(q('project=甲')).skills[0].counts,{used:1,askedUnused:0,failed:0,unauthorized:0});
  assert.equal(H.historyContexts().items[0].id,session);
  assert.equal(Object.hasOwn(C.getJob(id),'actualModel'),false);
  assert.equal(H.historyDetail('job','../' + id),null);
});

test('看门狗跨检查去重、文件恢复活动后关闭待处理，中断工单只报告一次', async (t) => {
  const { C,H,root } = await fixture(t);
  const transcript = path.join(root,'对话.jsonl'), now = Date.now(), hour = 3600000;
  fs.writeFileSync(transcript,'');
  fs.utimesSync(transcript, new Date(now-hour), new Date(now-hour));
  C.appendEvent({ event:'prompt', t:now-hour, session:'s', transcript, project:'甲' });
  C.appendEvent({ event:'permission', t:now-hour, session:'p', transcript, project:'乙' });
  H.runMainWatchdog(); H.runMainWatchdog();
  assert.equal(C.listInbox().filter((i) => i.key === 'stall:s').length,1);
  assert.deepEqual(H.historyEvents().filter((e) => e.event === 'watchdog').map((e) => e.action).sort(),['remind','report']);
  fs.utimesSync(transcript,new Date(),new Date());
  H.runMainWatchdog();
  assert.deepEqual(C.listInbox(),[]);
  C.saveJob({ id:'lost-fixture',kind:'codex',status:'running',pid:2147483647,started:new Date(now-hour).toISOString() });
  assert.equal(C.listJobs()[0].status,'lost');
  C.resolveInbox('lost:lost-fixture');
  C.listJobs();
  assert.equal(H.historyEvents().filter((e) => e.job === 'lost-fixture' && e.action === 'report').length,1);
  assert.equal(C.readJobs().length,1);
});

test('手动续接采用新分配快照，完工保存用量并对 90% 的 Codex 会话报警', async (t) => {
  const { C, home, root, project, config, zk } = await fixture(t);
  fs.mkdirSync(path.join(home,'skills','a'),{recursive:true});
  fs.writeFileSync(path.join(home,'skills','a','SKILL.md'),'技能甲');
  const roles = C.loadRoles();
  roles.find((r) => r.id === 'research').skills = ['a'];
  C.writeJSON(C.ROLES_FILE,roles);
  C.saveJob({id:'cx-parent',kind:'codex',mode:'read',cwd:project,project:'甲',model:'requested',role:{id:'research',name:'调研员'},
    assignedSkills:[],askedSkills:['a'],status:'done',sessionId:'fixture-session',started:1,ended:2,warnings:[]});
  const dir = path.join(root,'.codex/sessions/2026/01/01');
  fs.mkdirSync(dir,{recursive:true});
  const file = path.join(dir,'rollout-2026-01-01-fixture-session.jsonl');
  const fake = path.join(home,'fake-engine.mjs');
  writeCommand(fake,[
    "const fs = require('node:fs');",
    "const payload = {type:'token_count',info:{last_token_usage:{input_tokens:90},model_context_window:100}};",
    'fs.writeFileSync('+ JSON.stringify(file) + ', JSON.stringify({timestamp:Date.now(),payload}));',
    "fs.writeFileSync(process.argv[process.argv.indexOf('-o')+1],'已完成');",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,cached_input_tokens:5,output_tokens:3}}));",
  ].join('\n'));
  config({codex:{command:fake}});
  const id = zk(['codex','resume','cx-parent','接着做']).match(/工单号：(\S+)/)[1];
  let job;
  for (let i=0;i<100;i++) {
    job = C.getJob(id);
    if (job?.status === 'done') break;
    await new Promise((r) => setTimeout(r,30));
  }
  assert.equal(job.status,'done');
  assert.deepEqual(job.assignedSkills,['a']);
  assert.deepEqual(job.askedSkills,['a']);
  assert.deepEqual(job.usage,{input:12,cached:5,output:3,thinking:null});
  assert.deepEqual(job.context,{used:90,window:100});
  assert.equal(job.actualModel,null);
  assert.match(job.warnings.join(''),/90%/);
  assert.equal(job.autoRetry,undefined);
});

test('历史：主控每一轮带用户那句话的第一行，事件和技能在服务端按职位、工具、出问题筛完再分页', async (t) => {
  const { C, H, root, project } = await fixture(t);
  const session = 'sess-filter-1';
  const file = path.join(root, 'claude.jsonl');
  fs.writeFileSync(file, lines(user(100, '帮我派个活\n第二行'), agent('a', [tool('d', 'Bash', { command: 'zk role 调研员 . -' })], null),
    user(150, [result('d', '已派出：调研员\n工单号：cx-f1')])));
  C.appendEvent({ event: 'prompt', t: 100, project: '甲', session, transcript: file });
  C.appendEvent({ event: 'permission', t: 120, project: '甲', session, message: '批准' });
  C.appendEvent({ event: 'resume', t: 130, project: '甲', session });
  C.appendEvent({ event: 'dispatch', t: 140, project: '甲', job: 'cx-f1', kind: 'codex', mode: 'read', role: { id: 'research', name: '调研员' } });
  C.appendEvent({ event: 'return', t: 160, project: '甲', job: 'cx-f1', kind: 'codex', mode: 'read', status: 'failed', role: { id: 'research', name: '调研员' } });
  C.appendEvent({ event: 'return', t: 170, project: '甲', job: 'gm-f2', kind: 'gemini', mode: 'copy', status: 'done' });
  C.appendEvent({ event: 'task', t: 180, project: '甲', taskId: 't1', action: 'update', status: 'blocked', by: 'user' });
  C.appendEvent({ event: 'watchdog', t: 190, project: '甲', session, action: 'remind' });
  C.saveJob({ id: 'cx-f1', kind: 'codex', mode: 'read', project: '甲', cwd: project, role: { id: 'research', name: '调研员' }, model: 'm',
    status: 'failed', started: 140, ended: 160, askedSkills: ['s1'], warnings: [] });
  const q = (s) => new URLSearchParams(s);
  const ev = (s) => H.eventPage(q(s)).events.map((e) => e.event + '@' + e.t);
  // 「主控对话」类型也认 resume
  assert.deepEqual(ev('type=start,prompt,stop,idle,end'), ['resume@130', 'prompt@100']);
  assert.deepEqual(ev('role=research'), ['return@160', 'dispatch@140']);
  assert.deepEqual(ev('engine=gemini'), ['return@170']);
  assert.deepEqual(ev('role=pm&type=dispatch,return'), ['dispatch@140']);
  assert.deepEqual(ev('problems=1'), ['watchdog@190', 'task@180', 'return@160']);
  // 筛完再分页：第一页就有符合的，游标接着往前翻
  const first = H.eventPage(q('role=research&limit=1'));
  assert.deepEqual([first.events.map((e) => e.t), first.next], [[160], 160]);
  assert.deepEqual(H.eventPage(q('role=research&limit=1&before=160')).events.map((e) => e.t), [140]);
  // 技能：调研员这一单点名了没用，算出问题；按主控筛就没有
  assert.deepEqual(H.skillsPage(q('role=research&problems=1')).uses.map((u) => [u.callId, u.status]), [['cx-f1', 'asked-unused']]);
  assert.deepEqual(H.skillsPage(q('engine=claude')).uses, []);
  assert.deepEqual(H.skillsPage(q('engine=codex')).uses.length, 1);
  // 主控那一轮：带 prompt；详情里有看了什么（步骤）和派给了谁
  const turn = H.callsPage(q('limit=10')).items.find((c) => c.kind === 'turn');
  assert.deepEqual([turn.prompt, turn.usage, turn.context], ['帮我派个活', null, null]);
  assert.equal(H.callsPage(q('q=派个活')).items[0].id, turn.id);
  const detail = H.historyDetail('turn', session, 1);
  assert.deepEqual([detail.call.prompt, detail.steps.length, detail.dispatched.map((c) => c.id)], ['帮我派个活', 1, ['cx-f1']]);
  assert.match(detail.copyText, /用户的话：帮我派个活/);
});

test('历史：需要人工干预的交回算出问题并标出来；技能卡只列分配了它的职位；没用过的工具没有额度记录不算异常', async (t) => {
  const { C, H, home, project } = await fixture(t);
  const q = (s) => new URLSearchParams(s);
  C.appendEvent({ event: 'return', t: 100, project: '甲', job: 'gm-h1', kind: 'gemini', mode: 'copy', status: 'done' });
  C.appendEvent({ event: 'return', t: 110, project: '甲', job: 'gm-h2', kind: 'gemini', mode: 'copy', status: 'done' });
  const job = { kind: 'gemini', mode: 'copy', project: '甲', cwd: project, role: { id: 'copywriter', name: '文案' }, model: 'm',
    status: 'done', started: 90, ended: 100, summary: '改好了', warnings: [] };
  C.saveJob({ ...job, id: 'gm-h1', needsHuman: true, statusNote: '需要人工干预' });
  C.saveJob({ ...job, id: 'gm-h2', started: 105, ended: 110 });
  assert.deepEqual(H.eventPage(q('problems=1')).events.map((e) => [e.job, e.needsHuman]), [['gm-h1', true]]);
  assert.equal(H.eventPage(q('')).events.find((e) => e.job === 'gm-h2').needsHuman, undefined);
  assert.deepEqual(H.callsPage(q('problems=1')).items.map((c) => [c.id, c.needsHuman]), [['gm-h1', true]]);
  // 额度：Codex 没派过活、没有记录只是提示；派过活还没有记录才算要留意
  const quota = () => H.healthChecks({ Claude: Date.now(), Codex: undefined }).checks.find((c) => c.key === 'quota');
  assert.match(quota().detail, /^Claude Code /);
  assert.deepEqual([quota().ok, /Codex 尚未使用过，使用一次后自动更新/.test(quota().detail)], [true, true]);
  // 调研员没分配技能 a，用了也不算进「分配给」
  fs.mkdirSync(path.join(home, 'skills', 'a'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'a', 'SKILL.md'), '技能甲');
  const roles = C.loadRoles();
  roles.find((r) => r.id === 'copywriter').skills = ['a'];
  C.writeJSON(C.ROLES_FILE, roles);
  C.saveJob({ ...job, id: 'cx-h3', kind: 'codex', mode: 'read', role: { id: 'research', name: '调研员' }, askedSkills: ['a'], started: 120, ended: 130 });
  const card = H.skillsPage(q('')).skills.find((s) => s.id === 'a');
  assert.deepEqual([card.roles, card.counts.askedUnused], [['copywriter'], 1]);
  assert.deepEqual([quota().ok, /Codex 没有记录/.test(quota().detail)], [false, true]);
  const titles = H.healthChecks({}).checks.map((c) => c.title).join('、');
  assert.doesNotMatch(titles, /工单|工作树|钩子|看门狗/);
});

test('历史：报表的文字解读失败算出问题，「仅看异常」和「报表」类型一起开也能看到', async (t) => {
  const { C, H } = await fixture(t);
  const q = (s) => new URLSearchParams(s);
  C.appendEvent({ event: 'report', t: 100, project: null, kind: 'daily', id: '2026-11-30', status: 'done', headline: '挺稳' });
  C.appendEvent({ event: 'report', t: 110, project: null, kind: 'daily', id: '2026-11-29', status: 'text-failed' });
  C.appendEvent({ event: 'report', t: 120, project: null, kind: 'daily', id: '2026-11-28', status: 'closed' });
  assert.deepEqual(H.eventPage(q('problems=1&type=report')).events.map((e) => e.id), ['2026-11-29']);
});

test('sessionTitle：取最后一条 custom-title，文件变长只读新加的，没有标题给 null', async (t) => {
  // 用临时环境里的那份：读过的标题会记进 state/titles.json，不能写到真实的 state
  const { sessionTitle } = (await fixture(t)).H;
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-title-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 's.jsonl');
  const row = (o) => JSON.stringify(o) + '\n';
  assert.equal(sessionTitle(path.join(dir, '不在.jsonl')), null);
  assert.equal(sessionTitle(null), null);
  fs.writeFileSync(file, row({ type:'user', message:{ content:'"custom-title" 只是用户说的话' } }));
  assert.equal(sessionTitle(file), null);
  fs.appendFileSync(file, row({ type:'custom-title', customTitle:'额度显示改进' }) + 'x'.repeat(200000) + '\n');
  assert.equal(sessionTitle(file), '额度显示改进');
  fs.appendFileSync(file, row({ type:'assistant', message:{ content:[] } }));
  assert.equal(sessionTitle(file), '额度显示改进');
  fs.appendFileSync(file, row({ type:'custom-title', customTitle:'  改过的标题 ' }) + row({ type:'custom-title', customTitle:'' }));
  assert.equal(sessionTitle(file), '改过的标题');
  fs.writeFileSync(file, row({ type:'custom-title', customTitle:'换了文件' }));
  assert.equal(sessionTitle(file), '换了文件');
});

test('sessionTitle 磁盘缓存：新进程接着上一个进程读到的地方读，文件变长读到新标题，变短从头读', async (t) => {
  const { home, root } = await fixture(t);
  const file = path.join(root, 's.jsonl');
  const row = (o) => JSON.stringify(o) + '\n';
  const lib = pathToFileURL(path.join(home, 'lib/history.mjs')).href;
  // 每次都是新进程，进程内的缓存用不上
  const title = () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import { sessionTitle } from ${JSON.stringify(lib)}; console.log(JSON.stringify(sessionTitle(${JSON.stringify(file)})));`], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const first = row({ type: 'custom-title', customTitle: '甲甲' });
  fs.writeFileSync(file, first + 'x'.repeat(200000) + '\n');
  assert.equal(title(), '甲甲');
  // 把开头那条原地改成另一个标题（字节数一样），再在末尾加一行：从头读会读到「乙乙」，接着读只看新加的那段，还是「甲甲」
  const fd = fs.openSync(file, 'r+');
  fs.writeSync(fd, row({ type: 'custom-title', customTitle: '乙乙' }), 0);
  fs.closeSync(fd);
  fs.appendFileSync(file, row({ type: 'assistant', message: { content: [] } }));
  assert.equal(title(), '甲甲');
  fs.appendFileSync(file, row({ type: 'custom-title', customTitle: '新标题' }));
  assert.equal(title(), '新标题');
  // 变短了（换了文件）：从头读
  fs.writeFileSync(file, row({ type: 'custom-title', customTitle: '换了文件' }));
  assert.equal(title(), '换了文件');
});

test('sessionTitle 磁盘缓存只留最近 50 个文件', async (t) => {
  const { C, H, root } = await fixture(t);
  const files = Array.from({ length: 55 }, (_, i) => path.join(root, `s${i}.jsonl`));
  for (const [i, f] of files.entries()) {
    fs.writeFileSync(f, JSON.stringify({ type: 'custom-title', customTitle: '标题' + i }) + '\n');
    assert.equal(H.sessionTitle(f), '标题' + i);
  }
  const cached = C.readJSON(path.join(C.STATE, 'titles.json'));
  assert.deepEqual(Object.keys(cached), files.slice(5));
  assert.deepEqual(cached[files[54]], { size: fs.statSync(files[54]).size, title: '标题54' });
});

test('transcriptAction：按记录文件缓存，同一项目两个对话的那一步各是各的', (t) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-action-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const step = (name, input) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-02T10:00:00Z', message: { content: [{ type: 'tool_use', name, input }] } }) + '\n';
  const a = path.join(dir, 'a.jsonl');
  const b = path.join(dir, 'b.jsonl');
  const t0 = new Date(1764669600000);
  fs.writeFileSync(a, step('Read', { file_path: '/x/甲.js' }));
  fs.utimesSync(a, t0, t0);
  fs.writeFileSync(b, step('Bash', { description: '运行测试', command: 'node --test' }));
  assert.equal(transcriptAction(a).text, '看 甲.js');
  assert.equal(transcriptAction(b).text, '运行测试');
  // 大小和修改时间都没变：用 a 自己的缓存，不受 b 影响
  fs.writeFileSync(a, step('Read', { file_path: '/x/乙.js' }));
  fs.utimesSync(a, t0, t0);
  assert.equal(transcriptAction(a).text, '看 甲.js');
  assert.equal(transcriptAction(b).text, '运行测试');
  fs.appendFileSync(a, step('Edit', { file_path: '/x/丙.js' }));
  assert.equal(transcriptAction(a).text, '改 丙.js');
  assert.equal(transcriptAction(b).text, '运行测试');
  assert.equal(transcriptAction(path.join(dir, '不在.jsonl')), null);
  assert.equal(transcriptAction(null), null);
});

test('projectSessionList：只列这个项目在线的对话，干活中的在前，doing 按任务上的对话号分，标题来自 custom-title', async (t) => {
  const { sessionTitle } = (await fixture(t)).H;
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const titled = path.join(dir, 'titled.jsonl');
  const plain = path.join(dir, 'plain.jsonl');
  fs.writeFileSync(titled, JSON.stringify({ type: 'custom-title', customTitle: '额度显示改进' }) + '\n');
  fs.writeFileSync(plain, JSON.stringify({ type: 'user', message: { content: '你好' } }) + '\n');
  const now = 1764669600000;
  const records = [
    { session: 'aaaaaaaa-1111', project: '甲', event: 'prompt', t: now - 60000, transcript: titled, approval: { since: now - 30000, message: '运行 rm' } },
    { session: 'bbbbbbbb-2222', project: '甲', event: 'stop', t: now - 1000, transcript: plain },
    { session: 'cccccccc-3333', project: '甲', event: 'resume', t: now - 120000, transcript: plain },
    { session: 'dddddddd-4444', project: '甲', event: 'end', t: now - 500, transcript: plain },
    { session: 'eeeeeeee-5555', project: '甲', event: 'stop', t: now - 5 * 3600000, transcript: plain },
    { session: 'ffffffff-6666', project: '乙', event: 'prompt', t: now - 1000, transcript: plain },
  ];
  const tasks = [
    { id: 't1', status: 'doing', session: 'aaaaaaaa-1111' },
    { id: 't2', status: 'doing', session: 'bbbbbbbb-2222' },
    { id: 't3', status: 'done', session: 'aaaaaaaa-1111' },
    { id: 't4', status: 'doing' },
    { id: 't5', status: 'doing', session: 'aaaaaaaa-1111' },
  ];
  const list = projectSessionList(records, {
    project: '甲', tasks, nowMs: now, staleHours: 4,
    detail: (r, state) => ({ title: sessionTitle(r.transcript), action: state === 'working' ? { text: '运行测试' } : null, context: { used: 12.5, tokens: 25000, size: 200000 } }),
  });
  assert.deepEqual(list.map((s) => [s.session, s.short, s.state, s.title]), [
    ['aaaaaaaa-1111', 'aaaaaaaa', 'working', '额度显示改进'],
    ['cccccccc-3333', 'cccccccc', 'working', null],
    ['bbbbbbbb-2222', 'bbbbbbbb', 'idle', null],
  ]);
  assert.deepEqual(list.map((s) => s.doing), [['t1', 't5'], [], ['t2']]);
  assert.deepEqual(list[0].approval, { since: now - 30000, message: '运行 rm' });
  assert.equal(list[2].approval, null);
  assert.equal(list[0].since, now - 60000);
  assert.deepEqual(list[0].action, { text: '运行测试' });
  assert.equal(list[2].action, null);
  assert.deepEqual(list[0].context, { used: 12.5, tokens: 25000, size: 200000 });
  assert.deepEqual(projectSessionList(records, { project: '丙', tasks, nowMs: now }), []);
  assert.deepEqual(projectSessionList(null, { project: '甲', nowMs: now }), []);
});

test('顶班的调用、事件和技能仍按原职位筛，显示实际工具，早期动态不依赖最近的单子', async (t) => {
  const { C, H, project } = await fixture(t);
  const job = { id: 'gm-cover', kind: 'gemini', mode: 'write', coveringFor: 'codex', role: { id: 'backend', name: '后端大师' },
    project: '甲', cwd: project, task: '改接口', started: 100, ended: 200, status: 'done', askedSkills: ['a'] };
  C.saveJob(job);
  const event = { event: 'return', job: job.id, project: '甲', t: 200, role: job.role, kind: job.kind };
  C.appendEvent(event);
  const query = new URLSearchParams('role=backend&engine=gemini');
  const call = H.callsPage(query).items[0];
  assert.deepEqual([call.role.id, call.engine, call.coveringFor], ['backend', 'gemini', 'codex']);
  assert.equal(H.callsPage(new URLSearchParams('role=temp')).items.length, 0);
  const use = H.skillsPage(query).uses[0];
  assert.deepEqual([use.role, use.engine, use.coveringFor], ['backend', 'gemini', 'codex']);
  assert.equal(H.eventPage(query).events[0].coveringFor, 'codex');
  assert.equal(H.eventPage(new URLSearchParams('engine=codex')).events.length, 0);
  assert.equal(H.eventsWithWorkers([event])[0].coveringFor, 'codex');
  const ctx = H.historyContexts([], [{ ...job, status: 'running' }]).items[0];
  assert.deepEqual([ctx.role, ctx.engine, ctx.coveringFor], ['backend', 'gemini', 'codex']);
});
