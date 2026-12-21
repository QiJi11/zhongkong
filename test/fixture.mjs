// 测试共用：把中控的代码复制进一个临时目录（ROOT = 临时目录，ZK_HOME = 临时目录/_zk），不碰真实的 state 和项目
import fs from 'node:fs';
import os from 'node:os';
import { platformName, runnerOptions } from '../lib/platform.mjs';
import path from 'node:path';
import { once, EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Windows 的 git 默认会把 LF 换成 CRLF。测试里的 git 和中控起的 git 读的主目录不同，固定成同一份设置，免得一边换一边不换
Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' });

export const lines = (...rows) => rows.map((r) => typeof r === 'string' ? r : JSON.stringify(r)).join('\n');

const repo = fileURLToPath(new URL('..', import.meta.url));

// 在外派任务里跑测试（比如后端大师在副本里跑全套）时，带进来的 ZK_JOB 会让测试里的派活命令被拦下；
// 有的测试不传 env、直接继承这个进程的环境，所以在测试进程里就去掉
delete process.env.ZK_JOB;

// Windows 上任务文字走标准输入，Mac 上在参数里。假命令开头加上这一段，把标准输入里的还原到参数里，后面的断言就不用分平台
const PROMPT_TO_ARGS = [
  "if (process.platform === 'win32') {",
  '  const a = process.argv;',
  "  const read = () => require('node:fs').readFileSync(0, 'utf8');",
  "  const format = a.indexOf('--input-format');",
  "  const p = a.indexOf('-p');",
  "  if (format > 1) { a.splice(format, 2); a.splice(2, 0, '-p', JSON.parse(read()).message.content); }",
  "  else if (a.at(-1) === '-') a.splice(-1, 1, read());",
  "  else if (p > 1 && (a[p + 1] ?? '-').startsWith('-')) a.splice(p + 1, 0, read());",
  '}',
].join('\n');

// Unix 直接执行，Windows 交给平台层按 .mjs 入口启动。promptInArgs：假命令从参数里读任务文字，两种系统写法一样
export function writeCommand(file, program, { promptInArgs = false } = {}) {
  const header = [
    '#!/usr/bin/env node',
    "import { createRequire } from 'node:module';",
    'const require = createRequire(import.meta.url);',
    'const __dirname = import.meta.dirname;',
  ];
  fs.writeFileSync(file, [...header, ...(promptInArgs ? [PROMPT_TO_ARGS] : []), program].join('\n'), { mode: 0o755 });
  return file;
}

// 拦截通过 PATH 找到的 git，未拦截的调用从原 PATH 找真 git。
export function fakeGit(bin, before) {
  const file = path.join(bin, 'git.mjs');
  writeCommand(file, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "const command = args[1] === 'core.longpaths=true' ? args.slice(2) : args;",
    before,
    'process.env.PATH = ' + JSON.stringify(process.env.PATH) + ';',
    "const result = require('node:child_process').spawnSync('git', args, { stdio: 'inherit', windowsHide: true });",
    'process.exit(result.status ?? 1);',
  ].join('\n'));
  const env = { PATH: bin + path.delimiter + (process.env.PATH || '') };
  if (platformName() === 'win') env.PATHEXT = '.MJS;' + (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD');
  else fs.linkSync(file, path.join(bin, 'git'));
  return env;
}

// 旧钩子的 shell 语法仍要测，Windows 使用 Git 自带的 sh。
export function testShell() {
  if (platformName() !== 'win') return '/bin/sh';
  const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  return path.resolve(execPath, '../../../usr/bin/sh.exe');
}

export function fakeRunner(t, stopFile) {
  const program = [
    'setTimeout(() => process.exit(2), 30000);',
    "setInterval(() => { if (require('node:fs').existsSync(process.argv[1])) process.exit(0); }, 50);",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', program, stopFile], runnerOptions({ stdio: 'ignore' }));
  t.after(() => { if (child.exitCode == null && !child.signalCode) child.kill('SIGKILL'); });
  return child;
}

// 后台跑的工单进程可能还在往里写最后几行（ENOTEMPTY），或者刚写完结果、还没退（EBUSY：Windows 上进程的当前目录删不掉）。
// Node 22 的 rmSync 碰到 EBUSY 的目录直接报错、不按 maxRetries 重试（24 会），所以外面再试；过了 10 秒还占着就是真没退，照样报错
async function removeTree(dir) {
  const end = Date.now() + 10000;
  for (;;) {
    try {
      return fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (e) {
      if (e.code !== 'EBUSY' || Date.now() > end) throw e;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), '.history-test-'));
  t.after(() => removeTree(root));
  const home = path.join(root, '_zk');
  for (const f of ['lib/platform.mjs', 'lib/auto-project.mjs','lib/core.mjs','lib/voices.mjs','lib/history.mjs','lib/zk.mjs','lib/feed.mjs','lib/project-stage.mjs','lib/avatar-meta.mjs','lib/sidebar.mjs','lib/meeting.mjs','lib/meeting-brief.mjs','lib/peers.mjs','lib/freeze.mjs','lib/task-plan.mjs','lib/finance.mjs','lib/finance-data.mjs','lib/finance-text.mjs','lib/net-retry.mjs', 'lib/relay.mjs','lib/models.mjs','lib/usage.mjs','lib/pause.mjs','lib/decisions.mjs','lib/secretary.mjs','lib/global-hook.mjs','lib/global-hooks.mjs','lib/agent-hooks.mjs','lib/team-switch.mjs','lib/main-switch.mjs','lib/health.mjs', 'lib/setup.mjs','rules/MEETING.md','rules/CLAUDE-BG.md','rules/CLAUDE-WRITE.md','rules/CODEX.md','rules/GEMINI.md','rules/review-schema.json','templates/CLAUDE.md']) {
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
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  for (const k of ['ZK_PROJECT', 'CLAUDE_PROJECT_DIR', 'CLAUDE_ENV_FILE', 'ZK_SESSION', 'CLAUDE_CODE_SESSION_ID', 'ZK_MEETING', 'ZK_BACKGROUND', 'ZK_JOB', 'CODEX_HOME']) delete env[k];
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
  async function request(url, method = 'GET', data, { withToken = true } = {}) {
    const req = Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []);
    Object.assign(req, { url, method, headers: { host, origin: 'http://' + host, ...(withToken ? { 'x-zk-token': token } : {}) } });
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
