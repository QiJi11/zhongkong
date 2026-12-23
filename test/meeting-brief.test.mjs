import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture, writeCommand } from './fixture.mjs';
import { clip, recentConversation } from '../lib/meeting-brief.mjs';

const L = (o) => JSON.stringify(o);
const BRIEF = '会前简报正文：在做登录页，等用户定配色。';

test('clip 不截断一个 Unicode 字素，仍保持原有码点预算', () => {
  const family = '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}\u200d\u{1f466}';
  assert.equal(clip(family + 'abcdef', 3), '\u2026');
  assert.equal(clip(family + 'abcdef', 8), family + '\u2026');
  assert.equal(clip('e\u0301ABC', 2), '\u2026');
  assert.equal(clip('e\u0301', 2), 'e\u0301');
  assert.equal(clip('\u{1f600}\u{1f600}\u{1f600}', 2), '\u{1f600}\u2026');
  assert.equal(clip('abc', 0), '');
});


test('recentConversation：只取用户和主控说的文字，去掉提醒段和命令，摘要放最前，按时间顺序', () => {
  const text = [
    L({ type:'user', isCompactSummary:true, message:{ content:'旧摘要一' } }),
    L({ type:'user', isCompactSummary:true, message:{ content:[{ type:'text', text:'旧摘要二' }] } }),
    '{坏行',
    '',
    L({ type:'custom-title', customTitle:'标题' }),
    L({ type:'file-history-snapshot', snapshot:{} }),
    L({ type:'system', content:'系统消息' }),
    L({ type:'attachment', attachment:{ content:'附件' } }),
    L({ type:'api-request', body:'请求' }),
    L({ type:'api-request-blob', body:'请求块' }),
    L({ type:'user', message:{ content:'<system-reminder>别看我</system-reminder>先把登录页做了' } }),
    L({ type:'user', message:{ content:'<system-reminder>只有提醒</system-reminder>' } }),
    L({ type:'user', message:{ content:'<command-name>/clear</command-name>' } }),
    L({ type:'user', message:{ content:'<local-command-stdout>ok</local-command-stdout>' } }),
    L({ type:'user', message:{ content:'<command-message>review</command-message>\n<command-args>--fix</command-args>' } }),
    L({ type:'user', message:{ content:'<bash-input>env</bash-input>' } }),
    L({ type:'user', message:{ content:'<bash-stdout>TOKEN=abc123</bash-stdout><bash-stderr></bash-stderr>' } }),
    L({ type:'user', message:{ content:'看下这个<bash-stderr>secret 路径</bash-stderr>' } }),
    L({ type:'user', origin:{ kind:'task-notification' }, message:{ content:'后台任务做完了' } }),
    L({ type:'user', message:{ content:'<task-notification>\n<status>completed</status>\n</task-notification>' } }),
    L({ type:'user', message:{ content:'<system-reminder>另一个对话做完了一轮</system-reminder>\n<side-sessions-event>没有对话在跑</side-sessions-event>' } }),
    L({ type:'user', origin:{ kind:'human' }, message:{ content:'先把登录页做了' } }),
    L({ type:'user', isMeta:true, message:{ content:'元信息' } }),
    L({ type:'user', isSidechain:true, message:{ content:'子任务里的话' } }),
    L({ type:'assistant', message:{ content:[{ type:'thinking', thinking:'私下想法' }, { type:'text', text:'好的，我先读代码' }, { type:'tool_use', name:'Read', input:{} }] } }),
    L({ type:'user', message:{ content:[{ type:'tool_result', content:'文件内容' }, { type:'image', source:{} }] } }),
    L({ type:'user', message:{ content:[{ type:'text', text:'配色用蓝色' }, { type:'tool_result', content:'工具结果' }] } }),
    L({ type:'assistant', isSidechain:true, message:{ content:[{ type:'text', text:'子代理说的' }] } }),
    L({ type:'assistant', message:{ content:[{ type:'tool_use', name:'Bash', input:{} }] } }),
    L({ type:'assistant', message:{ content:[{ type:'text', text:'收到，改成蓝色' }] } }),
  ].join('\n');
  assert.equal(recentConversation(text), '更早的摘要：旧摘要二\n用户：先把登录页做了\n用户：看下这个\n用户：先把登录页做了\n主控：好的，我先读代码\n用户：配色用蓝色\n主控：收到，改成蓝色');
  assert.doesNotMatch(recentConversation(text), /TOKEN|secret|review|--fix|env/);
  assert.equal(recentConversation(text, { summaryChars:0 }).split('\n')[0], '用户：先把登录页做了');
  assert.equal(recentConversation(''), '');
  assert.equal(recentConversation('坏行\n' + L({ type:'system' })), '');

  // 单条截到 800 字（连前缀），摘要截到 1500 字
  const long = recentConversation([L({ type:'user', isCompactSummary:true, message:{ content:'摘'.repeat(3000) } }),
    L({ type:'user', message:{ content:'长'.repeat(2000) } })].join('\n'));
  const [summary, item] = long.split('\n');
  assert.equal([...summary].length, '更早的摘要：'.length + 1500);
  assert.ok(summary.endsWith('…'));
  assert.equal([...item].length, '用户：'.length + 800);
  assert.ok(item.startsWith('用户：长') && item.endsWith('…'));

  // 总长上限：从最后往前取，最早的放不下就截掉或不要；输出照时间顺序
  const rows = Array.from({ length:20 }, (_, i) => L({ type:i % 2 ? 'assistant' : 'user',
    message:{ content:i % 2 ? [{ type:'text', text:'第' + i + '条' + 'x'.repeat(90) }] : '第' + i + '条' + 'x'.repeat(90) } }));
  const capped = recentConversation(rows.join('\n'), { maxChars:1000 });
  assert.ok([...capped].length <= 1000);
  assert.ok(capped.endsWith('主控：第19条' + 'x'.repeat(90)));
  assert.ok(!capped.includes('第0条'));
  const order = [...capped.matchAll(/第(\d+)条/g)].map((m) => Number(m[1]));
  assert.deepEqual(order, order.toSorted((a, b) => a - b));
});

