import fs from 'node:fs';
import path from 'node:path';
import * as C from './core.mjs';
import * as H from './history.mjs';
import { firstLine } from './feed.mjs';
import { listMeetings } from './meeting.mjs';

export const financeDir = path.join(C.STATE, 'finance');
export const kinds = ['daily', 'weekly'];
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
  for (const line of C.readText(quotaFile).split('\n')) {
    if (!line.trim()) continue;
    try { samples.push(JSON.parse(line)); } catch { /* 仅完整的采样参与统计 */ }
  }
  return samples;
}

function quotaFor(from, to, gemini) {
  const samples = quotaSamples().filter((s) => s.t >= from && s.t < to).sort((a, b) => a.t - b.t);
  function windows(engine, a, b, peakA, peakB) {
    const data = samples.filter((s) => s[engine]);
    if (!data.length) return null;
    const rows = data.map((s) => ({ t: s.t, [a]: s[engine][a], [b]: s[engine][b] }));
    const peak = (k) => {
      const values = rows.map((r) => r[k]).filter(Number.isFinite);
      return values.length ? Math.max(...values) : null;
    };
    const result = { samples: rows, [peakA]: peak(a), [peakB]: peak(b) };
    if (engine === 'codex') {
      const { shortLabel, longLabel } = data.at(-1).codex;
      Object.assign(result, { shortLabel, longLabel });
    }
    return result;
  }
  return { claude: windows('claude', 'five', 'seven', 'peakFive', 'peakSeven'),
    codex: windows('codex', 'short', 'long', 'peakShort', 'peakLong'), gemini: { total: gemini } };
}

const byTotal = (a, b) => b.total - a.total;

export function computeReport(kind, from, now = Date.now()) {
  const weekly = kind === 'weekly', days = weekly ? 7 : 1;
  const to = midnight(from, days), prevFrom = midnight(from, -days);
  const previous = C.readJSON(reportFile(kind, dateId(prevFrom)));
  const numbers = { total: 0, cached: 0, cacheRate: null, prevTotal: null, ctxHigh: 0, compacted: 0, waste: 0, wasteCount: 0, calls: 0 };
  const d = new Date(from);
  const series = Array.from({ length: weekly ? 7 : 24 }, (_, i) => ({
    t: weekly ? midnight(from, i) : +new Date(d.getFullYear(), d.getMonth(), d.getDate(), i), claude: 0, codex: 0, gemini: 0,
  }));
  const roles = new Map(), projects = new Map(), top = [], wasteItems = [];
  const inPeriod = (t) => t != null && t >= from && t < to;
  let inputs = 0, prevTotal = null;

  function add(rows, engine, role, project, record, reason) {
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
      const index = weekly ? (new Date(r.t).getDay() + 6) % 7 : new Date(r.t).getHours();
      series[index][engine] += used;
      inputs += input;
      numbers.cached += cached;
      numbers.calls += r.calls ?? 1;
      total += used;
    }
    if (!present) return;
    numbers.total += total;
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
    if (!s.file) continue;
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
    const role = job.role || library.find((r) => r.engine === job.kind && r.mode === job.mode) || { id: job.kind, name: job.kind };
    add(rows, job.kind, role, job.project ?? null, { ref: job.id, kind: 'job', label: firstLine(job.task, 200) || role.name }, reason);
  }
  for (const meeting of listMeetings()) {
    const t = H.millis(meeting.started);
    if (t == null || t < prevFrom || t >= to) continue;
    for (const seat of meeting.seats) {
      if (seat.calls || Object.values(seat.usage || {}).some(Number.isFinite)) {
        add([{ t, ...seat.usage, calls: seat.calls ?? 0 }], seat.engine, { id: 'meeting', name: '紧急会议' }, meeting.project ?? null);
      }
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
