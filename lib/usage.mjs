// 各家的额度：5 小时窗口和长窗口各用了多少、什么时候恢复。后台显示、派活前的预警和顶班都用这一份。
// Claude 的数由状态栏和定时采样写进 state/usage-claude.json；Codex 的数从它自己的会话记录里读；
// Gemini 的数由后台定时跑 `agy usage --json`（refreshGeminiUsage）写进 state/usage-gemini.json，平时只读这个文件。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile, killChild, modelEnv, platformName, platformWording, prepareModelCall, userHome, writeChildStdin } from './platform.mjs';
import * as C from './core.mjs';

// Claude：状态栏或定时探测更新这两个窗口；refreshClaudeUsage 最多每 5 分钟读一次（5 分钟内用缓存，过期再读）
const CLAUDE_FILE = () => path.join(C.STATE, 'usage-claude.json');
export const CLAUDE_USAGE_TTL = 5 * 60000;
const CLAUDE_PROBE_PROMPT = '只回答：好';
const CLAUDE_PROBE_REST_ARGS = ['--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config',
  '--settings', '{"disableAllHooks":true}', '--output-format', 'stream-json', '--verbose'];

export function claudeUsage() {
  const u = C.readJSON(CLAUDE_FILE(), null);
  if (!u?.rate_limits) return null;
  const win = (w) => (w && w.used_percentage != null ? { used: w.used_percentage, resetsAt: w.resets_at ? w.resets_at * 1000 : null } : null);
  return { updated: u.updated || u.t, short: win(u.rate_limits.five_hour), long: win(u.rate_limits.seven_day), shortLabel: '5 小时', longLabel: '7 天' };
}

export function parseClaudeProbe(text) {
  const normReset = (v) => (Number.isFinite(v) && v > 0 ? (v > 1e12 ? Math.floor(v / 1000) : v) : null);
  for (const line of String(text || '').trim().split(/\r?\n/).reverse()) {
    if (!line.startsWith('{')) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const windows = e?.type === 'rate_limit_event' && e.rate_limit_info?.unifiedWindows;
    if (!windows) continue;
    const valid = (w) => Number.isFinite(w?.utilization) && w.utilization >= 0 && w.utilization <= 1;
    const pct = (w) => (valid(w) ? Number((w.utilization * 100).toFixed(8)) : null);
    const five = pct(windows.five_hour);
    const seven = pct(windows.seven_day);
    if (five !== null || seven !== null) {
      return {
        five,
        seven,
        fiveResetsAt: normReset(windows.five_hour?.resetsAt),
        sevenResetsAt: normReset(windows.seven_day?.resetsAt),
      };
    }
  }
  return null;
}

