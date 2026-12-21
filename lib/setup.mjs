// 安装与登录状态。命令的原始输出只在解析时使用，尤其不能保存 claude auth status 的账号资料。
import fs from 'node:fs';
import path from 'node:path';
import * as C from './core.mjs';
import { historyEvents } from './history.mjs';
import { isSessionEvent } from './feed.mjs';
import { parseVersion } from './models.mjs';
import { commandAvailable, execFile, modelEnv, openUrl, platformName, platformWording, writeChildStdin } from './platform.mjs';
import { ENGINE_IDS, engineOff, engineOn, updateAutoOffReason } from './team-switch.mjs';
import { refreshGeminiUsage } from './usage.mjs';

const FILE = path.join(C.STATE, 'setup.json');
const STORED_STATES = new Set(['ready', 'missing', 'signed-out', 'unknown']);
const EVENT_FILE_RE = /^events(?:-\d{12}(?:-\d+)?)?\.jsonl$/;
const isEventFile = (name) => EVENT_FILE_RE.test(name) || name === 'events.jsonl.old';
const TIMEOUT = 15000;
let checking = null;
let noTalkSig = null;

export function setupFix(engine, state, platform = platformName()) {
  if (state === 'ready') return null;
  const name = C.ENGINE_NAME[engine];
  if (state === 'missing') {
    const installer = (base) => platformName(platform) === 'win'
      ? `Invoke-RestMethod -Uri '${base}.ps1' -ErrorAction Stop | Invoke-Expression`
      : `curl -fsSL ${base}.sh | bash`;
    const command = {
      claude: installer('https://claude.ai/install'),
      codex: 'npm install -g @openai/codex',
      gemini: installer('https://antigravity.google/cli/install'),
    }[engine];
    return { text: `还没装 ${name} 命令行`, command, url: '' };
  }
  if (state === 'signed-out') {
    const command = { claude: 'claude', codex: 'codex login', gemini: platformWording(platform).agyLogin }[engine];
    return { text: `还没登录 ${name}`, command, url: '' };
  }
  const text = state === 'checking' ? `正在检查 ${name}` : `没查清 ${name} 的状态，请稍后重新检查`;
  return { text, command: 'zk setup --check', url: '' };
}

function result(engine, state, version = '', checkedAt = 0) {
  return { state, version, checkedAt, fix: setupFix(engine, state) };
}

// 只取需要的字段，尤其不能向上抛带有 stdout/stderr 的命令错误。
function probe(cmd, args, timeout, parse) {
  const env = modelEnv();
  return new Promise((resolve) => {
    function finish(error, stdout = '', stderr = '') {
      if (error?.code === 'ENOENT') {
        // Unix 上入口脚本在，但脚本指定的解释器不存在也会报 ENOENT。
        const exists = platformName() !== 'win' && commandAvailable(cmd, process.cwd(), process.platform, { env });
        return resolve(exists ? 'unknown' : 'missing');
      }
      if (error && (error.killed || error.signal || !Number.isInteger(error.code))) return resolve('unknown');
      try { resolve(parse(stdout, stderr, !error)); } catch { resolve('unknown'); }
    }
    try {
      const child = execFile(cmd, args, { env, encoding: 'utf8', timeout, killSignal: 'SIGKILL' }, finish);
      writeChildStdin(child, null);
    } catch (e) {
      finish(e);
    }
  });
}

const versionOf = (cmd, timeout) => probe(cmd, ['--version'], timeout, (out, err, ok) =>
  ok ? parseVersion(out || err) || '' : '');

function loginState(engine, cfg, timeout) {
  const cmd = cfg[engine].command;
  if (engine === 'claude') {
    return probe(cmd, ['auth', 'status'], timeout, (out, _, ok) => {
      const loggedIn = JSON.parse(out).loggedIn;
      if (loggedIn === false) return 'signed-out';
      return ok && loggedIn === true ? 'ready' : 'unknown';
    });
  }
  if (engine === 'codex') {
    return probe(cmd, ['login', 'status'], timeout, (out, err, ok) => {
      const status = `${out}\n${err}`.trim();
      if (/^\s*not logged in\b/im.test(status)) return 'signed-out';
      return ok && /^\s*logged in\b/im.test(status) ? 'ready' : 'unknown';
    });
  }
  return refreshGeminiUsage({ cfg, timeout }).then((r) => r.state);
}

