// 新文件夹自动接上与两层布局（项目/、本体/）支持：
// - 项目根目录按 config.projects.roots 查找（默认 General）；根下若有「项目/」子目录，它下面的一层也算项目根目录；
// - 「本体/」下的文件夹不自动注册，中控仓库自己除外（照旧是一个项目）；
// - 自动注册的项目记在 state/projects.json，不改动或移动用户的文件夹。
import { insidePath, pathKey, realPath, renameRetry, samePath, userHome } from './platform.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const PROJECTS_SUBDIR = '项目';
export const CORE_SUBDIR = '本体';
export const CONTAINER_DIRS = new Set([PROJECTS_SUBDIR, CORE_SUBDIR]);
// 隔离副本所在的目录名（和 core.mjs 的 WORKTREE_DIR 一样）：在副本里开的对话不自动接上任何项目
export const WORKTREE_DIR = '.zk-worktrees';
const inWorktree = (base, real) => path.relative(base, real).split(path.sep).some((part) => samePath(part, WORKTREE_DIR));

export function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return userHome();
  if (s.startsWith('~/') || s.startsWith('~' + path.sep)) return path.join(userHome(), s.slice(2));
  return s;
}

export function realOr(dir) {
  try {
    return realPath(dir);
  } catch {
    return path.resolve(dir);
  }
}

export function isInsideOrSame(parent, child) {
  return samePath(parent, child) || insidePath(child, parent);
}