// 假的 claude 命令：认出简报模型就按 plan 给简报（或退出码 1、或一直不回），否则当席位发言
function fakeClaude() {
  const fs = require('node:fs'), path = require('node:path');
  const args = process.argv.slice(2);
  const option = (s) => args[args.indexOf(s) + 1];
  const plan = JSON.parse(fs.readFileSync(path.join(__dirname, 'plan.json'), 'utf8'));
  const model = option('--model');
  const brief = model === plan.briefModel;
  const text = process.platform === 'win32' ? fs.readFileSync(0, 'utf8') : option('-p');
  fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ brief, model, args, text,
    cwd:process.cwd(), background:process.env.ZK_BACKGROUND || null, t:Date.now() }) + '\n');
  if (brief) {
    if (plan.brief === 'exit') process.exit(1);
    if (plan.brief === 'hang') return setInterval(() => {}, 1000);
    return setTimeout(() => {
      fs.writeFileSync(path.join(__dirname, 'brief-done.txt'), String(Date.now()));
      process.stdout.write(plan.brief);
    }, plan.briefDelay || 0);
  }
  const answer = model === plan.pmModel ? '[继续听]' : '[轻重] 建议\n[正文]\n收到\n[下一位] 按顺序';
  console.log(JSON.stringify({ type:'system', subtype:'init', session_id:'s-' + model }));
  console.log(JSON.stringify({ type:'result', result:answer, usage:{ input_tokens:1, output_tokens:1 } }));
}

