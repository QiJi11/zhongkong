// 决定分三级和决定记录：记录与搜索、大决定撤回点与待处理去重、adopt 自动记一条、合并提交 revert 成功与冲突退回、待处理撤回与对话通知
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathKey } from '../lib/platform.mjs';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { api, fixture, until, writeCommand } from './fixture.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));

// 假的 Codex：只看最后「# 本次：」这一节（避开前面共享上下文里的旧任务），把所有「【写 文件：内容】」写入隔离副本
const FAKE_CODEX = [
  "const fs = require('node:fs');",
  'const lastArg = process.argv[process.argv.length - 1];',
  "const prompt = lastArg === '-' ? fs.readFileSync(0, 'utf8') : lastArg;",
  "const at = prompt.lastIndexOf('# 本次：');",
  'const body = at >= 0 ? prompt.slice(at) : prompt;',
  'for (const m of body.matchAll(/【写 ([^：】]+)：([^】]*)】/g)) {',
  "  fs.writeFileSync(m[1], m[2] + '\\n');",
  '}',
  "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake-dec' }));",
].join('\n');

async function setupRepo(t) {
  const f = await fixture(t);
  const { C, home, project } = f;
  const git = (cwd, ...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  git(project, 'init', '-q');
  git(project, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  fs.writeFileSync(path.join(project, 'a.txt'), '原始版本\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-qm', '起点');

  const fake = path.join(home, 'fake-codex.mjs');
  writeCommand(fake, FAKE_CODEX);
  f.config({ codex: { command: fake } });

  const D = await import(pathToFileURL(path.join(home, 'lib/decisions.mjs')));
  const R = await import(pathToFileURL(path.join(home, 'lib/relay.mjs')));
  const cli = path.join(home, 'lib/zk.mjs');
  const run = (args, extraEnv = {}, cwd = project) =>
    spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...f.env, ...extraEnv }, encoding: 'utf8' });
  const writeJob = async (task) => {
    const id = f.zk(['codex', 'write', project, task]).match(/工单号：(\S+)/)[1];
    assert.equal(await until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status, 8000), 'done');
    return id;
  };
  return { ...f, D, R, git, run, writeJob };
}

test('记录和搜索：写入 state/decisions.jsonl，按时间倒序列出并支持多字段关键词搜索', async (t) => {
  const { C, D, run } = await setupRepo(t);
  const s1 = 'sess-alpha-1111';

  const r1 = run(['decide', '把缓存超时调成 15 秒', '--level', 'small', '--why', '减少接口抖动', '--job', 'cx-1001'], { ZK_SESSION: s1 });
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /已记录小决定：dec-/);
  const id1 = r1.stdout.match(/已记录小决定：(dec-\S+)/)[1];

  // 小决定不记撤回点、不进待处理
  assert.ok(fs.existsSync(D.DECISIONS_FILE));
  const rawLines = fs.readFileSync(D.DECISIONS_FILE, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rawLines.length, 1);
  assert.equal(rawLines[0].id, id1);
  assert.equal(rawLines[0].project, '甲');
  assert.equal(rawLines[0].who, '对话 sess-alp');
  assert.equal(rawLines[0].session, s1);
  assert.equal(rawLines[0].level, 'small');
  assert.equal(rawLines[0].what, '把缓存超时调成 15 秒');
  assert.equal(rawLines[0].why, '减少接口抖动');
  assert.equal(rawLines[0].job, 'cx-1001');
  assert.equal(rawLines[0].revertPoint, null);
  assert.equal(rawLines[0].status, 'active');
  assert.equal(C.listInbox().length, 0);

  // 再记一条，验证职位名解析与倒序排列
  const d2 = D.recordDecision({
    what: '错误日志统一改成 JSON',
    level: 'small',
    why: '方便后续检索排查',
    who: 'backend',
    project: '甲',
    nowMs: rawLines[0].t + 1000,
  });
  assert.equal(d2.who, '后端大师');

  const all = D.listDecisions();
  assert.deepEqual(all.map((d) => d.id), [d2.id, id1], '应按时间倒序返回');

  // 按内容、理由、任务号、决定人、级别搜索
  assert.deepEqual(D.listDecisions('缓存').map((d) => d.id), [id1]);
  assert.deepEqual(D.listDecisions('排查').map((d) => d.id), [d2.id]);
  assert.deepEqual(D.listDecisions('cx-1001').map((d) => d.id), [id1]);
  assert.deepEqual(D.listDecisions('后端大师').map((d) => d.id), [d2.id]);
  assert.equal(D.listDecisions('小决定').length, 2);
  assert.deepEqual(D.listDecisions('不存在的关键词'), []);

  // 命令行列出和搜索
  const listOut = run(['decide', 'list']);
  assert.equal(listOut.status, 0, listOut.stderr);
  assert.ok(listOut.stdout.indexOf(d2.id) < listOut.stdout.indexOf(id1), '命令行列出也应按时间倒序');
  const searchOut = run(['decide', 'list', '接口抖动']);
  assert.equal(searchOut.status, 0, searchOut.stderr);
  assert.match(searchOut.stdout, new RegExp(id1));
  assert.doesNotMatch(searchOut.stdout, new RegExp(d2.id));

  // 非法级别报错
  const bad = run(['decide', '乱填级别', '--level', 'huge', '--why', '测试']);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /small|big/);
});

