import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';

export function platformName(platform = process.platform) {
  if (platform === 'win32' || platform === 'win') return 'win';
  return platform === 'darwin' || platform === 'mac' ? 'mac' : 'linux';
}

const windows = (platform) => platformName(platform) === 'win';
export const userHome = () => os.homedir();

export function realPath(file, platform) {
  return windows(platform) && fs.realpathSync.native ? fs.realpathSync.native(file) : fs.realpathSync(file);
}

export function pathKey(value, platform) {
  if (!value || !windows(platform)) return value;
  const normalized = path.win32.normalize(value).toLowerCase();
  return normalized.length > path.win32.parse(normalized).root.length ? normalized.replace(/\\$/, '') : normalized;
}

export const samePath = (a, b, platform) => pathKey(a, platform) === pathKey(b, platform);

// 严格在目录里，目录本身不算。不同盘符的 relative 还是绝对路径。
export function insidePath(child, parent, platform) {
  if (!child || !parent) return false;
  const p = windows(platform) ? path.win32 : path.posix;
  const rel = p.relative(pathKey(parent, platform), pathKey(child, platform));
  return !!rel && rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel);
}

export function filenameProblem(name, platform) {
  if (!windows(platform)) return null;
  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) return 'Windows 文件名不能包含 < > : " / \\ | ? * 或控制字符';
  if (/[. ]$/.test(name)) return 'Windows 文件名不能以点或空格结尾';
  if (/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i.test(name)) return '这是 Windows 保留的设备名，请换个名字';
  return null;
}

// 只改磁盘上的名字。已有的合法单段旧文件仍从原位置读写，不能把键解释成路径。
export function statePath(dir, key, suffix = '', platform) {
  const name = String(key);
  if (!filenameProblem(name, 'win') && !name.startsWith('~')) return path.join(dir, name + suffix);
  if (!windows(platform) && !name.includes('/') && name !== '.' && name !== '..') {
    const old = path.join(dir, name + suffix);
    if (fs.existsSync(old)) return old;
  }
  return path.join(dir, '~' + Buffer.from(name).toString('hex') + suffix);
}

function envValue(env, name) {
  return env[name] ?? env[Object.keys(env).find((k) => k.toUpperCase() === name)];
}

export function isTooBroadDir(dir, { platform, env = process.env, home = userHome() } = {}) {
  if (!dir) return false;
  if (!windows(platform)) {
    const norm = (value) => {
      const n = path.posix.normalize(String(value || ''));
      return n.length > 1 ? n.replace(/\/+$/, '') : n;
    };
    const target = norm(dir);
    const root = path.posix.parse(target).root;
    if (root && (target === root || path.posix.dirname(target) === root)) return true;
    return !!home && target === norm(home);
  }
  const target = pathKey(dir, 'win');
  const root = path.win32.parse(target).root;
  if (root && samePath(target, root, 'win')) return true;
  const blocked = [
    home,
    home && path.win32.dirname(pathKey(home, 'win')),
    envValue(env, 'SYSTEMROOT'),
    envValue(env, 'PROGRAMFILES'),
    envValue(env, 'PROGRAMFILES(X86)'),
    envValue(env, 'PROGRAMDATA'),
  ].filter(Boolean);
  return blocked.some((item) => samePath(target, item, 'win'));
}

export function modelEnv(env = process.env, platform) {
  if (windows(platform)) return env;
  return { ...env, PATH: [path.join(userHome(), '.local', 'bin'), '/opt/homebrew/bin', env.PATH].join(path.delimiter) };
}

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

// npm 的 cmd-shim 有 %~dp0 和 %dp0% 两种写法。只提取 node 脚本或直接调用的 exe，不执行批处理。
function npmScript(file) {
  let source;
  try { source = fs.readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/(?:^|\s)@?"?(?:%_prog%|(?:(?:%~dp0|%dp0%)[\\/]?)?node(?:\.exe)?)"?\s+"(?:%~dp0|%dp0%)[\\/]?([^"%\r\n]+\.(?:m|c)?js)"\s+%\*\s*$/i)
      || line.match(/(?:^|[&|])\s*@?"(?:%~dp0|%dp0%)[\\/]?([^"%\r\n]+\.exe)"\s+%\*\s*$/i);
    if (!match) continue;
    const script = path.resolve(path.dirname(file), ...match[1].split(/[\\/]/));
    if (isFile(script)) return script;
  }
  return null;
}

