// 全局钩子：装在 ~/.claude/settings.json 里，任何文件夹开 Claude 对话都会跑 lib/global-hook.mjs。
// 用来让 General 下新建的文件夹第一个对话就能接上中控（项目自己的钩子要等对话开始后才写进去，这个对话用不上）。
// 合并规则和 core.mjs 的 writeProjectSettings 一样：用户自己的设置和别人的钩子原样留着，中控自己的换成最新的、只有一份。
// 这里只用 fs / os / path，不加载 core.mjs，后台和命令行都能直接用。
import { hookNodeCommand, platformName, realPath, renameRetry, samePath, statePath, userHome } from './platform.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ZK_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 认中控全局钩子的固定标记：命令里带这一段的就是中控的（目录搬了也认得出）
export const GLOBAL_HOOK_MARK = 'ZK_GLOBAL_HOOK=1';
export const AUTOLINKED_MAX_AGE_MS = 7 * 86400000;

// [Claude Code 事件, matcher, 入口参数]。不注册 PostToolUse：每次用工具都会触发，全机器所有对话都要多起一个 node
export const GLOBAL_HOOKS = [
  ['SessionStart', null, 'start'],
  ['UserPromptSubmit', null, 'prompt'],
  ['Stop', null, 'stop'],
  ['SessionEnd', null, 'end'],
  ['Notification', 'permission_prompt', 'permission'],
  ['Notification', 'idle_prompt', 'idle'],
  ['PreCompact', null, 'compact'],
];

export const defaultSettingsFile = () => path.join(userHome(), '.claude', 'settings.json');

// 这份中控本身是不是隔离副本（<仓库>/.zk-worktrees/<单号>）：副本里不能装全局钩子，不然全局钩子会指到副本。
// 只看上一级目录名：测试的临时中控放在副本里面更深的地方，不算
export const isWorktreeHome = (zkHome = ZK_HOME) => samePath(path.basename(path.dirname(path.resolve(zkHome))), '.zk-worktrees');

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
// 新旧两种写法都认：Unix 命令里带 GLOBAL_HOOK_MARK，Windows 的 args[0] 指向 lib/global-hook.mjs
export function isGlobalHook(h) {
  if (!h || typeof h !== 'object') return false;
  if (typeof h.command === 'string' && h.command.includes(GLOBAL_HOOK_MARK)) return true;
  if (Array.isArray(h.args) && h.args.length >= 1) {
    return /(?:^|[\\/])lib[\\/]global-hook\.mjs$/i.test(String(h.args[0] || ''));
  }
  return false;
}
const isMine = isGlobalHook;

// 钩子命令：桌面软件里 PATH 可能没有 Homebrew 装的 node，补在后面；中控目录搬走或删了时也不报错、不打断对话
export function globalHookCommand(arg, zkHome = ZK_HOME) {
  const p = String(zkHome).includes('\\') ? path.win32 : path.posix;
  const entry = p.join(zkHome, 'lib', 'global-hook.mjs');
  return `${GLOBAL_HOOK_MARK} PATH="$PATH:/opt/homebrew/bin:/usr/local/bin" node ${shQuote(entry)} ${arg} 2>/dev/null || true`;
}

// 单条全局钩子：Windows 走 args 写法（不经过 shell，带 onFailure: 'continue'，目录搬走或删掉也不打断对话）；Mac/Linux 保持原样
export function globalHookEntry(arg, { zkHome = ZK_HOME, platform, nodePath = process.execPath } = {}) {
  if (platformName(platform) === 'win') {
    const entry = path.win32.join(zkHome, 'lib', 'global-hook.mjs');
    return { type: 'command', command: hookNodeCommand(nodePath), args: [entry, arg], timeout: 10, onFailure: 'continue' };
  }
  return { type: 'command', command: globalHookCommand(arg, zkHome), timeout: 10 };
}

// 读设置：不存在返回 {}；解析不了或不是对象返回 { warning }，调用方据此不动文件
function readSettings(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { data: {}, exists: false };
    return { warning: `读不了 ${file}（${e.code || e.message}），没有改它` };
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { warning: `${file} 不是有效的 JSON，没有改它；修好后重开中控或运行 zk hooks install-global` };
  }
  if (!isPlainObject(data)) return { warning: `${file} 的内容不是一个设置对象，没有改它` };
  if (data.hooks !== undefined && !isPlainObject(data.hooks)) return { warning: `${file} 里的 hooks 格式不对，没有改它` };
  return { data, exists: true };
}