test('大决定：记下当前 main 的 HEAD 作为撤回点，发通知带 pageLink，进待处理含「撤回」「知道了」且不重复', async (t) => {
  const { C, D, project, git } = await setupRepo(t);
  const head = git(project, 'rev-parse', 'HEAD').trim();
  const notices = [];
  const notify = (...args) => notices.push(args);

  const d1 = D.recordDecision({
    what: '索引改用 SQLite 存储',
    level: 'big',
    why: '单文件免运维',
    dir: project,
    job: 'cx-2002',
    session: null,
    notify,
  });

  assert.equal(d1.level, 'big');
  assert.equal(d1.revertPoint, head, '大决定应记下当前 main 的 HEAD 作为撤回点');
  assert.equal(d1.status, 'active');
  assert.ok(d1.inboxId);

  // 通知内容与直达链接
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], '甲 · 项目经理：已替你决定');
  assert.equal(notices[0][1], '已替你决定：索引改用 SQLite 存储（可以撤回）');
  assert.equal(notices[0][2].sender, 'pm');
  assert.equal(notices[0][2].link, C.pageLink({ decision: d1.id }));
  const linkParams = new URLSearchParams(C.pageLink({ decision: d1.id }));
  assert.equal(linkParams.get('decision'), d1.id);
  assert.equal(linkParams.get('flash'), '1');

  // 待处理项结构
  const inbox = C.listInbox();
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].key, `decision:${d1.id}`);
  assert.equal(inbox[0].title, '已替你决定：索引改用 SQLite 存储');
  assert.deepEqual(inbox[0].choices, [
    { label: '撤回', action: 'decision-revert', decisionId: d1.id },
    { label: '知道了', action: 'none' },
  ]);

  // 同一条决定重复调用 ensureDecisionInbox：不重复进待处理、不重发通知
  assert.equal(D.ensureDecisionInbox(d1, { notify }), null);
  assert.equal(C.listInbox().length, 1);
  assert.equal(notices.length, 1);

  // 同一项目同内容大决定在未处理时再次记下：不建重复的未处理待处理
  D.recordDecision({ what: '索引改用 SQLite 存储', level: 'big', why: '再次确认', dir: project, notify });
  assert.equal(C.listInbox().length, 1);
  assert.equal(notices.length, 1);

  // 处理掉后，同一决定 id 仍不重复进待处理
  C.resolveInbox(inbox[0].id);
  assert.equal(C.listInbox().length, 0);
  assert.equal(D.ensureDecisionInbox(d1, { notify }), null);
  assert.equal(C.listInbox().length, 0);

  // 另一条不同的大决定正常进待处理并发通知
  const d2 = D.recordDecision({ what: '开启接口响应压缩', level: 'big', why: '减小体积', dir: project, notify });
  assert.ok(d2.inboxId);
  assert.equal(C.listInbox().length, 1);
  assert.equal(notices.length, 2);
});

