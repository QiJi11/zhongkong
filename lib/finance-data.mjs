import fs from 'node:fs';
import path from 'node:path';
import * as C from './core.mjs';
import * as H from './history.mjs';
import { firstLine } from './feed.mjs';
import { listMeetings } from './meeting.mjs';

export const financeDir = path.join(C.STATE, 'finance');
export const RECENT_KIND = '7d';
export const kinds = ['daily', RECENT_KIND, 'weekly'];
export const reportFile = (kind, id) => path.join(financeDir, kind, id + '.json');
export const quotaFile = path.join(financeDir, 'quota.jsonl');

export function midnight(t, days = 0) {
  const d = new Date(t);
  return +new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
}

export function dateId(t) {
  const d = new Date(t), pad = (n) => String(n).padStart(2, '0');
  return [d.getFullYear(), pad(d.getMonth() + 1), pad(d.getDate())].join('-');
}

export function quotaSamples() {
  const samples = [];
  for (const line of C.readText(quotaFile).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { samples.push(JSON.parse(line)); } catch { /* 仅完整的采样参与统计 */ }
  }
  return samples;
}

// 兼容秒级（Claude 探针）和毫秒级（Codex）的重置时间戳
const resetMs = (v) => (Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : null);
// 同一窗口连续几次采到的重置时间可能差几秒，5 分钟以内的合并成一条竖线
function collectResets(times, from, to) {
  const sorted = times.map(resetMs).filter((t) => t != null && t >= from && t < to).sort((a, b) => a - b);
  const out = [];
  for (const t of sorted) {
    if (!out.length || t - out.at(-1) >= 5 * 60000) out.push(t);
  }
  return out;
}

function quotaFor(from, to, gemini) {
  const all = quotaSamples();
  const peak = (rows, k) => {
    const values = rows.map((r) => r[k]).filter(Number.isFinite);
    return values.length ? Math.max(...values) : null;
  };
  // Claude：探针当场读到的值，记在采样时间。
  const claude = all.filter((s) => s.claude && s.t >= from && s.t < to).sort((a, b) => a.t - b.t)
    .map((s) => ({ t: s.t, five: s.claude.five, seven: s.claude.seven }));
  const fiveResets = collectResets(
    all.filter((s) => s.claude && Number.isFinite(s.t) && s.t <= (resetMs(s.claude.fiveResetsAt) ?? -1)).map((s) => s.claude.fiveResetsAt),
    from, to,
  );
  const sevenResets = collectResets(
    all.filter((s) => s.claude && Number.isFinite(s.t) && s.t <= (resetMs(s.claude.sevenResetsAt) ?? -1)).map((s) => s.claude.sevenResetsAt),
    from, to,
  );
  // Codex：记在额度数据自己的时间（at），同一份快照只画一次；数据时间已过重置时间的那个窗口作废，不画。
  // 没有 at 的旧采样分不清是不是旧快照，不画。
  const codex = new Map();
  for (const s of all) {
    const c = s.codex;
    if (!Number.isFinite(c?.at) || c.at < from || c.at >= to || codex.has(c.at)) continue;
    const live = (value, resetsAt) => (Number.isFinite(resetsAt) && c.at >= resetsAt ? null : value ?? null);
    const row = { t: c.at, short: live(c.short, c.shortResetsAt), long: live(c.long, c.longResetsAt) };
    if (row.short != null || row.long != null) codex.set(c.at, { row, labels: c });
  }
  const shortResets = collectResets(
    all.filter((s) => Number.isFinite(s.codex?.at) && s.codex.at <= (resetMs(s.codex.shortResetsAt) ?? -1)).map((s) => s.codex.shortResetsAt),
    from, to,
  );
  const longResets = collectResets(
    all.filter((s) => Number.isFinite(s.codex?.at) && s.codex.at <= (resetMs(s.codex.longResetsAt) ?? -1)).map((s) => s.codex.longResetsAt),
    from, to,
  );
  const points = [...codex.values()].sort((a, b) => a.row.t - b.row.t), rows = points.map((p) => p.row);
  return {
    claude: claude.length ? { samples: claude, peakFive: peak(claude, 'five'), peakSeven: peak(claude, 'seven'), fiveResets, sevenResets } : null,
    codex: rows.length ? { samples: rows, peakShort: peak(rows, 'short'), peakLong: peak(rows, 'long'),
      shortLabel: points.at(-1).labels.shortLabel, longLabel: points.at(-1).labels.longLabel, shortResets, longResets } : null,
    gemini: { total: gemini },
  };
}

const byTotal = (a, b) => b.total - a.total;