async function setup(t, plan = {}, meeting = {}) {
  const f = await fixture(t);
  const M = await import(pathToFileURL(path.join(f.home, 'lib/meeting.mjs')));
  const B = await import(pathToFileURL(path.join(f.home, 'lib/meeting-brief.mjs')));
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const fake = path.join(f.home, 'fake.mjs');
  writeCommand(fake, '(' + fakeClaude.toString() + ')();');
  f.config({ claude:{ command:fake }, codex:{ command:fake }, gemini:{ command:fake }, meeting });
  const cfg = f.C.loadConfig().meeting;
  const write = (more = {}) => f.C.writeJSON(path.join(f.home, 'plan.json'), { briefModel:cfg.brief.model, pmModel:cfg.seats.pm.model, brief:BRIEF, ...more });
  write(plan);
  const calls = () => f.C.readText(path.join(f.home, 'calls.jsonl')).split('\n').filter(Boolean).map((s) => JSON.parse(s));
  const open = (more = {}) => M.getMeeting(M.startMeeting({ project:'甲', topic:'登录页怎么改', seats:['content','pm'], ...more }).id);
  // 主控对话记录：同项目一份旧的、别的项目一份新的，应该取同项目最新那份
  const transcript = (lines) => {
    const file = path.join(f.root, 'transcript.jsonl');
    fs.writeFileSync(file, lines.map(L).join('\n') + '\n');
    f.C.writeSessionState({ session:'old', project:'甲', event:'stop', t:Date.now() - 60000, transcript:path.join(f.root, '旧的.jsonl') });
    f.C.writeSessionState({ session:'other', project:'乙', event:'stop', t:Date.now() + 60000, transcript:path.join(f.root, '别的.jsonl') });
    f.C.writeSessionState({ session:'main', project:'甲', event:'prompt', t:Date.now(), transcript:file });
    return file;
  };
  const briefDone = () => Number(f.C.readText(path.join(f.home, 'brief-done.txt')));
  return { ...f, M, B, R, cfg, write, calls, open, transcript, briefDone };
}

test('没有主控对话记录、记录文件不在：照样拼出材料，写明缺主控对话；任务图和共享上下文照常带上', async (t) => {
  const { C, B, R } = await setup(t);
  let material = B.briefMaterial({ project:'甲', topic:'议题', transcript:B.findTranscript('甲') });
  assert.ok(material.text.startsWith('议题：议题'));
  assert.deepEqual(material.missing, ['主控对话（没找到这个项目的主控对话记录）', '共享上下文（还没有记录）', '任务图（还没有任务）']);
  // 记录指向的文件不在了
  C.writeSessionState({ session:'gone', project:'甲', event:'prompt', t:Date.now(), transcript:path.join(C.STATE, '不在.jsonl') });
  assert.deepEqual(B.findTranscript('甲').files.map((x) => x.file), [path.join(C.STATE, '不在.jsonl')]);
  assert.equal(B.fallbackBrief({ project:'甲', topic:'议题' }).missing[0], '主控对话（主控对话记录读不到了）');
  // 共享上下文和任务图：进行中、待做、待验收、卡住的全列，完成的只带最近 5 条
  fs.mkdirSync(path.dirname(R.contextFile('甲')), { recursive:true });
  fs.writeFileSync(R.contextFile('甲'), L({ t:Date.now(), engine:'codex', role:{ name:'后端大师' }, task:'登录接口', status:'done', summary:'接口改完了', job:'cx-1' }) + '\n');
  const at = (m) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
  const tasks = [['t1','doing','进行的事'], ['t2','todo','待做的事'], ['t3','review','待验收的事'], ['t4','blocked','卡住的事'],
    ...Array.from({ length:6 }, (_, i) => ['t' + (5 + i), 'done', '完成' + i])]
    .map(([id, status, title], i) => ({ id, status, title, who:'backend', after:[], created:at(i), statusSince:at(i) }));
  fs.mkdirSync(path.dirname(C.tasksFile('甲')), { recursive:true });
  C.writeJSON(C.tasksFile('甲'), { project:'甲', next:11, tasks });
  material = B.briefMaterial({ project:'甲', topic:'议题', transcript:B.findTranscript('甲') });
  assert.deepEqual(material.missing, ['主控对话（主控对话记录读不到了）']);
  assert.match(material.text, /接口改完了/);
  for (const s of ['t1 进行中', 't2 待做', 't3 待验收', 't4 卡住', '完成5', '完成1']) assert.ok(material.text.includes(s), s);
  assert.ok(!material.text.includes('完成0'));
  // 没关联项目的会：三块都缺
  assert.equal(B.briefMaterial({ project:null, topic:'议题' }).missing.length, 3);
});

