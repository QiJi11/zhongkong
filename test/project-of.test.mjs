// projectOf 按仓库认项目：只跑一次 git，主目录要正好是项目的代码目录
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fixture } from './fixture.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const repo = (dir) => {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', '起点');
};
function outsideDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zk-of-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 假 git：每次调用记一行，再交给真的 git
function countingGit(t, root) {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(real, '找不到 git');
  const bin = path.join(root, 'fake-bin');
  const log = path.join(root, 'git-calls.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  return { PATH: bin + path.delimiter + process.env.PATH, count: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length : 0), reset: () => fs.rmSync(log, { force: true }) };
}

test('项目仓库放在项目外面的 worktree 认得出项目；不属于项目的仓库给 null；每个目录只跑一次 git', async (t) => {
  const { root, home, project } = await fixture(t);
  repo(project);
  const outside = outsideDir(t);
  const wt = path.join(outside, '副本');
  git(project, 'worktree', 'add', '-q', '-b', 'feature', wt);
  const other = path.join(outside, '别的仓库');
  repo(other);
  const fake = countingGit(t, root);
  const core = pathToFileURL(path.join(home, 'lib/core.mjs')).href;
  const projectOf = (dir) => {
    fake.reset();
    const r = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import * as C from ${JSON.stringify(core)}; console.log(JSON.stringify(C.projectOf(${JSON.stringify(dir)})));`],
    { env: { ...process.env, PATH: fake.PATH }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return [JSON.parse(r.stdout), fake.count()];
  };
  assert.deepEqual(projectOf(wt), ['甲', 1]);
  assert.deepEqual(projectOf(other), [null, 1]);
  assert.deepEqual(projectOf(path.join(outside, '不是仓库')), [null, 0]); // 目录不在：不跑 git
  assert.deepEqual(projectOf(project), ['甲', 0]); // 按路径认得出：不跑 git
});

test('钩子在不属于项目的仓库里：几个候选目录是同一个，只跑一次 git', async (t) => {
  const { root, home, env } = await fixture(t);
  const other = path.join(outsideDir(t), '别的仓库');
  repo(other);
  const fake = countingGit(t, root);
  execFileSync(process.execPath, [path.join(home, 'lib/zk.mjs'), 'hook', 'prompt'], {
    cwd: other, env: { ...env, PATH: fake.PATH, CLAUDE_PROJECT_DIR: other },
    input: JSON.stringify({ session_id: 'aaaa1111', cwd: other }), encoding: 'utf8',
  });
  const calls = fs.readFileSync(path.join(root, 'git-calls.log'), 'utf8').trim().split('\n');
  assert.deepEqual(calls.filter((c) => c.includes('--git-common-dir')), ['rev-parse --git-common-dir']);
});

test('General 是仓库时，开在 General 的 worktree 里认不出项目；项目代码目录是大仓库的子文件夹时，大仓库的 worktree 不算这个项目', async (t) => {
  const { root, C } = await fixture(t);
  // General 本身是仓库，甲没有自己的仓库（是大仓库的子文件夹）
  repo(root);
  const outside = outsideDir(t);
  const gwt = path.join(outside, 'General 副本');
  git(root, 'worktree', 'add', '-q', '-b', 'g', gwt);
  fs.mkdirSync(path.join(gwt, '甲'), { recursive: true });
  assert.equal(C.projectOf(gwt), null);
  assert.equal(C.projectOf(path.join(gwt, '甲')), null);
  assert.equal(C.projectOf(path.join(root, '甲')), '甲');

  // 用已有的文件夹建的项目，那个文件夹是外面一个大仓库的子文件夹
  const big = path.join(outside, '大仓库');
  repo(big);
  fs.mkdirSync(path.join(big, 'app'));
  fs.mkdirSync(path.join(root, '乙'));
  C.writeJSON(path.join(root, '乙', C.PROJECT_META), { link: path.join(big, 'app') });
  const bwt = path.join(outside, '大仓库副本');
  git(big, 'worktree', 'add', '-q', '-b', 'b', bwt);
  fs.mkdirSync(path.join(bwt, 'app'), { recursive: true });
  assert.equal(C.projectOf(path.join(big, 'app')), '乙');
  assert.equal(C.projectOf(path.join(bwt, 'app')), null);
  assert.equal(C.projectOf(bwt), null);

  // 裸仓库（公共目录不叫 .git）：认不出
  const bare = path.join(outside, 'bare.git');
  git(outside, 'init', '-q', '--bare', bare);
  assert.equal(C.projectOf(bare), null);
});
