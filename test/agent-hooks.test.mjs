// Codex 和 Antigravity 钩子装卸（lib/agent-hooks.mjs）及两家输入输出格式转换（lib/global-hook.mjs + lib/zk.mjs）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fixture } from './fixture.mjs';

async function load(f) {
  const imp = (p) => import(pathToFileURL(path.join(f.home, p)));
  return {
    AH: await imp('lib/agent-hooks.mjs'),
    Z: await imp('lib/zk.mjs'),
    MS: await imp('lib/main-switch.mjs'),
  };
}

function runGlobalHook(f, event, engine, input, extraEnv = {}, cwd = f.project) {
  const entry = path.join(f.home, 'lib', 'global-hook.mjs');
  const args = [entry, event, ...(engine ? ['--engine', engine] : [])];
  return spawnSync(process.execPath, args, {
    cwd,
    env: { ...f.env, CODEX_HOME: path.join(f.root, '.codex'), ...extraEnv },
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
  });
}

test('Codex 钩子装卸幂等、设 additionalContextLimit: 0、保留别人钩子、坏 JSON 不动、支持 Windows', async (t) => {
  const f = await fixture(t);
  const { AH } = await load(f);
  const file = path.join(f.root, 'codex-home', 'hooks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });

  const orcaStart = { matcher: 'startup', hooks: [{ type: 'command', command: 'orca-hook start', timeout: 5 }] };
  const orcaStop = { type: 'command', command: 'orca-hook stop' };
  fs.writeFileSync(file, JSON.stringify({
    customKey: { keep: true },
    hooks: {
      SessionStart: [orcaStart],
      Stop: [{ hooks: [orcaStop] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: 'other-tool' }] }],
    },
  }, null, 2));

  const first = AH.installCodexHooks({ settingsFile: file, zkHome: f.home, platform: 'mac' });
  assert.equal(first.changed, true);
  const after = f.C.readJSON(file);
  assert.deepEqual(after.customKey, { keep: true });
  assert.deepEqual(after.hooks.PostToolUse, [{ hooks: [{ type: 'command', command: 'other-tool' }] }]);
  assert.deepEqual(after.hooks.SessionStart[0], orcaStart);
  assert.deepEqual(after.hooks.Stop[0].hooks[0], orcaStop);

  for (const [ev] of AH.CODEX_HOOKS) {
    const mine = after.hooks[ev].flatMap((g) => g.hooks).filter(AH.isCodexHook);
    assert.equal(mine.length, 1, `${ev} 只有一份中控钩子`);
    assert.equal(mine[0].additionalContextLimit, 0, `${ev} 必须设 additionalContextLimit: 0`);
    assert.match(mine[0].command, /--engine codex\b/);
    assert.equal(mine[0].commandWindows, undefined);
  }

  // 幂等
  const again = AH.installCodexHooks({ settingsFile: file, zkHome: f.home, platform: 'mac' });
  assert.equal(again.changed, false);

  // Windows 写入 commandWindows，路径含 & 或括号等特殊字符时也要加双引号
  const winFile = path.join(f.root, 'codex-win', 'hooks.json');
  AH.installCodexHooks({ settingsFile: winFile, zkHome: 'C:\\zk', platform: 'win', nodePath: 'C:\\Program Files\\nodejs\\node.exe' });
  const winHook = f.C.readJSON(winFile).hooks.SessionStart[0].hooks[0];
  assert.equal(winHook.additionalContextLimit, 0);
  assert.match(winHook.commandWindows, /"C:\\Program Files\\nodejs\\node\.exe" "C:\\zk\\lib\\global-hook\.mjs" start --engine codex/);
  assert.equal(AH.isCodexHook(winHook), true);

  assert.match(
    AH.agentHookCommandWindows('start', 'codex', { zkHome: 'C:\\zk', nodePath: 'C:\\tools\\a&b(1)\\node.exe' }),
    /^"C:\\tools\\a&b\(1\)\\node\.exe" "C:\\zk\\lib\\global-hook\.mjs" start --engine codex$/,
  );
  assert.match(
    AH.agentHookCommandWindows('start', 'gemini', { zkHome: 'C:\\zk', nodePath: 'node' }),
    /^node "C:\\zk\\lib\\global-hook\.mjs" start --engine gemini$/,
  );
  assert.match(
    AH.agentHookCommandWindows('start', 'codex', { zkHome: 'C:\\zk', nodePath: 'C:\\node\\node.exe' }),
    /^C:\\node\\node\.exe "C:\\zk\\lib\\global-hook\.mjs" start --engine codex$/,
  );

  // 卸载：别人的钩子一字不动，中控的干净卸掉
  const rm = AH.removeCodexHooks({ settingsFile: file });
  assert.equal(rm.changed, true);
  assert.deepEqual(f.C.readJSON(file), {
    customKey: { keep: true },
    hooks: {
      SessionStart: [orcaStart],
      Stop: [{ hooks: [orcaStop] }],
      PostToolUse: [{ hooks: [{ type: 'command', command: 'other-tool' }] }],
    },
  });
  assert.equal(AH.removeCodexHooks({ settingsFile: file }).changed, false);

  // 坏 JSON、非对象、hooks 格式不对：原样不动
  for (const raw of ['{broken', '[1,2,3]', '{"hooks":[]}']) {
    const bad = path.join(f.root, 'bad-codex.json');
    fs.writeFileSync(bad, raw);
    const ins = AH.installCodexHooks({ settingsFile: bad, zkHome: f.home });
    assert.equal(ins.changed, false);
    assert.ok(ins.warning);
    assert.equal(fs.readFileSync(bad, 'utf8'), raw);
    const del = AH.removeCodexHooks({ settingsFile: bad });
    assert.equal(del.changed, false);
    assert.ok(del.warning);
    assert.equal(fs.readFileSync(bad, 'utf8'), raw);
  }
});