function joinFor(base, ...parts) {
  const s = String(base || '');
  return (s.includes('\\') || /^[A-Za-z]:/.test(s) ? path.win32 : path).join(s, ...parts);
}

let npmPrefixCache = { key: null, at: 0, value: null };
const NPM_PREFIX_TTL = 60000;

function readNpmGlobalPrefix({ env = process.env, cwd = process.cwd(), runNpmPrefix } = {}) {
  if (typeof runNpmPrefix === 'function') {
    const out = String(runNpmPrefix() || '').trim();
    return out || null;
  }
  const configured = envValue(env, 'NPM_CONFIG_PREFIX');
  if (configured && String(configured).trim()) return String(configured).trim();
  // 只在真 Windows 上去问本机 npm；在 Mac/Linux 跑 Windows 纯函数测试时不调用宿主 npm
  if (process.platform !== 'win32') return null;
  const key = `${envValue(env, 'PATH') || ''}\0${envValue(env, 'APPDATA') || ''}`;
  const now = Date.now();
  if (npmPrefixCache.key === key && now - npmPrefixCache.at < NPM_PREFIX_TTL) return npmPrefixCache.value;
  let value = null;
  try {
    const shell = envValue(env, 'COMSPEC') || 'cmd.exe';
    const r = cp.spawnSync(shell, ['/d', '/s', '/c', 'npm prefix -g'], {
      env,
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    });
    if (r.status === 0) {
      const first = String(r.stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      if (first) value = first;
    }
  } catch {}
  npmPrefixCache = { key, at: now, value };
  return value;
}

export function defaultWinCommandPaths(cmd, { env = process.env, home = userHome(), cwd = process.cwd(), runNpmPrefix, skipNpmPrefix = false } = {}) {
  const lower = String(cmd || '').toLowerCase();
  const list = [];
  if (lower === 'claude' || lower === 'claude.exe' || lower === 'claude.cmd') {
    const profile = envValue(env, 'USERPROFILE') || home;
    if (profile) list.push(joinFor(profile, '.local', 'bin', 'claude.exe'));
    const local = envValue(env, 'LOCALAPPDATA');
    if (local) list.push(joinFor(local, 'Programs', 'claude', 'claude.exe'));
  } else if (lower === 'agy' || lower === 'agy.exe') {
    const local = envValue(env, 'LOCALAPPDATA');
    if (local) list.push(joinFor(local, 'agy', 'bin', 'agy.exe'));
  } else if (lower === 'codex' || lower === 'codex.cmd') {
    const appData = envValue(env, 'APPDATA');
    if (appData) list.push(joinFor(appData, 'npm', 'codex.cmd'));
    if (!skipNpmPrefix) {
      const prefix = readNpmGlobalPrefix({ env, cwd, runNpmPrefix });
      if (prefix) {
        const candidate = joinFor(prefix, 'codex.cmd');
        if (!list.some((existing) => samePath(existing, candidate, 'win'))) list.push(candidate);
      }
    }
  }
  return list;
}

function resolveWinFile(file, args) {
  const entry = /\.cmd$/i.test(file) ? npmScript(file) : file;
  if (!entry) return null;
  if (/\.exe$/i.test(entry)) return { file: entry, args };
  if (/\.(?:m|c)?js$/i.test(entry)) return { file: process.execPath, args: [entry, ...args] };
  return null;
}

export function resolveCommand(cmd, args, { platform, env = process.env, cwd = process.cwd(), home, exists = isFile, runNpmPrefix } = {}) {
  if (!windows(platform)) return { file: cmd, args };
  const hasSep = /[\\/]/.test(cmd);
  const dirs = hasSep
    ? ['']
    : (envValue(env, 'PATH') || '').split(';').map((d) => d.replace(/^"(.*)"$/, '$1')).filter(Boolean);
  const pathext = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(Boolean);
  const cmdExt = path.win32.extname(cmd).toLowerCase();
  const knownExt = cmdExt && (pathext.includes(cmdExt) || ['.exe', '.cmd', '.js', '.mjs', '.cjs'].includes(cmdExt));
  const extensions = knownExt ? [''] : cmdExt ? ['', ...pathext] : pathext;
  let unrecognized;
  function tryFile(file) {
    if (!exists(file)) return null;
    const result = resolveWinFile(file, args);
    if (!result) unrecognized ??= file;
    return result;
  }
  for (const dir of dirs) {
    const base = path.resolve(cwd, dir, cmd);
    for (const ext of extensions) {
      const result = tryFile(base + ext);
      if (result) return result;
    }
  }
  if (!hasSep) {
    // 默认命令名在 PATH 里找不到时，再查三家的默认安装位置；先查静态路径，找不到 codex 时再问 npm prefix -g
    const staticPaths = defaultWinCommandPaths(cmd, { env, home, cwd, skipNpmPrefix: true });
    for (const file of staticPaths) {
      const result = tryFile(file);
      if (result) return result;
    }
    const lower = String(cmd || '').toLowerCase();
    if (lower === 'codex' || lower === 'codex.cmd') {
      const prefix = readNpmGlobalPrefix({ env, cwd, runNpmPrefix });
      if (prefix) {
        const candidate = joinFor(prefix, 'codex.cmd');
        if (!staticPaths.some((existing) => samePath(existing, candidate, 'win'))) {
          const result = tryFile(candidate);
          if (result) return result;
        }
      }
    }
  }
  if (unrecognized) throw new Error('无法识别「' + cmd + '」的入口文件「' + unrecognized + '」。可以用官方安装脚本安装，或指定 .exe、.js 或 .mjs 的完整路径。');
  throw Object.assign(new Error('找不到命令「' + cmd + '」。请安装 .exe 版本或 npm 命令并加入 PATH，也可以指定 .js 或 .mjs 的完整路径。'), { code: 'ENOENT' });
}

export function commandAvailable(cmd, cwd, platform, opts = {}) {
  if (windows(platform)) {
    resolveCommand(cmd, [], { cwd, platform, ...opts });
    return true;
  }
  const dirs = cmd.includes('/') ? [''] : ((opts.env ?? process.env).PATH || '').split(path.delimiter);
  return dirs.some((dir) => {
    const file = path.resolve(cwd, dir, cmd);
    try { fs.accessSync(file, fs.constants.X_OK); } catch { return false; }
    return isFile(file);
  });
}

// Windows 命令行约 32767 字符上限：任务正文改走标准输入后，剩余参数超过 30000 字符就明确报错
export const WIN_CMDLINE_LIMIT = 30000;

export function estimateCommandLength(cmd, args = []) {
  const parts = [cmd, ...args].map((a) => String(a ?? ''));
  return parts.reduce((sum, part, idx) => {
    const quoted = !part || /[\s"]/.test(part) ? 2 : 0;
    return sum + (idx > 0 ? 1 : 0) + part.length + quoted;
  }, 0);
}

// 统一把「引擎、命令、除任务文字外的参数、任务文字」转成最终要执行的 { cmd, args, stdin }。
// Mac/Linux 参数与改之前完全一致（stdin 为 null）；Windows 上任务正文改走标准输入。
export function prepareModelCall(engine, cmd, restArgs, prompt, { platform } = {}) {
  const text = String(prompt ?? '');
  if (!windows(platform)) {
    if (engine === 'codex') return { cmd, args: [...restArgs, text], stdin: null };
    return { cmd, args: ['-p', text, ...restArgs], stdin: null };
  }
  let finalArgs;
  let stdin;
  if (engine === 'claude') {
    finalArgs = ['-p', ...restArgs];
    stdin = text;
  } else if (engine === 'codex') {
    finalArgs = [...restArgs, '-'];
    stdin = text;
  } else if (engine === 'gemini') {
    finalArgs = ['--input-format', 'stream-json', ...restArgs];
    stdin = JSON.stringify({ event: 'user', message: { role: 'user', content: text } }) + '\n';
  } else {
    throw new Error(`不支持的工具引擎：${engine}`);
  }
  const length = estimateCommandLength(cmd, finalArgs);
  if (length > WIN_CMDLINE_LIMIT) {
    throw new Error(
      `命令行参数太长（共 ${length} 个字符，超过了 Windows 约 ${WIN_CMDLINE_LIMIT} 个字符的上限）。任务正文已改走标准输入，请检查 config.json 里的 extraArgs 或 settings 是否过长。`,
    );
  }
  return { cmd, args: finalArgs, stdin };
}

// 写入标准输入并立刻关闭；子进程提前退出产生的 EPIPE 等管道错误一律吞掉，不让运行器崩掉
export function writeChildStdin(child, stdin) {
  if (!child?.stdin) return;
  child.stdin.on('error', () => {});
  try {
    if (stdin != null) child.stdin.end(stdin, 'utf8');
    else child.stdin.end();
  } catch {}
}

export const CODEX_WIN_SANDBOX_VALUES = ['unelevated', 'elevated'];

export function codexWindowsSandbox(cfg) {
  const raw = cfg?.codex?.windowsSandbox;
  const value = raw === undefined ? 'unelevated' : raw;
  if (typeof value !== 'string' || !CODEX_WIN_SANDBOX_VALUES.includes(value)) {
    throw new Error(`config.json 里的 codex.windowsSandbox 只能填 "unelevated" 或 "elevated"，当前是「${String(value)}」。`);
  }
  return value;
}

export function codexWindowsSandboxArgs(cfg, platform) {
  const value = codexWindowsSandbox(cfg);
  if (!windows(platform)) return [];
  return ['-c', `windows.sandbox="${value}"`];
}

// 按平台区分给用户的命令提示
export function platformWording(platform = platformName()) {
  if (windows(platform)) {
    return {
      codexUpdate: 'npm install -g @openai/codex@latest',
      agyLogin: 'agy login',
      agyUpdate: null,
    };
  }
  return {
    codexUpdate: 'codex update',
    agyLogin: 'agy',
    agyUpdate: 'agy update',
  };
}

export function spawnOptions(extra = {}, platform) {
  return windows(platform) ? { ...extra, windowsHide: true } : extra;
}

export const runnerOptions = (extra, platform) => spawnOptions({ ...extra, detached: true }, platform);
export const modelOptions = (extra, platform) => spawnOptions({ ...extra, detached: !windows(platform) }, platform);
export const gitArgs = (args, platform) => windows(platform) ? ['-c', 'core.longpaths=true', ...args] : args;

export function spawn(cmd, args, options) {
  const resolved = resolveCommand(cmd, args, options);
  return cp.spawn(resolved.file, resolved.args, spawnOptions(options));
}

export function spawnSync(cmd, args, options) {
  const resolved = resolveCommand(cmd, args, options);
  return cp.spawnSync(resolved.file, resolved.args, spawnOptions(options));
}

export function execFile(cmd, args, options, callback) {
  const resolved = resolveCommand(cmd, args, options);
  const opts = spawnOptions(options);
  if (!windows() || !opts.timeout) return cp.execFile(resolved.file, resolved.args, opts, callback);
  // Node 内置超时只杀父进程，孙进程可能仍占用输出管道。要在父进程还在时用 /T。
  const { timeout, ...rest } = opts;
  let timedOut = false;
  const child = cp.execFile(resolved.file, resolved.args, rest, (err, stdout, stderr) => {
    clearTimeout(timer);
    if (timedOut) err = Object.assign(err || new Error('命令超时'), { killed: true, code: 'ETIMEDOUT' });
    callback(err, stdout, stderr);
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.exitCode === null && child.pid) killTree(child.pid, { force: true });
  }, timeout);
  return child;
}

export function killTree(pid, { force = false, platform, run = cp.spawnSync } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!windows(platform)) return process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
  const result = run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], spawnOptions({ stdio: 'ignore' }, platform));
  return result.status === 0;
}

