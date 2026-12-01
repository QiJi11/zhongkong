import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fixture, until } from './fixture.mjs';
import { parseFront, parseManager, parseNotes, parseSummary, visibleMessages } from '../lib/meeting.mjs';

const speech = (who, next = '按顺序') => '[轻重] 建议\n[正文]\n' + who + '发言\n[下一位] ' + next;
const note = '[纸条]\n[类型] 潜在风险\n[对象] 后端\n[依据] 项目说明\n[内容] 后台专用消息\n[/纸条]';
const summary = '[会议纪要]\n[已经定下的事]\n- 用户拍板甲\n[还有分歧的地方]\n无\n[建议任务]\n' +
  '- 标题：发布 | 交给：你 | 等待：整理\n- 标题：整理 | 交给：后端大师 | 等待：前置\n- 标题：备选 | 交给：主编 | 等待：找不到\n[/会议纪要]';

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
  const { proposals } = parseSummary(summary, [{ name:'后端大师', id:'backend' }, { name:'主编', id:'editor' }], [{ title:'前置', id:'t9' }]);
  assert.deepEqual(proposals.map((p) => [p.who, p.after]), [['user',['p2']],['backend',['t9']],['editor',[]]]);
  assert.throws(() => parseSummary('半份纪要', []), /完整/);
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
  const seat = config.models[model];
  const text = codex ? args.at(-1) : option('-p');
  const dir = path.join(__dirname, 'calls.jsonl');
  fs.appendFileSync(dir, JSON.stringify({ args, seat, text, cwd:process.cwd(), meeting:process.env.ZK_MEETING }) + '\n');
  const answer = text.includes('现在散会，请') ? config.summary : config.answers[seat] || '[跳过]';
  const out = (v) => console.log(JSON.stringify(v));
  setTimeout(() => {
    if (codex) {
      out({ type:'thread.started', thread_id:'thread-' + seat });
      out({ type:'item.completed', item:{ type:'reasoning', text:'私有思考' } });
      out({ type:'item.completed', item:{ type:'agent_message', text:answer } });
      out({ type:'turn.completed', usage:{ input_tokens:3, cached_input_tokens:1, output_tokens:2 } });
    } else if (agy) {
      out({ event:'init', init:{ model }, conversation_id:'agy-' + seat });
      out({ step_update:{ step_type:'thinking', text_delta:'私有思考' } });
      out({ step_update:{ step_type:'agent_response', text_delta:answer } });
      out({ event:'result', result:{ response:answer, usage:{ input_tokens:5, output_tokens:3 } } });
    } else {
      out({ type:'system', subtype:'init', session_id:'claude-' + seat });
      out({ type:'assistant', message:{ content:[{ type:'tool_use', name:'Read', input:{ file_path:'/项目/入口.js' } }] } });
      for (const [type, text] of [['thinking_delta','私有思考'], ['text_delta',answer.slice(0,15)], ['text_delta',answer.slice(15)]]) {
        out({ type:'stream_event', event:{ type:'content_block_delta', delta:{ type, text } } });
      }
      out({ type:'result', result:answer, usage:{ input_tokens:10, cache_read_input_tokens:4, output_tokens:3 } });
    }
  }, config.delay?.[seat] || 0);
}

async function setup(t, meeting = {}) {
  const f = await fixture(t);
  const M = await import(path.join(f.home, 'lib/meeting.mjs'));
  const fake = path.join(f.home, 'fake.cjs');
  fs.writeFileSync(fake, '#!/usr/bin/env node\n(' + fakeCommand.toString() + ')();', { mode:0o755 });
  f.config({ ...Object.fromEntries(['claude','codex','gemini'].map((k) => [k, { command:fake }])), meeting });
  const models = Object.fromEntries(Object.entries(f.C.loadConfig().meeting.seats).map(([id, s]) => [s.model, id]));
  const plan = (answers = {}, delay = {}) => f.C.writeJSON(path.join(f.home, 'answers.json'), { models, summary, answers: { pm:'[继续听]', gate:'[无纸条]', ...answers }, delay });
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
  room.skip();
  await room.run.done;
  assert.ok(room.messages.some((m) => m.round === 3 && m.from === 'backend'));
  room.startRound('say', { text:'超时', mentions:['content'] });
  await room.run.done;
  assert.equal(room.meta.seats[0].state, 'error');
  assert.match(room.meta.seats[0].error, /超时/);
  const before = calls().length;
  room.startRound('pm');
  await room.run.done;
  assert.deepEqual(calls().slice(before).map((c) => c.seat), ['pm']);
});

test('同项目暂停两张真实运行的假工单，散会续接或重派，勾选入图与提醒去重', async (t) => {
  const { C, M, zk, open, home, project, config, fake } = await setup(t);
  const cmd = path.join(home, 'worker.cjs');
  fs.writeFileSync(cmd, [
    '#!/usr/bin/env node', "const fs = require('node:fs');",
    "const args = process.argv.slice(2); const prompt = args.at(-1);",
    "const withSession = prompt.endsWith('记录会话');",
    "const last = args[args.indexOf('-o') + 1];",
    "const marker = __dirname + (withSession ? '/started-session' : '/started-fresh');",
    "if (!args.includes('resume') && !fs.existsSync(marker)) {",
    "  if (withSession) console.log(JSON.stringify({ type:'thread.started', thread_id:'session-123' }));",
    "  fs.writeFileSync(marker, '1'); setInterval(() => {}, 1000);",
    "} else { fs.writeFileSync(last, '完成'); }",
  ].join('\n'), { mode:0o755 });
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
      { cwd:project, env:{...process.env, HOME:home, ZK_MEETING:'test', CLAUDE_ENV_FILE:envFile},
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
  assert.equal(room.messages.filter((m) => m.system).length,1);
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
  const { server } = await import(path.join(home, 'app/server.mjs'));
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
  const slow = path.join(home,'slow.cjs');
  const marker = path.join(project, 'pid');
  fs.writeFileSync(slow, "#!/usr/bin/env node\nprocess.on('SIGTERM',()=>{});\nrequire('fs').writeFileSync('pid', String(process.pid));\nsetInterval(()=>{},1000);\n", {mode:0o755});
  config({ claude:{ command:fake }, codex:{ command:slow } });
  const room = open({ seats:['backend','pm'] });
  room.startRound('say', { text:'第一轮' });
  assert.ok(await until(() => fs.existsSync(marker)));
  const pid = Number(fs.readFileSync(marker));
  await M.shutdownMeetings();
  assert.equal(C.isAlive(pid),false);
  const restarted = await import(path.join(home, 'lib/meeting.mjs') + '?restart');
  const restored = restarted.getMeeting(room.meta.id);
  assert.deepEqual(restored.messages.map((m) => m.text), ['第一轮']);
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
  const out = execFileSync(process.execPath, ['--import',transport,path.join(home, 'lib/zk.mjs'),
    'meeting','start','--project',project,'议题甲','--brief','前情乙'],
  { cwd:home, env:{...process.env, HOME:home, ZK_PORT:'7788'}, encoding:'utf8' });
  assert.equal(out, '会议号：mt-0101-123456-0001\n中控地址：http://127.0.0.1:7788\n');
});
