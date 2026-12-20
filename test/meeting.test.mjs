import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { api, fixture, until, writeCommand, fakeRunner } from './fixture.mjs';
import { parseFront, parseManager, parseNotes, parseSummary, visibleMessages } from '../lib/meeting.mjs';

const speech = (who, next = '按顺序') => '[轻重] 建议\n[正文]\n' + who + '发言\n[下一位] ' + next;
const note = '[纸条]\n[类型] 潜在风险\n[对象] 后端\n[依据] 项目说明\n[内容] 后台专用消息\n[/纸条]';
const summary = '[会议纪要]\n[已经定下的事]\n- 用户拍板甲\n[还有分歧的地方]\n无\n[建议任务]\n' +
  '- 标题：发布 | 交给：你 | 等待：整理\n- 标题：整理 | 交给：后端大师 | 等待：无\n- 标题：备选 | 交给：主编 | 等待：无\n[/会议纪要]';
// 「整理」要等任务图里已有的「前置」
const withExisting = summary.replace('整理 | 交给：后端大师 | 等待：无', '整理 | 交给：后端大师 | 等待：前置');

test('识别台前标记、纸条、核实、纪要和漏写标记的回复', () => {
  assert.deepEqual(parseFront('[跳过]'), { pass: true });
  const key = parseFront('[轻重] 重要\n[回应] 点子王\n[为什么重要] 要先定\n[正文]\n第一行\n第二行\n[下一位] 后端代表');
  assert.deepEqual(key, { pass: false, importance: 'key', why: '要先定', replyTo: '点子王', next: '后端代表', text: '第一行\n第二行' });
  assert.equal(parseFront(speech('我')).importance, 'suggest');
  assert.equal(parseFront('[轻重] 补充\n[正文]\n细节').importance, 'extra');
  assert.equal(parseFront('[轻重] 重要\n[正文]\n要紧').why, null);
  assert.equal(parseFront('漏了标记').text, '漏了标记');
  assert.equal(parseFront('漏了标记').importance, 'extra');
  assert.equal(parseNotes([note,note,note,note].join('\n')).length, 3);
  assert.equal(parseNotes(note)[0].basis, '项目说明');
  assert.deepEqual(parseNotes('[无纸条]'), []);
  assert.deepEqual(parseNotes('忘记标记'), [{ text: '忘记标记' }]);
  for (const verdict of ['属实', '误报', '暂不急']) {
    assert.deepEqual(parseManager('[核实] 纸条2 | ' + verdict + ' | 核过\n[继续听]'), {
      checks: [{ noteId: '纸条2', verdict, reason: '核过' }], recognized: true, speech: null });
  }
  assert.equal(parseManager('[对用户说]\n' + speech('经理')).speech.text, '经理发言');
  assert.deepEqual(parseManager('旁听文字'), { recognized: false, checks: [], speech: null });
  const { proposals } = parseSummary(withExisting, [{ name:'后端大师', id:'backend' }, { name:'主编', id:'editor' }], [{ title:'前置', id:'t9' }]);
  assert.deepEqual(proposals.map((p) => [p.who, p.after]), [['user',['p2']],['backend',['t9']],['editor',[]]]);
  assert.throws(() => parseSummary('半份纪要', []), /完整/);
  // 等待里写了、却找不到对应任务或建议的，不悄悄丢掉：整份纪要算没写成
  const roles = [{ name:'后端大师', id:'backend' }, { name:'主编', id:'editor' }];
  const lost = (wait) => withExisting.replace('等待：前置', '等待：' + wait);
  assert.deepEqual(parseSummary(lost('发布、前置'), roles, [{ title:'前置', id:'t9' }]).proposals[1].after, ['p1','t9']);
  for (const wait of ['找不到', '前置、找不到', '整理']) {
    assert.throws(() => parseSummary(lost(wait), roles, [{ title:'前置', id:'t9' }]),
      { status:422, message:'「整理」要等的「' + (wait === '整理' ? '整理' : '找不到') + '」找不到对应的任务或建议' });
  }
});

// 临时目录中的三家可执行命令。只输出预设的 CLI 事件，并保存实际收到的参数。
function fakeCommand() {
  const fs = require('node:fs'), path = require('node:path');
  const args = process.argv.slice(2);
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'answers.json')));
  const option = (s) => args[args.indexOf(s) + 1];
  const codex = args[0] === 'exec';
  const agy = args.includes('--add-dir');
  const model = codex ? option('-m') : option('--model');
  // 会前简报的压缩调用：直接给一段简报，不记进 calls.jsonl（不算任何席位的发言）
  if (model === config.briefModel) return process.stdout.write(config.brief || '会前简报：测试用');
  const seat = config.models[model];
  const text = codex
    ? (args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : args.at(-1))
    : agy
      ? (args.includes('--input-format') ? JSON.parse(fs.readFileSync(0, 'utf8').trim()).message.content : option('-p'))
      : (process.platform === 'win32' ? fs.readFileSync(0, 'utf8') : option('-p'));
  const dir = path.join(__dirname, 'calls.jsonl');
  // 这一席之前已经调用过几次：Codex 按它取 usage 里预设的会话累计，Gemini 的 result 按它算会话累计
  const n = fs.existsSync(dir) ? fs.readFileSync(dir, 'utf8').split('\n').filter((l) => l && JSON.parse(l).seat === seat).length : 0;
  fs.appendFileSync(dir, JSON.stringify({ args, seat, text, cwd:process.cwd(), meeting:process.env.ZK_MEETING }) + '\n');
  const answer = text.includes('现在散会，请') ? config.summary : config.answers[seat] || '[跳过]';
  const out = (v) => console.log(JSON.stringify(v));
  // 模拟代表没回应：exit 进程出错退出，silent 什么都不说
  if (config.fail?.[seat] === 'exit') process.exit(3);
  if (config.fail?.[seat] === 'silent') return;
  const cut = config.cut?.[seat] ?? 15;
  setTimeout(() => {
    if (codex) {
      out({ type:'thread.started', thread_id:'thread-' + seat });
      out({ type:'item.completed', item:{ type:'reasoning', text:'私有思考' } });
      out({ type:'item.completed', item:{ type:'agent_message', text:answer } });
      out({ type:'turn.completed', usage:config.usage?.[seat]?.[n] || { input_tokens:3, cached_input_tokens:1, output_tokens:2 } });
    } else if (agy) {
      out({ event:'init', init:{ model }, conversation_id:'agy-' + seat });
      out({ step_update:{ step_type:'thinking', text_delta:'私有思考' } });
      out({ step_update:{ step_type:'agent_response', text_delta:answer } });
      out({ step_update:{ step_index:0, step_type:'agent_response', state:'DONE', usage:{ input_tokens:5, output_tokens:3 } } });
      // 和真实的一样：逐步的是这一次的，result 是整个会话到现在的累计
      out({ event:'result', result:{ response:answer, usage:{ input_tokens:5 * (n + 1), output_tokens:3 * (n + 1) } } });
    } else {
      out({ type:'system', subtype:'init', session_id:'claude-' + seat });
      out({ type:'assistant', message:{ content:[{ type:'tool_use', name:'Read', input:{ file_path:'/项目/入口.js' } }] } });
      for (const [type, text] of [['thinking_delta','私有思考'], ['text_delta',answer.slice(0,cut)], ['text_delta',answer.slice(cut)]]) {
        out({ type:'stream_event', event:{ type:'content_block_delta', delta:{ type, text } } });
      }
      out({ type:'result', result:answer, usage:{ input_tokens:10, cache_read_input_tokens:4, output_tokens:3 } });
    }
    // 说完了（计量也交了）却出错退出
    if (config.fail?.[seat] === 'metered') process.exitCode = 3;
  }, config.delay?.[seat] || 0);
}