// 原来没有另建进程组的探针、会前简报，Unix 上仍只停子进程。
export function killChild(child, platform) {
  if (windows(platform)) return killTree(child.pid, { force: true, platform });
  return child.kill('SIGKILL');
}

export function clearStop(file, platform) {
  if (windows(platform)) fs.rmSync(file, { force: true });
}

export function watchStop(file, stop, platform) {
  if (!windows(platform)) {
    process.on('SIGTERM', stop);
    return () => process.off('SIGTERM', stop);
  }
  const timer = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(timer);
    stop();
  }, 100);
  return () => clearInterval(timer);
}

function winProcessCommandLine(pid) {
  const script = "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
    "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + pid + "' -ErrorAction Stop).CommandLine";
  return new Promise((resolve) => {
    cp.execFile(powershellCommand(), ['-NoProfile', '-NonInteractive', '-Command', script],
      // 慢的电脑上 PowerShell 启动加查询就要好几秒；查不到就停不掉真卡住的运行器，多等一会儿
      { encoding: 'utf8', windowsHide: true, timeout: 20000 },
      (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

// 对应 spawn(process.execPath, [SELF, '_run', job.id])，单号必须整个参数相同。
function isJobRunner(commandLine, jobId) {
  const args = commandLine?.match(/"[^"]*"|[^\s"]+/g);
  if (args?.length !== 4) return false;
  const [exe, script, action, id] = args.map((arg) => arg.replace(/^"|"$/g, ''));
  return /^node(?:\.exe)?$/i.test(path.win32.basename(exe)) &&
    path.win32.basename(script).toLowerCase() === 'zk.mjs' && action === '_run' && id === jobId;
}

// 发请求的一方负责超时强停，运行器即使卡住也能停。CLI 要等到收尾或超时才退出。
export function requestStop(pid, file, {
  platform, jobId, alive, force = killTree, now = Date.now, getCommandLine = winProcessCommandLine, onForced, onUnverified, onExited,
} = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!windows(platform)) {
    let sent = false;
    try { sent = killTree(pid, { platform }); } catch {
      try { sent = process.kill(pid, 'SIGTERM'); } catch {}
    }
    // 刚起跑的运行器还没装好 watchStop，会被信号直接结束，来不及写结果。看着它退出，由发请求的一方补记；
    // 过了 2 秒还活着，说明它收到了，正在自己收尾
    if (sent && onExited) {
      const until = now() + 2000;
      const timer = setInterval(() => {
        const running = alive(pid);
        if (running && now() < until) return;
        clearInterval(timer);
        if (!running) onExited();
      }, 50);
    }
    return sent;
  }
  if (!alive(pid)) return false;
  try { fs.writeFileSync(file, String(pid)); } catch { return false; }
  const deadline = now() + 8000;
  const timer = setInterval(async () => {
    if (!fs.existsSync(file)) return clearInterval(timer);
    const running = alive(pid);
    if (running && now() < deadline) return;
    clearInterval(timer);
    if (!running) {
      clearStop(file, platform);
      return onExited?.();
    }
    let line;
    try { line = await getCommandLine(pid); } catch {}
    if (!fs.existsSync(file)) return;
    if (!isJobRunner(line, jobId)) {
      clearStop(file, platform);
      const why = line ? '命令行与这单的运行器不匹配' : '查不到命令行';
      onUnverified?.('进程 ' + pid + ' ' + why + '，没有强制结束它。');
      return;
    }
    if (!force(pid, { force: true, platform })) {
      if (!alive(pid)) clearStop(file, platform);
      return;
    }
    onForced?.();
    clearStop(file, platform);
  }, 100);
  return true;
}

const wait = new Int32Array(new SharedArrayBuffer(4));
export function renameRetry(from, to, { platform, rename = fs.renameSync, sleep = (ms) => Atomics.wait(wait, 0, 0, ms) } = {}) {
  if (!windows(platform)) return rename(from, to);
  let waited = 0;
  for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
    try { return rename(from, to); } catch (e) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || waited + delay > 2000) throw e;
    }
    sleep(delay);
    waited += delay;
  }
}

