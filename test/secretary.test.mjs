// 总秘书（chief-secretary）与动手事项自动确认（restart / rebuild）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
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
  for (const kw of ['总秘书', 'zk sessions', 'zk inbox', 'zk inbox relay', 'zk inbox answer', '红点']) {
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

test('rebuild 自动确认：mac/dist 下无 .app 或修改时间早于提醒不关；晚于提醒就自动关、记动态、递话一次，不影响普通待处理', async (t) => {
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
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 2) mac/dist 下有 .app 但修改时间早于提醒时间：不关
  const appDir = path.join(f.home, 'mac', 'dist', 'mac-arm64', '中控.app');
  fs.mkdirSync(appDir, { recursive: true });
  const older = new Date(askedAt - 5000);
  fs.utimesSync(appDir, older, older);
  assert.deepEqual(await S.checkAutoConfirm({ zkHome: f.home }), []);
  assert.equal(C.getInbox(id).status, 'open');

  // 3) .app 修改时间晚于提醒时间：自动关掉、记动态、递话一次
  const newer = new Date(askedAt + 5000);
  fs.utimesSync(appDir, newer, newer);
  const confirmed = await S.checkAutoConfirm({ zkHome: f.home });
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