test('用假的 claude 压缩：简报进前情和第一条消息，席位看不到这条消息；简报好之前发言，第一轮等它', async (t) => {
  const { open, calls, transcript, M, cfg, briefDone, root, home } = await setup(t, { briefDelay:300 });
  transcript([{ type:'user', message:{ content:'先把登录页做了' } }, { type:'assistant', message:{ content:[{ type:'text', text:'好的，配色等你定' }] } }]);
  const room = open();
  assert.equal(room.meta.briefStatus, 'making');
  room.startRound('say', { text:'开始吧' });
  await room.run.done;
  assert.deepEqual([room.meta.brief, room.meta.briefStatus], [BRIEF, 'done']);
  assert.deepEqual(room.meta.briefMissing, ['共享上下文（还没有记录）', '任务图（还没有任务）']);
  const [brief, ...seats] = calls();
  // 压缩调用：小模型、不带工具和钩子、在 General 外面的空目录里跑（不读主控规则）、带 ZK_BACKGROUND，材料里有主控对话
  assert.deepEqual([brief.brief, brief.model, brief.background], [true, cfg.brief.model, '1']);
  assert.equal(brief.args[brief.args.indexOf('--tools') + 1], '');
  assert.equal(brief.args[brief.args.indexOf('--settings') + 1], '{"disableAllHooks":true}');
  assert.ok(brief.args.includes('--strict-mcp-config'));
  for (const dir of [root, home, room.dir]) assert.ok(!fs.realpathSync.native(brief.cwd).startsWith(fs.realpathSync.native(dir)), dir);
  assert.match(brief.text, /用户：先把登录页做了\n主控：好的，配色等你定/);
  // 第一轮等简报好了才开始：每个席位都在假命令写出简报之后才被叫起来
  assert.ok(seats.length && seats.every((c) => !c.brief && c.t >= briefDone()));
  const first = seats.find((c) => c.model === cfg.seats.content.model);
  assert.ok(first.text.includes('前情：' + BRIEF));
  assert.ok(seats.every((c) => !c.text.includes('"kind":"brief"')));
  const messages = room.messages.filter((m) => m.kind === 'brief');
  assert.equal(messages.length, 1);
  assert.deepEqual([messages[0].text, messages[0].fallback, messages[0].missing, messages[0].channel], [BRIEF, false, room.meta.briefMissing, 'system']);
  for (const seat of room.meta.seats) assert.ok(M.visibleMessages(room.messages, { ...seat, sessionId:null }).every((m) => m.kind !== 'brief'));
});

test('压缩失败（退出码 1）：用原文摘录，标成 fallback，第一轮照样开', async (t) => {
  const { open, calls, cfg } = await setup(t, { brief:'exit' });
  const room = open();
  await room.briefing;
  assert.equal(room.meta.briefStatus, 'fallback');
  assert.ok(room.meta.brief.startsWith('议题：登录页怎么改'));
  assert.ok([...room.meta.brief].length <= 2500);
  assert.match(room.meta.briefMissing[0], /^主控对话/);
  const message = room.messages.find((m) => m.kind === 'brief');
  assert.deepEqual([message.text, message.fallback], [room.meta.brief, true]);
  room.startRound('say', { text:'开始吧' });
  await room.run.done;
  assert.ok(calls().find((c) => c.model === cfg.seats.content.model).text.includes('前情：议题：登录页怎么改'));
});