// 同一家的两个命令共用时间上限，正在读的 agy usage 也可能有更长的超时。
async function checkEngine(engine, cfg, timeout) {
  let timer;
  let version = '';
  const expired = new Promise((resolve) => { timer = setTimeout(() => resolve('unknown'), timeout); });
  try {
    const versionCheck = versionOf(cfg[engine].command, timeout).then((v) => {
      if (v && v !== 'unknown' && v !== 'missing') version = v;
      return v;
    });
    const checked = Promise.all([versionCheck, loginState(engine, cfg, timeout)]).then(([v, state]) => {
      if (v === 'unknown' || (state === 'missing') !== (v === 'missing')) return 'unknown';
      return state;
    });
    const state = await Promise.race([checked, expired]);
    return [engine, result(engine, state, version, Date.now())];
  } finally {
    clearTimeout(timer);
  }
}

function applyAvailability(engines) {
  const off = C.enginesOff();
  const mainEng = C.mainEngine();
  const optional = ENGINE_IDS.filter((key) => key !== mainEng);
  // 先恢复可用的工具，让它能接下这次新停用的职位；仍是自动停用但原因变了（如 missing → signed-out）时同步更新。
  for (const key of optional) {
    const state = engines[key].state;
    if (state === 'ready' && off[key]?.auto) engineOn(key, { auto: true });
    else if (off[key]?.auto && ['missing', 'signed-out'].includes(state) && off[key].auto !== state) {
      updateAutoOffReason(key, state);
    }
  }
  const candidates = optional.filter((key) => !off[key] && ['missing', 'signed-out'].includes(engines[key].state));
  if (!candidates.length) return;
  // 包括升级前、轮换到旧文件里的手动启用和成功外派。自动启用有 auto 标记。
  const events = historyEvents();
  const jobs = C.readJobs();
  for (const key of candidates) {
    if (events.some((e) => e.event === 'engine-on' && !e.auto && e.engine === key)) continue;
    if (jobs.some((j) => j.kind === key && j.status === 'done') ||
        events.some((e) => e.event === 'return' && e.kind === key && e.status === 'done')) continue;
    engineOff(key, { auto: engines[key].state });
  }
}

function readData() {
  const data = C.readJSON(FILE, null);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

function updateData(fn) {
  C.ensureDirs();
  return C.withLock(FILE, () => {
    const next = fn(readData());
    C.writeJSON(FILE, next);
    return next;
  }, { busy: '引导状态正忙，稍后再试' });
}

function fileListSig(dir, match) {
  let names;
  try {
    names = fs.readdirSync(dir).filter(match).sort();
  } catch {
    return { files: [], sig: '' };
  }
  const files = [];
  const parts = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      files.push({ name, file });
      parts.push(`${name}\0${st.size}\0${st.mtimeMs}`);
    } catch {}
  }
  return { files, sig: parts.join('\n') };
}

function eventFileHasProjectSession(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('"project"')) continue;
    try {
      const e = JSON.parse(trimmed);
      if (e?.project && isSessionEvent(e)) return true;
    } catch {}
  }
  return false;
}

// 缓存「没聊过」的结论：只有会话目录或事件文件（文件名、大小、修改时间）变化时才重查，不排序。
function hasTalked() {
  const sessions = fileListSig(C.SESSIONS, (name) => name.endsWith('.json'));
  const events = fileListSig(C.STATE, isEventFile);
  const sig = `${sessions.sig}\0\0${events.sig}`;
  if (noTalkSig === sig) return false;
  for (const { file } of sessions.files) {
    if (C.readJSON(file)?.project) {
      noTalkSig = null;
      return true;
    }
  }
  // 优先扫最新的 events.jsonl，减少读旧轮换文件。
  const ordered = [...events.files].sort((a, b) => (b.name === 'events.jsonl') - (a.name === 'events.jsonl'));
  for (const { file } of ordered) {
    if (eventFileHasProjectSession(file)) {
      noTalkSig = null;
      return true;
    }
  }
  noTalkSig = sig;
  return false;
}