export function computeReport(kind, from, now = Date.now()) {
  const multiDay = kind === RECENT_KIND || kind === 'weekly', days = multiDay ? 7 : 1;
  const to = midnight(from, days), prevFrom = midnight(from, -days);
  const previous = C.readJSON(reportFile(kind, dateId(prevFrom)));
  // financeTotal：出报自己（source 为 finance 的外派任务）的用量，已含在 total 里；判断休市时扣掉。
  const numbers = { total: 0, cached: 0, cacheRate: null, prevTotal: null, ctxHigh: 0, compacted: 0, waste: 0, wasteCount: 0, calls: 0,
    financeTotal: 0 };
  const d = new Date(from);
  const series = Array.from({ length: multiDay ? 7 : 24 }, (_, i) => ({
    t: multiDay ? midnight(from, i) : +new Date(d.getFullYear(), d.getMonth(), d.getDate(), i), claude: 0, codex: 0, gemini: 0,
  }));
  const dayIndex = (t) => {
    for (let i = series.length - 1; i >= 0; i--) if (t >= series[i].t) return i;
    return 0;
  };
  const roles = new Map(), projects = new Map(), top = [], wasteItems = [];
  const inPeriod = (t) => t != null && t >= from && t < to;
  let inputs = 0, prevTotal = null;

  function add(rows, engine, role, project, record, reason, finance = false) {
    let total = 0, present = false;
    for (const r of rows) {
      if (r.t == null || r.t < prevFrom || r.t >= to) continue;
      // Codex 的 input_tokens 已含读缓存；Claude 和 Antigravity 的输入、读缓存分列。
      // 原始 output_tokens 已含单列的思考，只计一次。
      const cached = r.cached ?? 0;
      const input = Math.max(0, (r.input ?? 0) - (engine === 'codex' ? cached : 0));
      const thinking = r.thinking ?? 0, output = Math.max(0, (r.output ?? 0) - thinking);
      const used = input + output + thinking;
      if (r.t < from) {
        if ([r.input, r.cached, r.output, r.thinking].some(Number.isFinite)) prevTotal = (prevTotal ?? 0) + used;
        continue;
      }
      present = true;
      const index = multiDay ? dayIndex(r.t) : new Date(r.t).getHours();
      series[index][engine] += used;
      inputs += input;
      numbers.cached += cached;
      numbers.calls += r.calls ?? 1;
      total += used;
    }
    if (!present) return;
    numbers.total += total;
    if (finance) numbers.financeTotal += total;
    if (!roles.has(role.id)) roles.set(role.id, { id: role.id, name: role.name, engine, total: 0 });
    const group = roles.get(role.id);
    if (group.engine !== engine) group.engine = null;
    group.total += total;
    projects.set(project, (projects.get(project) ?? 0) + total);
    if (record && total > 0) top.push({ ...record, total, engine, role: role.id });
    if (reason) {
      wasteItems.push({ ref: record.ref, kind: 'job', label: record.label, total, reason });
      numbers.waste += total;
      numbers.wasteCount++;
    }
  }

  const library = C.loadRoles(), main = library.find((r) => r.main) || { id: 'main', name: '主控' };
  const settings = H.claudeSettings();
  for (const s of H.sessionIndex(H.historyEvents())) {
    if (!s.file || (s.engine && s.engine !== 'claude')) continue;
    const project = s.project ?? null;
    const { turns, ungrouped } = H.claudeTranscript(s.file);
    add(ungrouped, 'claude', main, project);
    for (const r of turns) {
      const window = H.contextWindow(r.model, H.statusWindow(settings.contexts, project, s.session), settings.configSize);
      if (inPeriod(r.usageRows.find((row) => row.used >= .8 * window)?.t)) numbers.ctxHigh++;
      numbers.compacted += r.compactions.filter(inPeriod).length;
      add(r.usageRows, 'claude', main, project, { ref: H.turnId(s.session, r.turn), kind: 'turn',
        session: s.session, turn: r.turn, label: r.prompt || '主控对话' });
    }
    const dir = path.join(s.file.replace(/\.jsonl$/, ''), 'subagents');
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir).filter((f) => /^agent-.+\.jsonl$/.test(f))) {
        add(H.subagentRows(path.join(dir, name)), 'claude', { id: 'subtask', name: '子任务' }, project);
      }
    }
  }
  const jobs = C.readJobs();
  for (const job of jobs) {
    const start = H.millis(job.started), end = H.millis(job.ended);
    if (start == null || start >= to || (end != null && end < prevFrom)) continue;
    const { rows, highAt } = H.jobMetering(job, settings.configSize, jobs);
    if (inPeriod(highAt)) numbers.ctxHigh++;
    const reason = job.retriedBy ? 'retried' : ['failed', 'lost'].includes(job.status) ? job.status : null;
    const role = job.role || library.find((r) => r.engine === job.kind && r.mode === job.mode) || { id: job.kind, name: C.ENGINE_NAME[job.kind] || job.kind };
    add(rows, job.kind, role, job.project ?? null, { ref: job.id, kind: 'job', label: firstLine(job.task, 200) || role.name }, reason,
      job.source === 'finance');
  }
  for (const meeting of listMeetings()) {
    const start = H.millis(meeting.started), end = H.millis(meeting.ended);
    if (start == null || start >= to || (end != null && end < prevFrom)) continue;
    for (const seat of meeting.seats) {
      // 有逐次记录（usageLog）的按每次发言结束的时间归桶，每条算一次调用，失败但有计量的也算；
      // 旧会议只有席位累计，记在开会时刻。
      const rows = Array.isArray(seat.usageLog) ? seat.usageLog.map((row) => ({ ...row, calls: 1 }))
        : seat.calls || Object.values(seat.usage || {}).some(Number.isFinite) ? [{ t: start, ...seat.usage, calls: seat.calls ?? 0 }] : [];
      add(rows, seat.engine, { id: 'meeting', name: '紧急会议' }, meeting.project ?? null);
    }
  }
  numbers.cacheRate = inputs + numbers.cached ? numbers.cached / (inputs + numbers.cached) : null;
  numbers.prevTotal = previous?.numbers?.total ?? prevTotal;
  const created = new Date(now).toISOString();
  return { kind, id: dateId(from), from, to, status: 'computing', created, updated: created, error: null, numbers, series,
    byRole: [...roles.values()].sort(byTotal), byProject: [...projects].map(([name, total]) => ({ name, total })).sort(byTotal),
    quota: quotaFor(from, to, series.reduce((sum, r) => sum + r.gemini, 0)), top: top.sort(byTotal).slice(0, 5),
    wasteItems: wasteItems.sort(byTotal), cfo: null, copy: null, jobs: { cfo: null, copy: null } };
}
