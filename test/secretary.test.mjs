// 总秘书（chief-secretary）与动手事项自动确认（restart / rebuild）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { platformName } from '../lib/platform.mjs';
import { api, fixture } from './fixture.mjs';

async function loadSecretary(f) {
  return import(pathToFileURL(path.join(f.home, 'lib/secretary.mjs')));
}

function runZk(f, args, { env = {}, cwd = f.project, input } = {}) {
  return spawnSync(process.execPath, [path.join(f.home, 'lib/zk.mjs'), ...args], {
    cwd,
    env: { ...f.env, ...env },
    input,
    encoding: 'utf8',
  });
}

function hookCtx(f, event, session, extra = {}) {
  const out = f.zk(['hook', event], JSON.stringify({ session_id: session, ...extra }));
  return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
}

test('新职位总秘书：定义完整、带默认职责说明、补进旧职位表一次且删掉不加回', async (t) => {
  const f = await fixture(t);
  const { C, project, zk } = f;

  // 默认职位表与 ADDED_ROLES 包含 chief-secretary
  const def = C.DEFAULT_ROLES.find((r) => r.id === 'chief-secretary');
  assert.ok(def, 'DEFAULT_ROLES 应包含 chief-secretary');
  assert.deepEqual([def.name, def.engine, def.mode, def.model, def.main], ['总秘书', 'claude', 'self', 'claude-opus-5-5', undefined]);
  assert.match(def.color, /^#[0-9a-fA-F]{6}$/);
  assert.equal(C.DEFAULT_ROLES.filter((r) => r.color === def.color).length, 1, '总秘书应有独立颜色');
  assert.ok(C.ADDED_ROLES.includes('chief-secretary'));

  // 默认职责说明存在且覆盖核心要点
  const doc = C.roleDoc('chief-secretary');
  assert.equal(doc.hasDefault, true);
  assert.equal(doc.custom, false);
  for (const kw of ['总秘书', 'zk sessions', 'zk inbox', 'zk inbox relay', 'zk inbox answer', 'zk inbox choose', '如果能用 Claude 桌面软件的侧边栏工具', '红点']) {
    assert.ok(doc.text.includes(kw), `职责说明应包含：${kw}`);
  }
  assert.match(zk(['role', '总秘书', project]), /直接以总秘书的身份做[\s\S]*zk inbox relay/);

  // 模拟已有用户：以前已补过 frontend、partner，还没有 chief-secretary
  const oldRoles = C.DEFAULT_ROLES.filter((r) => r.id !== 'chief-secretary').map((r) =>
    r.id === 'pm' ? { ...r, desc: '用户自定义过的经理说明' } : r,
  );
  C.writeJSON(C.ROLES_FILE, oldRoles);
  C.writeJSON(path.join(C.STATE, 'roles-added.json'), ['frontend', 'partner']);

  const loaded = C.loadRoles();
  const ids = loaded.map((r) => r.id);
  assert.ok(ids.includes('chief-secretary'), '应自动把总秘书补进旧职位表');
  assert.equal(ids.indexOf('chief-secretary'), ids.indexOf('secretary') + 1, '应放在秘书后面');
  assert.equal(loaded.find((r) => r.id === 'pm').desc, '用户自定义过的经理说明', '已有职位字段不动');

  // 用户删掉总秘书后，不再加回来
  C.saveRoles(loaded.filter((r) => r.id !== 'chief-secretary'));
  assert.equal(C.findRole('chief-secretary'), null);
  assert.doesNotMatch(zk(['role', 'list']), /总秘书/);
});

test('待处理记录 createdAt 与 session，兼容缺字段旧数据；zk inbox 跨项目带时间与发起对话；zk sessions 列出在线对话', async (t) => {
  const f = await fixture(t);
  const { C, root, project, zk } = f;
  const projB = path.join(root, '乙');
  fs.mkdirSync(projB);

  const sessA = 'aaaa1111-sec';
  const sessB = 'bbbb2222-sec';
  const transcriptA = path.join(root, 'sessA.jsonl');
  fs.writeFileSync(transcriptA, JSON.stringify({ type: 'custom-title', customTitle: '登录页重构' }) + '\n');
  zk(['hook', 'prompt'], JSON.stringify({ session_id: sessA, transcript_path: transcriptA }));
  runZk(f, ['hook', 'start'], { cwd: projB, input: JSON.stringify({ session_id: sessB }) });
  // 另写一个已结束的对话，不应出现在 zk sessions 里
  C.writeSessionState({ session: 'ended999', project: '甲', event: 'end', t: Date.now() });

  const r1 = runZk(f, ['ask', '确认导航配色', '--detail', '建议蓝灰'], { env: { ZK_SESSION: sessA } });
  assert.equal(r1.status, 0, r1.stderr);
  const id1 = r1.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];

  const r2 = runZk(f, ['ask', '确认发布时间'], { cwd: projB, env: { ZK_SESSION: sessB } });
  assert.equal(r2.status, 0, r2.stderr);
  const id2 = r2.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];

  const it1 = C.getInbox(id1);
  const it2 = C.getInbox(id2);
  assert.equal(typeof it1.createdAt, 'number');
  assert.equal(it1.session, sessA);
  assert.equal(it2.session, sessB);

  // 把 id1 的时间调到 12 分钟前，检验「N 分钟前」输出
  const twelveMinAgo = Date.now() - 12 * 60000 - 5000;
  C.updateInbox(id1, (cur) => ({ ...cur, createdAt: twelveMinAgo, created: new Date(twelveMinAgo).toISOString() }));

  // 手动写入两条旧格式待处理（缺少 createdAt 和 session，其中一条连 created 也没有）
  const legacyId = 'in-legacy-0001';
  const legacyAt = Date.now() - 25 * 60000 - 5000;
  C.writeJSON(path.join(C.INBOX, `${legacyId}.json`), {
    id: legacyId,
    project: '甲',
    title: '旧数据提醒',
    detail: '',
    source: 'claude',
    created: new Date(legacyAt).toISOString(),
    status: 'open',
  });
  const noTimeId = 'in-legacy-notime';
  C.writeJSON(path.join(C.INBOX, `${noTimeId}.json`), {
    id: noTimeId,
    project: null,
    title: '缺时间旧提醒',
    status: 'open',
  });

  const out = zk(['inbox']);
  assert.match(out, new RegExp(`${id1}[^\\n]*\\[甲\\][^\\n]*12 分钟前到你这[^\\n]*「登录页重构」（aaaa1111）`));
  assert.match(out, new RegExp(`${id2}[^\\n]*\\[乙\\][^\\n]*不到 1 分钟前到你这[^\\n]*对话 bbbb2222`));
  assert.match(out, new RegExp(`${legacyId}[^\\n]*25 分钟前到你这[^\\n]*未记录`));
  assert.match(out, new RegExp(`${noTimeId}[^\\n]*时间未知[^\\n]*未记录`));

  // zk sessions 列出两个在线对话，不含已结束的
  const sessOut = zk(['sessions']);
  assert.match(sessOut, /aaaa1111[^\n]*\[甲\][^\n]*「登录页重构」[^\n]*\[工作中\]/);
  assert.match(sessOut, /bbbb2222[^\n]*\[乙\][^\n]*对话 bbbb2222[^\n]*\[空闲\]/);
  assert.doesNotMatch(sessOut, /ended999/);
  assert.doesNotMatch(zk(['sessions', '--project', project]), /bbbb2222/);
});

