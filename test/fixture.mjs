// 测试共用：把中控的代码复制进一个临时目录（ROOT = 临时目录，ZK_HOME = 临时目录/_zk），不碰真实的 state 和项目
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const lines = (...rows) => rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');

const repo = fileURLToPath(new URL('..', import.meta.url));

export async function fixture(t) {
  const root = fs.mkdtempSync(path.join(repo, '.history-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '_zk');
  for (const f of ['lib/core.mjs','lib/history.mjs','lib/zk.mjs','lib/feed.mjs','lib/meeting.mjs','rules/MEETING.md','templates/CLAUDE.md']) {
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
  // 外面（比如在 Claude 对话里跑测试）带进来的这几个变量会让钩子认错项目、写到真实对话的环境文件里
  const env = { ...process.env, HOME: root };
  for (const k of ['ZK_PROJECT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'ZK_MEETING']) delete env[k];
  const zk = (args, input) => execFileSync(process.execPath, [cli,...args], { cwd:project, env, input, encoding:'utf8' });
  return { root, home, C, H, project, config, zk };
}

// 等到 check() 返回真值（最多 timeout 毫秒）
export async function until(check, timeout = 5000) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = check();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
}