export const lockPending = (code, platform) => code === 'EEXIST' || (windows(platform) && code === 'EPERM');

export function stripPathQuotes(value, platform) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!windows(platform)) return trimmed;
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function powershellCommand({ env = process.env, exists = isFile } = {}) {
  const sysRoot = envValue(env, 'SYSTEMROOT');
  if (sysRoot) {
    const full = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (exists(full)) return full;
  }
  return 'powershell.exe';
}

export function powershellArgs(scriptPath, extraArgs = [], { sta = false } = {}) {
  return [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    ...(sta ? ['-STA'] : []),
    '-File',
    scriptPath,
    ...extraArgs,
  ];
}

// 回收站安全预判：UNC、非盘符路径、盘符根目录直接走 General/_已删除，绝不交给回收站接口
export function classifyWinTrashPath(targetPath) {
  if (typeof targetPath !== 'string') return 'fallback';
  const s = targetPath.trim();
  if (!s) return 'fallback';
  if (/^\\\\\?\\UNC\\/i.test(s) || /^\/\/\?\/UNC\//i.test(s)) return 'fallback';
  if (/^(?:\\\\|\/\/)/.test(s) && !/^\\\\\?\\[A-Za-z]:\\/.test(s)) return 'fallback';
  const clean = s.replace(/^\\\\\?\\/, '');
  if (!/^[A-Za-z]:[\\/]/.test(clean)) return 'fallback';
  const normalized = path.win32.normalize(clean);
  const root = path.win32.parse(normalized).root;
  if (samePath(normalized, root, 'win')) return 'fallback';
  return 'check';
}

export function isWinFixedDriveType(driveType) {
  return String(driveType || '').trim().toLowerCase() === 'fixed';
}

function parseJsonOutput(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) return null;
  try {
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

export function parseTrashResult(status, stdout, stderr, { exists = true } = {}) {
  const data = parseJsonOutput(stdout);
  if (status === 0 && data?.ok === true && data.where === '回收站' && !exists) {
    return { ok: true, where: '回收站' };
  }
  const reason =
    (typeof data?.reason === 'string' && data.reason.trim()) ||
    String(stderr ?? '').replace(/^\uFEFF/, '').trim().slice(0, 200) ||
    (exists && data?.ok === true ? 'still-exists' : 'trash-failed');
  return { ok: false, fallback: true, reason };
}

export function parsePickFolderResult(err, stdout, stderr) {
  if (err) {
    if (err.code === 'ETIMEDOUT' || err.killed) {
      return { error: '选择窗口超时，已自动关闭' };
    }
    const detail = String(stderr || err.message || '').replace(/^\uFEFF/, '').trim().slice(0, 200);
    return { error: '选择窗口没能打开：' + (detail || '未知错误') };
  }
  const data = parseJsonOutput(stdout);
  if (data?.status === 'cancelled') return { cancelled: true };
  if (data?.status === 'ok' && typeof data.path === 'string' && data.path.trim()) {
    const picked = data.path.trim().replace(/(?<=.)(?<!^[A-Za-z]:)[\\/]+$/, '');
    return { path: picked };
  }
  const detail = String(stderr ?? '').replace(/^\uFEFF/, '').trim().slice(0, 200);
  return { error: '选择窗口没能打开：' + (detail || '返回结果无法识别') };
}

export function openPath(dir, platform, launch = cp.spawn) {
  const cmd = { mac: 'open', win: 'explorer.exe', linux: 'xdg-open' }[platformName(platform)];
  // Explorer 打开已有窗口时也可能返回 1，只负责启动。
  launch(cmd, [dir], { stdio: 'ignore', detached: true }).unref();
}

// 打开一个链接（比如 claude://、codex://）。返回 Promise<boolean>：系统说打不开是 false。
// Windows 用 rundll32，不经过 cmd：链接里的 % 和 & 在 cmd 里会被当成变量和命令分隔符。它没有打不开的返回值，一律算成功
export function openUrl(url, platform, launch = cp.spawn) {
  const [cmd, args] = {
    mac: ['open', [url]],
    win: ['rundll32.exe', ['url.dll,FileProtocolHandler', url]],
    linux: ['xdg-open', [url]],
  }[platformName(platform)];
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(true), 5000);
    const finish = (ok) => { clearTimeout(timer); resolve(ok); };
    try {
      const child = launch(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
      child.once('error', () => finish(false));
      child.once('exit', (code) => finish(code === 0));
      child.unref();
    } catch {
      finish(false);
    }
  });
}

