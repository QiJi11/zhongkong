import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as C from './core.mjs';
import { historyEvents, millis } from './history.mjs';
import { isSessionEvent } from './feed.mjs';
import { computeReport, dateId, financeDir, kinds, midnight, quotaFile, quotaSamples, reportFile } from './finance-data.mjs';
import { readReportText, reportPrompt } from './finance-text.mjs';

export { financeDir };
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const finished = (r) => ['closed', 'done', 'text-failed'].includes(r.status);

export function getReport(kind, id) {
  return kinds.includes(kind) && datePattern.test(id) ? C.readJSON(reportFile(kind, id)) : null;
}

export function listReports(kind) {
  const dir = path.join(financeDir, kind);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse()
    .map((f) => C.readJSON(path.join(dir, f))).filter(Boolean)
    .map(({ id, kind, from, to, status, copy }) => ({ id, kind, from, to, status, mood: copy?.mood ?? null, headline: copy?.headline ?? null }));
}

function save(report, now) {
  report.updated = new Date(now).toISOString();
  fs.mkdirSync(path.join(financeDir, report.kind), { recursive: true });
  C.writeJSON(reportFile(report.kind, report.id), report);
}

// 先把可恢复的结果留在当前阶段，再记事件并发布终态。重启只检查尚未发布的报表。
function publish(r, status, now, notify, announced) {
  save(r, now);
  const key = r.kind + '/' + r.id;
  const first = !announced.has(key);
  const headline = r.copy?.headline ?? null;
  if (first) {
    const name = C.findRole('cfo')?.name || '首席财务官';
    C.appendEvent({ event: 'report', kind: r.kind, id: r.id, status, headline, role: { id: 'cfo', name }, project: null });
    announced.add(key);
  }
  r.status = status;
  save(r, now);
  if (first && status === 'done') {
    const d = new Date(r.from);
    notify(r.kind === 'weekly' ? '中控 · 上周周报已出' : `中控 · ${d.getMonth() + 1}月${d.getDate()}日 日报已出`, headline);
  }
}

function advance(r, now, dispatch, notify, announced) {
  if (r.numbers.total === 0) return publish(r, 'closed', now, notify, announced);
  if (r.status === 'computing') r.status = 'cfo';
  while (!r.error && !r.copy) {
    const stage = r.status;
    if (!r.jobs[stage]) {
      r.jobs[stage] = C.newId(stage === 'cfo' ? 'cx' : 'gm');
      save(r, now);
    }
    const id = r.jobs[stage];
    const job = C.markLostJob(id);
    if (!job) {
      const result = dispatch(stage === 'cfo' ? 'cfo' : 'copywriter', id, reportPrompt(r, stage));
      if (result.ok) return;
      r.error = (result.out || '派出失败').split('\n').at(-1).slice(0, 120);
    } else if (job.status === 'running') {
      return;
    } else if (job.status === 'done' && !job.needsHuman) {
      r[stage] = readReportText(r, stage, C.readText(C.jobResult(id)));
      if (r[stage]) {
        if (stage === 'cfo') r.status = 'copy';
        continue;
      }
      r.error = stage === 'cfo' ? '财务官提交的 JSON 不符合格式' : '文案提交的 JSON 不符合格式';
    } else {
      r.error = '文字解读外派任务未完成';
    }
  }
  publish(r, r.error ? 'text-failed' : 'done', now, notify, announced);
}

export function reportScheduler(dispatch, notify = C.macNotify) {
  let pending, announced;
  return function tick(now = Date.now()) {
    if (!pending) {
      pending = new Map();
      const active = kinds.flatMap(listReports).filter((r) => !finished(r));
      announced = new Set((active.length ? historyEvents() : []).filter((e) => e.event === 'report').map((e) => e.kind + '/' + e.id));
      for (const item of active) {
        const key = item.kind + '/' + item.id;
        pending.set(key, item);
      }
    }
    if (new Date(now).getHours() >= 8) {
      const monday = midnight(now, -((new Date(now).getDay() + 6) % 7));
      for (const [kind, from] of [['daily', midnight(now, -1)], ['weekly', midnight(monday, -7)]]) {
        const id = dateId(from), key = kind + '/' + id;
        if (pending.has(key) || fs.existsSync(reportFile(kind, id))) continue;
        const report = computeReport(kind, from, now);
        save(report, now);
        pending.set(key, { kind, id });
      }
    }
    for (const [key, item] of pending) {
      const report = getReport(item.kind, item.id);
      if (report && !finished(report)) advance(report, now, dispatch, notify, announced);
      if (!report || finished(report)) pending.delete(key);
    }
  };
}

const run = promisify(execFile);
async function probeClaude() {
  const args = ['-p', '只回答：好', '--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose'];
  let stdout;
  try {
    ({ stdout } = await run(C.loadConfig().claude.command, args, { cwd: financeDir, env: { ...process.env, ZK_BACKGROUND: '1' } }));
  } catch (e) { stdout = e.stdout || ''; } // 达到限额时进程也可能在退出前给出窗口数据。
  for (const line of stdout.trim().split('\n').reverse()) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const windows = e.type === 'rate_limit_event' && e.rate_limit_info?.unifiedWindows;
    if (!windows) continue;
    const valid = (w) => Number.isFinite(w?.utilization) && w.utilization >= 0 && w.utilization <= 1;
    const pct = (w) => valid(w) ? Number((w.utilization * 100).toFixed(8)) : null;
    const five = pct(windows.five_hour), seven = pct(windows.seven_day);
    if (five !== null || seven !== null) return { five, seven, fiveResetsAt: windows.five_hour?.resetsAt ?? null, sevenResetsAt: windows.seven_day?.resetsAt ?? null };
  }
  return null;
}

function refreshClaude(sample, t) {
  const file = path.join(C.STATE, 'usage-claude.json');
  const state = C.readJSON(file, {});
  const rates = { ...state.rate_limits };
  for (const [k, pct, reset] of [['five_hour', sample.five, sample.fiveResetsAt], ['seven_day', sample.seven, sample.sevenResetsAt]]) {
    if (pct !== null) rates[k] = { ...rates[k], used_percentage: pct, resets_at: reset };
  }
  C.writeJSON(file, { ...state, updated: t, rate_limits: rates });
}

export function quotaSampler(codexUsage) {
  let lastSample;
  function hour(t) {
    const d = new Date(t);
    return t - ((d.getMinutes() * 60 + d.getSeconds()) * 1000 + d.getMilliseconds());
  }
  return async function sample(t = Date.now()) {
    if (lastSample === undefined) lastSample = quotaSamples().at(-1)?.t ?? null;
    if (lastSample != null && hour(lastSample) >= hour(t)) return;
    const since = Math.max(t - 3600000, lastSample ?? -Infinity);
    lastSample = t;
    fs.mkdirSync(financeDir, { recursive: true });
    const active = historyEvents().some((e) => e.t > since && e.t <= t && isSessionEvent(e)) ||
      C.readJobs().some((j) => j.kind === 'claude' && millis(j.started) <= t &&
        (millis(j.ended) ?? (j.status === 'running' ? t : millis(j.started))) > since);
    const usage = codexUsage();
    const codex = usage?.short || usage?.long ? { short: usage.short?.used ?? null, long: usage.long?.used ?? null,
      shortLabel: usage.shortLabel, longLabel: usage.longLabel } : null;
    const claude = active ? await probeClaude() : null;
    if (claude) refreshClaude(claude, t);
    fs.appendFileSync(quotaFile, JSON.stringify({ t, claude, codex }) + '\n');
  };
}