export function setupEngines(data = readData()) {
  const obj = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  return Object.fromEntries(ENGINE_IDS.map((key) => {
    const raw = obj.engines?.[key];
    const version = typeof raw?.version === 'string' ? raw.version : '';
    const checkedAt = typeof raw?.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0;
    const state = checking ? 'checking' : STORED_STATES.has(raw?.state) ? raw.state : 'unknown';
    return [key, result(key, state, version, checkedAt)];
  }));
}

export function getSetup(projects = C.listProjects()) {
  let data = readData();
  // 带项目名的对话本身就证明曾经有项目，包括已归档、后来被删除的项目。
  if (!data.done && hasTalked()) {
    data = updateData((cur) => ({ ...cur, done: true }));
  }
  const engines = setupEngines(data);
  const mainEng = C.mainEngine();
  const done = !!data.done;
  // 第 1 步键名留着 claude 兼容前端；项目经理换到别家时按那家算
  const steps = { claude: engines[mainEng].state === 'ready', project: projects.length > 0, talk: done };
  return { engines, steps, done, dismissed: !!data.dismissed, tips: Array.isArray(data.tips) ? data.tips : [] };
}

export function checkSetup({ timeout = TIMEOUT } = {}) {
  if (checking) return checking;
  const cfg = C.loadConfig();
  checking = Promise.all(ENGINE_IDS.map((key) => checkEngine(key, cfg, timeout)))
    .then((entries) => {
      const engines = Object.fromEntries(entries);
      applyAvailability(engines);
      // 检查期间页面可能改了提示或引导，对最新状态只更新检查结果。
      updateData((cur) => ({ ...cur, engines }));
    })
    .finally(() => { checking = null; })
    .then(() => getSetup());
  return checking;
}

export function setupCheckDue(now = Date.now()) {
  const data = readData();
  if (checking || !data.engines || typeof data.engines !== 'object' || Array.isArray(data.engines)) return false;
  const engines = setupEngines(data);
  return ENGINE_IDS.some((key) => engines[key].state !== 'ready') &&
    now - Math.max(...ENGINE_IDS.map((key) => engines[key].checkedAt)) > 10 * 60000;
}

export function dismissSetup(dismissed) {
  if (typeof dismissed !== 'boolean') throw Object.assign(new Error('请指定是否收起引导'), { status: 400 });
  updateData((cur) => ({ ...cur, dismissed }));
  return getSetup();
}

export function updateTips(body) {
  const reset = body?.reset === true;
  const id = body?.id;
  if (!reset && (typeof id !== 'string' || !/^[a-z0-9-]{1,32}$/.test(id))) {
    throw Object.assign(new Error('小提示编号不对'), { status: 400 });
  }
  updateData((data) => {
    if (reset) return { ...data, tips: [] };
    const tips = Array.isArray(data.tips) ? data.tips : [];
    if (tips.includes(id)) return data;
    if (tips.length >= 50) throw Object.assign(new Error('最多记住 50 个小提示'), { status: 400 });
    return { ...data, tips: [...tips, id] };
  });
  return getSetup();
}

export function formatSetup({ engines }) {
  return ENGINE_IDS.map((key) => {
    const { version, fix } = engines[key];
    const line = fix ? fix.text : `${C.ENGINE_NAME[key]} 已登录`;
    return line + (version ? `（${version}）` : '') + (fix ? `\n  ${fix.command}` : '');
  }).join('\n');
}

// 官方的打开链接，见帮助中心「Open Claude Desktop with a link」：带上文件夹和第一句话，Claude 会弹窗请用户确认文件夹。
// 不用 claude --desktop：它必须在真终端里运行，后台调用一律报错退出。
export function claudeLink(dir, prompt = '') {
  const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const base = `claude://code/new?folder=${enc(dir)}`;
  const full = prompt ? `${base}&q=${enc(prompt)}` : base;
  // Windows 打开链接最长约 2000 个字符，放不下就不带第一句话，文件夹一定要带对
  return full.length <= 2000 ? full : base;
}

export async function openClaude({ dir, missing }, { prompt, open = openUrl } = {}) {
  if (missing || !fs.existsSync(dir)) return { error: '找不到项目文件夹', dir };
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  if (await open(claudeLink(dir, text))) return { ok: true };
  return { error: '没找到 Claude 桌面软件，先下载安装', url: 'https://claude.ai/download', dir };
}