test('zk inbox relay 和 answer 改状态，兼容旧数据与重复操作', async (t) => {
  const f = await fixture(t);
  const { C, zk } = f;
  const sessA = 'sess-relay-1111';

  const id1 = runZk(f, ['ask', '要不要开启压缩'], { env: { ZK_SESSION: sessA } }).stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  const id2 = runZk(f, ['ask', '要不要清理缓存'], { env: { ZK_SESSION: sessA } }).stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  const oldId = 'in-legacy-0002';
  C.writeJSON(path.join(C.INBOX, `${oldId}.json`), {
    id: oldId,
    project: '甲',
    title: '老待处理',
    status: 'open',
  });

  // 一次 relay 多个 id（含旧数据）
  const relayed = zk(['inbox', 'relay', id1, id2, oldId]);
  assert.match(relayed, new RegExp(`已标成总秘书已转告：${id1}`));
  assert.match(relayed, new RegExp(`已标成总秘书已转告：${id2}`));
  assert.match(relayed, new RegExp(`已标成总秘书已转告：${oldId}`));

  const afterRelay1 = C.getInbox(id1);
  assert.equal(afterRelay1.status, 'open');
  assert.equal(afterRelay1.relayed, true);
  assert.equal(typeof afterRelay1.relayedAt, 'number');
  assert.equal(afterRelay1.relayedNote, '总秘书已转告');
  assert.match(zk(['inbox']), /\[总秘书已转告\]/);

  // 重复 relay 幂等，不覆盖原 relayedAt
  const again = zk(['inbox', 'relay', id1]);
  assert.match(again, new RegExp(`此前已标过转告：${id1}`));
  assert.equal(C.getInbox(id1).relayedAt, afterRelay1.relayedAt);

  // answer 记下回复并关闭，写动态事件
  const answered = zk(['inbox', 'answer', id1, '开，按默认等级']);
  assert.match(answered, new RegExp(`已记下回复并关闭 ${id1}`));
  const closed1 = C.getInbox(id1);
  assert.equal(closed1.status, 'resolved');
  assert.equal(closed1.answer, '开，按默认等级');
  assert.equal(typeof closed1.answeredAt, 'number');
  assert.ok(closed1.resolved);
  assert.equal(C.listInbox().some((i) => i.id === id1), false);
  assert.ok(C.recentEvents().some((e) => e.event === 'answered' && e.inbox === id1 && e.answer === '开，按默认等级'));

  // 旧数据（无 session / 无 createdAt）也能正常 answer
  const oldAns = zk(['inbox', 'answer', oldId, '按旧方案办']);
  assert.match(oldAns, new RegExp(`已记下回复并关闭 ${oldId}`));
  assert.equal(C.getInbox(oldId).status, 'resolved');
  assert.equal(C.getInbox(oldId).answer, '按旧方案办');

  // 已关闭或不存在的编号会报错
  assert.equal(runZk(f, ['inbox', 'relay', id1]).status, 1);
  assert.equal(runZk(f, ['inbox', 'answer', id1, '再答一次']).status, 1);
  assert.equal(runZk(f, ['inbox', 'relay', 'in-missing']).status, 1);
  assert.equal(runZk(f, ['inbox', 'answer', id2]).status, 1);
});

test('钩子上下文里出现「已转告」和「回复」，每条只出现一次，且只递给发起的对话', async (t) => {
  const f = await fixture(t);
  const { zk } = f;
  const sessA = 'sess-origin-aaaa';
  const sessB = 'sess-other-bbbb';

  hookCtx(f, 'start', sessA);
  hookCtx(f, 'start', sessB);

  const id = runZk(f, ['ask', '要不要换深色主题'], { env: { ZK_SESSION: sessA } }).stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];

  // 标已转告后：其他对话收不到，start 不提前吃掉，发起对话第一次 prompt 收到、第二次不再收到
  zk(['inbox', 'relay', id]);
  assert.doesNotMatch(hookCtx(f, 'prompt', sessB), /总秘书已经把/);
  assert.doesNotMatch(hookCtx(f, 'start', sessA), /总秘书已经把/);

  const firstRelay = hookCtx(f, 'prompt', sessA);
  assert.ok(firstRelay.includes('总秘书已经把「要不要换深色主题」告诉你的用户了，等回复，别重复问'), firstRelay);
  const secondRelay = hookCtx(f, 'prompt', sessA);
  assert.doesNotMatch(secondRelay, /总秘书已经把/);

  // 重复 relay 也不会再递第二次
  zk(['inbox', 'relay', id]);
  assert.doesNotMatch(hookCtx(f, 'prompt', sessA), /总秘书已经把/);

  // 填入回复后：其他对话收不到，发起对话第一次 prompt 收到、第二次不再收到
  zk(['inbox', 'answer', id, '保留浅色，先不动']);
  assert.doesNotMatch(hookCtx(f, 'prompt', sessB), /用户回复了/);

  const firstAnswer = hookCtx(f, 'prompt', sessA);
  assert.ok(firstAnswer.includes('用户回复了「要不要换深色主题」：保留浅色，先不动'), firstAnswer);
  const secondAnswer = hookCtx(f, 'prompt', sessA);
  assert.doesNotMatch(secondAnswer, /用户回复了/);
});

