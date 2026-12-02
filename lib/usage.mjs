// 各家的额度：5 小时窗口和长窗口各用了多少、什么时候恢复。后台显示、派活前的预警和顶班都用这一份。
// Claude 的数由状态栏和定时采样写进 state/usage-claude.json；Codex 的数从它自己的会话记录里读；Gemini 没有。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as C from './core.mjs';

// Claude：状态栏或最近一次活跃时的每小时采样更新这两个窗口
export function claudeUsage() {
  const u = C.readJSON(path.join(C.STATE, 'usage-claude.json'), null);
  if (!u?.rate_limits) return null;
  const win = (w) => (w && w.used_percentage != null ? { used: w.used_percentage, resetsAt: w.resets_at ? w.resets_at * 1000 : null } : null);
  return { updated: u.updated || u.t, short: win(u.rate_limits.five_hour), long: win(u.rate_limits.seven_day), shortLabel: '5 小时', longLabel: '7 天' };
}
// Codex：它在本地会话记录里记的额度（token_count 事件里的 rate_limits）
let codexCache = { t: 0, v: null };
function codexRolloutFiles() {
  const base = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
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
      const lines = readRollout(f).split('\n');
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

export const engineUsage = () => ({ claude: claudeUsage(), codex: codexUsage(), gemini: null });

// 快用完了：5 小时窗口用到 failover.warnAt（默认 85%）以上，而且这个窗口还没到恢复的时间。
// 返回 { engine, used, resetsAt, label } 或 null。warnAt 设成 0 或 100 以上就是关掉预警
export function lowQuota(engine, { usage = engineUsage(), cfg = C.loadConfig(), now = Date.now() } = {}) {
  const at = Number(cfg.failover?.warnAt ?? 85);
  const u = usage?.[engine];
  const w = u?.short;
  if (!(at > 0 && at < 100) || !w || w.used == null || w.used < at) return null;
  if (w.resetsAt && w.resetsAt <= now) return null;
  return { engine, used: Math.round(w.used), resetsAt: w.resetsAt || null, label: u.shortLabel || '5 小时' };
}