test('zk adopt 自动记一条大决定（撤回点为合并前 main），不发通知、不进待处理', async (t) => {
  const { C, D, project, git, run, writeJob } = await setupRepo(t);
  const beforeHead = git(project, 'rev-parse', 'HEAD').trim();

  const jid = await writeJob('【写 a.txt：adopt 修改版】【写 added.txt：新增文件】');
  const adopted = run(['adopt', jid, '接入决定记录功能']);
  assert.equal(adopted.status, 0, adopted.stderr);
  const afterHead = git(project, 'rev-parse', 'HEAD').trim();
  assert.notEqual(afterHead, beforeHead);

  const list = D.listDecisions();
  assert.equal(list.length, 1);
  const d = list[0];
  assert.equal(d.level, 'big');
  assert.equal(d.kind, 'merge');
  assert.equal(d.what, '合并：接入决定记录功能');
  assert.equal(d.project, '甲');
  assert.equal(d.job, jid);
  assert.equal(d.commit, afterHead);
  assert.equal(d.branch, 'main');
  assert.equal(d.revertPoint, beforeHead);
  assert.equal(d.status, 'active');
  assert.equal(d.inboxId, undefined);
  assert.equal(C.listInbox(true).length, 0, 'adopt 自动记录的大决定不应进待处理');
});

test('在临时仓库里 revert 合并提交成功：生成新提交、不改历史、文件回到合并前（CLI 与后台接口均可用）', async (t) => {
  const f = await setupRepo(t);
  const { D, project, git, run, writeJob } = f;
  const beforeHead = git(project, 'rev-parse', 'HEAD').trim();

  // 1) 通过命令行 zk decide revert 撤回第一次合并
  const jid1 = await writeJob('【写 a.txt：新版本】【写 added.txt：新增内容】');
  assert.equal(run(['adopt', jid1, '第一次合并']).status, 0);
  const mergeSha1 = git(project, 'rev-parse', 'HEAD').trim();
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '新版本\n');
  assert.equal(fs.readFileSync(path.join(project, 'added.txt'), 'utf8'), '新增内容\n');

  const d1 = D.listDecisions()[0];
  assert.equal(d1.commit, mergeSha1);

  const rev = run(['decide', 'revert', d1.id]);
  assert.equal(rev.status, 0, rev.stderr);
  assert.match(rev.stdout, /已撤回决定/);
  assert.match(rev.stdout, /生成新提交/);

  const afterRevert1 = git(project, 'rev-parse', 'HEAD').trim();
  assert.notEqual(afterRevert1, mergeSha1);
  assert.notEqual(afterRevert1, beforeHead);
  // 新提交的父提交就是原来的合并提交（历史没有被改写）
  assert.equal(git(project, 'rev-parse', 'HEAD^1').trim(), mergeSha1);
  assert.equal(git(project, 'status', '--porcelain'), '');
  // 文件回到合并前
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '原始版本\n');
  assert.equal(fs.existsSync(path.join(project, 'added.txt')), false);

  const updated1 = D.getDecision(d1.id);
  assert.equal(updated1.status, 'reverted');
  assert.equal(updated1.revertCommit, afterRevert1);
  assert.ok(updated1.revertedAt);

  // 重复撤回被拒绝
  const again = run(['decide', 'revert', d1.id]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /已经撤回过了/);

  // 2) 通过后台接口 POST /api/decisions/:id/revert 撤回第二次合并
  const jid2 = await writeJob('【写 extra.txt：接口撤回测试】');
  assert.equal(run(['adopt', jid2, '第二次合并']).status, 0);
  assert.equal(fs.existsSync(path.join(project, 'extra.txt')), true);
  const d2 = D.listDecisions().find((x) => x.job === jid2);

  const request = await api(f);
  const res = await request(`/api/decisions/${d2.id}/revert`, 'POST');
  assert.equal(res.code, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.decision.status, 'reverted');
  assert.equal(res.body.decision.revertCommit, git(project, 'rev-parse', 'HEAD').trim());
  assert.equal(fs.existsSync(path.join(project, 'extra.txt')), false);
  assert.equal(git(project, 'status', '--porcelain'), '');
});