test('原文摘录按块分字数：对话很长时，最近的对话、共享上下文和任务图都在', async (t) => {
  const { C, R, open, transcript } = await setup(t, { brief:'exit' });
  const rows = Array.from({ length:60 }, (_, i) => i % 2
    ? { type:'assistant', message:{ content:[{ type:'text', text:'第' + i + '条' + '答'.repeat(150) }] } }
    : { type:'user', message:{ content:'第' + i + '条' + '问'.repeat(150) } });
  transcript([{ type:'user', isCompactSummary:true, message:{ content:'很早的摘要' + '旧'.repeat(3000) } }, ...rows]);
  fs.mkdirSync(path.dirname(R.contextFile('甲')), { recursive:true });
  fs.writeFileSync(R.contextFile('甲'), Array.from({ length:10 }, (_, i) => L({ t:Date.now() + i, engine:'codex', role:{ name:'后端大师' },
    task:'第' + i + '件', status:'done', summary:'做完第' + i + '件' + '事'.repeat(80), job:'cx-' + i })).join('\n') + '\n');
  fs.mkdirSync(path.dirname(C.tasksFile('甲')), { recursive:true });
  C.writeJSON(C.tasksFile('甲'), { project:'甲', next:3, tasks:[
    { id:'t1', status:'doing', title:'登录页改版', who:'backend', after:[], created:new Date().toISOString() },
    { id:'t2', status:'blocked', title:'等用户定配色', who:'user', after:[], created:new Date().toISOString() }] });
  const room = open();
  await room.briefing;
  const brief = room.meta.brief;
  assert.equal(room.meta.briefStatus, 'fallback');
  assert.ok([...brief].length <= 2500, String([...brief].length));
  assert.ok(brief.startsWith('议题：登录页怎么改'));
  assert.ok(brief.includes('主控：第59条'), '最后一条对话');
  assert.ok(!brief.includes('第0条'), '最早的对话不要');
  assert.ok(brief.includes('做完第9件'), '最近的共享上下文');
  assert.ok(brief.includes('t1 进行中') && brief.includes('t2 卡住'), '任务图');
  assert.ok(brief.includes('更早的摘要：很早的摘要'));
  assert.deepEqual(room.meta.briefMissing, []);
});