async function setup(t, meeting = {}) {
  const f = await fixture(t);
  const M = await import(pathToFileURL(path.join(f.home, 'lib/meeting.mjs')));
  const fake = path.join(f.home, 'fake.mjs');
  writeCommand(fake, '(' + fakeCommand.toString() + ')();');
  f.config({ ...Object.fromEntries(['claude','codex','gemini'].map((k) => [k, { command:fake }])), meeting });
  const models = Object.fromEntries(Object.entries(f.C.loadConfig().meeting.seats).map(([id, s]) => [s.model, id]));
  const briefModel = f.C.loadConfig().meeting.brief.model;
  // more：summary 换一份纪要，fail 让某席没回应，cut 是 Claude 正文分两段推的位置
  const plan = (answers = {}, delay = {}, more = {}) => f.C.writeJSON(path.join(f.home, 'answers.json'), { models, briefModel, summary, answers: { pm:'[继续听]', gate:'[无纸条]', ...answers }, delay, ...more });
  plan();
  const calls = () => f.C.readText(path.join(f.home, 'calls.jsonl')).trim().split('\n').filter(Boolean).map((s) => JSON.parse(s));
  const open = (more = {}) => M.getMeeting(M.startMeeting({ project:'甲', topic:'议题', ...more }).id);
  return { ...f, M, open, plan, calls, fake };
}

test('三家接力、交棒、轮次上限、增量、图片、席位可见范围和续接参数', async (t) => {
  const { C, open, plan, calls, project, M } = await setup(t);
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), '项目原文');
  const room = open();
  assert.equal(open().meta.id, room.meta.id);
  assert.throws(() => room.startRound('say',{ text:'消息', mentions:['gate'] }), /只能/);
  plan({ content:speech('设计', '点子王'), ideas:speech('想法'), backend:speech('后端'), gate:note, pm:'[核实] 纸条1 | 属实 | 查过\n[对用户说]\n' + speech('经理') });
  const { file } = room.upload('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
  const events = [];
  const off = room.subscribe(0, (e, d) => events.push([e, structuredClone(d)]));
  room.startRound('say', { text:'图片', images:[file] });
  await room.run.done;
  const first = calls();
  assert.deepEqual(first.slice(0,3).map((c) => c.seat), ['content','ideas','backend']);
  assert.equal(first.length, 8);
  for (const seat of ['content','backend','ideas']) assert.equal(first.filter((c) => c.seat === seat).length, 2);
  assert.ok(first.every((c) => c.cwd === project && c.meeting === room.meta.id));
  assert.ok(first[0].text.includes('项目原文'));
  assert.ok(first[2].args.includes('-i'));
  assert.ok(first[2].args.includes('read-only'));
  assert.ok(first.findLast((c) => c.seat === 'backend').args.includes('sandbox_mode="read-only"'));
  assert.ok(first.findLast((c) => c.seat === 'ideas').args.includes('--conversation'));
  assert.ok(first.findLast((c) => c.seat === 'content').args.includes('--resume'));
  assert.ok(first.at(-1).text.includes('纸条1'));
  assert.ok(events.some(([e,d]) => e === 'activity' && d.text.includes('入口.js')));
  assert.ok(events.some(([e,d]) => e === 'delta' && d.seat === 'content' && d.text));
  assert.doesNotMatch(JSON.stringify(events), /私有思考|\[下一位\]/);
  assert.deepEqual(room.meta.seats.find((s) => s.seat === 'ideas').usage, { input:10, cached:null, output:6 });
  const n = room.messages.find((m) => m.channel === 'note');
  assert.equal(n.verification.verdict, '属实');
  plan({ backend:'[跳过]' });
  room.startRound('say', { text:'查一下', mentions:['backend'] });
  await room.run.done;
  assert.deepEqual(calls().slice(8).map((c) => c.seat), ['backend','gate','pm']);
  assert.doesNotMatch(calls()[8].text, /后台专用消息|项目原文/);
  assert.match(calls()[9].text, /后台专用消息/);
  assert.deepEqual(visibleMessages([{ seq:50, channel:'note',from:'other' }], room.meta.seats.find((s) => s.seat === 'gate')), []);
  const before = calls().length;
  room.startRound('again');
  await room.run.done;
  assert.equal(calls().length - before, 5);
  off();
  assert.equal(M.listMeetings({ project:'甲', status:'open' }).length, 1);
  assert.ok(C.recentEvents().some((e) => e.event === 'meeting_start'));
});