test('revert 合并提交遇到冲突时自动退回，报错并保持主目录干净、原决定仍为有效', async (t) => {
  const f = await setupRepo(t);
  const { D, project, git, run, writeJob } = f;

  // 第一次合并把 a.txt 改为第 2 版
  const jid = await writeJob('【写 a.txt：第 2 版（外派修改）】');
  assert.equal(run(['adopt', jid, '改成第 2 版']).status, 0);
  const d = D.listDecisions()[0];

  // 主目录随后又在同一行改成第 3 版，制造 revert 冲突
  fs.writeFileSync(path.join(project, 'a.txt'), '第 3 版（后续修改）\n');
  git(project, 'add', 'a.txt');
  git(project, 'commit', '-qm', '后续修改');
  const headBefore = git(project, 'rev-parse', 'HEAD').trim();

  // CLI 撤回：冲突退回
  const rev = run(['decide', 'revert', d.id]);
  assert.equal(rev.status, 1);
  assert.match(rev.stderr, /有冲突（a\.txt），已自动退回，主目录没有改动/);
  assert.equal(git(project, 'status', '--porcelain'), '');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'REVERT_HEAD'], { cwd: project }).status, 1, '不应残留 REVERT_HEAD');
  assert.equal(git(project, 'rev-parse', 'HEAD').trim(), headBefore, 'HEAD 不应改变');
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '第 3 版（后续修改）\n');
  assert.equal(D.getDecision(d.id).status, 'active', '冲突失败时原决定保持有效');

  // 后台接口撤回：同样返回 409 并保持主目录干净
  const request = await api(f);
  const res = await request(`/api/decisions/${d.id}/revert`, 'POST');
  assert.equal(res.code, 409);
  assert.deepEqual(res.body.conflicts, ['a.txt']);
  assert.equal(git(project, 'status', '--porcelain'), '');
  assert.equal(git(project, 'rev-parse', 'HEAD').trim(), headBefore);
  assert.equal(D.getDecision(d.id).status, 'active');
});

test('非合并类大决定：待处理「知道了」保留有效；「撤回」走同一撤回、标成已撤回并通知发起对话和共享上下文', async (t) => {
  const f = await setupRepo(t);
  const { C, D, R, project, git, run, zk } = f;
  const session = 'sess-origin-8888';
  const headBefore = git(project, 'rev-parse', 'HEAD').trim();

  // 模拟发起对话已启动
  zk(['hook', 'start'], JSON.stringify({ session_id: session }));

  const out1 = run(['decide', '接口统一返回包装结构', '--level', 'big', '--why', '前后端对齐方便'], { ZK_SESSION: session });
  assert.equal(out1.status, 0, out1.stderr);
  const id1 = out1.stdout.match(/已记录大决定：(dec-\S+)/)[1];

  const out2 = run(['decide', '运行日志保留 14 天', '--level', 'big', '--why', '节省磁盘'], { ZK_SESSION: session });
  assert.equal(out2.status, 0, out2.stderr);
  const id2 = out2.stdout.match(/已记录大决定：(dec-\S+)/)[1];

  const request = await api(f);
  // GET /api/decisions 列表与搜索
  const allRes = await request('/api/decisions');
  assert.equal(allRes.code, 200);
  assert.deepEqual(allRes.body.items.map((x) => x.id), [id2, id1]);
  const qRes = await request('/api/decisions?q=' + encodeURIComponent('包装结构'));
  assert.equal(qRes.code, 200);
  assert.deepEqual(qRes.body.items.map((x) => x.id), [id1]);

  // 待处理点「知道了」（index 1）：关闭待处理，决定仍有效
  const inbox2 = C.listInbox().find((i) => i.key === `decision:${id2}`);
  assert.ok(inbox2);
  const ack = await request(`/api/inbox/${inbox2.id}/choose`, 'POST', { index: 1 });
  assert.equal(ack.code, 200);
  assert.equal(D.getDecision(id2).status, 'active');
  assert.equal(C.listInbox().some((i) => i.id === inbox2.id), false);

  // 待处理点「撤回」（index 0）：走同一个 revertDecision，不改 git，写共享上下文并给发起对话递话
  const inbox1 = C.listInbox().find((i) => i.key === `decision:${id1}`);
  assert.ok(inbox1);
  const ov = await request(`/api/inbox/${inbox1.id}/choose`, 'POST', { index: 0 });
  assert.equal(ov.code, 200);
  assert.equal(ov.body.ok, true);
  assert.equal(ov.body.decision.status, 'reverted');
  assert.equal(D.getDecision(id1).status, 'reverted');
  assert.equal(C.listInbox().length, 0);
  assert.equal(git(project, 'rev-parse', 'HEAD').trim(), headBefore, '非合并类撤回不应改 git 提交');

  // 共享上下文有撤回记录
  const ctx = R.readContext('甲');
  const ctxHit = ctx.find((e) => e.kind === 'decision-revert' && e.decision === id1);
  assert.ok(ctxHit, '共享上下文应记下撤回通知');
  assert.match(R.contextLine(ctxHit), /用户撤回了决定/);

  // 发起对话下一次 prompt 钩子能收到撤回通知
  const promptOut = zk(['hook', 'prompt'], JSON.stringify({ session_id: session }));
  const parsed = JSON.parse(promptOut);
  assert.match(parsed.hookSpecificOutput.additionalContext, new RegExp(`${id1}.*接口统一返回包装结构`));
});

