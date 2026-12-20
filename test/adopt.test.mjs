// 采纳不打架：同一个目录排队、主目录有重叠改动时不合、冲突时退回、主控对话开在 git worktree 里
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathKey } from '../lib/platform.mjs';
import crypto from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { fixture, until, writeCommand } from './fixture.mjs';

// 假的 Codex：派活单里最后一个「【写 文件：内容】」写进当前目录（副本）
const FAKE_CODEX = [
  "const fs = require('node:fs');",
  'const lastArg = process.argv[process.argv.length - 1];',
  "const prompt = lastArg === '-' ? fs.readFileSync(0, 'utf8') : lastArg;",
  'const all = [...prompt.matchAll(/【写 ([^：】]+)：([^】]*)】/g)];',
  'const last = all[all.length - 1];',
  "if (last) fs.writeFileSync(last[1], last[2] + '\\n');",
  "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake' }));",
].join('\n');

async function setup(t) {
  const f = await fixture(t);
  const { C, home, project } = f;
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  git(project, 'init', '-q');
  git(project, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  for (const [n, s] of [['a.txt', 'a'], ['b.txt', 'b'], ['README.md', '第一行']]) fs.writeFileSync(path.join(project, n), s + '\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-qm', '起点');
  const fake = path.join(home, 'fake-codex.mjs');
  writeCommand(fake, FAKE_CODEX);
  f.config({ codex: { command: fake } });
  const write = async (dir, file, content, ...more) => {
    const id = f.zk(['codex', 'write', dir, `【写 ${file}：${content}】`, ...more]).match(/工单号：(\S+)/)[1];
    assert.equal(await until(() => C.getJob(id)?.status !== 'running' && C.getJob(id)?.status, 8000), 'done');
    return id;
  };
  const cli = path.join(home, 'lib/zk.mjs');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: project, env: f.env, encoding: 'utf8' });
  const runAsync = (args) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: project, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    return { child, done: once(child, 'close').then(([code]) => ({ code, stdout, stderr, at: Date.now() })), out: () => stdout };
  };
  const read = (dir, n) => fs.readFileSync(path.join(dir, n), 'utf8');
  const status = (dir = project) => git(dir, 'status', '--porcelain');
  const hasBranch = (dir, b) => spawnSync('git', ['rev-parse', '-q', '--verify', b], { cwd: dir }).status === 0;
  const lockDir = (dir) => path.join(C.STATE, 'locks', crypto.createHash('sha1').update(pathKey(fs.realpathSync.native(dir))).digest('hex').slice(0, 12) + '.lock');
  return { ...f, git, write, run, runAsync, read, status, hasBranch, lockDir };
}

test('两个对话同时采纳改了不同文件的两单：排队都合进去，不撞 git 的锁，主目录干净', async (t) => {
  const { project, write, runAsync, read, status, git } = await setup(t);
  const a = await write(project, 'a.txt', '甲改的');
  const b = await write(project, 'b.txt', '乙改的');
  const results = await Promise.all([runAsync(['adopt', a, '改 a']).done, runAsync(['adopt', b, '改 b']).done]);
  for (const r of results) {
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr + r.stdout, /index\.lock|\.lock/);
    assert.match(r.stdout, /已采纳：zk\/cx-\S+ 合进了 main（.+），工作树已清理。/);
  }
  assert.equal(read(project, 'a.txt'), '甲改的\n');
  assert.equal(read(project, 'b.txt'), '乙改的\n');
  assert.equal(status(), '');
  const log = git(project, 'log', '--format=%s', '-n', '10');
  assert.match(log, /合并 改 a/);
  assert.match(log, /合并 改 b/);
});