test('打断旧轮、跳过、发言超时与只请经理收口', async (t) => {
  const { open, plan, calls } = await setup(t, { timeoutSeconds:0.5 });
  const room = open({ seats:['content','backend','pm'] });
  plan({ content:speech('旧内容'), backend:speech('新消息') }, { content:5000 });
  room.startRound('say', { text:'旧轮', mentions:['content'] });
  assert.ok(await until(() => calls().length));
  room.startRound('say', { text:'新轮', mentions:['backend'] });
  await room.run.done;
  assert.equal(room.meta.round, 2);
  assert.ok(room.messages.every((m) => m.text !== '旧内容发言'));
  room.startRound('say', { text:'跳过本席' });
  assert.ok(await until(() => calls().at(-1)?.seat === 'content'));
  room.skip('content');
  await room.run.done;
  assert.ok(room.messages.some((m) => m.round === 3 && m.from === 'backend'));
  room.startRound('say', { text:'超时', mentions:['content'] });
  await room.run.done;
  assert.equal(room.meta.seats[0].state, 'error');
  assert.equal(room.meta.seats[0].error, '等待超时');
  // 被打断（第 1 轮）、被跳过的不算没回应；第 3 轮内容代表第二次发言和第 4 轮都是超时
  assert.deepEqual(room.messages.filter((m) => m.kind === 'seat-error').map((m) => [m.from, m.channel, m.seat, m.round, m.reason]),
    [['system','system','content',3,'等待超时'], ['system','system','content',4,'等待超时']]);
  const before = calls().length;
  room.startRound('pm');
  await room.run.done;
  assert.deepEqual(calls().slice(before).map((c) => c.seat), ['pm']);
});

test('同项目暂停两张真实运行的假工单，散会续接或重派，勾选入图与提醒去重', async (t) => {
  const { C, M, zk, open, plan, home, project, config, fake } = await setup(t);
  plan({}, {}, { summary:withExisting });
  const cmd = path.join(home, 'worker.mjs');
  writeCommand(cmd, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2); const prompt = args.at(-1) === '-' ? fs.readFileSync(0, 'utf8') : args.at(-1);",
    "const withSession = prompt.endsWith('记录会话');",
    "const last = args[args.indexOf('-o') + 1];",
    "const marker = __dirname + (withSession ? '/started-session' : '/started-fresh');",
    "if (!args.includes('resume') && !fs.existsSync(marker)) {",
    "  if (withSession) console.log(JSON.stringify({ type:'thread.started', thread_id:'session-123' }));",
    "  fs.writeFileSync(marker, '1'); setInterval(() => {}, 1000);",
    "} else { fs.writeFileSync(last, '完成'); }",
  ].join('\n'));
  config({ codex:{command:cmd}, gemini:{command:fake}, claude:{command:fake} });
  const ids = ['记录会话','没有会话'].map((task) => zk(['role','research',project,task]).match(/工单号：(\S+)/)[1]);
  try {
    assert.ok(await until(() => C.getJob(ids[0]).sessionId && fs.existsSync(path.join(home, 'started-fresh'))));
    const first = C.addTask('甲', { title:'前置' });
    const room = open();
    assert.deepEqual(room.meta.pausedJobs.toSorted(), ids.toSorted());
    for (const id of ids) {
      const job = C.getJob(id);
      assert.equal(job.pausedByMeeting, room.meta.id);
      assert.ok(job.warnings.includes('因紧急会议暂停'));
    }
    const hook = () => zk(['hook','prompt'], JSON.stringify({ session_id:'desktop' }));
    assert.match(hook(), /先放下手头的事/);
    await Promise.all([room.end(), room.end()]);
    assert.equal(room.meta.status,'ended');
    assert.equal(room.meta.ending, false);
    assert.deepEqual(room.meta.resumeResults.map((r) => [r.job, r.ok, r.how, r.newJob]),
      room.meta.pausedJobs.map((id, i) => [id, true, 'resumed', room.meta.resumedJobs[i]]));
    assert.match(fs.readFileSync(room.meta.summaryPath,'utf8'), /用户拍板甲/);
    assert.ok(room.meta.summaryPath.startsWith(path.join(project,'会议纪要') + path.sep));
    assert.deepEqual(fs.readFileSync(path.join(room.dir,'summary.md')), fs.readFileSync(room.meta.summaryPath));
    assert.equal(room.meta.resumedJobs.length, 2);
    for (const id of room.meta.resumedJobs) {
      assert.ok(await until(() => C.getJob(id).status === 'done'));
      const j = C.getJob(id);
      const original = C.getJob(j.parent);
      assert.equal(original.status, 'stopped');
      assert.equal(j.cwd, original.cwd);
      assert.equal(j.task, original.sessionId ? '紧急会议结束了，接着把刚才没做完的做完，按原来的格式交回' : original.task);
    }
    room.accept(['p1','p2']);
    room.accept(['p1','p2']);
    const [, a, b] = C.loadTasks('甲').tasks;
    assert.deepEqual([a.who, a.after, b.who, b.after], ['backend',[first.id],'user',[a.id]]);
    assert.equal(a.by,'meeting');
    assert.ok(a.note.includes(room.meta.id));
    assert.deepEqual(room.meta.tasksAdded,[a.id,b.id]);
    const events = C.recentEvents();
    assert.equal(events.filter((e) => e.event === 'meeting_resume').length, 2);
    assert.equal(events.filter((e) => e.event === 'meeting_pause').length, 2);
    assert.deepEqual(events.filter((e) => e.event === 'meeting_end').map((e) => e.tasksAdded), [[a.id,b.id]]);
    assert.match(hook(), /用户拍板甲.*新任务号/s);
    assert.equal(hook(), '');
    C.updateTask('甲', b.id, {status:'doing'});
    M.followUp(Date.now() + 5 * 3600000);
    M.followUp(Date.now() + 5 * 3600000);
    assert.equal(C.listInbox().length, 1);
    assert.match(hook(), /会议落实提醒/);
    assert.equal(hook(), '');
    M.followUp(Date.now() + 25 * 3600000);
    assert.equal(C.listInbox().length, 2);
  } finally {
    for (const job of C.readJobs().filter((j) => j.status === 'running')) zk(['stop', job.id]);
  }
});