let claudeRunning = null;
let claudeAttemptAt = 0;
// 读一次 Claude 额度：5 分钟内用缓存（state/usage-claude.json 的 updated 或最近一次尝试），过期再调探针；同一时间只跑一个
export function refreshClaudeUsage({ cfg = C.loadConfig(), timeout = 60000, maxAgeMs = CLAUDE_USAGE_TTL, now = Date.now(), force = false } = {}) {
  const raw = C.readJSON(CLAUDE_FILE(), null);
  const cached = claudeUsage();
  if (!force) {
    if (raw?.updated && now >= raw.updated && now - raw.updated < maxAgeMs && cached) return Promise.resolve(cached);
    if (claudeAttemptAt && now >= claudeAttemptAt && now - claudeAttemptAt < maxAgeMs) return Promise.resolve(cached);
  }
  if (claudeRunning) return claudeRunning;
  claudeAttemptAt = now;
  const cmd = cfg?.claude?.command || 'claude';
  C.ensureDirs();
  claudeRunning = new Promise((resolve) => {
    let child;
    let finished = false;
    let guard = null;
    const done = (stdout = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(guard);
      const parsed = parseClaudeProbe(stdout);
      if (parsed) {
        try {
          const file = CLAUDE_FILE();
          C.withLock(file, () => {
            const prev = C.readJSON(file, {}) || {};
            const rates = { ...(prev.rate_limits || {}) };
            for (const [k, pct, reset] of [
              ['five_hour', parsed.five, parsed.fiveResetsAt],
              ['seven_day', parsed.seven, parsed.sevenResetsAt],
            ]) {
              if (pct !== null) rates[k] = { ...(rates[k] || {}), used_percentage: pct, resets_at: reset };
            }
            C.writeJSON(file, { ...prev, updated: now, rate_limits: rates });
          });
        } catch {}
      }
      resolve(claudeUsage());
    };
    try {
      const { cmd: probeCmd, args: probeArgs, stdin } = prepareModelCall('claude', cmd, CLAUDE_PROBE_REST_ARGS, CLAUDE_PROBE_PROMPT);
      child = execFile(
        probeCmd,
        probeArgs,
        { cwd: C.STATE, timeout, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: C.workerEnv({ ZK_BACKGROUND: '1' }) },
        (_e, stdout) => done(stdout || _e?.stdout || ''),
      );
      writeChildStdin(child, stdin);
      guard = setTimeout(() => {
        try {
          killChild(child);
        } catch {}
        done('');
      }, timeout + 5000);
      guard.unref?.();
    } catch {
      done('');
    }
  }).finally(() => {
    claudeRunning = null;
  });
  return claudeRunning;
}
// Codex：它在本地会话记录里记的额度（token_count 事件里的 rate_limits）
let codexCache = { t: 0, v: null };
export function codexSessionsDir({ env = process.env, home = userHome() } = {}) {
  return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'sessions');
}
function codexRolloutFiles() {
  const base = codexSessionsDir();
  const files = [];
  const dirs = (d) => {
    try {
      return fs.readdirSync(d).filter((x) => /^\d+$/.test(x)).sort().reverse();
    } catch {
      return [];
    }
  };
  for (const y of dirs(base).slice(0, 2))
    for (const m of dirs(path.join(base, y)).slice(0, 2))
      for (const d of dirs(path.join(base, y, m)).slice(0, 3)) {
        const dir = path.join(base, y, m, d);
        try {
          for (const f of fs.readdirSync(dir))
            if (/^rollout-.*\.jsonl(\.zst)?$/.test(f)) files.push({ f: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs });
        } catch {}
      }
  return files.sort((a, b) => b.m - a.m).slice(0, 6);
}
function readRollout(file) {
  const raw = fs.readFileSync(file);
  if (!file.endsWith('.zst')) return raw.toString('utf8');
  // 新版 Codex 会把记录压缩成 .zst；较新的 Node 自带解压
  if (zlib.zstdDecompressSync) return zlib.zstdDecompressSync(raw).toString('utf8');
  return '';
}
export function codexUsage() {
  if (Date.now() - codexCache.t < 15000) return codexCache.v;
  let v = null;
  try {
    for (const { f, m } of codexRolloutFiles()) {
      const lines = readRollout(f).split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0 && !v; i--) {
        if (!lines[i].includes('rate_limits')) continue;
        try {
          const o = JSON.parse(lines[i]);
          const rl = o.payload?.rate_limits || o.rate_limits || o.msg?.rate_limits;
          if (rl?.primary || rl?.secondary) {
            const win = (w) => (w && w.used_percent != null ? { used: w.used_percent, resetsAt: w.resets_at ? w.resets_at * 1000 : null, minutes: w.window_minutes } : null);
            const label = (w, d) => (w?.window_minutes ? (w.window_minutes >= 1440 ? `${Math.round(w.window_minutes / 1440)} 天` : `${Math.round(w.window_minutes / 60)} 小时`) : d);
            v = {
              updated: o.timestamp ? new Date(o.timestamp).getTime() : m,
              short: win(rl.primary),
              long: win(rl.secondary),
              shortLabel: label(rl.primary, '5 小时'),
              longLabel: label(rl.secondary, '每周'),
            };
          }
        } catch {}
      }
      if (v) break;
    }
  } catch {}
  codexCache = { t: Date.now(), v };
  return v;
}

// Gemini：`agy usage --json` 很慢（约 3 秒），不能在接口和 zk 命令里同步跑。
// 后台定时调 refreshGeminiUsage 写 state/usage-gemini.json；geminiUsage 只读这个文件。
const GEMINI_FILE = () => path.join(C.STATE, 'usage-gemini.json');
const GEMINI_LABELS = { shortLabel: '5 小时', longLabel: '7 天' };

// 从 agy usage --json 的输出里取 Gemini 那一组的两个窗口；agy 自己的第三方模型（Claude and GPT models）不算。读不懂返回 null
export function parseGeminiUsage(text) {
  let o;
  const s = String(text || '');
  try {
    o = JSON.parse(s);
  } catch {
    // 前后夹了别的字（比如升级提示）时，取第一个 { 到最后一个 } 再试一次
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try {
      o = JSON.parse(s.slice(a, b + 1));
    } catch {
      return null;
    }
  }
  const groups = o?.command?.data?.groups || o?.data?.groups || o?.groups;
  if (!Array.isArray(groups)) return null;
  const buckets = [];
  for (const g of groups) {
    const isGemini = /gemini/i.test(String(g?.name || ''));
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) if (isGemini || /^gemini-/i.test(String(b?.id || ''))) buckets.push(b);
  }
  const win = (b) => {
    const left = Number(b?.remaining_fraction);
    if (!b || b.remaining_fraction == null || !Number.isFinite(left)) return null;
    const t = b.reset_time ? Date.parse(b.reset_time) : NaN;
    return { used: Math.min(100, Math.max(0, (1 - left) * 100)), resetsAt: Number.isFinite(t) && t > 0 ? t : null };
  };
  const pick = (re) => buckets.find((b) => re.test(String(b?.window || '')) || re.test(String(b?.id || '')));
  const short = win(pick(/5h|five/i));
  const long = win(pick(/week|7d/i));
  if (!short && !long) return null;
  return { short, long };
}