test('Antigravity 钩子装卸幂等、顶层 zhongkong、保留别人钩子、坏 JSON 不动、保留软链目标', async (t) => {
  const f = await fixture(t);
  const { AH } = await load(f);
  const realFile = path.join(f.root, 'gemini-real-hooks.json');
  const linkFile = path.join(f.root, 'gemini-link-hooks.json');
  const orcaCfg = { SessionStart: [{ type: 'command', command: 'orca-gemini start' }] };
  fs.writeFileSync(realFile, JSON.stringify({ orca: orcaCfg }, null, 2));
  fs.symlinkSync(realFile, linkFile);

  const first = AH.installGeminiHooks({ settingsFile: linkFile, zkHome: f.home, platform: 'mac' });
  assert.equal(first.changed, true);
  assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true, '不破坏软链');
  const data = f.C.readJSON(realFile);
  assert.deepEqual(data.orca, orcaCfg);
  assert.deepEqual(Object.keys(data.zhongkong).sort(), ['PreInvocation', 'SessionStart', 'Stop']);
  assert.match(data.zhongkong.PreInvocation[0].command, /prompt --engine gemini\b/);
  assert.equal(AH.isGeminiHook(data.zhongkong.Stop[0]), true);

  // 幂等
  assert.equal(AH.installGeminiHooks({ settingsFile: linkFile, zkHome: f.home, platform: 'mac' }).changed, false);

  // 卸载只删 zhongkong，orca 一字不动
  assert.equal(AH.removeGeminiHooks({ settingsFile: linkFile }).changed, true);
  assert.deepEqual(f.C.readJSON(realFile), { orca: orcaCfg });
  assert.equal(AH.removeGeminiHooks({ settingsFile: linkFile }).changed, false);

  // 坏 JSON 不动
  const bad = path.join(f.root, 'bad-gemini.json');
  fs.writeFileSync(bad, '{not-json');
  const res = AH.installGeminiHooks({ settingsFile: bad, zkHome: f.home });
  assert.equal(res.changed, false);
  assert.ok(res.warning);
  assert.equal(fs.readFileSync(bad, 'utf8'), '{not-json');
});