test('restart 自动确认：/healthz 带启动时间；连不上/版本不符/启动早于提醒不关；满足就自动关、记动态、递话一次', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const S = await loadSecretary(f);
  const sessA = 'sess-restart-aaaa';
  const sessB = 'sess-restart-bbbb';

  // 先测真实 server.mjs 的 /healthz 返回 ok、version 和数字 startedAt
  const request = await api(f);
  const healthRes = await request('/healthz');
  assert.equal(healthRes.code, 200);
  assert.equal(healthRes.body.ok, true);
  assert.ok(typeof healthRes.body.version === 'string' && healthRes.body.version.length > 0);
  assert.equal(typeof healthRes.body.startedAt, 'number');
  const repoVer = healthRes.body.version;

  // 非法 --check 报错
  const badCheck = runZk(f, ['ask', '测试', '--check', 'invalid'], { env: { ZK_SESSION: sessA } });
  assert.equal(badCheck.status, 1);
  assert.match(badCheck.stderr, /不支持的检查类型/);

  // 发起一个 --check restart 待处理
  const askRes = runZk(f, ['ask', '请重开一次中控', '--check', 'restart'], { env: { ZK_SESSION: sessA } });
  assert.equal(askRes.status, 0, askRes.stderr);
  const id = askRes.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  const item = C.getInbox(id);
  assert.equal(item.check, 'restart');
  assert.equal(item.session, sessA);
  const askedAt = item.createdAt;

  // 1) 健康检查连不上（已关闭的端口）：不关
  const deadSrv = http.createServer();
  deadSrv.listen(0, '127.0.0.1');
  await once(deadSrv, 'listening');
  const deadPort = deadSrv.address().port;
  await new Promise((r) => deadSrv.close(r));
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, port: deadPort }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 起一个可控返回值的本地 /healthz 服务
  let payload = { ok: true, version: '0', startedAt: askedAt + 5000 };
  let statusCode = 200;
  const mockSrv = http.createServer((req, res) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  mockSrv.listen(0, '127.0.0.1');
  await once(mockSrv, 'listening');
  t.after(() => {
    mockSrv.closeAllConnections?.();
    mockSrv.close();
  });
  const mockPort = mockSrv.address().port;

  // 2) 版本号不等于仓库 ZK_VERSION：不关
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, port: mockPort }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 3) 版本号一致但启动时间早于或等于提醒时间：不关
  for (const startedAt of [askedAt - 5000, askedAt]) {
    payload = { ok: true, version: repoVer, startedAt };
    assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, port: mockPort }), []);
    assert.equal(C.getInbox(id).status, 'open');
  }

  // 4) 非 200 响应：不关
  statusCode = 503;
  payload = { ok: true, version: repoVer, startedAt: askedAt + 5000 };
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, port: mockPort }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 5) 版本号一致且启动时间晚于提醒时间：自动关掉、记动态、给原对话递话一次
  statusCode = 200;
  payload = { ok: true, version: repoVer, startedAt: askedAt + 5000 };
  const confirmed = await S.checkAutoConfirm({ zkHome: f.home, port: mockPort });
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].id, id);

  const closed = C.getInbox(id);
  assert.equal(closed.status, 'resolved');
  assert.equal(closed.autoConfirmed, true);
  assert.equal(closed.resolvedNote, '你做完了，自动确认');
  assert.equal(C.listInbox().some((i) => i.id === id), false);

  const evs = C.recentEvents().filter((e) => e.event === 'answered' && e.inbox === id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].auto, true);
  assert.equal(evs[0].check, 'restart');
  assert.equal(evs[0].note, '你做完了，自动确认');

  // 递话只给发起对话，且只递一次
  assert.doesNotMatch(hookCtx(f, 'prompt', sessB), /重开了中控/);
  const ctx1 = hookCtx(f, 'prompt', sessA);
  assert.ok(ctx1.includes('用户已经重开了中控，接着做'), ctx1);
  assert.doesNotMatch(hookCtx(f, 'prompt', sessA), /重开了中控/);

  // 再次检查不重复关闭、不重复记动态、不重复递话
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, port: mockPort }), []);
  assert.equal(C.recentEvents().filter((e) => e.event === 'answered' && e.inbox === id).length, 1);
  assert.doesNotMatch(hookCtx(f, 'prompt', sessA), /重开了中控/);
});

test('rebuild 自动确认：只看 Contents/Info.plist 或 Contents/MacOS 可执行文件的修改时间，需晚于提醒且距当前至少 60 秒', { skip: platformName() === 'win' && '仅验证 macOS .app 打包目录检查' }, async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const S = await loadSecretary(f);
  const sessA = 'sess-rebuild-aaaa';

  const askRes = runZk(f, ['ask', '请重新打包 Mac 软件', '--check', 'rebuild'], { env: { ZK_SESSION: sessA } });
  assert.equal(askRes.status, 0, askRes.stderr);
  const id = askRes.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  const askedAt = C.getInbox(id).createdAt;

  // 同时建一条普通待处理，不应被误关
  const plain = C.addInbox({ project: '甲', title: '普通询问', session: sessA });

  // 1) mac/dist 不存在：不关
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, nowMs: askedAt + 120_000 }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 2) 只有 .app 目录本身修改时间晚于提醒且满 60 秒（里面没有 Info.plist 和 MacOS 可执行文件）：不关
  const appDir = path.join(f.home, 'mac', 'dist', 'mac-arm64', '中控.app');
  fs.mkdirSync(appDir, { recursive: true });
  const dirNewer = new Date(askedAt + 5000);
  fs.utimesSync(appDir, dirNewer, dirNewer);
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, nowMs: askedAt + 120_000 }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 3) Info.plist 修改时间早于提醒时间：不关
  const contentsDir = path.join(appDir, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  fs.mkdirSync(macosDir, { recursive: true });
  const plist = path.join(contentsDir, 'Info.plist');
  const exe = path.join(macosDir, '中控');
  fs.writeFileSync(plist, '<plist/>');
  const older = new Date(askedAt - 5000);
  fs.utimesSync(plist, older, older);
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, nowMs: askedAt + 120_000 }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 4) Info.plist 晚于提醒，但离现在不到 60 秒（可能还在打包）：不关
  const plistAt = askedAt + 5000;
  fs.utimesSync(plist, new Date(plistAt), new Date(plistAt));
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, nowMs: plistAt + 30_000 }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 5) Contents/MacOS 下可执行文件更新更晚且离现在不到 60 秒：仍不关
  const exeAt = askedAt + 20_000;
  fs.writeFileSync(exe, 'bin');
  fs.utimesSync(exe, new Date(exeAt), new Date(exeAt));
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home, nowMs: exeAt + 59_000 }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 6) 晚于提醒且距最新文件修改时间满 60 秒：自动关掉、记动态、递话一次
  const confirmed = await S.checkAutoConfirm({ zkHome: f.home, nowMs: exeAt + 60_000 });
  assert.equal(confirmed.length, 1);
  assert.equal(confirmed[0].id, id);

  const closed = C.getInbox(id);
  assert.equal(closed.status, 'resolved');
  assert.equal(closed.autoConfirmed, true);
  assert.equal(closed.resolvedNote, '你做完了，自动确认');
  assert.equal(C.getInbox(plain.id).status, 'open', '不带 check 的普通待处理不应被自动关掉');

  const evs = C.recentEvents().filter((e) => e.event === 'answered' && e.inbox === id);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].auto, true);
  assert.equal(evs[0].check, 'rebuild');
  assert.equal(evs[0].note, '你做完了，自动确认');

  const ctx1 = hookCtx(f, 'prompt', sessA);
  assert.ok(ctx1.includes('用户已经重新打包了 Mac 软件，接着做'), ctx1);
  assert.doesNotMatch(hookCtx(f, 'prompt', sessA), /重新打包了 Mac 软件/);
});

