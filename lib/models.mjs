// 每家现在能用哪些模型，给职位页和中控自查用。
// Codex 问它自己（codex debug models：按登录的账号给出能用的目录），Gemini 问 agy models；
// Claude 没有列模型的命令，用一份固定的。目录缓存 12 小时，发现命令行版本变了或点「重新查一遍」时提前更新。
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import * as C from './core.mjs';

const FILE = () => path.join(C.STATE, 'models.json');
const FRESH_MS = 12 * 3600000;
const VERSION_CHECK_MS = 5 * 60000;

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
].map((m) => ({ ...m, efforts: CLAUDE_EFFORTS }));
// 查不到时 Codex 用的思考强度（和以前职位页写死的一样）
const CODEX_EFFORTS = ['medium', 'high', 'xhigh', 'ultra'];

// codex debug models 的 JSON：{ models: [{ slug, display_name, visibility, priority, supported_reasoning_levels: [{ effort }] }] }
// 只要 visibility 不是 hide 的（hide 的是它内部用的）
export function parseCodexModels(json) {
  const list = (Array.isArray(json) ? json : json?.models) || [];
  return list
    .filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => {
      const efforts = (m.supported_reasoning_levels || []).map((l) => (typeof l === 'string' ? l : l?.effort)).filter(Boolean);
      return { id: m.slug, label: m.display_name || m.slug, efforts: efforts.length ? efforts : CODEX_EFFORTS };
    });
}

// agy models：第一行是「Fetching…」，后面每行「模型号<Tab>名字」。只要 Gemini 自己的（它也列 Claude 和编排用的）
export function parseAgyModels(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const [id, label] = line.trim().split(/\t+/);
    if (!/^gemini-/.test(id || '') || /orchestrator/.test(id) || !label) continue;
    out.push({ id, label: label.trim().replace(/\s*\(([^)]+)\)$/, '（$1）') });
  }
  return out;
}

function run(cmd, args, timeout = 30000) {
  const env = { ...process.env, PATH: [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', process.env.PATH].join(':') };
  return new Promise((resolve) => {
    execFile(cmd, args, { env, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (err, out, errOut) =>
      resolve({ ok: !err, out: out || '', err: String(errOut || err?.message || '').trim() }));
  });
}

// 「codex-cli 0.173.0」「1.5.21」→ 版本号；查不到给 null
export const parseVersion = (text) => String(text || '').match(/\d+\.\d+\.\d+[\w.-]*/)?.[0] || null;

const commands = (cfg) => ({ codex: cfg.codex.command || 'codex', gemini: cfg.gemini.command || 'agy' });
const samePair = (a, b) => a?.codex === b?.codex && a?.gemini === b?.gemini;
const fresh = (cat) => Date.now() - cat?.at < FRESH_MS;

// 启动、定时自查和页面请求可能同时到达，共用同一次检查。改了命令路径后不能沿用旧结果。
let versionCheck;
function recentCheck(cmd) {
  if (samePair(versionCheck?.cmd, cmd) && Date.now() - versionCheck.at < VERSION_CHECK_MS) return versionCheck;
}

export function cliVersions(cfg = C.loadConfig(), { force = false } = {}) {
  const cmd = commands(cfg);
  const recent = recentCheck(cmd);
  if (recent && (!force || !recent.versions)) return recent.promise;
  const check = { cmd, at: Date.now() };
  check.promise = Promise.all([run(cmd.codex, ['--version'], 10000), run(cmd.gemini, ['--version'], 10000)]).then(([codex, gemini]) => {
    check.versions = { codex: codex.ok ? parseVersion(codex.out) : null, gemini: gemini.ok ? parseVersion(gemini.out) : null };
    return check.versions;
  });
  versionCheck = check;
  return check.promise;
}

// 同步自查只用已核实的版本，不等待命令，也不把两个未知版本当成相同。
export function isModelListCurrent(cat, engine, cfg) {
  const version = recentCheck(commands(cfg))?.versions?.[engine];
  return !!version && version === cat?.versions?.[engine] && fresh(cat);
}

const firstLine = (s) => String(s || '').split('\n').map((l) => l.trim()).find(Boolean)?.slice(0, 200) || '';

let inflight = null;
export function detectModels(cfg = C.loadConfig(), versions = cliVersions(cfg)) {
  inflight ||= (async () => {
    const cmd = commands(cfg);
    const [cx, ag, checked] = await Promise.all([run(cmd.codex, ['debug', 'models']), run(cmd.gemini, ['models']), versions]);
    let codex = [];
    try {
      if (cx.ok) codex = parseCodexModels(JSON.parse(cx.out));
    } catch {}
    const gemini = ag.ok ? parseAgyModels(ag.out) : [];
    const errors = {};
    if (!codex.length) errors.codex = firstLine(cx.err) || firstLine(cx.out) || '没查到';
    if (!gemini.length) errors.gemini = firstLine(ag.err) || firstLine(ag.out) || '没查到';
    const cat = { at: Date.now(), codex, gemini, errors, versions: checked };
    // 两家都失败时页面仍能看到本次错误，磁盘保留上次查到的目录和当时的版本。
    if (codex.length || gemini.length) {
      C.ensureDirs();
      C.writeJSON(FILE(), cat);
    }
    return cat;
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

export const cachedModels = () => C.readJSON(FILE(), null);

export async function ensureFreshModels({ cfg = C.loadConfig(), force = false } = {}) {
  const cat = cachedModels();
  const versions = cliVersions(cfg, { force });
  if (!force && fresh(cat) && samePair(cat.versions, await versions)) return cat;
  return detectModels(cfg, versions);
}

// 页面要的：每家一组 { models, detected, error?, cli, version }。查不到的那家用设置里的默认模型兜底，detected 为 false
export async function modelCatalog({ refresh = false } = {}) {
  const cfg = C.loadConfig();
  const cat = await ensureFreshModels({ cfg, force: refresh });
  const fallback = {
    codex: [...new Set([cfg.codex.write.model, cfg.codex.review.model])].map((id) => ({ id, label: id, efforts: CODEX_EFFORTS })),
    gemini: [...new Set([cfg.gemini.model, cfg.gemini.planModel].filter(Boolean))].map((id) => ({ id, label: id })),
  };
  const cmd = commands(cfg);
  const engine = (k) => ({
    ...(cat[k]?.length ? { models: cat[k], detected: true } : { models: fallback[k], detected: false, error: cat.errors?.[k] || '没查到' }),
    cli: path.basename(cmd[k]),
    version: cat.versions?.[k] || null,
  });
  return { at: cat.at, engines: { claude: { models: CLAUDE_MODELS, detected: false, fixed: true }, codex: engine('codex'), gemini: engine('gemini') } };
}

// 模型号 → 名字（页面上显示用），只读缓存，不去查
export function modelLabels() {
  const cat = cachedModels() || {};
  const out = {};
  for (const m of [...CLAUDE_MODELS, ...(cat.codex || []), ...(cat.gemini || [])]) out[m.id] = m.label;
  return out;
}