test('输入输出格式转换函数：Codex 和 Antigravity 的开场、说话、结束', async (t) => {
  const f = await fixture(t);
  const { Z } = await load(f);

  const gIn = Z.normalizeHookInput('gemini', {
    conversationId: 'g-1',
    workspacePaths: ['/proj/a', '/proj/b'],
    transcriptPath: '/tmp/t.jsonl',
    lastUserInput: '你好',
    continuationActive: true,
    hookEventName: 'PreInvocation',
    rootConversationId: 'root-1',
  }, 'prompt');
  assert.equal(gIn.session_id, 'g-1');
  assert.equal(gIn.cwd, '/proj/a');
  assert.equal(gIn.transcript_path, '/tmp/t.jsonl');
  assert.equal(gIn.prompt, '你好');
  assert.equal(gIn.stop_hook_active, true);

  const cIn = Z.normalizeHookInput('codex', {
    thread_id: 'cx-1',
    cwd: '/proj/b',
    prompt: '写测试',
    stop_hook_active: false,
  }, 'prompt');
  assert.equal(cIn.session_id, 'cx-1');
  assert.equal(cIn.cwd, '/proj/b');
  assert.equal(cIn.prompt, '写测试');
  assert.equal(cIn.stop_hook_active, false);

  assert.deepEqual(Z.formatHookOutput('codex', 'start', { context: ['甲', '乙'] }), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: '甲\n乙' },
  });
  assert.deepEqual(Z.formatHookOutput('codex', 'prompt', { context: ['丙'] }), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '丙' },
  });
  assert.deepEqual(Z.formatHookOutput('codex', 'stop', { stopReason: '接着做' }), {
    decision: 'block', reason: '接着做',
  });
  assert.deepEqual(Z.formatHookOutput('gemini', 'start', { context: ['开场'] }), {
    injectSteps: [{ systemMessage: { systemMessage: '开场' } }],
  });
  assert.deepEqual(Z.formatHookOutput('gemini', 'stop', { stopReason: '继续' }), {
    decision: 'continue', reason: '继续',
  });
});

test('Codex 完整钩子链路（开场、说话、结束）：记 engine 和 hookSeen、跳过 Claude 上下文、非主控/ZK_JOB/未登记目录什么都不记', async (t) => {
  const f = await fixture(t);
  const { C, project } = f;
  const { MS } = await load(f);

  // 当前项目经理是 Claude：Codex 和 Antigravity 钩子什么都不记
  const ignored = runGlobalHook(f, 'start', 'codex', { session_id: 'cx-skip', cwd: project });
  assert.deepEqual([ignored.status, ignored.stdout, ignored.stderr], [0, '', '']);
  assert.equal(C.readSessionState('cx-skip'), null);

  // 换走之前就开着的 Claude 对话：换走以后照样记到这一轮结束，不会一直显示「工作中」
  f.zk(['hook', 'prompt'], JSON.stringify({ session_id: 'cc-old', cwd: project, prompt: '换到 Codex' }));
  assert.equal(C.readSessionState('cc-old').event, 'prompt');

  MS.switchMain('codex', { project: '甲', hookOpts: { skip: true } });
  f.zk(['hook', 'stop'], JSON.stringify({ session_id: 'cc-old', cwd: project }));
  assert.equal(C.readSessionState('cc-old').event, 'stop');
  f.zk(['hook', 'start'], JSON.stringify({ session_id: 'cc-new', cwd: project }));
  assert.equal(C.readSessionState('cc-new'), null, '换走以后新开的不算');

  // 带 ZK_JOB / ZK_BACKGROUND / ZK_MEETING 一律退出、什么都不记
  for (const k of ['ZK_JOB', 'ZK_BACKGROUND', 'ZK_MEETING']) {
    const r = runGlobalHook(f, 'start', 'codex', { session_id: `cx-${k}`, cwd: project }, { [k]: '1' });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], k);
    assert.equal(C.readSessionState(`cx-${k}`), null, k);
  }

  // General 外面、没接进中控的文件夹：什么都不送、不记
  const outside = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'zk-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outRes = runGlobalHook(f, 'start', 'codex', { session_id: 'cx-out', cwd: outside }, {}, outside);
  assert.deepEqual([outRes.status, outRes.stdout], [0, '']);
  assert.equal(C.readSessionState('cx-out'), null);

  // 切换后 Claude 钩子不再记
  const claudeIgnored = runGlobalHook(f, 'start', 'claude', { session_id: 'cc-skip', cwd: project });
  assert.deepEqual([claudeIgnored.status, claudeIgnored.stdout], [0, '']);
  assert.equal(C.readSessionState('cc-skip'), null);

  // 开场（SessionStart）：写明完整路径和 ZK_SESSION=<对话号>，并记 hookSeen.codex
  const fakeLog = path.join(f.root, 'codex-fake.jsonl');
  fs.writeFileSync(fakeLog, JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 999999 } } }) + '\n');
  fs.writeFileSync(path.join(f.root, 'CLAUDE.md'), '总规则：先想清楚再派活');
  fs.writeFileSync(path.join(project, 'CLAUDE.md'), '这个项目的规则');
  const start = runGlobalHook(f, 'start', 'codex', { session_id: 'cx-sess-1', cwd: project, transcript_path: fakeLog });
  assert.equal(start.status, 0);
  const startOut = JSON.parse(start.stdout);
  assert.equal(startOut.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(startOut.hookSpecificOutput.additionalContext, /ZK_SESSION=cx-sess-1/);
  // Codex 不会自己读 CLAUDE.md：开场要说清它是谁，带上总规则和项目规则在哪
  assert.match(startOut.hookSpecificOutput.additionalContext, /你现在是「甲」的项目经理/);
  assert.match(startOut.hookSpecificOutput.additionalContext, /总规则：先想清楚再派活/);
  assert.ok(startOut.hookSpecificOutput.additionalContext.includes(path.join('甲', 'CLAUDE.md')));
  assert.equal(C.readSessionState('cx-sess-1').engine, 'codex');
  assert.ok(MS.readMainRecord().hookSeen.codex > 0);

  // 说话（UserPromptSubmit）：跳过 Claude 上下文用量告警
  const prompt = runGlobalHook(f, 'prompt', 'codex', { session_id: 'cx-sess-1', cwd: project, transcript_path: fakeLog, prompt: '查进度' });
  assert.equal(prompt.status, 0);
  assert.equal(C.listInbox().some((i) => String(i.key || '').startsWith('ctx')), false, '非 Claude 不读 Claude 上下文');
  assert.equal(C.readSessionState('cx-sess-1').engine, 'codex');

  // 结束（Stop）：有待递回复时输出 { decision: 'block', reason }；stop_hook_active 为 true 时不拦
  const inItem = C.addInbox({ project: '甲', title: '选方案', source: 'codex', session: 'cx-sess-1', ask: true });
  const S = await import(pathToFileURL(path.join(f.home, 'lib', 'secretary.mjs')));
  S.answerInbox(inItem.id, '用甲方案', { by: 'user' });
  const stopBlocked = runGlobalHook(f, 'stop', 'codex', { session_id: 'cx-sess-1', cwd: project, stop_hook_active: false });
  assert.equal(stopBlocked.status, 0);
  const stopOut = JSON.parse(stopBlocked.stdout);
  assert.equal(stopOut.decision, 'block');
  assert.match(stopOut.reason, /用甲方案/);

  const inItem2 = C.addInbox({ project: '甲', title: '再选一次', source: 'codex', session: 'cx-sess-1', ask: true });
  S.answerInbox(inItem2.id, '用乙方案', { by: 'user' });
  const stopSkip = runGlobalHook(f, 'stop', 'codex', { session_id: 'cx-sess-1', cwd: project, stop_hook_active: true });
  assert.deepEqual([stopSkip.status, stopSkip.stdout], [0, '']);

  const evs = C.recentEvents().filter((e) => e.session === 'cx-sess-1');
  assert.ok(evs.length >= 3);
  assert.ok(evs.every((e) => e.engine === 'codex'));
});