test('主目录里有这一单也改了的未提交改动：不合，列出文件，改动原样还在；改的是别的文件就照常合', async (t) => {
  const { project, write, run, read, git, hasBranch, C } = await setup(t);
  const id = await write(project, 'a.txt', '工单改的');
  const job = C.getJob(id);
  fs.writeFileSync(path.join(project, 'a.txt'), '主目录没提交的\n');
  const denied = run(['adopt', id, '改 a']);
  assert.equal(denied.status, 1);
  assert.match(denied.stderr, /主目录里这些文件有没提交的改动，这一单也改了它们：a\.txt。可能是另一个主控对话正在改。先提交或放弃这些改动，再采纳。/);
  assert.equal(read(project, 'a.txt'), '主目录没提交的\n');
  assert.ok(fs.existsSync(job.worktree));
  assert.ok(hasBranch(project, job.branch));
  // 换成改别的文件：照常合，别的文件的未提交改动原样留着
  git(project, 'checkout', '--', 'a.txt');
  fs.writeFileSync(path.join(project, 'b.txt'), '主目录在改 b\n');
  const ok = run(['adopt', id, '改 a']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(read(project, 'a.txt'), '工单改的\n');
  assert.equal(read(project, 'b.txt'), '主目录在改 b\n');
  assert.ok(!fs.existsSync(job.worktree));
});

test('两单改了同一行：后采纳的冲突，自动退回，说明冲突文件和 codex-worker resume 的做法，工作树和分支留着', async (t) => {
  const { project, write, run, read, status, git, hasBranch, C } = await setup(t);
  const first = await write(project, 'README.md', '甲写的第一行');
  const second = await write(project, 'README.md', '乙写的第一行');
  assert.equal(run(['adopt', first, '甲']).status, 0);
  const head = git(project, 'rev-parse', 'HEAD');
  const r = run(['adopt', second, '乙']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /合并有冲突（README\.md），已经退回，主目录没动。/);
  assert.ok(r.stderr.includes(`codex-worker resume ${second} "先把 main 合进来，解决和 README.md 的冲突，再跑测试" --keep-round`), r.stderr);
  assert.ok(r.stderr.includes(`git merge zk/${second}`));
  assert.equal(status(), '');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: project }).status, 1);
  assert.equal(git(project, 'rev-parse', 'HEAD'), head);
  assert.equal(read(project, 'README.md'), '甲写的第一行\n');
  const job = C.getJob(second);
  assert.ok(fs.existsSync(job.worktree));
  assert.ok(hasBranch(project, job.branch));
});

test('冲突时写这一单的不能跑命令（Antigravity 写的）：提示分三步，主控在副本里 merge、resume 让它解决冲突、主控跑测试再采纳', async (t) => {
  const { project, write, run, git, C } = await setup(t);
  const first = await write(project, 'README.md', '甲写的第一行');
  const second = await write(project, 'README.md', '乙写的第一行');
  C.updateJob(second, { kind: 'gemini' });
  assert.equal(run(['adopt', first, '甲']).status, 0);
  const r = run(['adopt', second, '乙']);
  assert.equal(r.status, 1);
  const job = C.getJob(second);
  for (const s of ['合并有冲突（README.md），已经退回，主目录没动。写这一单的不能跑命令，分三步：',
    `1. 你在副本里合进最新的 main（会停在冲突上）：git -C ${C.shQuote(job.worktree)} merge 'main'`,
    `2. 让原来的人解决冲突：agy-ask resume ${second} "副本里正在合 main，解决 README.md 里的冲突、去掉冲突标记，别的不动" --keep-round`,
    `3. 你在副本里跑测试，过了再 zk adopt ${second}（会把副本里这次合并提交完再合进来）。`,
    `或者自己合：git merge 'zk/${second}'。`]) assert.ok(r.stderr.includes(s), r.stderr);
  assert.doesNotMatch(r.stderr, /codex-worker|再跑测试"/);
  assert.equal(git(project, 'status', '--porcelain'), '');
});

test('照三步提示走：副本里 merge 停在冲突上，冲突标记还在时不采纳；解决成和合并前一样的内容（暂存区没差异）也能把合并提交完再合进来', async (t) => {
  const { project, write, run, read, git, C } = await setup(t);
  const first = await write(project, 'README.md', '甲写的第一行');
  const second = await write(project, 'README.md', '乙写的第一行');
  C.updateJob(second, { kind: 'gemini' });
  assert.equal(run(['adopt', first, '甲']).status, 0);
  assert.equal(run(['adopt', second, '乙']).status, 1);
  const job = C.getJob(second);
  // 第 1 步：主控在副本里合进 main，停在冲突上
  const m = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', job.worktree, 'merge', 'main'], { encoding: 'utf8' });
  assert.notEqual(m.status, 0);
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: job.worktree }).status, 0);
  assert.match(read(job.worktree, 'README.md'), /^<<<<<<< /m);
  // 冲突还没解决：不采纳，列出文件，副本和主目录都不动
  const head = git(project, 'rev-parse', 'HEAD');
  const early = run(['adopt', second, '乙']);
  assert.equal(early.status, 1);
  assert.match(early.stderr, /副本里正在合并，这些文件还有没解决的冲突（冲突标记还在）：README\.md。/);
  assert.equal(git(project, 'rev-parse', 'HEAD'), head);
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: job.worktree }).status, 0);
  // 第 2 步：写的人把冲突解决成保留自己的那一行（和合并前的提交一样），它跑不了 git add
  fs.writeFileSync(path.join(job.worktree, 'README.md'), '乙写的第一行\n');
  // 第 3 步：采纳。先把副本里的合并提交完，再合进主目录
  const ok = run(['adopt', second, '乙']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(read(project, 'README.md'), '乙写的第一行\n');
  assert.equal(git(project, 'status', '--porcelain'), '');
  assert.equal(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: project }).status, 1);
  assert.ok(!fs.existsSync(job.worktree));
  assert.match(git(project, 'log', '--format=%s', '-n', '5'), /合并 乙/);
});