test('代表的钩子静默，保留原有事件、对话、通知和技能清单', async (t) => {
  const { C, home, project } = await fixture(t);
  const envFile = path.join(home, 'claude-env');
  const before = fs.readdirSync(C.STATE, {recursive:true});
  for (const event of ['start','prompt','permission','stop','tool']) {
    const out = execFileSync(process.execPath, [path.join(home, 'lib/zk.mjs'), 'hook', event],
      { cwd:project, env:{...process.env, HOME: home, USERPROFILE: home, ZK_MEETING:'test', CLAUDE_ENV_FILE:envFile},
        input:'{"session_id":"meeting-hook"}', encoding:'utf8' });
    assert.equal(out,'');
  }
  assert.deepEqual(fs.readdirSync(C.STATE, {recursive:true}), before);
  assert.equal(fs.existsSync(envFile), false);
});

test('可选席位、全跳过、台前六条上限、额度提醒和无项目纪要', async (t) => {
  const { open, C, M, plan } = await setup(t);
  assert.throws(() => open({seats:['backend']}), /项目经理/);
  assert.throws(() => open({seats:['pm','gate']}), /台前/);
  assert.throws(() => open({seats:['pm','temp']}), /邀请/);
  const room = open({ project:null, seats:['content','ideas','backend','research','pm'] });
  assert.equal(room.meta.seats[3].effort,'medium');
  plan({ content:speech('设计'), ideas:speech('想法'), backend:speech('后端'), gate:speech('调研') });
  room.startRound('say', {text:'数据'}, () => true);
  await room.run.done;
  assert.equal(room.messages.filter((m) => room.meta.seats.find((s) => s.front && s.seat === m.from)).length,6);
  // 会前简报也是系统消息，不算这里的额度提醒
  assert.equal(room.messages.filter((m) => m.system && m.kind !== 'brief').length,1);
  await room.end();
  assert.equal(room.meta.summaryPath,path.join(room.dir,'summary.md'));
  assert.throws(() => room.accept(['p1']), /关联项目/);
  assert.equal(M.listMeetings({project:null}).length,1);
  assert.ok(C.recentEvents().some((e) => e.event === 'meeting_end'));
});