test('Antigravity 完整钩子链路（开场、PreInvocation 去重、Stop continue 与 continuationActive）', async (t) => {
  const f = await fixture(t);
  const { C, project } = f;
  const { MS } = await load(f);

  MS.switchMain('gemini', { project: '甲', hookOpts: { skip: true } });

  // 开场（SessionStart）：injectSteps 格式，带完整路径和 ZK_SESSION=<对话号>
  const start = runGlobalHook(f, 'start', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    transcriptPath: '/tmp/gm.jsonl',
    hookEventName: 'SessionStart',
  });
  assert.equal(start.status, 0);
  const startOut = JSON.parse(start.stdout);
  assert.ok(Array.isArray(startOut.injectSteps));
  assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /ZK_SESSION=gm-sess-1/);
  assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /你现在是「甲」的项目经理/);
  assert.equal(C.readSessionState('gm-sess-1').engine, 'gemini');

  // PreInvocation：同一句 lastUserInput 只算一次 prompt；换一句再算一次
  const p1 = runGlobalHook(f, 'prompt', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    lastUserInput: '帮我看看这个项目',
    hookEventName: 'PreInvocation',
  });
  assert.equal(p1.status, 0);
  const p1Dup = runGlobalHook(f, 'prompt', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    lastUserInput: '帮我看看这个项目',
    hookEventName: 'PreInvocation',
  });
  assert.deepEqual([p1Dup.status, p1Dup.stdout], [0, '']);
  const pEmpty = runGlobalHook(f, 'prompt', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    lastUserInput: '   ',
    hookEventName: 'PreInvocation',
  });
  assert.deepEqual([pEmpty.status, pEmpty.stdout], [0, '']);
  const p2 = runGlobalHook(f, 'prompt', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    lastUserInput: '下一步做什么',
    hookEventName: 'PreInvocation',
  });
  assert.equal(p2.status, 0);
  const promptEvents = C.recentEvents().filter((e) => e.session === 'gm-sess-1' && e.event === 'prompt');
  assert.equal(promptEvents.length, 2, '同一句只记一次 prompt');
  assert.ok(promptEvents.every((e) => e.engine === 'gemini'));

  // Stop：要接着干输出 { decision: 'continue', reason }；relayed 时保留去重记录，避免续跑重复记 prompt
  const dedupFile = path.join(C.STATE, 'prompt-dedup', 'gm-sess-1.txt');
  assert.ok(fs.existsSync(dedupFile));
  const inItem = C.addInbox({ project: '甲', title: '确认部署', source: 'gemini', session: 'gm-sess-1', ask: true });
  const S = await import(pathToFileURL(path.join(f.home, 'lib', 'secretary.mjs')));
  S.answerInbox(inItem.id, '先别部署', { by: 'user' });
  const stopCont = runGlobalHook(f, 'stop', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    continuationActive: false,
  });
  assert.equal(stopCont.status, 0);
  const stopOut = JSON.parse(stopCont.stdout);
  assert.equal(stopOut.decision, 'continue');
  assert.match(stopOut.reason, /先别部署/);
  assert.ok(fs.existsSync(dedupFile), 'relayed 时保留去重记录');
  const p2ContDup = runGlobalHook(f, 'prompt', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    lastUserInput: '下一步做什么',
    hookEventName: 'PreInvocation',
  });
  assert.deepEqual([p2ContDup.status, p2ContDup.stdout], [0, '']);
  assert.equal(C.recentEvents().filter((e) => e.session === 'gm-sess-1' && e.event === 'prompt').length, 2);

  // continuationActive 为 true 时不再拦，本轮真正结束并清掉去重记录；下一轮再发同一句「下一步做什么」会重新记录
  const inItem2 = C.addInbox({ project: '甲', title: '再来一次', source: 'gemini', session: 'gm-sess-1', ask: true });
  S.answerInbox(inItem2.id, '知道了', { by: 'user' });
  const stopNo = runGlobalHook(f, 'stop', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    continuationActive: true,
  });
  assert.deepEqual([stopNo.status, stopNo.stdout], [0, '']);
  assert.equal(fs.existsSync(dedupFile), false, '本轮真正结束后清掉去重记录');

  const p2NextTurn = runGlobalHook(f, 'prompt', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    lastUserInput: '下一步做什么',
    hookEventName: 'PreInvocation',
  });
  assert.equal(p2NextTurn.status, 0);
  assert.equal(C.recentEvents().filter((e) => e.session === 'gm-sess-1' && e.event === 'prompt').length, 3, '新的一轮发同一句仍会记录');

  // 普通 stop（无待递回复）同样清掉去重记录
  assert.ok(fs.existsSync(dedupFile));
  const plainStop = runGlobalHook(f, 'stop', 'gemini', {
    conversationId: 'gm-sess-1',
    workspacePaths: [project],
    continuationActive: false,
  });
  assert.deepEqual([plainStop.status, plainStop.stdout], [0, '']);
  assert.equal(fs.existsSync(dedupFile), false);
});

test('Windows 开场说明：非 Claude 必须提示设置 ZK_SESSION，Claude 维持原说法', async (t) => {
  const f = await fixture(t);
  const { Z } = await load(f);
  const cxNote = Z.missedStartNote('cx-win-1', { bin: 'C:\\zk\\bin', platform: 'win', engine: 'codex' });
  assert.match(cxNote, /\$env:ZK_SESSION='cx-win-1'/);
  assert.match(cxNote, /ZK_SESSION=cx-win-1/);
  assert.doesNotMatch(cxNote, /不用在前面加 ZK_SESSION/);

  const gmBrief = Z.startBrief('甲', undefined, { platform: 'win', bin: 'C:\\zk\\bin', engine: 'gemini', session: 'gm-win-1' }).join('\n');
  assert.match(gmBrief, /\$env:ZK_SESSION='gm-win-1'/);
  assert.match(gmBrief, /ZK_SESSION=gm-win-1/);
  assert.doesNotMatch(gmBrief, /不用在前面加 ZK_SESSION/);

  const ccNote = Z.missedStartNote('cc-win-1', { bin: 'C:\\zk\\bin', platform: 'win' });
  assert.match(ccNote, /不用在前面加 ZK_SESSION/);
});