test('带动作按钮的待处理：zk inbox 列出按钮与序号，answer 拒绝关闭，zk inbox choose 执行 pause-resume / cover / decision-revert', async (t) => {
  const f = await fixture(t);
  const { C, project } = f;
  const P = await import(pathToFileURL(path.join(f.home, 'lib/pause.mjs')));
  const U = await import(pathToFileURL(path.join(f.home, 'lib/usage.mjs')));
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const D = await import(pathToFileURL(path.join(f.home, 'lib/decisions.mjs')));

  // 1) pause-resume：7 天额度暂停
  const now = Date.now();
  const resetAt = now + 4 * 86400000;
  f.config({ pause: { threshold: 90 } });
  C.writeJSON(path.join(C.STATE, 'usage-claude.json'), {
    updated: now,
    rate_limits: { seven_day: { used_percentage: 93, resets_at: Math.floor(resetAt / 1000) } },
  });
  const claudeOnlyUsage = () => ({ claude: U.claudeUsage(), codex: null, gemini: null });
  P.watchPause({ now, usage: claudeOnlyUsage(), cfg: C.loadConfig(), notify: () => {} });
  const pauseItem = C.listInbox().find((i) => String(i.key || '').startsWith('pause-7d:claude:'));
  assert.ok(pauseItem, '应建出 7 天暂停待处理');

  // zk inbox 列出按钮和序号
  const inboxOut1 = runZk(f, ['inbox']);
  assert.equal(inboxOut1.status, 0, inboxOut1.stderr);
  assert.match(inboxOut1.stdout, /0:\s*继续/);

  // answer 被拒绝，条目仍开着，暂停仍生效
  const badAns = runZk(f, ['inbox', 'answer', pauseItem.id, '继续']);
  assert.equal(badAns.status, 1);
  assert.match(badAns.stderr, /zk inbox choose/);
  assert.match(badAns.stderr, /0:\s*继续/);
  assert.equal(C.getInbox(pauseItem.id).status, 'open');
  assert.equal(P.pauseState('claude', { usage: claudeOnlyUsage(), cfg: C.loadConfig() }).paused, true);

  // choose 0 选「继续」：真的解除暂停并关闭条目
  const choosePause = runZk(f, ['inbox', 'choose', pauseItem.id, '0']);
  assert.equal(choosePause.status, 0, choosePause.stderr);
  assert.equal(C.getInbox(pauseItem.id).status, 'resolved');
  assert.equal(P.pauseState('claude', { usage: claudeOnlyUsage(), cfg: C.loadConfig() }).paused, false);
  assert.ok(fs.existsSync(P.pauseFile()));

  // 2) cover：额度快用完问要不要顶班
  const [coverEv] = R.watchQuota({
    now,
    usage: { claude: null, codex: { short: { used: 90, resetsAt: now + 3600000 }, shortLabel: '5 小时' }, gemini: null },
    cfg: { failover: { enabled: true, order: ['claude', 'codex', 'gemini'], warnAt: 85, cooldownMin: 60 }, pause: { threshold: 0 } },
    roles: [C.findRole('reviewer')],
  });
  assert.equal(coverEv.kind, 'ask');
  assert.equal(runZk(f, ['inbox', 'answer', coverEv.item.id, '交给小时工（Claude Code）']).status, 1);
  assert.equal(C.getInbox(coverEv.item.id).status, 'open');
  const coverList = runZk(f, ['inbox']).stdout;
  assert.match(coverList, /事项：Codex 额度快用完了：审查官要不要换人顶班？/);
  assert.match(coverList, /要问的职位：审查官。/);
  assert.match(coverList, /0: 交给小时工（Claude Code） {2}1: 交给小时工（Antigravity） {2}2: 交给小时工（Claude Code），以后都这样 {2}3: 交给小时工（Antigravity），以后都这样 {2}4: 不换/);
  // 带 --label 核对序号还是不是这个按钮（对得上照常执行；上面 pause-resume、下面 decision-revert 不带，照旧）
  const chooseCov = runZk(f, ['inbox', 'choose', coverEv.item.id, '0', '--label', '交给小时工（Claude Code）']);
  assert.equal(chooseCov.status, 0, chooseCov.stderr);
  assert.match(chooseCov.stdout, /选择「交给小时工（Claude Code）」并关闭该项待处理。已安排小时工给审查官顶班，约 \d\d:\d\d 换回来。/);
  assert.equal(C.getInbox(coverEv.item.id).status, 'resolved');
  assert.equal(R.covers(now).reviewer?.engine, 'claude');

  // 3) decision-revert：在临时 git 仓库里用 choose 真的撤回合并提交
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(project, 'a.txt'), '原始版本\n');
  git('add', '-A');
  git('commit', '-qm', '起点');
  git('checkout', '-qb', 'feat-choose');
  fs.writeFileSync(path.join(project, 'a.txt'), '改动版本\n');
  git('add', 'a.txt');
  git('commit', '-qm', '分支改动');
  git('checkout', '-q', 'main');
  const beforeHead = git('rev-parse', 'HEAD').trim();
  git('merge', '--no-ff', '-qm', '合并分支改动', 'feat-choose');
  const mergeSha = git('rev-parse', 'HEAD').trim();
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '改动版本\n');

  const dec = D.recordDecision({
    project: '甲',
    repo: project,
    level: 'big',
    kind: 'merge',
    what: '合并：分支改动',
    why: '测试 choose 撤回',
    commit: mergeSha,
    branch: 'main',
    revertPoint: beforeHead,
    notify: () => {},
  });
  assert.ok(dec.inboxId);
  const inboxOut2 = runZk(f, ['inbox']);
  assert.match(inboxOut2.stdout, /0:\s*撤回/);
  assert.match(inboxOut2.stdout, /1:\s*知道了/);
  assert.equal(runZk(f, ['inbox', 'answer', dec.inboxId, '撤回']).status, 1);
  assert.equal(C.getInbox(dec.inboxId).status, 'open');

  const chooseRev = runZk(f, ['inbox', 'choose', dec.inboxId, '0']);
  assert.equal(chooseRev.status, 0, chooseRev.stderr);
  assert.equal(C.getInbox(dec.inboxId).status, 'resolved');
  const reverted = D.getDecision(dec.id);
  assert.equal(reverted.status, 'reverted');
  assert.ok(reverted.revertCommit);
  assert.equal(git('rev-parse', 'HEAD').trim(), reverted.revertCommit);
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '原始版本\n');
});

test('zk inbox choose 按旧合成按钮的原序号和文字执行，没带 kind 也能保存顶班预设', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const until = Date.now() + 3600000;
  const roles = ['reviewer', 'research'];
  const cover = { action: 'cover', from: 'codex', engine: 'claude', roles, until, reason: '测试' };
  const old = C.addInbox({
    key: `low-quota:codex:${until}`, once: true, source: 'zk', title: '额度快用完了',
    choices: [
      { ...cover, label: '全部交给小时工' },
      { ...cover, label: '全部交给小时工，以后也这样', remember: true },
      { ...cover, label: '全部交给小时工（Antigravity）', engine: 'gemini' },
      { ...cover, label: '全部交给小时工（Antigravity），以后也这样', engine: 'gemini', remember: true },
      { label: '不换', action: 'none', roles },
    ],
  });
  const out = runZk(f, ['inbox', 'choose', old.id, '1', '--label', old.choices[1].label]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(C.getInbox(old.id).status, 'resolved');
  const covers = R.covers();
  for (const id of roles) assert.deepEqual([covers[id].engine, C.findRole(id).onLow], ['claude', 'claude']);
});

