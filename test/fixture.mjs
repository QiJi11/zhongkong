// 测试共用：把中控的代码复制进一个临时目录（ROOT = 临时目录，ZK_HOME = 临时目录/_zk），不碰真实的 state 和项目
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once, EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const lines = (...rows) => rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');

const repo = fileURLToPath(new URL('..', import.meta.url));

// 在外派任务里跑测试（比如后端大师在副本里跑全套）时，带进来的 ZK_JOB 会让测试里的派活命令被拦下；
// 有的测试不传 env、直接继承这个进程的环境，所以在测试进程里就去掉
delete process.env.ZK_JOB;

export async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), '.history-test-'));
  // 后台跑的工单进程可能还在往里写最后几行（ENOTEMPTY）：删的时候多试几次
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = path.join(root, '_zk');
  for (const f of ['lib/auto-project.mjs','lib/core.mjs','lib/voices.mjs','lib/history.mjs','lib/zk.mjs','lib/feed.mjs','lib/project-stage.mjs','lib/avatar-meta.mjs','lib/sidebar.mjs','lib/meeting.mjs','lib/meeting-brief.mjs','lib/peers.mjs','lib/freeze.mjs','lib/task-plan.mjs','lib/finance.mjs','lib/finance-data.mjs','lib/finance-text.mjs','lib/net-retry.mjs', 'lib/relay.mjs','lib/models.mjs','lib/usage.mjs','lib/pause.mjs','lib/decisions.mjs','lib/secretary.mjs','lib/global-hook.mjs','lib/global-hooks.mjs','lib/team-switch.mjs','lib/health.mjs','rules/MEETING.md','rules/CLAUDE-BG.md','rules/CLAUDE-WRITE.md','rules/CODEX.md','rules/GEMINI.md','rules/review-schema.json','templates/CLAUDE.md']) {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.copyFileSync(path.join(repo, f), path.join(home, f));
  }
  const roleDocs = path.join(repo, 'rules/roles');
  if (fs.existsSync(roleDocs)) fs.cpSync(roleDocs, path.join(home, 'rules/roles'), { recursive: true });
  const cli = path.join(home, 'lib/zk.mjs');
  const C = await import(pathToFileURL(path.join(home,'lib/core.mjs')));
  const H = await import(pathToFileURL(path.join(home,'lib/history.mjs')));
  C.ensureDirs();
  const project = path.join(root, '甲');
  fs.mkdirSync(project);
  // 接力和额度暂停默认关掉：别的测试里写高额度或额度报错时不去拉起真的工具、不被改道；测接力和暂停的测试自己打开
  const config = (more) => C.writeJSON(path.join(home,'config.json'), { notify:{mac:false,jobs:false}, failover:{enabled:false}, pause:{threshold:0}, ...more });
  config({});
  // 外面（比如在 Claude 对话里跑测试）带进来的这几个变量会让钩子认错项目、写到真实对话的环境文件里
  const env = { ...process.env, HOME: root };
  for (const k of ['ZK_PROJECT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'ZK_SESSION', 'ZK_MEETING', 'ZK_BACKGROUND', 'ZK_JOB', 'CODEX_HOME']) delete env[k];
  const zk = (args, input, extraEnv) => execFileSync(process.execPath, [cli,...args], { cwd:project, env: { ...env, ...extraEnv }, input, encoding:'utf8' });
  return { root, home, C, H, project, config, zk, env };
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

// 后台接口：把 app/server.mjs 复制进临时环境，用 HTTP 服务自身的 request 入口发请求（不占端口），带上口令
export async function api(f) {
  fs.mkdirSync(path.join(f.home, 'app/public'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'app/server.mjs'), path.join(f.home, 'app/server.mjs'));
  fs.writeFileSync(path.join(f.home, 'app/public/index.html'), '__ZK_TOKEN__');
  const sidebarHtml = path.join(repo, 'app/public/sidebar.html');
  if (fs.existsSync(sidebarHtml)) fs.copyFileSync(sidebarHtml, path.join(f.home, 'app/public/sidebar.html'));
  const { server } = await import(pathToFileURL(path.join(f.home, 'app/server.mjs')));
  const host = '127.0.0.1:' + (process.env.ZK_PORT || f.C.loadConfig().port);
  let token;
  async function request(url, method = 'GET', data) {
    const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
    Object.assign(req, { url, method, headers: { host, origin: 'http://' + host, 'x-zk-token': token } });
    const res = new EventEmitter();
    res.output = '';
    res.writeHead = (code) => Object.assign(res, { code });
    res.write = (chunk) => { res.output += chunk; return true; };
    res.end = (chunk) => { if (chunk) res.output += chunk; res.emit('ready'); };
    const ready = once(res, 'ready');
    server.emit('request', req, res);
    await ready;
    return { code: res.code, body: res.output.startsWith('{') ? JSON.parse(res.output) : res.output };
  }
  token = (await request('/')).body;
  return request;
}
