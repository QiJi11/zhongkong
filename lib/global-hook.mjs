// 全局钩子入口：装在 ~/.claude/settings.json（lib/global-hooks.mjs）、~/.codex/hooks.json 或 ~/.gemini/config/hooks.json（lib/agent-hooks.mjs）。
// 用法：node lib/global-hook.mjs <start|prompt|stop|end|permission|idle|compact> [--engine claude|codex|gemini]
// - Claude Code 的 SessionStart：对话目录是还没接上的新文件夹（Auto.matchAutoCandidate 认得、项目设置里还没有中控钩子）时，
//   自动接上，把对话号记进 state/autolinked/，再照常跑一遍 zk hook start；
// - Claude Code 的其他事件：只有对话号在 state/autolinked/ 里的才交给 zk hook 处理，其余查一次文件就退出。
// - Codex / Antigravity：只有这家正是现在的项目经理时才转交 zk hook（是否已登记项目由 zk hook 判）。
// 这个对话的事件只由这里记，项目钩子见到 autolinked 里的对话号会直接退出，不会记两遍。
// 必须快、绝不打断用户的对话：最外层只用 fs / path，确定要处理了才加载重模块；任何异常都吞掉，退出码 0，出错时什么都不打。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LIB = path.dirname(fileURLToPath(import.meta.url));
const ZK_HOME = path.resolve(LIB, '..');
const STATE = path.join(ZK_HOME, 'state');
const AUTOLINKED = path.join(STATE, 'autolinked');
const EVENTS = new Set(['start', 'prompt', 'stop', 'end', 'permission', 'idle', 'compact']);

function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

// 只取要用的两项，合并方式和 core.mjs 的 loadConfig 一样（默认 ← detected.json ← config.json ← state/settings.json）
export function lightConfig(root) {
  const detected = obj(readJSON(path.join(STATE, 'detected.json')));
  const user = obj(readJSON(path.join(ZK_HOME, 'config.json')));
  const settings = obj(readJSON(path.join(STATE, 'settings.json')));
  return {
    projects: { roots: [root], ignore: [], ...obj(detected.projects), ...obj(user.projects), ...obj(settings.projects) },
    globalHooks: { enabled: true, ...obj(detected.globalHooks), ...obj(user.globalHooks), ...obj(settings.globalHooks) },
  };
}

// 认项目钩子：顶部不加载其他中控模块，这里直接认新（args）旧（字符串）两种写法
function isProjectHookEntry(h) {
  if (!h || typeof h !== 'object') return false;
  if (Array.isArray(h.args) && h.args.length >= 2 && h.args[1] === 'hook') {
    return /(?:^|[\\/])lib[\\/]zk\.mjs$/i.test(String(h.args[0] || ''));
  }
  if (typeof h.command !== 'string') return false;
  const zk = path.join(ZK_HOME, 'bin', 'zk');
  return h.command.includes(zk) || /(?:^|['"\s\\/])(?:bin[\\/]zk|lib[\\/]zk\.mjs)['"]?\s+hook\b/i.test(h.command);
}

// 项目设置里已经有中控的钩子：已经接上了，由项目钩子负责
function linkedByProjectHooks(dir) {
  const hooks = obj(readJSON(path.join(dir, '.claude', 'settings.local.json'))?.hooks);
  return Object.values(hooks).some((list) => (Array.isArray(list) ? list : []).some((m) =>
    (Array.isArray(m?.hooks) ? m.hooks : []).some(isProjectHookEntry)));
}

function parseCli(argv) {
  const event = argv[0];
  let engine = 'claude';
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--engine' && argv[i + 1]) {
      engine = String(argv[++i]).trim().toLowerCase();
    } else if (typeof argv[i] === 'string' && argv[i].startsWith('--engine=')) {
      engine = argv[i].slice('--engine='.length).trim().toLowerCase();
    }
  }
  if (engine === 'antigravity') engine = 'gemini';
  if (!['claude', 'codex', 'gemini'].includes(engine)) engine = 'claude';
  return { event, engine };
}