test('同项目开着几个主控对话：每个对话一小节、带各自最后一条；读不到的跳过；原文摘录仍不超过 2500 字', async (t) => {
  const { C, B, root } = await setup(t, { brief:'exit' });
  const write = (name, title, last) => {
    const file = path.join(root, name + '.jsonl');
    const rows = Array.from({ length:40 }, (_, i) => i % 2
      ? { type:'assistant', message:{ content:[{ type:'text', text:name + '第' + i + '条' + '答'.repeat(150) }] } }
      : { type:'user', message:{ content:name + '第' + i + '条' + '问'.repeat(150) } });
    fs.writeFileSync(file, [{ type:'custom-title', customTitle:title }, ...rows, { type:'assistant', message:{ content:[{ type:'text', text:last }] } }].map(L).join('\n') + '\n');
    return file;
  };
  const a = write('甲对话', '额度显示改进', '甲的最后一句');
  const b = write('乙对话', '登录页重构', '乙的最后一句');
  C.writeSessionState({ session:'aaaa1111', project:'甲', event:'prompt', t:Date.now() - 1000, transcript:a });
  C.writeSessionState({ session:'bbbb2222', project:'甲', event:'stop', t:Date.now(), transcript:b });
  // 已经结束的对话不算
  C.writeSessionState({ session:'cccc3333', project:'甲', event:'end', t:Date.now(), transcript:write('丙对话', '结束了', '丙的最后一句') });
  const found = B.findTranscript('甲');
  assert.deepEqual(found.files.map((x) => x.label), ['登录页重构', '额度显示改进']);
  const brief = B.fallbackBrief({ project:'甲', topic:'议题' });
  assert.ok([...brief.brief].length <= 2500, String([...brief.brief].length));
  assert.equal([...brief.brief.matchAll(/### 对话「/g)].length, 2);
  for (const s of ['### 对话「额度显示改进」', '### 对话「登录页重构」', '甲的最后一句', '乙的最后一句']) assert.ok(brief.brief.includes(s), s);
  assert.ok(!brief.brief.includes('丙的最后一句'));
  assert.ok(!brief.missing.some((m) => m.startsWith('主控对话')));
  const material = await B.makeBrief({ project:'甲', topic:'议题' });
  assert.ok(material.brief.includes('甲的最后一句') && material.brief.includes('乙的最后一句'));
  // 一个读不到：只带另一个，不加小节标题
  fs.rmSync(b);
  const one = B.fallbackBrief({ project:'甲', topic:'议题' });
  assert.ok(one.brief.includes('甲的最后一句') && !one.brief.includes('### 对话「'));
  assert.ok(!one.missing.some((m) => m.startsWith('主控对话')));
  // 都读不到
  fs.rmSync(a);
  assert.equal(B.fallbackBrief({ project:'甲', topic:'议题' }).missing[0], '主控对话（主控对话记录读不到了）');
});

test('压缩超时：到点杀掉，用原文摘录', async (t) => {
  // 全套一起跑时机器很忙，假命令光启动就可能超过 1.5 秒，来不及记下「启动过」
  const { open, calls } = await setup(t, { brief:'hang' }, { brief:{ timeoutSeconds:3 } });
  const started = Date.now();
  const room = open();
  room.startRound('say', { text:'开始吧' });
  await room.run.done;
  // 压缩命令真的启动过，是等到超时才放弃的（不是一开始就起不来）
  assert.equal(calls().filter((c) => c.brief).length, 1);
  assert.ok(Date.now() - started >= 3000);
  assert.ok(Date.now() - started < 10000);
  assert.equal(room.meta.briefStatus, 'fallback');
  assert.ok(room.messages.some((m) => m.from === 'content' && m.text === '收到'));
});

test('传了前情的不调用压缩命令', async (t) => {
  const { open, calls } = await setup(t);
  const room = open({ brief:'用户写的前情' });
  assert.deepEqual([room.meta.brief, room.meta.briefStatus, room.briefing], ['用户写的前情', 'done', null]);
  room.startRound('say', { text:'开始吧' });
  await room.run.done;
  assert.equal(calls().filter((c) => c.brief).length, 0);
  assert.deepEqual(room.messages.filter((m) => m.kind === 'brief').map((m) => [m.text, m.fallback]), [['用户写的前情', false]]);
});

test('后台重启时简报还在生成：拼一份原文摘录顶上，写消息、存盘', async (t) => {
  const { C, home, open } = await setup(t);
  const room = open();
  await room.briefing;
  const file = path.join(room.dir, 'meta.json');
  C.writeJSON(file, { ...C.readJSON(file), brief:'', briefStatus:'making' });
  const restarted = await import(pathToFileURL(path.join(home, 'lib/meeting.mjs')) + '?restart-brief');
  const again = restarted.getMeeting(room.meta.id);
  assert.equal(again.meta.briefStatus, 'fallback');
  assert.ok(again.meta.brief.startsWith('议题：登录页怎么改'));
  assert.equal(C.readJSON(file).briefStatus, 'fallback');
  assert.equal(again.messages.filter((m) => m.kind === 'brief').at(-1).fallback, true);
});

test('主控对话那边：开会期间钩子只多原来那句「正在开紧急会议」，没有简报内容', async (t) => {
  const { open, zk, transcript } = await setup(t);
  transcript([{ type:'user', message:{ content:'先把登录页做了' } }]);
  const hook = () => zk(['hook','prompt'], JSON.stringify({ session_id:'desktop' }));
  assert.doesNotMatch(hook(), /紧急会议/);
  const room = open();
  await room.briefing;
  assert.equal(room.meta.brief, BRIEF);
  const out = hook();
  assert.match(out, /这个项目正在开紧急会议（登录页怎么改），先放下手头的事，等散会/);
  assert.ok(!out.includes(BRIEF));
  assert.doesNotMatch(out, /会前简报|前情/);
});