test('额度快用完那一问：旧的单职位待处理照样能点、问过的不进合成那一条；有的职位接不了时能接的照办，说明和 zk inbox choose 都写清', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const now = Date.now();
  const until = now + 3600000;
  const reason = '它的5 小时额度已用 90%';
  // 升级前留下的旧格式：一个职位一条，key 按职位，按钮带 role
  const oldAsk = (id, name) => C.addInbox({
    key: `low-quota:${id}:${until}`, once: true, source: 'zk', session: null, title: `${name}的额度快用完了，要换人顶班吗？`,
    choices: [{ label: '交给小时工', action: 'cover', role: id, engine: 'claude', until, reason }, { label: '不换', action: 'none' }],
  });
  const reviewer = oldAsk('reviewer', '审查官');
  oldAsk('cfo', '首席财务官');
  assert.deepEqual(R.lowAskOf(reviewer), { until, role: 'reviewer' });
  const r = runZk(f, ['inbox', 'choose', reviewer.id, '0']);
  assert.equal(r.status, 0, r.stderr);
  const rec = R.covers(now).reviewer;
  assert.deepEqual([rec.engine, rec.from, rec.by], ['claude', 'codex', 'ask']);
  assert.ok(r.stdout.includes(`已安排小时工给审查官顶班，约 ${R.clock(until)} 换回来。`));
  assert.equal(C.getInbox(reviewer.id).status, 'resolved');

  // Codex 快用完：审查官在顶班、首席财务官旧格式问过了，都不进合成那一条；
  // 写代码的位子只许 Codex 坐（writeOrder 只有它），后端大师没人能接，写进说明，按钮只带能换的
  const cfg = { failover: { enabled: true, order: ['claude', 'codex', 'gemini'], writeOrder: ['codex'], warnAt: 85, cooldownMin: 60 }, pause: { threshold: 0 } };
  const usage = { claude: null, codex: { short: { used: 90, resetsAt: until }, shortLabel: '5 小时' }, gemini: null };
  const [ev, ...more] = R.watchQuota({ now, usage, cfg, roles: C.loadRoles() });
  assert.equal(more.length, 0);
  assert.deepEqual([ev.kind, ev.roles.map((x) => x.id)], ['ask', ['backend', 'research', 'checker']]);
  assert.equal(ev.item.title, 'Codex 额度快用完了：3 个职位要不要换人顶班？');
  assert.match(ev.item.detail, /\n要问的职位：后端大师、调研员、核查员。\n/);
  assert.match(ev.item.detail, /\n后端大师现在没人能接，这次换不了。\n/);
  assert.deepEqual(ev.item.choices.map((c) => [c.label, c.roles]), [
    ['交给小时工（Claude Code）', ['research', 'checker']],
    ['交给小时工（Antigravity）', ['research', 'checker']],
    ['交给小时工（Claude Code），以后都这样', ['research', 'checker']],
    ['交给小时工（Antigravity），以后都这样', ['research', 'checker']],
    ['不换', ['backend', 'research', 'checker']],
  ]);
  assert.match(runZk(f, ['inbox']).stdout, /要问的职位：后端大师、调研员、核查员。/);

  // zk inbox choose：能接的照办，打印给哪几个职位安排了顶班、哪个没换
  const out = runZk(f, ['inbox', 'choose', ev.item.id, '1']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`选择「交给小时工（Antigravity）」并关闭该项待处理。已安排小时工（Antigravity）给调研员、核查员顶班，约 ${R.clock(until)} 换回来；没换的：后端大师（这次接不了）。`));
  assert.equal(C.getInbox(ev.item.id).status, 'resolved');
  const covers = R.covers(now);
  assert.deepEqual(['research', 'checker', 'backend'].map((id) => covers[id]?.engine), ['gemini', 'gemini', undefined]);
  // 旧格式那一问（首席财务官）还开着，同一窗口不再问
  assert.equal(C.listInbox().filter((i) => R.lowAskOf(i)).map((i) => i.key).join(), `low-quota:cfo:${until}`);
  assert.deepEqual(R.watchQuota({ now: now + 60000, usage, cfg, roles: C.loadRoles() }), []);
});

// 只读的位子只许 Gemini 顶、写代码的只许 Claude 顶：没有一家能全接，按家分开出按钮
const SPLIT_CFG = { failover: { enabled: true, order: ['codex', 'gemini'], writeOrder: ['codex', 'claude'], warnAt: 85, cooldownMin: 60 }, pause: { threshold: 0 } };
const SPLIT = ['后端大师交给小时工（Claude Code）', '调研员交给小时工（Antigravity）', '后端大师交给小时工（Claude Code），以后都这样', '调研员交给小时工（Antigravity），以后都这样', '不换'];
const codexLow = (until) => ({ claude: null, codex: { short: { used: 90, resetsAt: until }, shortLabel: '5 小时' }, gemini: null });
const expectOf = (c) => ({ action: c.action, engine: c.engine, remember: !!c.remember, label: c.label });

test('按家分开出按钮：不带 expect 照旧执行；另一家能接、这次没选的职位写「这次没选」', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const S = await loadSecretary(f);
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const now = Date.now();
  const until = now + 3600000;
  const [ev] = R.watchQuota({ now, usage: codexLow(until), cfg: SPLIT_CFG, roles: C.loadRoles().filter((r) => ['backend', 'research'].includes(r.id)) });
  assert.deepEqual(ev.item.choices.map((c) => c.label), SPLIT);
  assert.match(ev.item.detail, /\n这几个职位能接的不一样：后端大师能交给小时工（Claude Code）；调研员能交给小时工（Antigravity），约 \d\d:\d\d 自动换回来；/);
  const r = S.chooseInbox(ev.item.id, 1, { nowMs: now });
  assert.deepEqual(r.cover.skipped.map((s) => [s.id, s.why]), [['backend', '这次没选']]);
  assert.equal(r.cover.text, `已安排小时工（Antigravity）给调研员顶班，约 ${R.clock(until)} 换回来；没换的：后端大师（这次没选）。`);
  assert.equal(C.getInbox(ev.item.id).status, 'resolved');
  assert.deepEqual(['research', 'backend'].map((id) => R.covers(now)[id]?.engine), ['gemini', undefined]);
});