export function isStrictlyInside(parent, child) {
  return insidePath(child, parent);
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// 中控放在「本体/」下时，总文件夹 General 是「本体/」的上一级；平铺布局时就是中控仓库的上一级
export function deriveRoot(zkHome) {
  const parent = path.resolve(zkHome, '..');
  return path.basename(parent) === CORE_SUBDIR ? path.resolve(parent, '..') : parent;
}

export function cleanAutoName(base) {
  return String(base || '').replace(/^[_.]+/, '') || 'zhongkong';
}

// 解析配置里的项目根目录（保持顺序、去重）；未配或为空时默认用 defaultRoot（General）
export function configuredRoots(cfg, defaultRoot) {
  const raw = Array.isArray(cfg?.projects?.roots) ? cfg.projects.roots : [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const expanded = expandHome(item);
    if (!expanded) continue;
    const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(defaultRoot, expanded);
    const key = realOr(abs);
    if (seen.has(pathKey(key))) continue;
    seen.add(pathKey(key));
    out.push(abs);
  }
  if (!out.length && defaultRoot) out.push(path.resolve(defaultRoot));
  return out;
}

// 展开成搜索容器列表：每个根若存在「项目/」子目录，先放「项目/」（更深一层），再放该根本身
export function scanRoots(cfg, defaultRoot) {
  const out = [];
  const seen = new Set();
  const add = (base, root, kind) => {
    const key = realOr(base);
    if (seen.has(pathKey(key))) return;
    seen.add(pathKey(key));
    out.push({ base: key, root, kind });
  };
  for (const r of configuredRoots(cfg, defaultRoot)) {
    const rootReal = realOr(r);
    const sub = path.join(rootReal, PROJECTS_SUBDIR);
    if (isDir(sub)) add(sub, rootReal, 'projects');
    add(rootReal, rootReal, 'root');
  }
  return out;
}

// 是否是中控仓库本身（或其内部目录）
export function isSelfZkHome(dir, zkHome) {
  if (!dir || !zkHome) return false;
  return isInsideOrSame(realOr(zkHome), realOr(dir));
}

// 是否位于任意根目录的「本体/」里面（包括「本体/」本身）
export function isInCoreDir(dir, cfg, defaultRoot) {
  if (!dir) return false;
  const real = realOr(dir);
  for (const r of configuredRoots(cfg, defaultRoot)) {
    const coreDir = realOr(path.join(realOr(r), CORE_SUBDIR));
    if (isInsideOrSame(coreDir, real)) return true;
  }
  return false;
}

// 是否命中 config.projects.ignore（支持文件夹名、相对根目录的路径、绝对路径）
export function isIgnoredDir(dir, name, cfg, defaultRoot) {
  const list = Array.isArray(cfg?.projects?.ignore) ? cfg.projects.ignore : [];
  if (!list.length) return false;
  const real = realOr(dir);
  const roots = [...new Set([...configuredRoots(cfg, defaultRoot), ...(defaultRoot ? [defaultRoot] : [])].map(realOr))];
  for (const raw of list) {
    const s = String(raw || '').trim();
    if (!s) continue;
    const norm = s.length > 1 && !/^[a-zA-Z]:[\\/]+$/.test(s) ? s.replace(/[\\/]+$/, '') : s;
    if (name && samePath(norm, name)) return true;
    if (norm.startsWith('~') || path.isAbsolute(norm)) {
      const target = realOr(expandHome(norm));
      if (isInsideOrSame(target, real)) return true;
      continue;
    }
    for (const r of roots) {
      const target = realOr(path.resolve(r, norm));
      if (isInsideOrSame(target, real)) return true;
      const inProj = realOr(path.resolve(r, PROJECTS_SUBDIR, norm));
      if (isInsideOrSame(inProj, real)) return true;
    }
  }
  return false;
}

// 判断对话目录是否满足自动注册的路径与过滤规则；满足返回 { dir, name, isZkHome }，否则 null
export function matchAutoCandidate(dir, { cfg, defaultRoot, zkHome }) {
  if (!dir || !isDir(dir)) return null;
  const real = realOr(dir);

  // 中控仓库自己：即便放在「本体/」下或以 _ 开头，也照旧允许作为项目
  if (isSelfZkHome(real, zkHome)) {
    const zkReal = realOr(zkHome);
    if (inWorktree(zkReal, real)) return null;
    const roots = [...configuredRoots(cfg, defaultRoot), ...(defaultRoot ? [defaultRoot] : [])].map(realOr);
    if (!roots.some((r) => isStrictlyInside(r, zkReal))) return null;
    const rawName = path.basename(zkReal);
    const name = cleanAutoName(rawName);
    if (isIgnoredDir(zkReal, rawName, cfg, defaultRoot) || isIgnoredDir(zkReal, name, cfg, defaultRoot)) return null;
    return { dir: zkReal, name, isZkHome: true };
  }

  // 「本体/」下面除中控仓库自己外，一律不自动注册
  if (isInCoreDir(real, cfg, defaultRoot)) return null;

  // 当前对话目录本身是隐藏文件夹（如 .claude、.git）时不触发
  if (path.basename(real).startsWith('.')) return null;

  for (const { base, kind } of scanRoots(cfg, defaultRoot)) {
    if (!isStrictlyInside(base, real)) continue;
    const rel = path.relative(base, real);
    const top = rel.split(path.sep)[0];
    if (!top) continue;
    if (top.startsWith('.')) return null;
    if (kind === 'root' && CONTAINER_DIRS.has(top)) continue;
    if (top.startsWith('_')) return null;
    const projDir = realOr(path.join(base, top));
    if (!isDir(projDir)) return null;
    if (inWorktree(projDir, real)) return null;
    if (isIgnoredDir(projDir, top, cfg, defaultRoot)) return null;
    return { dir: projDir, name: top, isZkHome: false };
  }

  return null;
}

// ---------- 自动注册表（state/projects.json） ----------
export const registryFile = (stateDir) => path.join(stateDir, 'projects.json');

export function readRegistry(stateDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(registryFile(stateDir), 'utf8'));
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.projects) ? raw.projects : [];
    return list.filter((r) => r && typeof r.name === 'string' && r.name && typeof r.dir === 'string' && r.dir);
  } catch {
    return [];
  }
}