// 用 Node HTTP 服务自身的 request 入口验证口令、路由和真正传给客户端的 SSE 帧。
test('会议 HTTP 鉴权、附件、断线按 after 补发消息和核实结果', async (t) => {
  const { home, C, M, plan } = await setup(t);
  fs.mkdirSync(path.join(home, 'app/public'), {recursive:true});
  fs.copyFileSync(new URL('../app/server.mjs', import.meta.url), path.join(home, 'app/server.mjs'));
  fs.writeFileSync(path.join(home, 'app/public/index.html'), '__ZK_TOKEN__');
  const { server } = await import(pathToFileURL(path.join(home, 'app/server.mjs')));
  const host = '127.0.0.1:' + (process.env.ZK_PORT || C.loadConfig().port);
  let token;
  async function request(url, method='GET', data, headers={}) {
    const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
    Object.assign(req, { url, method, headers:{ host, origin:'http://' + host, 'x-zk-token':token, ...headers } });
    const res = new EventEmitter();
    res.output = '';
    res.writeHead = (code, headers) => Object.assign(res, { code, headers });
    res.write = (chunk) => { res.output += chunk; res.emit('ready'); return true; };
    res.end = (chunk) => { if (chunk) res.write(chunk); else res.emit('ready'); };
    const ready = once(res,'ready');
    server.emit('request',req,res);
    await ready;
    return res;
  }
  token = (await request('/')).output;
  const url = '/api/meetings';
  for (const headers of [{ 'x-zk-token':'bad' }, { origin:'https://invalid.example' }, {host:'invalid.example'}]) {
    assert.equal((await request(url,'GET',null,headers)).code,403);
  }
  const meta = JSON.parse((await request(url,'POST',{ project:'甲', topic:'数据' })).output);
  const base = url + '/' + meta.id;
  assert.equal(JSON.parse((await request(url + '?project=甲&status=open')).output).meetings.length,1);
  const room = M.getMeeting(meta.id);
  plan({ backend:speech('后端'), gate:note, pm:'[核实] 纸条1 | 属实 | 已查\n[继续听]' });
  const stream = await request(base + '/stream?after=0');
  const image = JSON.parse((await request(base + '/upload','POST',{dataUrl:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'})).output).file;
  assert.equal((await request(base + '/files/' + image)).headers['Content-Type'], 'image/gif');
  assert.equal((await request(base + '/say','POST',{text:'读图', images:[image], mentions:['backend']})).code,200);
  await room.run.done;
  stream.emit('close');
  assert.match(stream.output, /event: delta\ndata: /);
  assert.equal(room.events.listenerCount('event'),0);
  const cursor = room.messages[1].seq;
  const resumed = await request(base + '/stream?after=' + cursor);
  resumed.emit('close');
  const messages = [...resumed.output.matchAll(/^event: message\ndata: (.*)$/gm)].map((m) => JSON.parse(m[1]));
  assert.ok(messages.every((m) => m.seq > cursor));
  assert.equal(messages.at(-1).verification.verdict, '属实');
  const noteOnly = await request(base + '/stream?after=' + messages.at(-1).seq);
  noteOnly.emit('close');
  assert.match(noteOnly.output,/event: message\ndata: .*属实/);
  assert.equal(JSON.parse((await request(base)).output).messages.length, room.messages.length);
});

test('后台关闭时终止忽略 SIGTERM 的代表，重载后从已有记录继续', async (t) => {
  const { C, M, home, project, open, plan, config, fake } = await setup(t);
  const slow = path.join(home,'slow.mjs');
  const marker = path.join(project, 'pid');
  writeCommand(slow, "process.on('SIGTERM',()=>{});\nrequire('fs').writeFileSync('pid', String(process.pid));\nsetInterval(()=>{},1000);\n");
  config({ claude:{ command:fake }, codex:{ command:slow } });
  const room = open({ seats:['backend','pm'] });
  room.startRound('say', { text:'第一轮' });
  assert.ok(await until(() => fs.existsSync(marker)));
  const pid = Number(fs.readFileSync(marker));
  await M.shutdownMeetings();
  assert.equal(C.isAlive(pid),false);
  const restarted = await import(pathToFileURL(path.join(home, 'lib/meeting.mjs')) + '?restart');
  const restored = restarted.getMeeting(room.meta.id);
  assert.deepEqual(restored.messages.filter((m) => m.kind !== 'brief').map((m) => m.text), ['第一轮']);
  config({ claude:{ command:fake }, codex:{ command:fake } });
  plan({ backend:speech('回来') });
  restored.startRound('again');
  await restored.run.done;
  assert.equal(restored.meta.round,2);
  assert.ok(restored.messages.some((m) => m.from === 'backend' && m.seq > 1));
});

test('zk meeting start 把议题、前情、项目和口令交给后台并打印会议号', async (t) => {
  const { project, home } = await fixture(t);
  const transport = path.join(home, 'local-api.mjs');
  fs.writeFileSync(transport, [
    "import assert from 'node:assert/strict';",
    "globalThis.fetch = async (url, options) => {",
    "  if (url === 'http://127.0.0.1:7788') return new Response('<meta name=\"zk-token\" content=\"测试口令\" />');",
    "  assert.equal(url, 'http://127.0.0.1:7788/api/meetings');",
    "  assert.equal(options.headers['X-ZK-Token'], '测试口令');",
    "  assert.deepEqual(JSON.parse(options.body), {project:'甲', topic:'议题甲', brief:'前情乙'});",
    "  return Response.json({id:'mt-0101-123456-0001',topic:'议题甲'});",
    "};",
  ].join('\n'));
  const out = execFileSync(process.execPath, ['--import',pathToFileURL(transport).href,path.join(home, 'lib/zk.mjs'),
    'meeting','start','--project',project,'议题甲','--brief','前情乙'],
  { cwd:home, env:{...process.env, HOME: home, USERPROFILE: home, ZK_PORT:'7788'}, encoding:'utf8' });
  assert.equal(out, '会议号：mt-0101-123456-0001\n中控地址：http://127.0.0.1:7788\n');
});

// 假运行器和真实运行器一样响应停止信号或停止请求文件。
function runningJob(t, C, fields = {}) {
  const id = C.newId('cx');
  const child = fakeRunner(t, C.jobStop(id));
  return C.saveJob({ id, kind:'codex', mode:'read', project:'甲', task:'原来的任务', status:'running',
    pid:child.pid, started:C.now(), warnings:[], ...fields });
}

test('开会暂停：没有进程号、停止信号发不出去的记进 pauseFailed 并恢复原样，不影响其余', async (t) => {
  const { C, open } = await setup(t);
  const starting = C.saveJob({ id:C.newId('cx'), kind:'codex', mode:'read', project:'甲', task:'刚派出', status:'running', started:C.now(), warnings:['旧提醒'] });
  const blocked = runningJob(t, C, { warnings:['旧提醒'] });
  const paused = runningJob(t, C);
  const elsewhere = runningJob(t, C, { project:'乙' });
  const kill = process.kill;
  t.after(() => { process.kill = kill; });
  process.kill = (pid, signal) => {
    if (signal === 'SIGTERM' && Math.abs(pid) === blocked.pid) throw Object.assign(new Error('不许'), { code:'EPERM' });
    return kill.call(process, pid, signal);
  };
  const write = fs.writeFileSync;
  const stub = t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (file === C.jobStop(blocked.id)) throw Object.assign(new Error('不许'), { code:'EPERM' });
    return write(file, ...args);
  });
  const room = open();
  stub.mock.restore();
  process.kill = kill;
  assert.deepEqual(room.meta.pausedJobs, [paused.id]);
  assert.deepEqual(room.meta.pauseFailed.toSorted((a, b) => a.job.localeCompare(b.job)),
    [{ job:starting.id, reason:'刚派出、还没开始运行，没法暂停' }, { job:blocked.id, reason:'没能让它停下来' }].toSorted((a, b) => a.job.localeCompare(b.job)));
  for (const id of [starting.id, blocked.id]) {
    const job = C.getJob(id);
    assert.deepEqual([job.stopRequested, job.pausedByMeeting, job.warnings], [undefined, undefined, ['旧提醒']]);
  }
  assert.equal(C.getJob(paused.id).pausedByMeeting, room.meta.id);
  assert.ok(await until(() => !C.isAlive(paused.pid)));
  assert.ok(C.isAlive(blocked.pid));
  assert.equal(C.getJob(elsewhere.id).stopRequested, undefined);
  assert.deepEqual(C.recentEvents().filter((e) => e.event === 'meeting_pause').map((e) => e.job), [paused.id]);
});

test('散会恢复外派任务：开会期间不许手动续接；已有续接的不再重派；恢复失败照样散会并放进待处理；进程不退出的有上限', async (t) => {
  const { C, zk, open, project, home } = await setup(t);
  const manual = runningJob(t, C, { cwd:project });
  const existing = runningJob(t, C, { cwd:project });
  const broken = runningJob(t, C, { cwd:path.join(project, '不在了') });
  const room = open();
  assert.equal(room.meta.pausedJobs.length, 3);
  assert.ok(await until(() => [manual, existing, broken].every((j) => !C.isAlive(j.pid))));
  const refusal = (id) => { try { zk(['codex','resume',id,'补充要求']); return ''; } catch (e) { return e.stderr; } };
  assert.match(refusal(manual.id), /这项外派任务因紧急会议暂停，散会后会自动接着做/);
  // 一项是手动续接过的（比如开会前就在路上），一项是这场会已经派过的（上次散会没走完）
  const child = (parent, more) => C.saveJob({ id:C.newId('cx'), kind:'codex', mode:'read', project:'甲', cwd:project,
    task:'补充', parent, status:'done', started:C.now(), warnings:[], ...more });
  const hand = child(manual.id);
  const again = child(existing.id, { resumedFromMeeting:room.meta.id });
  const jobs = C.readJobs().length;
  await room.end();
  assert.equal(room.meta.status, 'ended');
  assert.equal(C.readJobs().length, jobs);
  const results = Object.fromEntries(room.meta.resumeResults.map((r) => [r.job, r]));
  assert.deepEqual(results[manual.id], { job:manual.id, ok:true, how:'manual', newJob:hand.id });
  assert.deepEqual(results[existing.id], { job:existing.id, ok:true, how:'existing', newJob:again.id });
  assert.deepEqual(results[broken.id], { job:broken.id, ok:false, how:'resumed', reason:'原来的工作目录已经不在了' });
  assert.deepEqual(room.meta.resumedJobs, [again.id]);
  const item = C.listInbox().find((i) => i.key === 'meeting-resume:' + room.meta.id + ':' + broken.id);
  assert.deepEqual([item.title, item.detail, item.jobId, item.project], ['散会后外派任务没能自动恢复', '原来的工作目录已经不在了', broken.id, '甲']);
  // 散会以后不再拦（这一项没有会话号，换成这句）
  assert.match(refusal(manual.id), /没有记录到会话号/);
  // 原来的进程到点还没退出：算失败，不杀它
  const { resumeMeetingJob } = await import(pathToFileURL(path.join(home, 'lib/zk.mjs')));
  const alive = runningJob(t, C, { cwd:project, pausedByMeeting:'mt-0101-000000-abcd', stopRequested:true });
  await assert.rejects(resumeMeetingJob(alive.id, 'mt-0101-000000-abcd', { deadline:Date.now() + 100 }), { message:'原来的进程还没退出' });
  assert.ok(C.isAlive(alive.pid));
});

test('纪要写不成照样散会、记下原因，重新生成后补上；复制进项目失败只记一句', async (t) => {
  const { C, M, open, plan, project } = await setup(t);
  const room = open();
  const events = [];
  room.subscribe(0, (e, d) => events.push([e, structuredClone(d)]));
  plan({}, {}, { summary:'半份纪要' });
  await room.end();
  assert.equal(room.meta.status, 'ended');
  assert.deepEqual([room.meta.ending, room.meta.summarizing, room.meta.summaryError, room.meta.summaryPath],
    [false, false, '项目经理没有交回完整的会议纪要', undefined]);
  const metas = events.filter(([e]) => e === 'meta').map(([, d]) => d);
  assert.ok(metas.some((m) => m.ending === true && m.status === 'open'));
  assert.ok(metas.some((m) => m.summarizing === true));
  assert.ok(metas.some((m) => m.status === 'ended' && m.ending === false));
  assert.ok(events.some(([e]) => e === 'ended'));
  assert.throws(() => room.accept([]), { status:409, message:'这场会还没有纪要，没有可勾选的建议任务' });
  assert.deepEqual(M.meetingContext('甲'), []);
  assert.throws(() => M.getMeeting(M.startMeeting({ project:null, topic:'别的会' }).id).regenerateSummary(), { status:409 });
  // 项目里「会议纪要」被同名文件占了：纪要留在中控，只记一句
  fs.writeFileSync(path.join(project, '会议纪要'), '挡路');
  plan();
  const done = await room.regenerateSummary();
  assert.deepEqual([done.summaryError, done.summaryPath, done.summaryCopyError, done.proposals.length],
    [null, path.join(room.dir, 'summary.md'), '同名文件已经存在', 3]);
  assert.match(fs.readFileSync(done.summaryPath, 'utf8'), /用户拍板甲/);
  assert.match(M.meetingContext('甲')[0], /用户拍板甲/);
  assert.throws(() => room.regenerateSummary(), { status:409, message:'这场会已经有纪要了' });
  // 有建议任务的等勾选时再记 meeting_end；没有的重新生成成功就记
  assert.equal(C.recentEvents().filter((e) => e.event === 'meeting_end').length, 0);
  const plain = M.getMeeting(M.startMeeting({ project:null, topic:'没有任务的会' }).id);
  plan({}, {}, { summary:'[会议纪要]\n[已经定下的事]\n- 定了\n[还有分歧的地方]\n无\n[建议任务]\n无\n[/会议纪要]', fail:{ pm:'exit' } });
  await plain.end();
  assert.equal(plain.meta.summaryError, '程序意外退出');
  plan({}, {}, { summary:'[会议纪要]\n[已经定下的事]\n- 定了\n[还有分歧的地方]\n无\n[建议任务]\n无\n[/会议纪要]' });
  await plain.regenerateSummary();
  assert.deepEqual(C.recentEvents().filter((e) => e.event === 'meeting_end').map((e) => e.meeting), [plain.meta.id]);
});

test('后台重启后：没走完的散会和纪要改成失败提示，再点散会能走完并清掉提示', async (t) => {
  const { C, home, open } = await setup(t);
  const room = open();
  // 等会前简报写完，免得它晚一步存盘盖掉下面改的 meta
  await room.briefing;
  const file = path.join(room.dir, 'meta.json');
  C.writeJSON(file, { ...C.readJSON(file), ending:true, summarizing:true });
  const restarted = await import(pathToFileURL(path.join(home, 'lib/meeting.mjs')) + '?restart-ending');
  const again = restarted.getMeeting(room.meta.id);
  assert.deepEqual([again.meta.ending, again.meta.summarizing, again.meta.endError, again.meta.summaryError],
    [false, false, '中控后台重启了，散会没走完，请再点一次「散会」', '中控后台重启了，纪要没写完，请重新生成']);
  assert.equal(C.readJSON(file).endError, again.meta.endError);
  assert.equal(again.meta.status, 'open');
  await again.end();
  assert.deepEqual([again.meta.status, again.meta.endError, again.meta.summaryError], ['ended', null, null]);
  assert.ok(again.meta.summaryPath);
});

test('勾选建议任务：漏勾前置被拒；只认第一次确认，相同选择照常、不同选择被拒', async (t) => {
  const { C, open } = await setup(t);
  const room = open();
  await room.end();
  assert.throws(() => room.accept(['p1']), { status:400, message:'「发布」要等「整理」，请一起勾选' });
  assert.deepEqual([room.meta.decision, C.loadTasks('甲').tasks.length], [null, 0]);
  const events = [];
  room.subscribe(0, (e, d) => events.push([e, structuredClone(d)]));
  room.accept(['p2','p1']);
  assert.deepEqual(room.meta.decision.keys, ['p2','p1']);
  assert.ok(Date.parse(room.meta.decision.at));
  assert.ok(events.some(([e, d]) => e === 'meta' && d.decision?.keys.length === 2));
  room.accept(['p1','p2','p1']);
  assert.equal(C.loadTasks('甲').tasks.length, 2);
  for (const keys of [['p3'], [], ['p1','p2','p3']]) {
    assert.throws(() => room.accept(keys), { status:409, message:'这场会的建议任务已经确认过了' });
  }
  assert.equal(C.loadTasks('甲').tasks.length, 2);
  assert.deepEqual(C.readJSON(path.join(room.dir, 'meta.json')).decision.keys, ['p2','p1']);
  // 第一次选了「暂不加入」，之后再勾也不行
  const later = (await setup(t)).open();
  await later.end();
  later.accept([]);
  assert.deepEqual(later.meta.decision.keys, []);
  assert.throws(() => later.accept(['p3']), { status:409, message:'这场会的建议任务已经确认过了' });
});

test('Claude Code 代表不带外接工具；每次发言第一段带轻重；没回应的记成只给项目经理看的系统消息', async (t) => {
  const { open, plan, calls } = await setup(t);
  const room = open({ seats:['content','backend','pm'] });
  const key = '[轻重] 重要\n[回应] 后端代表\n[为什么重要] 要先定\n[正文]\n先定接口再说\n[下一位] 按顺序';
  plan({ content:key }, {}, { cut:{ content:key.indexOf('[正文]') + 6 }, fail:{ backend:'exit' } });
  const events = [];
  room.subscribe(0, (e, d) => events.push([e, structuredClone(d)]));
  room.startRound('say', { text:'查一下', mentions:['backend'] });
  await room.run.done;
  const fields = (m) => [m.from, m.system, m.channel, m.kind, m.seat, m.round, m.reason];
  assert.deepEqual(room.messages.filter((m) => m.kind && m.kind !== 'brief').map(fields), [['system', true, 'system', 'seat-error', 'backend', 1, '程序意外退出']]);
  assert.equal(room.meta.seats.find((s) => s.seat === 'backend').state, 'error');
  assert.match(calls().at(-1).text, /seat-error/);
  assert.equal(room.usage().public, 1);
  room.startRound('say', { text:'说说', mentions:['content'] });
  await room.run.done;
  const content = calls().find((c) => c.seat === 'content');
  assert.doesNotMatch(content.text, /seat-error|程序意外退出/);
  // Claude 席位（首次和续接）都关掉 Claude 自己配置里的钩子
  for (const c of calls().filter((c) => ['content','pm'].includes(c.seat))) {
    assert.ok(c.args.includes('--strict-mcp-config'));
    assert.equal(c.args[c.args.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  }
  assert.ok(calls().some((c) => c.seat === 'content' && c.args.includes('--resume')));
  const deltas = events.filter(([e, d]) => e === 'delta' && d.seat === 'content').map(([, d]) => d);
  // 这一轮内容代表说了两次：每次的第一段都带轻重，后面的只有席位和文字
  const first = { seat:'content', text:'先', importance:'key', why:'要先定', replyTo:'后端代表' };
  assert.deepEqual(deltas, [first, { seat:'content', text:'定接口再说' }, first, { seat:'content', text:'定接口再说' }]);
  plan({}, {}, { fail:{ backend:'silent' } });
  room.startRound('say', { text:'再查', mentions:['backend'] });
  await room.run.done;
  assert.equal(room.messages.findLast((m) => m.kind === 'seat-error').reason, '没有收到回复');
});

test('重试：台前只请这一位再说一次再走纸条和经理，把关重新写纸条再请经理；不加轮次；这一轮没完时拒绝', async (t) => {
  const { open, plan, calls } = await setup(t);
  const room = open();
  plan({}, {}, { fail:{ content:'exit' } });
  room.startRound('say', { text:'看看', mentions:['content'] });
  await room.run.done;
  plan({ content:speech('设计'), gate:note });
  const before = calls().length;
  room.retry('content');
  assert.throws(() => room.retry('gate'), { status:409, message:'这一轮还在进行，等说完再重试' });
  await room.run.done;
  assert.deepEqual(calls().slice(before).map((c) => c.seat), ['content','gate','pm']);
  assert.equal(room.meta.round, 1);
  assert.ok(room.messages.some((m) => m.from === 'content' && m.round === 1 && m.text === '设计发言'));
  assert.ok(room.messages.some((m) => m.channel === 'note' && m.round === 1 && m.noteId === '纸条1'));
  const middle = calls().length;
  room.retry('gate');
  await room.run.done;
  assert.deepEqual(calls().slice(middle).map((c) => c.seat), ['gate','pm']);
  assert.equal(room.meta.round, 1);
  assert.ok(room.messages.some((m) => m.noteId === '纸条2'));
  assert.throws(() => room.retry('pm'), { status:400 });
  await room.end();
  assert.throws(() => room.retry('content'), { status:409 });
});

test('跳过只停你点的那一位：不是正在发言的席位就什么都不做', async (t) => {
  const { open, plan, calls } = await setup(t);
  const room = open({ seats:['content','backend','pm'] });
  plan({ content:speech('设计') }, { content:400 });
  room.startRound('say', { text:'看看', mentions:['content'] });
  assert.ok(await until(() => calls().at(-1)?.seat === 'content'));
  for (const seat of ['backend', 'pm', undefined]) assert.equal(room.skip(seat), room.meta);
  await room.run.done;
  assert.ok(room.messages.some((m) => m.from === 'content' && m.round === 1 && m.text === '设计发言'));
  const said = calls().filter((c) => c.seat === 'content').length;
  room.startRound('say', { text:'再看', mentions:['content'] });
  assert.ok(await until(() => calls().filter((c) => c.seat === 'content').length === said + 1));
  room.skip('content');
  await room.run.done;
  assert.equal(room.messages.filter((m) => m.from === 'content' && m.round === 2).length, 0);
  assert.equal(room.meta.seats[0].state, 'passed');
  assert.equal(room.messages.filter((m) => m.kind === 'seat-error').length, 0);
  assert.equal(calls().at(-1).seat, 'pm');
});

test('会议接口：retry、summary、skip 带席位，列表认出上次没走完的散会', async (t) => {
  const f = await setup(t);
  const { C, M, plan } = f;
  const request = await api(f);
  const meta = (await request('/api/meetings', 'POST', { project:'甲', topic:'议题' })).body;
  const base = '/api/meetings/' + meta.id;
  const room = M.getMeeting(meta.id);
  plan({}, {}, { fail:{ content:'exit' } });
  assert.equal((await request(base + '/say', 'POST', { text:'看看', mentions:['content'] })).code, 200);
  await room.run.done;
  plan({ content:speech('设计') }, { content:300 });
  assert.equal((await request(base + '/retry', 'POST', { seat:'content' })).code, 200);
  const busy = await request(base + '/retry', 'POST', { seat:'content' });
  assert.deepEqual([busy.code, busy.body.error], [409, '这一轮还在进行，等说完再重试']);
  const skip = await request(base + '/skip', 'POST', { seat:'backend' });
  assert.deepEqual([skip.code, skip.body.id], [200, meta.id]);
  await room.run.done;
  assert.ok(room.messages.some((m) => m.from === 'content' && m.text === '设计发言'));
  plan({}, {}, { summary:'半份纪要' });
  const ended = await request(base + '/end', 'POST');
  assert.deepEqual([ended.code, ended.body.status, ended.body.summaryError], [200, 'ended', '项目经理没有交回完整的会议纪要']);
  plan();
  const regenerated = await request(base + '/summary', 'POST');
  assert.deepEqual([regenerated.code, regenerated.body.summaryError], [200, null]);
  assert.ok(regenerated.body.summaryPath);
  assert.equal((await request(base + '/summary', 'POST')).code, 409);
  // 盘上还挂着散会中的会（上次后台没走完、这次还没打开过）：列表里就改成失败提示
  const id = C.newId('mt');
  fs.mkdirSync(path.join(C.STATE, 'meetings', id));
  fs.writeFileSync(path.join(C.STATE, 'meetings', id, 'messages.jsonl'), '');
  C.writeJSON(path.join(C.STATE, 'meetings', id, 'meta.json'), { ...meta, id, status:'open', ending:true });
  const listed = (await request('/api/meetings?status=open')).body.meetings.find((m) => m.id === id);
  assert.deepEqual([listed.ending, listed.endError], [false, '中控后台重启了，散会没走完，请再点一次「散会」']);
});

test('会议用量按每次发言记明细：Codex 续接只记这一次的，跨午夜各记各的时间，失败但有计量的也入账', async (t) => {
  const { C, open, plan, calls } = await setup(t);
  const room = open({ seats:['backend','pm'] });
  // Codex 每次交的是整个会话到现在的累计
  const totals = [[100, 40, 10], [250, 90, 30], [400, 150, 45]]
    .map(([input_tokens, cached_input_tokens, output_tokens]) => ({ input_tokens, cached_input_tokens, output_tokens }));
  const now = Date.now;
  t.after(() => { Date.now = now; });
  const times = [new Date(2026, 10, 30, 23, 59, 30).getTime(), new Date(2026, 11, 1, 0, 0, 30).getTime(), new Date(2026, 11, 1, 9, 0, 0).getTime()];
  for (const [i, at] of times.entries()) {
    plan({ backend:'[跳过]' }, {}, { usage:{ backend:totals }, fail:i === 2 ? { backend:'metered' } : {} });
    Date.now = () => at;
    room.startRound('say', { text:'第' + (i + 1) + '轮', mentions:['backend'] });
    await room.run.done;
    Date.now = now;
  }
  const backend = room.meta.seats.find((s) => s.seat === 'backend');
  assert.deepEqual(calls().filter((c) => c.seat === 'backend').map((c) => c.args.includes('resume')), [false, true, true]);
  assert.deepEqual(backend.usageLog, [
    { t:times[0], ok:true, input:100, cached:40, output:10 },
    { t:times[1], ok:true, input:150, cached:50, output:20 },
    { t:times[2], ok:false, input:150, cached:60, output:15 },
  ]);
  assert.notEqual(new Date(times[0]).toDateString(), new Date(times[1]).toDateString());
  // 席位累计由明细加总，等于会话最后的累计，不重复计
  assert.deepEqual(backend.usage, { input:400, cached:150, output:45 });
  assert.equal(backend.calls, 3);
  assert.deepEqual([backend.state, room.messages.findLast((m) => m.kind === 'seat-error')?.reason], ['error', '程序意外退出']);
  assert.deepEqual(room.usage().seats.find((s) => s.seat === 'backend'), { seat:'backend', calls:3, input:400, cached:150, output:45 });
  const pm = room.meta.seats.find((s) => s.seat === 'pm');
  assert.deepEqual(pm.usageLog.map((r) => [r.t, r.input, r.cached, r.output]), times.map((at) => [at, 10, 4, 3]));
  assert.deepEqual(pm.usage, { input:30, cached:12, output:9 });
  const saved = C.readJSON(path.join(room.dir, 'meta.json')).seats.find((s) => s.seat === 'backend');
  assert.deepEqual([saved.usageLog, saved.usage], [backend.usageLog, backend.usage]);
});

test('前置对不上：纪要里等的任务找不到算纪要没写成，可以重新生成；纪要之后前置被删掉的，确认前就拒绝', async (t) => {
  const { C, open, plan } = await setup(t);
  plan({}, {}, { summary:withExisting });
  const room = open();
  await room.end();
  assert.deepEqual([room.meta.status, room.meta.summaryPath, room.meta.summaryError],
    ['ended', undefined, '「整理」要等的「前置」找不到对应的任务或建议']);
  const first = C.addTask('甲', { title:'前置' });
  await room.regenerateSummary();
  assert.equal(room.meta.summaryError, null);
  assert.deepEqual(room.meta.proposals.map((p) => p.after), [['p2'], [first.id], []]);
  C.removeTask('甲', first.id);
  assert.throws(() => room.accept(['p1','p2']), { status:400, message:'「整理」要等的任务 ' + first.id + ' 已经从任务图里删掉了，请取消勾选「整理」' });
  assert.deepEqual([room.meta.decision, C.readJSON(path.join(room.dir, 'meta.json')).decision, C.loadTasks('甲').tasks.length], [null, null, 0]);
  // 不勾它的照常确认
  room.accept(['p3']);
  assert.deepEqual(C.loadTasks('甲').tasks.map((t) => [t.title, t.after]), [['备选', []]]);
});