test('点按钮时核对看到的按钮：这一条重画后带旧按钮（expect / --label）去点回 409、不执行、还开着；带对的照常执行', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const S = await loadSecretary(f);
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const request = await api(f);
  const now = Date.now();
  const until = now + 3600000;
  const roles = () => C.loadRoles().filter((r) => ['backend', 'research'].includes(r.id));
  const [ev] = R.watchQuota({ now, usage: codexLow(until), cfg: SPLIT_CFG, roles: roles() });
  const seen = ev.item.choices; // 用户页面上看到的按钮
  assert.deepEqual(seen.map((c) => c.label), SPLIT);

  // 后端大师先有人顶班了：这一条重画，只剩调研员，同一个序号换成了别的按钮
  R.setCover('backend', { engine: 'claude', from: 'codex', until, reason: '测试', by: 'user' });
  assert.deepEqual(R.watchQuota({ now: now + 60000, usage: codexLow(until), cfg: SPLIT_CFG, roles: roles() }), []);
  assert.deepEqual(C.getInbox(ev.item.id).choices.map((c) => c.label), ['交给小时工（Antigravity）', '交给小时工（Antigravity），以后都这样', '不换']);

  // 旧页面上点序号 0（换了家）、1（变成以后都这样）、2（变成不换）、4（按钮变少了，没了）：都 409
  for (const i of [0, 1, 2, 4]) {
    const r = await request(`/api/inbox/${ev.item.id}/choose`, 'POST', { index: i, expect: expectOf(seen[i]) });
    assert.equal(r.code, 409, `${i} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.error, '这一条刚更新过，再看一眼再点');
  }
  // 总秘书照旧列表的序号点，带 --label 一样拦下
  const bad = runZk(f, ['inbox', 'choose', ev.item.id, '2', '--label', seen[2].label]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /这一条刚更新过，再看一眼再点/);
  assert.throws(() => S.chooseInbox(ev.item.id, 0, { expect: expectOf(seen[0]) }), (e) => e.status === 409);
  // 什么都没做：这一条还开着，没给调研员开顶班，后端大师的顶班没被改
  assert.equal(C.getInbox(ev.item.id).status, 'open');
  assert.equal(R.covers(now + 60000).research, undefined);
  assert.equal(R.covers(now + 60000).backend.by, 'user');

  // 照现在的按钮点：照常执行
  const cur = C.getInbox(ev.item.id).choices;
  const ok = await request(`/api/inbox/${ev.item.id}/choose`, 'POST', { index: 0, expect: expectOf(cur[0]) });
  assert.equal(ok.code, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.covers.research.engine, 'gemini');
  assert.equal(ok.body.message, `已安排小时工（Antigravity）给调研员顶班，约 ${R.clock(until)} 换回来。`);
  assert.equal(C.getInbox(ev.item.id).status, 'resolved');
});

test('zk ask --option 存快捷回复，zk inbox、/api/state、/api/sidebar 都带上；空选项报错', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const request = await api(f);

  // 能写多次，--option=写法也认，去掉前后空格、去重
  const r = runZk(f, ['ask', '用 A 还是 B', '--option', 'A', '--option', ' B ', '--option=A'], { env: { ZK_SESSION: 'sess-opt-1111' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /待处理」：in-[A-Za-z0-9_-]+（快捷回复：「A」 「B」）/);
  const id = r.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  const item = C.getInbox(id);
  assert.deepEqual(item.options, ['A', 'B']);
  assert.equal(item.choices, undefined, 'options 不是 choices');
  assert.equal(item.session, 'sess-opt-1111');
  // 和 --check 一起用
  const both = runZk(f, ['ask', '重开一次中控', '--check', 'restart', '--option', '好了'], { env: { ZK_SESSION: 'sess-opt-1111' } });
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /（将自动检测：重开中控；快捷回复：「好了」）/);
  // 不带 --option 的照旧没有 options
  const plain = runZk(f, ['ask', '普通问题']).stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  assert.equal(C.getInbox(plain).options, undefined);

  // 空的选项、--option 后面没写：报错，不建
  const before = C.listInbox().length;
  for (const args of [['--option', ''], ['--option', '  '], ['--option']]) {
    const bad = runZk(f, ['ask', '坏选项', ...args]);
    assert.equal(bad.status, 1, args.join(' '));
    assert.match(bad.stderr, /--option 后面写选项文字/);
  }
  assert.equal(C.listInbox().length, before);

  // zk inbox 列出快捷回复，并告诉总秘书怎么回
  const list = runZk(f, ['inbox']).stdout;
  assert.match(list, new RegExp(`快捷回复：「A」 「B」（用户选了哪个，就 zk inbox answer ${id} "选项文字"）`));

  // 页面拿到的数据里带上：网页、总览读 /api/state 的 inbox，侧边栏读 /api/sidebar
  const state = await request('/api/state');
  assert.deepEqual(state.body.inbox.find((i) => i.id === id).options, ['A', 'B']);
  const withChoices = C.addInbox({ project: '甲', title: '要继续吗', source: 'zk', session: null, choices: [{ label: '继续', action: 'pause-resume', engine: 'claude' }], options: ['不会画'] });
  const side = await request('/api/sidebar');
  const sw = side.body.waiting.find((w) => w.id === id);
  assert.deepEqual([sw.canReply, sw.options], [true, ['A', 'B']]);
  const sc = side.body.waiting.find((w) => w.id === withChoices.id);
  assert.deepEqual([sc.canReply, sc.options], [false, []], '带按钮的不在侧边栏回复');
  assert.deepEqual(side.body.waiting.find((w) => w.id === plain).options, []);
});

test('页面直接回复 /api/inbox/:id/answer：按发问对话的状态写清送没送到，by 记成 user；带按钮的回 400；递话记 deliveredAt', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const request = await api(f);
  const ask = (session, title, ...opts) => {
    const r = runZk(f, ['ask', title, ...opts.flatMap((o) => ['--option', o])], { env: session ? { ZK_SESSION: session } : {} });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  };
  const answer = (id, text) => request(`/api/inbox/${id}/answer`, 'POST', { answer: text });

  // 几种对话：在干活、空闲、已结束、超过 staleHours（默认 4 小时）没动静、从来没见过
  hookCtx(f, 'prompt', 'sess-work-0001');
  hookCtx(f, 'start', 'sess-idle-0001');
  hookCtx(f, 'start', 'sess-ended-001');
  f.zk(['hook', 'end'], JSON.stringify({ session_id: 'sess-ended-001' }));
  C.writeSessionState({ session: 'sess-stale-001', project: '甲', event: 'prompt', t: Date.now() - 5 * 3600000 });

  // 在干活：这一轮做完就会收到
  const idWork = ask('sess-work-0001', '用 A 还是 B', 'A', 'B');
  const rWork = await answer(idWork, 'A');
  assert.equal(rWork.code, 200, JSON.stringify(rWork.body));
  assert.deepEqual(rWork.body, { ok: true, delivered: true, delivery: 'working', deliveryText: '已记下，主控这一轮做完就会收到。' });
  const closed = C.getInbox(idWork);
  assert.deepEqual([closed.status, closed.answer, closed.resolvedBy, closed.delivery, closed.deliveredAt], ['resolved', 'A', 'user', 'working', undefined]);
  assert.equal(typeof closed.answeredAt, 'number');
  assert.equal(C.listInbox().some((i) => i.id === idWork), false, '回复后这一条从列表里消失');
  const ev = C.recentEvents().find((e) => e.event === 'answered' && e.inbox === idWork);
  assert.deepEqual([ev.answer, ev.by, ev.delivery, ev.deliveryText], ['A', 'user', 'working', '已记下，主控这一轮做完就会收到。']);
  // 发问的对话下次说话时收到（Stop 钩子那条路见 hooks.test.mjs），收到时记下 deliveredAt
  assert.doesNotMatch(hookCtx(f, 'prompt', 'sess-idle-0001'), /用户在中控回复了/, '别的对话收不到');
  const ctx = hookCtx(f, 'prompt', 'sess-work-0001');
  assert.ok(ctx.includes('用户在中控回复了：A（回的是你问的「用 A 还是 B」）'), ctx);
  assert.equal(typeof C.getInbox(idWork).deliveredAt, 'number');
  assert.doesNotMatch(hookCtx(f, 'prompt', 'sess-work-0001'), /用户在中控回复了/, '只递一次');

  // 空闲：下次说话时收到，提示到桌面软件里说一句「继续」
  hookCtx(f, 'start', 'sess-idle-0001');
  const rIdle = await answer(ask('sess-idle-0001', '要不要加缓存'), '加');
  assert.deepEqual([rIdle.code, rIdle.body.delivered, rIdle.body.delivery], [200, true, 'idle']);
  assert.equal(rIdle.body.deliveryText, '已记下，主控下次说话时会收到。想让它马上接着做，到 Claude 桌面软件里对那个对话说一句「继续」。');

  // 超过 staleHours 没动静、但最后一个事件不是 end：可能还开着，回复在队列里，不说「已经关了」
  const idStale = ask('sess-stale-001', '问 sess-stale-001');
  const rStale = await answer(idStale, '好');
  assert.deepEqual([rStale.code, rStale.body.delivered, rStale.body.delivery], [200, true, 'quiet']);
  assert.equal(rStale.body.deliveryText, '已记下。发问的对话很久没动静了，如果还开着，下次对它说话时会收到；关了的话交给总秘书或新开一个对话。');
  assert.equal(C.getInbox(idStale).delivery, 'quiet');
  assert.ok(fs.existsSync(path.join(C.STATE, 'inbox-notices', 'sess-stale-001.json')), '回复在递话队列里');

  // 最后一个事件是 end、找不到这个对话：写清对话已经关了，只记在待处理里，建议交给总秘书或新开对话
  for (const sess of ['sess-ended-001', 'sess-never-001']) {
    const id = ask(sess, `问 ${sess}`);
    const r = await answer(id, '好');
    assert.deepEqual([r.code, r.body.delivered, r.body.delivery], [200, false, 'offline'], sess);
    assert.match(r.body.deliveryText, /^已记下，但发问的对话已经关了/);
    assert.match(r.body.deliveryText, /只记在待处理里/);
    assert.match(r.body.deliveryText, /交给总秘书或新开一个对话/);
    assert.equal(C.getInbox(id).delivery, 'offline');
  }

  // 没有对话号（后台建的、没设 ZK_SESSION 的）：只说已记下
  const rNone = await answer(ask(null, '没有对话号'), '知道了');
  assert.deepEqual([rNone.code, rNone.body], [200, { ok: true, delivered: false, delivery: 'none', deliveryText: '已记下。' }]);

  // 带动作按钮的：400，照旧开着，只能点按钮
  const withChoices = C.addInbox({ project: '甲', title: '要继续吗', source: 'zk', session: null, choices: [{ label: '继续', action: 'pause-resume', engine: 'claude' }] });
  const rBtn = await answer(withChoices.id, '继续');
  assert.equal(rBtn.code, 400);
  assert.equal(rBtn.body.error, '这一条要点上面的按钮处理，不能直接回复');
  assert.equal(C.getInbox(withChoices.id).status, 'open');

  // 空回复 400；找不到、已经处理过 404
  const idEmpty = ask('sess-work-0001', '空回复');
  for (const text of ['', '   ']) {
    const r = await answer(idEmpty, text);
    assert.deepEqual([r.code, r.body.error], [400, '回复不能为空']);
  }
  assert.equal((await request(`/api/inbox/${idEmpty}/answer`, 'POST', {})).code, 400);
  assert.equal(C.getInbox(idEmpty).status, 'open');
  assert.equal((await answer(idWork, '再回一次')).code, 404);
  assert.equal((await answer('in-missing', 'A')).code, 404);

  // 总秘书用命令行回：by 记成 chief-secretary，照旧打印「已记下回复并关闭」并说清什么时候送到，递的话照旧是「用户回复了」
  const idSec = ask('sess-idle-0001', '发不发版');
  const out = runZk(f, ['inbox', 'answer', idSec, '先不发']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(`已记下回复并关闭 ${idSec}：主控下次说话时会收到`));
  assert.equal(C.getInbox(idSec).resolvedBy, 'chief-secretary');
  const evSec = C.recentEvents().find((e) => e.event === 'answered' && e.inbox === idSec);
  assert.deepEqual([evSec.by, evSec.delivery], ['chief-secretary', 'idle']);
  assert.ok(hookCtx(f, 'prompt', 'sess-idle-0001').includes('用户回复了「发不发版」：先不发'));
  // 很久没动静的，命令行也照这个说
  const idSecStale = ask('sess-stale-001', '还做不做');
  assert.match(runZk(f, ['inbox', 'answer', idSecStale, '做']).stdout, /：发问的对话很久没动静了，如果还开着，下次对它说话时会收到/);
});

test('只有主控问的事能在页面上直接回复：等批准、自查这些提醒没有回复框、接口回 400；旧的 zk ask 条目也能回；总秘书命令行照旧都能回', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const S = await loadSecretary(f);
  const request = await api(f);
  const answer = (id, text) => request(`/api/inbox/${id}/answer`, 'POST', { answer: text });
  const NOT_HERE = '这一条不能直接回复，处理完点「已处理」';

  // zk ask 建的记 ask: true
  const r = runZk(f, ['ask', '用 A 还是 B', '--option', 'A'], { env: { ZK_SESSION: 'sess-ask-0001' } });
  assert.equal(r.status, 0, r.stderr);
  const askId = r.stdout.match(/待处理」：(in-[A-Za-z0-9_-]+)/)[1];
  assert.equal(C.getInbox(askId).ask, true);

  // 钩子建的「主控等你批准」（source 是 claude，但有 key）
  f.zk(['hook', 'prompt'], JSON.stringify({ session_id: 'sess-ask-0001' }));
  f.zk(['hook', 'permission'], JSON.stringify({ session_id: 'sess-ask-0001', message: 'Claude Code 要运行 rm' }));
  const approval = C.listInbox().find((i) => i.key === 'claude-wait:甲:sess-ask-0001');
  assert.ok(approval);
  // 上下文快满（source 默认 claude，有 key）、中控自查（source zk）
  const ctx = C.addInbox({ key: 'ctx80:sess-ask-0001', once: true, project: '甲', title: '上下文快满了', session: 'sess-ask-0001' });
  const health = C.addInbox({ key: 'health:model:backend', once: true, source: 'zk', session: null, project: null, title: '后端大师的模型用不了' });
  // 加 ask 标记以前用 zk ask 建的旧条目：source 是 claude、没有 key、没挂外派任务
  const legacyId = 'in-legacy-ask-0001';
  C.writeJSON(path.join(C.INBOX, `${legacyId}.json`), {
    id: legacyId, project: '甲', title: '旧的提问', detail: '', source: 'claude', key: null, jobId: null,
    created: new Date().toISOString(), createdAt: Date.now(), session: 'sess-ask-0001', status: 'open',
  });

  assert.deepEqual(
    [askId, approval.id, ctx.id, health.id, legacyId].map((id) => C.canReplyInbox(C.getInbox(id))),
    [true, false, false, false, true],
  );
  // 页面拿到的：网页和总览读 /api/state 的 canReply，侧边栏读 /api/sidebar 的 canReply
  const state = (await request('/api/state')).body.inbox;
  const side = (await request('/api/sidebar')).body.waiting;
  for (const [id, want] of [[askId, true], [approval.id, false], [ctx.id, false], [health.id, false], [legacyId, true]]) {
    assert.equal(state.find((i) => i.id === id).canReply, want, `/api/state ${id}`);
    assert.equal(side.find((i) => i.id === id).canReply, want, `/api/sidebar ${id}`);
  }

  // 等批准、上下文、自查：接口回 400，照旧开着
  for (const id of [approval.id, ctx.id, health.id]) {
    const res = await answer(id, '可以');
    assert.deepEqual([res.code, res.body.error], [400, NOT_HERE], id);
    assert.equal(C.getInbox(id).status, 'open');
  }
  assert.throws(() => S.answerInbox(approval.id, '可以', { by: 'user' }), (e) => e.status === 400 && e.message === NOT_HERE);

  // zk ask 建的、旧的 zk ask 条目：能回
  assert.equal((await answer(askId, 'A')).code, 200);
  assert.equal((await answer(legacyId, '照旧')).code, 200);
  assert.deepEqual([C.getInbox(legacyId).status, C.getInbox(legacyId).answer], ['resolved', '照旧']);

  // 总秘书用命令行回不受限制
  const out = runZk(f, ['inbox', 'answer', health.id, '已经换了模型']);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(C.getInbox(health.id).status, 'resolved');
});

test('设了 ZK_SESSION 时后台建的待处理条目 session 为 null，server 启动时也会清掉 ZK_SESSION', async (t) => {
  const f = await fixture(t);
  const { C, H } = f;
  const P = await import(pathToFileURL(path.join(f.home, 'lib/pause.mjs')));
  const R = await import(pathToFileURL(path.join(f.home, 'lib/relay.mjs')));
  const D = await import(pathToFileURL(path.join(f.home, 'lib/decisions.mjs')));
  const F = await import(pathToFileURL(path.join(f.home, 'lib/freeze.mjs')));
  const M = await import(pathToFileURL(path.join(f.home, 'lib/meeting.mjs')));

  const prevSession = process.env.ZK_SESSION;
  process.env.ZK_SESSION = 'leaked-sess-9999';
  t.after(() => {
    if (prevSession === undefined) delete process.env.ZK_SESSION;
    else process.env.ZK_SESSION = prevSession;
  });

  const now = Date.now();
  // 1) pause.mjs
  const pauseItem = P.ensurePauseInbox(
    'claude',
    { paused: true, window: '7d', pct: 95, resetAt: now + 86400000, needsUser: true },
    { now, notify: () => {} },
  );
  assert.ok(pauseItem);
  assert.equal(pauseItem.session ?? null, null);

  // 2) relay.mjs
  const [coverEv] = R.watchQuota({
    now,
    usage: { claude: null, codex: { short: { used: 90, resetsAt: now + 3600000 }, shortLabel: '5 小时' }, gemini: null },
    cfg: { failover: { enabled: true, order: ['claude', 'codex', 'gemini'], warnAt: 85, cooldownMin: 60 }, pause: { threshold: 0 } },
    roles: [C.findRole('reviewer')],
  });
  assert.ok(coverEv?.item);
  assert.equal(coverEv.item.session ?? null, null);

  // 3) decisions.mjs（大决定进待处理）
  const bigDec = D.recordDecision({ what: '后台大决定不挂对话', level: 'big', why: '测试', project: '甲', notify: () => {} });
  assert.ok(bigDec.inboxId);
  assert.equal(C.getInbox(bigDec.inboxId).session ?? null, null);

  // 4) freeze.mjs
  const task = C.addTask('甲', { title: '被冻结任务', who: 'backend', by: 'user', frozen: true });
  F.runFreezeReminders(() => 40 * 60000, now, () => {});
  const freezeItem = C.listInbox().find((i) => i.key === 'freeze:甲');
  assert.ok(freezeItem);
  assert.equal(freezeItem.session ?? null, null);

  // 5) history.mjs（主控卡住看门狗）
  const transcript = path.join(f.root, 'stall.jsonl');
  fs.writeFileSync(transcript, '{}\n');
  C.appendEvent({ event: 'prompt', project: '甲', session: 'sess-stall-1', transcript, t: now - 40 * 60000 });
  H.runMainWatchdog(() => 40 * 60000);
  const stallItem = C.listInbox().find((i) => i.key === 'stall:sess-stall-1');
  assert.ok(stallItem);
  assert.equal(stallItem.session ?? null, null);

  // 6) meeting.mjs（会议落实提醒）
  const mtId = 'mt-1203-100000-abcd';
  const mtDir = path.join(C.STATE, 'meetings', mtId);
  fs.mkdirSync(mtDir, { recursive: true });
  C.writeJSON(path.join(mtDir, 'meta.json'), {
    id: mtId,
    project: '甲',
    topic: '测落实提醒',
    status: 'ended',
    started: new Date(now - 10 * 3600000).toISOString(),
    tasksAdded: [task.id],
  });
  C.withTaskGraph('甲', (data) => {
    const t0 = data.tasks.find((x) => x.id === task.id);
    t0.created = new Date(now - 10 * 3600000).toISOString();
    C.saveTasks('甲', data, 'zk');
  });
  M.followUp(now);
  const mtItem = C.listInbox().find((i) => i.key === `meeting:${mtId}:${task.id}:todo`);
  assert.ok(mtItem);
  assert.equal(mtItem.session ?? null, null);

  // 7) core.mjs（markLostJob）
  C.saveJob({
    id: 'cx-1203-100000-1111',
    kind: 'codex',
    mode: 'write',
    project: '甲',
    task: '测中断',
    status: 'running',
    pid: 99999999,
    started: C.now(),
  });
  C.markLostJob('cx-1203-100000-1111');
  const lostItem = C.listInbox().find((i) => i.key === 'lost:cx-1203-100000-1111');
  assert.ok(lostItem);
  assert.equal(lostItem.session ?? null, null);

  // 8) app/server.mjs 启动时删掉继承的 ZK_SESSION
  assert.equal(process.env.ZK_SESSION, 'leaked-sess-9999');
  await api(f);
  assert.equal(process.env.ZK_SESSION, undefined);
});