export function writeRegistry(stateDir, list) {
  const file = registryFile(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ projects: list }, null, 2));
    renameRetry(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function removeFromRegistry(stateDir, predicate, withLock) {
  const file = registryFile(stateDir);
  if (!fs.existsSync(file)) return false;
  return withLock(
    file,
    () => {
      const list = readRegistry(stateDir);
      const next = list.filter((r) => !predicate(r));
      if (next.length === list.length) return false;
      writeRegistry(stateDir, next);
      return true;
    },
    { busy: '项目注册表正忙，稍后再试' },
  );
}

export function uniqueProjectName(baseName, existingNames) {
  if (!existingNames.has(baseName)) return baseName;
  for (let i = 2; ; i++) {
    const candidate = `${baseName}-${i}`;
    if (!existingNames.has(candidate)) return candidate;
  }
}

// 这个目录是否已经是正式注册过的项目（目录内有 .zhongkong.json、在注册表里、或已被 link / code 指向），
// 或者是项目列表里已有的老项目（General 下平铺、没有 .zhongkong.json 的）。
// inUse(p) 用来区分「早就在用的老项目」和「刚在 General 下新建的文件夹」：两者都会出现在项目列表里，
// 只有前者算已注册；不传时项目列表里有就算
export function isRegisteredProject(projDir, { projects, stateDir, projectMeta, inUse }) {
  const real = realOr(projDir);
  if (fs.existsSync(path.join(real, projectMeta))) return true;
  if (readRegistry(stateDir).some((r) => samePath(realOr(r.dir), real))) return true;
  for (const p of projects || []) {
    if (p.missing) continue;
    if (p.linked && samePath(realOr(p.dir), real)) return true;
    if (p.code && samePath(realOr(path.resolve(p.dir, p.code)), real)) return true;
    if (samePath(realOr(p.dir), real) && (!inUse || inUse(p))) return true;
  }
  return false;
}

// 扫描所有已知项目：
// 1. General（root）下的平铺项目（排除 .、_、项目、本体、ignore，兼容已有平铺项目）；
// 2. 项目/ 与额外 roots 下带 .zhongkong.json 的项目；
// 3. state/projects.json 里自动注册的项目（存在磁盘上且不在 ignore 里）。
export function discoverProjects({ cfg, root, stateDir, projectMeta, readJSON }) {
  const out = [];
  const byName = new Map();
  const byRealDir = new Map();
  const rootReal = realOr(root);

  function addEntry(name, home, meta, { fromRegistry = false, auto = false } = {}) {
    const link = typeof meta.link === 'string' && path.isAbsolute(meta.link) ? meta.link : null;
    const dir = link || home;
    const real = realOr(dir);
    const existingByDir = byRealDir.get(pathKey(real));
    if (existingByDir) {
      if (fromRegistry) {
        if (auto && !existingByDir.auto) existingByDir.auto = true;
        if (!existingByDir.created && meta.created) existingByDir.created = meta.created;
      }
      return;
    }
    if (byName.has(name)) return;
    const item = {
      name,
      dir,
      ...(link ? { home, linked: true, ...(fs.existsSync(link) ? {} : { missing: true }) } : {}),
      ...(auto ? { auto: true } : {}),
      type: meta.type || null,
      desc: meta.desc || '',
      created: meta.created || null,
      ...(meta.code ? { code: String(meta.code) } : {}),
    };
    out.push(item);
    byName.set(name, item);
    byRealDir.set(pathKey(real), item);
  }

  // 1. General 直接子目录（平铺布局兼容）
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('_') || ent.name.startsWith('.') || CONTAINER_DIRS.has(ent.name)) continue;
      const home = path.join(root, ent.name);
      if (isIgnoredDir(home, ent.name, cfg, root)) continue;
      const meta = readJSON(path.join(home, projectMeta), {}) || {};
      addEntry(ent.name, home, meta);
    }
  } catch {}

  // 2. 项目/ 子目录和其他 roots 下已有 .zhongkong.json 的项目
  for (const { base, kind } of scanRoots(cfg, root)) {
    if (kind === 'root' && samePath(base, rootReal)) continue;
    let ents;
    try {
      ents = fs.readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
      if (kind === 'root' && CONTAINER_DIRS.has(ent.name)) continue;
      const home = path.join(base, ent.name);
      if (isIgnoredDir(home, ent.name, cfg, root)) continue;
      const metaFile = path.join(home, projectMeta);
      if (!fs.existsSync(metaFile)) continue;
      const meta = readJSON(metaFile, {}) || {};
      addEntry(ent.name, home, meta);
    }
  }

  // 3. state/projects.json 里自动注册的项目
  for (const rec of readRegistry(stateDir)) {
    if (!isDir(rec.dir)) continue;
    if (isIgnoredDir(rec.dir, rec.name, cfg, root)) continue;
    const meta = readJSON(path.join(rec.dir, projectMeta), {}) || {};
    addEntry(rec.name, rec.dir, { ...meta, created: meta.created || rec.created || null }, { fromRegistry: true, auto: rec.auto !== false });
  }

  out.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')) || a.name.localeCompare(b.name));
  return out;
}