// 原子写：先写同目录的临时文件再 rename。设置文件是符号链接时写到它指向的文件，不把链接换成普通文件
function writeSettingsAtomic(file, data) {
  let target = file;
  try {
    target = realPath(file);
  } catch {}
  fs.mkdirSync(path.dirname(target), { recursive: true });
  let mode;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch {}
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', mode ? { mode } : undefined);
    renameRetry(tmp, target);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// 去掉中控的全局钩子：没有中控钩子的分组和事件原样保留（同一个对象）
function withoutMine(hooks) {
  const out = {};
  let removed = false;
  for (const [ev, list] of Object.entries(hooks || {})) {
    if (!Array.isArray(list)) {
      out[ev] = list;
      continue;
    }
    const kept = [];
    let touched = false;
    for (const m of list) {
      const inner = Array.isArray(m?.hooks) ? m.hooks : null;
      if (!inner || !inner.some(isMine)) {
        kept.push(m);
        continue;
      }
      touched = true;
      const rest = inner.filter((h) => !isMine(h));
      if (rest.length) kept.push({ ...m, hooks: rest });
    }
    if (touched) removed = true;
    if (kept.length || !touched) out[ev] = touched ? kept : list;
  }
  return { hooks: out, removed };
}

// 往设置里合并写入中控的全局钩子。返回 { file, changed, warning? }
export function installGlobalHooks({ settingsFile = defaultSettingsFile(), zkHome = ZK_HOME, platform, nodePath } = {}) {
  const file = settingsFile;
  const cur = readSettings(file);
  if (cur.warning) return { file, changed: false, warning: cur.warning };
  const { hooks } = withoutMine(cur.data.hooks);
  for (const [ev, matcher, arg] of GLOBAL_HOOKS) {
    const entry = { hooks: [globalHookEntry(arg, { zkHome, platform, nodePath })] };
    if (matcher) entry.matcher = matcher;
    if (!Array.isArray(hooks[ev])) hooks[ev] = [];
    else hooks[ev] = [...hooks[ev]];
    hooks[ev].push(entry);
  }
  const next = { ...cur.data, hooks };
  if (cur.exists && JSON.stringify(next) === JSON.stringify(cur.data)) return { file, changed: false };
  writeSettingsAtomic(file, next);
  return { file, changed: true };
}

// 去掉中控的全局钩子，用户自己的设置和别人的钩子留着。返回 { file, changed, warning? }
export function removeGlobalHooks({ settingsFile = defaultSettingsFile() } = {}) {
  const file = settingsFile;
  const cur = readSettings(file);
  if (cur.warning) return { file, changed: false, warning: cur.warning };
  if (!cur.exists || !cur.data.hooks) return { file, changed: false };
  const { hooks, removed } = withoutMine(cur.data.hooks);
  if (!removed) return { file, changed: false };
  const next = { ...cur.data, hooks };
  if (!Object.keys(hooks).length) delete next.hooks;
  writeSettingsAtomic(file, next);
  return { file, changed: true };
}

// 按设置项 globalHooks.enabled 装上或去掉（中控启动时调）
export function syncGlobalHooks({ enabled = true, settingsFile = defaultSettingsFile(), zkHome = ZK_HOME, platform, nodePath } = {}) {
  return enabled === false ? removeGlobalHooks({ settingsFile }) : installGlobalHooks({ settingsFile, zkHome, platform, nodePath });
}

// ---------- 由全局钩子接上的对话名单（state/autolinked/<对话号>） ----------
export const autolinkedDir = (zkHome = ZK_HOME) => path.join(zkHome, 'state', 'autolinked');
export const cleanSessionId = (s) => String(s || '').replace(/[^\w-]/g, '') || null;

export function autolinkedFile(session, zkHome = ZK_HOME) {
  const id = cleanSessionId(session);
  return id ? statePath(autolinkedDir(zkHome), id) : null;
}

// 清掉 7 天没有事件的记录（全局钩子每次转交事件都会刷新记录的修改时间，所以按修改时间算就是按最后一次有事件算）。返回删了几条
export function pruneAutolinked({ zkHome = ZK_HOME, maxAgeMs = AUTOLINKED_MAX_AGE_MS, now = Date.now() } = {}) {
  const dir = autolinkedDir(zkHome);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let n = 0;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > maxAgeMs) {
        fs.rmSync(file, { force: true });
        n++;
      }
    } catch {}
  }
  return n;
}