// 链接参数编码：比 encodeURIComponent 多转义 ! ' ( ) *，避免在各系统的链接解析器里被误拆
export const encodeLinkParam = (s) =>
  encodeURIComponent(String(s ?? '')).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

// 打开 Antigravity 桌面软件并指向项目文件夹（没有公开的带提示词链接）。
// Mac 用 open -a Antigravity <dir>；Windows 找不到或打不开时返回 { ok: false, how: 'folder', error }，不回原始报错
export function openAntigravity(dir, platform, launch = cp.spawn) {
  const plat = platformName(platform);
  if (plat === 'mac') {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true }), 5000);
      const finish = (res) => { clearTimeout(timer); resolve(res); };
      try {
        const child = launch('open', ['-a', 'Antigravity', dir], { stdio: 'ignore', detached: true });
        child.once('error', () => finish({ ok: false, how: 'folder', error: '没找到 Antigravity 桌面软件，先下载安装' }));
        child.once('exit', (code) => finish(code === 0 ? { ok: true } : { ok: false, how: 'folder', error: '没找到 Antigravity 桌面软件，先下载安装' }));
        child.unref();
      } catch {
        finish({ ok: false, how: 'folder', error: '没找到 Antigravity 桌面软件，先下载安装' });
      }
    });
  }
  if (plat === 'win') {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ ok: true }), 5000);
      const finish = (res) => { clearTimeout(timer); resolve(res); };
      try {
        const child = launch('antigravity', [dir], { stdio: 'ignore', detached: true, windowsHide: true });
        child.once('error', () => finish({ ok: false, how: 'folder', error: 'Windows 上没找到 Antigravity，请手动打开并选这个项目文件夹' }));
        child.once('exit', (code) => finish(code === 0 ? { ok: true } : { ok: false, how: 'folder', error: 'Windows 上没能打开 Antigravity，请手动打开并选这个项目文件夹' }));
        child.unref();
      } catch {
        finish({ ok: false, how: 'folder', error: 'Windows 上没找到 Antigravity，请手动打开并选这个项目文件夹' });
      }
    });
  }
  return Promise.resolve({ ok: false, how: 'folder', error: '当前系统不支持直接打开 Antigravity，请手动打开并选这个项目文件夹' });
}

// 钩子里的 node 命令：路径落在 fnm_multishells 这类临时目录时改写 node，免得会话结束后失效
export function hookNodeCommand(execPath = process.execPath) {
  const p = String(execPath || '').trim();
  if (!p) return 'node';
  if (/(?:^|[\\/])(?:fnm_multishells|[^\\/]*_multishells?)(?:[\\/]|$)/i.test(p)) return 'node';
  return p;
}

// 把 Windows 盘符路径化成 Git Bash 认的 /c/... 写法；其他路径统一正斜杠
export function gitBashPath(file) {
  const s = String(file || '').replace(/\\/g, '/');
  const drive = /^([a-zA-Z]):\/(.*)$/.exec(s);
  if (drive) return `/${drive[1].toLowerCase()}/${drive[2]}`;
  const bareDrive = /^([a-zA-Z]):$/.exec(s);
  if (bareDrive) return `/${bareDrive[1].toLowerCase()}`;
  return s;
}