test('页面与链接接线：决定记录视图、侧栏入口、pageLink 与安全规范', () => {
  const indexHtml = fs.readFileSync(path.join(REPO, 'app/public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO, 'app/public/app.js'), 'utf8');
  const decJs = fs.readFileSync(path.join(REPO, 'app/public/decisions.js'), 'utf8');
  const decCss = fs.readFileSync(path.join(REPO, 'app/public/decisions.css'), 'utf8');

  assert.match(indexHtml, /href="\/decisions\.css"/);
  assert.match(indexHtml, /src="\/decisions\.js"/);
  // 左栏入口是「记录」（决定记录是它的第一个分页）
  assert.match(indexHtml, /id="recordsBtn"/);
  assert.match(indexHtml, /data-rv="decisions"/);
  assert.match(indexHtml, /id="decisionsView"/);
  assert.match(appJs, /q\.has\('decision'\)/);
  assert.match(appJs, /decision-revert/);
  assert.doesNotMatch(decJs, /\.innerHTML\b/);
  assert.match(decJs, /\/api\/decisions/);
  assert.match(decJs, /confirmDlg/);
  assert.match(decJs, /views\.decisions\s*=/);
  assert.match(decCss, /prefers-reduced-motion:\s*reduce/);
});

test('合并类决定撤回前检查分支、祖先关系与 rebase 状态：切到别的分支时被拒绝且主目录不变', async (t) => {
  const f = await setupRepo(t);
  const { D, project, git, run, writeJob } = f;

  const jid = await writeJob('【写 a.txt：合并版】');
  assert.equal(run(['adopt', jid, '合进 main']).status, 0);
  const d = D.listDecisions()[0];
  assert.equal(d.branch, 'main');
  const mainSha = git(project, 'rev-parse', 'HEAD').trim();

  const request = await api(f);

  // 1) 切到别的分支：CLI 和网页接口都拒绝，主目录和决定都不变
  git(project, 'checkout', '-qb', 'other');
  const otherHead = git(project, 'rev-parse', 'HEAD').trim();
  const cliWrongBranch = run(['decide', 'revert', d.id]);
  assert.equal(cliWrongBranch.status, 1);
  assert.match(cliWrongBranch.stderr, /other[\s\S]*main/);
  assert.equal(git(project, 'rev-parse', 'HEAD').trim(), otherHead);
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '合并版\n');
  assert.equal(D.getDecision(d.id).status, 'active');

  const webWrongBranch = await request(`/api/decisions/${d.id}/revert`, 'POST');
  assert.equal(webWrongBranch.code, 409);
  assert.match(webWrongBranch.body.error, /other[\s\S]*main/);
  assert.equal(git(project, 'rev-parse', 'HEAD').trim(), otherHead);
  assert.equal(D.getDecision(d.id).status, 'active');

  // 2) 在 other 分支多提一个提交，再切回 main；测旧记录（无 branch，默认 main）但提交不是 HEAD 祖先
  fs.writeFileSync(path.join(project, 'only-other.txt'), '仅在 other\n');
  git(project, 'add', 'only-other.txt');
  git(project, 'commit', '-qm', 'other 独有提交');
  const otherOnlySha = git(project, 'rev-parse', 'HEAD').trim();

  const legacy = D.recordDecision({
    project: '甲',
    repo: project,
    level: 'big',
    kind: 'merge',
    what: '旧记录无 branch 字段',
    why: '测试默认 main 与祖先校验',
    commit: otherOnlySha,
    inbox: false,
    notify: false,
  });
  assert.equal(legacy.branch, undefined);
  // 当前在 other，旧记录默认要求在 main
  const legacyWrongBranch = await request(`/api/decisions/${legacy.id}/revert`, 'POST');
  assert.equal(legacyWrongBranch.code, 409);
  assert.match(legacyWrongBranch.body.error, /main/);

  // 切回 main，但 otherOnlySha 不是 main 的祖先
  git(project, 'checkout', '-q', 'main');
  const notAncestor = await request(`/api/decisions/${legacy.id}/revert`, 'POST');
  assert.equal(notAncestor.code, 409);
  assert.match(notAncestor.body.error, /历史/);
  assert.equal(git(project, 'rev-parse', 'HEAD').trim(), mainSha);
  assert.equal(D.getDecision(legacy.id).status, 'active');

  // 3) .git/rebase-merge 存在时拒绝撤回
  const rebaseDir = path.join(project, '.git', 'rebase-merge');
  fs.mkdirSync(rebaseDir, { recursive: true });
  try {
    const rebasing = await request(`/api/decisions/${d.id}/revert`, 'POST');
    assert.equal(rebasing.code, 409);
    assert.match(rebasing.body.error, /rebase/);
    assert.equal(git(project, 'rev-parse', 'HEAD').trim(), mainSha);
    assert.equal(D.getDecision(d.id).status, 'active');
  } finally {
    fs.rmSync(rebaseDir, { recursive: true, force: true });
  }

  // 4) 回到正常 main 状态后可以正常撤回
  const okRes = await request(`/api/decisions/${d.id}/revert`, 'POST');
  assert.equal(okRes.code, 200);
  assert.equal(D.getDecision(d.id).status, 'reverted');
  assert.equal(fs.readFileSync(path.join(project, 'a.txt'), 'utf8'), '原始版本\n');
});

test('网页接口撤回合并决定时，仓库锁被占最多等 3 秒即返回 409', async (t) => {
  const f = await setupRepo(t);
  const { C, D, project, run, writeJob } = f;

  const jid = await writeJob('【写 a.txt：锁测试版】');
  assert.equal(run(['adopt', jid, '测网页锁超时']).status, 0);
  const d = D.listDecisions()[0];
  const inboxItem = D.ensureDecisionInbox(d, { notify: () => {} });
  assert.ok(inboxItem);

  const realRepo = fs.realpathSync.native(project);
  const lockDir = path.join(C.STATE, 'locks', crypto.createHash('sha1').update(pathKey(realRepo)).digest('hex').slice(0, 12)) + '.lock';
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner-busy'), JSON.stringify({ pid: process.pid, t: Date.now() }));
  t.after(() => fs.rmSync(lockDir, { recursive: true, force: true }));

  const request = await api(f);

  const t0 = Date.now();
  const r1 = await request(`/api/decisions/${d.id}/revert`, 'POST');
  const elapsed1 = Date.now() - t0;
  assert.equal(r1.code, 409);
  assert.equal(r1.body.error, '有对话正在合并，稍后再撤回');
  assert.ok(elapsed1 >= 2500 && elapsed1 < 15000, `网页撤回等待时长应约 3 秒，实际 ${elapsed1}ms`);

  const t1 = Date.now();
  const r2 = await request(`/api/inbox/${inboxItem.id}/choose`, 'POST', { index: 0 });
  const elapsed2 = Date.now() - t1;
  assert.equal(r2.code, 409);
  assert.equal(r2.body.error, '有对话正在合并，稍后再撤回');
  assert.ok(elapsed2 >= 2500 && elapsed2 < 15000, `待处理撤回等待时长应约 3 秒，实际 ${elapsed2}ms`);
  assert.equal(C.getInbox(inboxItem.id).status, 'open');
  assert.equal(D.getDecision(d.id).status, 'active');
});