function lightMainEngine() {
  const roles = readJSON(path.join(ZK_HOME, 'roles.json'));
  if (Array.isArray(roles)) {
    const main = roles.find((r) => r && r.main);
    if (main && ['claude', 'codex', 'gemini'].includes(main.engine)) return main.engine;
  }
  const sw = readJSON(path.join(STATE, 'main-switch.json'));
  if (sw && ['claude', 'codex', 'gemini'].includes(sw.engine)) return sw.engine;
  return 'claude';
}

// 交给 zk hook 之前刷新名单记录的修改时间：7 天清理按「最后一次有事件」算，开了很久的第一个对话不会被清掉
async function handOver(event, input, mark, engine = 'claude') {
  if (mark) {
    try {
      const now = new Date();
      fs.utimesSync(mark, now, now);
    } catch {}
  }
  const Z = await import('./zk.mjs');
  await Z.hook(event, { input, global: true, engine });
}

async function run(event, engine = 'claude') {
  if (process.env.ZK_JOB || process.env.ZK_MEETING || process.env.ZK_BACKGROUND || !EVENTS.has(event)) return;
  let input = {};
  try {
    const raw = fs.readFileSync(0, 'utf8');
    if (raw.trim()) input = obj(JSON.parse(raw));
  } catch {}
  if (engine === 'codex' || engine === 'gemini') {
    if (lightMainEngine() !== engine) return;
    const rawSession = input.session_id || input.thread_id || input.conversation_id || input.conversationId || '';
    if (!String(rawSession).replace(/[^\w-]/g, '')) return;
    return handOver(event, input, null, engine);
  }
  const session = String(input.session_id || '').replace(/[^\w-]/g, '');
  if (!session) return;
  const { statePath } = await import('./platform.mjs');
  const mark = statePath(AUTOLINKED, session);
  const marked = fs.existsSync(mark);

  if (event !== 'start') {
    if (!marked) return;
    if (lightConfig(ZK_HOME).globalHooks.enabled === false) return;
    return handOver(event, input, mark, 'claude');
  }

  // SessionStart：第一个对话恢复、压缩后再开始时也由这里接着管
  if (process.env.ZK_PROJECT) return;
  const Auto = await import('./auto-project.mjs');
  const root = Auto.deriveRoot(ZK_HOME);
  const cfg = lightConfig(root);
  if (cfg.globalHooks.enabled === false) return;
  if (marked) return handOver(event, input, mark, 'claude');

  const dir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const cand = Auto.matchAutoCandidate(dir, { cfg, defaultRoot: root, zkHome: ZK_HOME });
  if (!cand || linkedByProjectHooks(cand.dir)) return;

  const C = await import('./core.mjs');
  // 完整配置判断不接、或者注册没成，就不接管（注册表正忙时会抛错，由外层吞掉，同样不接管）
  const res = C.autoRegisterProject(dir);
  if (!res?.project) return;
  fs.mkdirSync(AUTOLINKED, { recursive: true });
  fs.writeFileSync(mark, String(Date.now()));
  try {
    const { pruneAutolinked } = await import('./global-hooks.mjs');
    pruneAutolinked({ zkHome: ZK_HOME });
  } catch {}
  return handOver(event, input, mark, 'claude');
}

const SELF = fileURLToPath(import.meta.url);
function isMain() {
  try {
    const real = fs.realpathSync.native || fs.realpathSync;
    if (!process.argv[1] || !fs.existsSync(process.argv[1])) return false;
    const a = real(process.argv[1]);
    const b = real(SELF);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isMain()) {
  const quit = () => process.exit(0);
  process.on('uncaughtException', quit);
  process.on('unhandledRejection', quit);
  const { event, engine } = parseCli(process.argv.slice(2));
  run(event, engine)
    .catch(() => {})
    .finally(quit);
}