test('采纳的锁：持锁的进程还在时排队，等它放了再合；持锁的进程不在了直接清掉', async (t) => {
  const { C, home, project, write, run, runAsync, read, lockDir } = await setup(t);
  const a = await write(project, 'a.txt', '排队后合进来');
  const b = await write(project, 'b.txt', '残锁清掉后合进来');
  const dir = lockDir(project);
  const file = dir.slice(0, -'.lock'.length);
  const core = pathToFileURL(path.join(home, 'lib/core.mjs')).href;
  const holder = spawn(process.execPath, ['--input-type=module', '-e',
    `import * as C from ${JSON.stringify(core)}; C.withLock(${JSON.stringify(file)}, () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500));`], { stdio: 'ignore' });
  const held = once(holder, 'close');
  assert.ok(await until(() => fs.existsSync(dir) && fs.readdirSync(dir).length), '持锁的进程没拿到锁');
  const adopting = runAsync(['adopt', a, '排队']);
  assert.ok(await until(() => adopting.out().includes('另一个对话正在往这个目录合并，排队等它…')), '没打印排队');
  // 持锁的还没放时，主目录还没动
  assert.equal(read(project, 'a.txt'), 'a\n');
  const [, r] = await Promise.all([held, adopting.done]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(read(project, 'a.txt'), '排队后合进来\n');
  assert.ok(!fs.existsSync(dir));
  // 残锁：owner 进程已经退出
  const exited = spawnSync(process.execPath, ['-e', '']);
  fs.mkdirSync(dir, { recursive: true });
  C.writeJSON(path.join(dir, 'owner'), { pid: exited.pid, t: Date.now() });
  const r2 = run(['adopt', b, '残锁']);
  assert.equal(r2.status, 0, r2.stderr);
  assert.doesNotMatch(r2.stdout, /排队/);
  assert.equal(read(project, 'b.txt'), '残锁清掉后合进来\n');
  assert.ok(!fs.existsSync(dir));
});

test('主控对话开在项目外面的 git worktree 里：认得出项目，派活和采纳都进这个对话自己的分支，main 不动', async (t) => {
  const { C, project, write, run, read, git, status } = await setup(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-wt-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const wt = path.join(outside, '对话副本');
  git(project, 'worktree', 'add', '-q', '-b', 'feature', wt);
  assert.equal(C.projectOf(wt), '甲');
  fs.mkdirSync(path.join(wt, 'sub'));
  assert.equal(C.projectOf(path.join(wt, 'sub')), '甲');
  assert.equal(C.projectOf(outside), null);
  const mainHead = git(project, 'rev-parse', 'main');
  C.addTask('甲', { title: '在副本里做' });
  const id = await write(wt, 'a.txt', '副本对话改的', '--task', 't1');
  const job = C.getJob(id);
  assert.deepEqual([job.project, job.taskId, fs.realpathSync.native(job.repo)], ['甲', 't1', fs.realpathSync.native(wt)]);
  assert.ok(C.readText(path.join(project, '.git', 'info', 'exclude')).split('\n').includes(`${C.WORKTREE_DIR}/`));
  assert.equal(status(wt), '');
  const r = run(['adopt', id, '副本里的改动']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /合进了 feature（/);
  assert.equal(read(wt, 'a.txt'), '副本对话改的\n');
  assert.match(git(wt, 'log', '-1', '--format=%s'), /^合并 副本里的改动/);
  assert.equal(git(project, 'rev-parse', 'main'), mainHead);
  assert.equal(read(project, 'a.txt'), 'a\n');
  assert.equal(status(wt), '');
});