// 登录检查和额度提示共用。只有明确要求登录才算，认证服务超时、凭据读取失败等都不能据此停用。
function geminiSignedOut(out) {
  return /\b(?:not (?:logged|signed) in|not authenticated|unauthenticated|(?:login|sign[- ]?in|authentication) required|please (?:log|sign)[ -]?in|please run [`"']?agy login)\b|未登录|没有登录|请先登录/i.test(out);
}

// 失败原因写成用户看得懂的话
export function geminiError(e, out, platform = platformName()) {
  const w = platformWording(platform);
  if (e?.code === 'ENOENT') return `没装 ${C.ENGINE_NAME.gemini} 命令行（agy）`;
  if (e?.killed || e?.signal === 'SIGTERM' || e?.code === 'ETIMEDOUT') return '读额度超时，稍后自动重试';
  if (geminiSignedOut(out)) return `${C.ENGINE_NAME.gemini} 命令行没登录：在终端运行一次 ${w.agyLogin} 登录`;
  if (!e) return w.agyUpdate
    ? `读不懂 agy usage 的输出，可能要升级命令行（${w.agyUpdate}）`
    : `读不懂 agy usage 的输出，可能要升级 ${C.ENGINE_NAME.gemini} 命令行`;
  const first = String(out || e.message || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || String(e.message || e);
  return `读额度失败：${first.length > 80 ? first.slice(0, 80) + '…' : first}`;
}

let geminiRunning = null;
// 跑一次 agy usage --json，成功就写文件；失败保留上一次成功的数，另记 error 和 errorAt。同一时间只跑一个
export function refreshGeminiUsage({ cfg = C.loadConfig(), timeout = 20000 } = {}) {
  if (geminiRunning) return geminiRunning;
  const cmd = cfg?.gemini?.command || 'agy';
  geminiRunning = new Promise((resolve) => {
    let child;
    let finished = false;
    let guard = null;
    const done = (e, stdout = '', stderr = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(guard);
      const out = `${stdout || ''}\n${stderr || ''}`;
      const prev = C.readJSON(GEMINI_FILE(), null) || {};
      const parsed = e ? null : parseGeminiUsage(stdout);
      let rec;
      if (parsed) rec = { updated: Date.now(), short: parsed.short, long: parsed.long };
      else {
        const { error, errorAt, ...keep } = prev;
        rec = { ...keep, error: geminiError(e, out), errorAt: Date.now() };
      }
      try {
        C.writeJSON(GEMINI_FILE(), rec);
      } catch {}
      // 登录检查只认本次结果，不能把上次保留的额度当成已登录。
      const state = parsed ? 'ready' : e?.code === 'ENOENT' ? 'missing'
        : !e?.killed && !e?.signal && (!e || Number.isInteger(e.code)) && geminiSignedOut(out) ? 'signed-out' : 'unknown';
      resolve({ ...geminiUsage(), state });
    };
    try {
      child = execFile(cmd, ['usage', '--json'], { timeout, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: modelEnv() }, (e, stdout, stderr) => done(e, stdout, stderr));
      writeChildStdin(child, null);
      // 兜底：命令杀不掉、或者它拉起的子进程一直占着输出管道时，回调永远不来；到点自己收尾，别让后台从此不再读
      guard = setTimeout(() => {
        try {
          killChild(child);
        } catch {}
        done({ killed: true });
      }, timeout + 5000);
      guard.unref?.();
    } catch (e) {
      done(e);
    }
  }).finally(() => {
    geminiRunning = null;
  });
  return geminiRunning;
}

// 只读 state/usage-gemini.json：{ updated, short, long, shortLabel, longLabel }，读失败过的带 error、errorAt；还没读过返回 null
export function geminiUsage() {
  const u = C.readJSON(GEMINI_FILE(), null);
  if (!u || typeof u !== 'object') return null;
  const win = (w) => (w && w.used != null ? { used: w.used, resetsAt: w.resetsAt || null } : null);
  const out = { updated: u.updated || null, short: win(u.short), long: win(u.long), ...GEMINI_LABELS };
  if (u.error) Object.assign(out, { error: String(u.error), errorAt: u.errorAt || null });
  if (!out.updated && !out.error) return null;
  return out;
}

export const engineUsage = () => ({ claude: claudeUsage(), codex: codexUsage(), gemini: geminiUsage() });

// 快用完了：5 小时窗口用到 failover.warnAt（默认 85%）以上，而且这个窗口还没到恢复的时间。
// 返回 { engine, used, resetsAt, label } 或 null。warnAt 设成 0 或 100 以上就是关掉预警。
// 停用的工具不算（不提醒、不按它开顶班）：停用期间本来就不派给它
export function lowQuota(engine, { usage = engineUsage(), cfg = C.loadConfig(), now = Date.now() } = {}) {
  if (C.engineIsOff(engine)) return null;
  const at = Number(cfg.failover?.warnAt ?? 85);
  const u = usage?.[engine];
  const w = u?.short;
  if (!(at > 0 && at < 100) || !w || w.used == null || w.used < at) return null;
  if (w.resetsAt && w.resetsAt <= now) return null;
  return { engine, used: Math.round(w.used), resetsAt: w.resetsAt || null, label: u.shortLabel || '5 小时' };
}
