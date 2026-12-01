import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  parseCodex, parseGemini, parseClaude, skillUses, problemCodes, copyText,
  contextWindow, latestClaudeContext, watchdogSessions,
} from '../lib/history.mjs';

const lines = (...rows) => rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');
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

test('Gemini 合并步骤，只加本单 DONE 助手用量，保留 ERROR 和 read_file', () => {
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

test('Claude 以真实用户消息切轮，去重用量，关联工具结果、压缩和子任务', () => {
  const usage = { input_tokens: 9, cache_creation_input_tokens: 2, cache_read_input_tokens: 8, output_tokens: 4, output_tokens_details: { thinking_tokens: 3 } };
  const content = [tool('t1', 'Read', { file_path: library[0].file })];
  const parsed = parseClaude(lines(user(10, '秘密用户原话'), agent('a', content, usage),
    agent('a', [tool('t2', 'Bash', { command: 'zk role 开发 . -' }), tool('t3', 'Agent', { prompt: '秘密子任务' })], usage),
    user(220, [result('t1', '权限被拒绝', true), result('t2', '已派出：开发\n工单号：cx-1234-111111-1234\n等结果：…')]),
    user(230, '钩子消息', { isMeta: true }), user(240, '摘要', { isCompactSummary: true }),
    user(250, '子任务', { isSidechain: true, agentId: '子甲' }), agent('side', [], usage, { isSidechain: true, agentId: '子甲' }),
    { type: 'system', subtype: 'compact_boundary', timestamp: 260 }, user(300, [{ type: 'text', text: '第二句秘密' }]),
    agent('b', [{ type: 'text', text: '秘密助手原话' }], usage, { timestamp: 330 })));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].usage, { input: 11, cached: 8, output: 4, thinking: 3 });
  assert.equal(parsed[0].used, 19);
  assert.deepEqual(parsed.map((r) => [r.turn,r.started,r.compacted,r.subtasks]), [[1,10,true,1],[2,300,false,0]]);
  assert.deepEqual(parsed[0].dispatched, ['cx-1234-111111-1234']);
  assert.equal(parsed[0].steps[0].error, '权限被拒绝');
  assert.equal(skillUses(parsed[0].steps, scope)[0].status, 'read-failed');
  const copy = copyText({ ...parsed[0], kind: 'turn', session: 'abc123', durationMs: 260, skills: [] }, parsed[0].steps, null, '/tmp/transcript.jsonl');
  assert.match(copy, /权限被拒绝/);
  assert.match(copy, /主控会话 abc123 第 1 轮/);
  assert.doesNotMatch(JSON.stringify(parsed) + copy, /秘密|钩子消息|第二句/);
});

test('问题代号与阈值按实际值计算，复制最多五条原始错误', () => {
  const c = { kind: 'job', status: 'failed', exitCode: 9, summary: '', warnings: ['Gemini 动了文件'], mustFix: 1, errorCount: 6,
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
  const check = (events, min, changed = 0) => watchdogSessions(events, thresholds, min * 60000, () => changed)[0];
  const prompt = e('prompt', 100), permission = e('permission', 200);
  assert.equal(check([prompt], 31, 20 * 60000).stalled, false);
  assert.equal(check([prompt], 31).report, true);
  assert.equal(check([prompt,e('watchdog', 31 * 60000, { action: 'report' })], 32).report, false);
  assert.equal(check([permission,e('permission', 8 * 60000)], 11).remind, true);
  assert.equal(check([permission,e('watchdog', 11 * 60000, { action: 'remind' })], 12).remind, false);
  assert.equal(check([permission,e('stop', 12 * 60000),e('permission', 13 * 60000)], 24).remind, true);
  assert.equal(check([e('end', 100, { session: undefined })], 31).stalled, false);
});

const repo = fileURLToPath(new URL('..', import.meta.url));
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(repo, '.history-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '_zk');
  for (const f of ['lib/core.mjs','lib/history.mjs','lib/zk.mjs','lib/feed.mjs']) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.copyFileSync(path.join(repo, f), path.join(home, f));
  }
  const cli = path.join(home, 'lib/zk.mjs');
  const C = await import(pathToFileURL(path.join(home,'lib/core.mjs')));
  const H = await import(pathToFileURL(path.join(home,'lib/history.mjs')));
  C.ensureDirs();
  const project = path.join(root, '甲');
  fs.mkdirSync(project);
  const config = (more) => C.writeJSON(path.join(home,'config.json'), { notify:{mac:false,jobs:false}, ...more });
  config({});
  const zk = (args, input) => execFileSync(process.execPath, [cli,...args], { cwd:project, env:{...process.env,HOME:root}, input, encoding:'utf8' });
  return { root, home, C, H, project, config, zk };
}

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
  C.writeJSON(path.join(C.STATE,'usage-claude.json'),{contexts:{甲:{size:100}}});
  const input = JSON.stringify({session_id:'test-s', transcript_path: transcript});
  fs.writeFileSync(transcript,lines(agent('a',[],{input_tokens:10,cache_read_input_tokens:60,cache_creation_input_tokens:10}),
    {type:'attachment',padding:'文'.repeat(90000)}));
  assert.deepEqual(latestClaudeContext(transcript,100,null),{used:80,window:100});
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
  const fake = path.join(home,'fake-engine');
  fs.writeFileSync(fake,[
    '#!/bin/sh',
    'case "$*" in *无会话*) ;; *) echo \'{"type":"thread.started","thread_id":"fake-session"}\' >&2 ;; esac',
    'exec /bin/sleep 6',
  ].join('\n'),{mode:0o755});
  config({watchdog:{jobSilentMin:.01}, codex:{command:fake}});
  for (const task of ['有会话','无会话']) {
    const taskId = C.addTask('甲',{title:task}).id;
    const output = zk(['role','research',project,task,'--task',taskId,'--skill','a']);
    const id = output.match(/工单号：(\S+)/)[1];
    let child, entry;
    for (let i=0; i<150 && !entry; i++) {
      await new Promise((r) => setTimeout(r,30));
      child = C.readJobs().find((j) => j.parent === id);
      entry = child && C.listInbox().find((i) => i.key === 'watchdog:'+child.id);
    }
    assert.ok(entry, '自动重来的工单应当报告');
    assert.deepEqual([C.getJob(id).status,child.status,child.autoRetry,child.taskId],['stopped','stopped',true,taskId]);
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
  C.appendEvent({ event:'permission', t:now-hour, session:'p', project:'乙' });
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
  const fake = path.join(home,'fake-engine');
  fs.writeFileSync(fake,[
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "const payload = {type:'token_count',info:{last_token_usage:{input_tokens:90},model_context_window:100}};",
    'fs.writeFileSync('+ JSON.stringify(file) + ', JSON.stringify({timestamp:Date.now(),payload}));',
    "fs.writeFileSync(process.argv[process.argv.indexOf('-o')+1],'已完成');",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,cached_input_tokens:5,output_tokens:3}}));",
  ].join('\n'), {mode:0o755});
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
