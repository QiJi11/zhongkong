import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, prepareModelCall, writeChildStdin } from './platform.mjs';
import * as C from './core.mjs';
import { latestRetry } from './net-retry.mjs';
import { claudeTranscript, historyEvents, jobMetering, millis, sessionIndex, subagentRows } from './history.mjs';
import { RECENT_KIND, computeReport, dateId, financeDir, kinds, midnight, quotaFile, quotaSamples, reportFile } from './finance-data.mjs';
import { readReportText, reportPrompt } from './finance-text.mjs';
import { listMeetings } from './meeting.mjs';

export { financeDir };
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const activeKinds = ['daily', RECENT_KIND];
// numbers-only：停机期间缺的旧期次，只补了数字和图，不派模型
const finished = (r) => ['closed', 'done', 'numbers-only'].includes(r.status);
// 休市只看业务用量：出报自己的花销照样进账，但不触发派单
const idle = (r) => r.numbers.total - (r.numbers.financeTotal ?? 0) === 0;
// 派出只要几秒；认领这么久还没有这项外派任务，说明认领的后台在派出途中退出了
const STALE_CLAIM = 2 * 60000;

// 原子认领：内容先写进临时文件，再硬链接成认领文件；同名文件已在时链接失败。
// 拿到的一方 won；后到的读出已有内容，照它办。多个后台共用 state 时也只有一方能认领。
function claim(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  try {
    fs.linkSync(tmp, file);
    return { won: true, value };
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return { won: false, value: C.readJSON(file) };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
// 每期每阶段一份：cfo、copy 记单号，publish 记已发布（事件和 Mac 通知只出一次）
const claimFile = (r, stage) => reportFile(r.kind, r.id).replace(/\.json$/, `.${stage}.claim`);

export function getReport(kind, id) {
  return kinds.includes(kind) && datePattern.test(id) ? C.readJSON(reportFile(kind, id)) : null;
}

function reportIds(kind) {
  if (!kinds.includes(kind)) return [];
  const dir = path.join(financeDir, kind);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, -5));
}

export function listReports(kind) {
  return reportIds(kind).sort().reverse().map((id) => getReport(kind, id)).filter(Boolean)
    .map(({ id, kind, from, to, status, copy }) => ({ id, kind, from, to, status, mood: copy?.mood ?? null, headline: copy?.headline ?? null }));
}

function save(report, now) {
  report.updated = new Date(now).toISOString();
  fs.mkdirSync(path.join(financeDir, report.kind), { recursive: true });
  C.writeJSON(reportFile(report.kind, report.id), report);
}

export function retryReportText(kind, id) {
  if (!activeKinds.includes(kind) || typeof id !== 'string' || !datePattern.test(id) || dateId(id + 'T00:00:00') !== id) {
    throw Object.assign(new Error('请选择日报或最近 7 天报告，并填写正确的日期'), { status: 400 });
  }
  // 两个后台同时收到补写请求时，只有先读到失败态的一方能清认领，后到的不能删掉新单的认领。
  return C.withLock(reportFile(kind, id), () => {
    const r = getReport(kind, id);
    if (!r) throw Object.assign(new Error('这一期没有报表'), { status: 404 });
    if (r.status !== 'text-failed') {
      throw Object.assign(new Error('只有文字解读生成失败的报表才能重新写'), { status: 409 });
    }
    const stage = r.cfo ? 'copy' : 'cfo';
    fs.rmSync(claimFile(r, stage), { force: true });
    r.jobs[stage] = null;
    r.error = null;
    r.status = stage;
    r.textRetryAt = Date.now();
    save(r, r.textRetryAt);
    return r;
  }, { busy: '这一期正在处理，请稍后再看' });
}

// 先把可恢复的结果留在当前阶段；没发布过就先记事件、发通知，做完才记「已发布」（中途退出重启后会再发一次，宁可重复不漏），最后写终态。
function publish(r, status, now, notify) {
  save(r, now);
  const marker = claimFile(r, 'publish');
  const headline = r.copy?.headline ?? null;
  if (!fs.existsSync(marker)) {
    const name = C.findRole('cfo')?.name || '首席财务官';
    C.appendEvent({ event: 'report', kind: r.kind, id: r.id, status, headline, role: { id: 'cfo', name }, project: null });
    if (status === 'done') {
      const d = new Date(r.from);
      const subtitle = r.kind === RECENT_KIND ? '最近 7 天' : r.kind === 'weekly' ? '上周' : `${d.getMonth() + 1}月${d.getDate()}日`;
      notify(...C.noticeArgs(r.kind, { 头条: headline }, { subtitle, link: C.pageLink({ report: r.kind + '/' + r.id }) }));
    }
    claim(marker, { status, at: now });
  }
  r.status = status;
  delete r.textRetryAt;
  save(r, now);
}

// 这一阶段交给哪个职位，单号前缀按它现在用的工具（cc- Claude、cx- Codex、gm- Gemini）：职位换了一家坐，报表照常派
const stageRole = (stage) => (stage === 'cfo' ? 'cfo' : 'copywriter');
function stageJobId(stage) {
  const engine = C.findRole(stageRole(stage))?.engine || (stage === 'cfo' ? 'codex' : 'gemini');
  return C.newId(C.ID_PREFIX[engine] || 'cx');
}

function advance(r, now, dispatch, notify) {
  if (idle(r)) return publish(r, 'closed', now, notify);
  if (r.status === 'computing') r.status = 'cfo';
  while (!r.error && !r.copy) {
    const stage = r.status;
    const owner = claim(claimFile(r, stage), { job: r.jobs[stage] || stageJobId(stage), at: now });
    const id = owner.value?.job;
    if (!id) return;
    if (r.jobs[stage] !== id) {
      r.jobs[stage] = id;
      save(r, now); // 派出之前单号已在磁盘，重启后照它接着等或补派
    }
    const job = latestRetry(id);
    if (C.waitingNetworkRetry(job)) return;
    if (!job) {
      // 别的后台认领了、正在派：等它。认领太久仍没有这一项时用同一个单号补派（已派出的不会再派）
      if (!owner.won && !(now - owner.value.at >= STALE_CLAIM)) return;
      const result = dispatch(stageRole(stage), id, reportPrompt(r, stage));
      if (result.ok) return;
      r.error = (result.out || '派出失败').split(/\r?\n/).at(-1).slice(0, 120);
    } else if (job.status === 'running') {
      if (job.pid || now - (millis(job.started) ?? now) < STALE_CLAIM) return;
      C.updateJob(job.id, { status: 'lost', ended: C.now(), warnings: [...(job.warnings || []), '运行器没能启动，报表那边会换一项重派'] });
      try { fs.unlinkSync(claimFile(r, stage)); } catch {}
      r.jobs[stage] = null;
      save(r, now);
      return;
    } else if (job.status === 'done' && !job.needsHuman) {
      r[stage] = readReportText(r, stage, C.readText(C.jobResult(job.id)));
      if (r[stage]) {
        if (stage === 'cfo') r.status = 'copy';
        continue;
      }
      r.error = stage === 'cfo' ? '财务官提交的 JSON 不符合格式' : '文案提交的 JSON 不符合格式';
    } else {
      r.error = '文字解读外派任务未完成';
    }
  }
  publish(r, r.error ? 'text-failed' : 'done', now, notify);
}

// 已结束的期次（日报最近 7 天、最近 7 天报告最近 7 期），从旧到新排，前一期的报表先写好，后一期的 prevTotal 读得到。
// 每种的最后一项是最新一期；旧周报不再生成。
function duePeriods(now) {
  const end = midnight(now);
  const daily = Array.from({ length: 7 }, (_, i) => ['daily', midnight(end, -(7 - i)), i === 6]);
  const recent = Array.from({ length: 7 }, (_, i) => [RECENT_KIND, midnight(end, -(13 - i)), i === 6]);
  return [...daily, ...recent];
}

export function reportScheduler(dispatch, notify = C.macNotify) {
  // 每次只扫文件名，已完成的期次不用再读。失败的保留在检查范围内，其他后台发起的补写也能接上。
  const settled = new Set();
  return function tick(now = Date.now()) {
    if (new Date(now).getHours() >= 8) {
      for (const [kind, from, latest] of duePeriods(now)) {
        const id = dateId(from);
        if (fs.existsSync(reportFile(kind, id))) continue;
        const report = computeReport(kind, from, now);
        // 只有最新一期派首席财务官和文案高手；中控停着时缺的旧期次只补数字和图，不记事件、不发通知
        if (!latest) report.status = idle(report) ? 'closed' : 'numbers-only';
        save(report, now);
      }
    }
    for (const kind of activeKinds) {
      for (const id of reportIds(kind)) {
        const key = kind + '/' + id;
        if (settled.has(key)) continue;
        const report = getReport(kind, id);
        if (!report || report.status === 'text-failed') continue;
        if (!finished(report)) advance(report, now, dispatch, notify);
        if (finished(report)) settled.add(key);
      }
    }
  };
}

// 关掉全部钩子：探针跑在 state/finance 里，项目或用户配置的钩子都不该被它触发（实测带上这一项钩子一个都不跑）。
const PROBE_PROMPT = '只回答：好';
const PROBE_REST_ARGS = ['--model', 'claude-haiku-5-5', '--tools', '', '--strict-mcp-config',
  '--settings', '{"disableAllHooks":true}', '--output-format', 'stream-json', '--verbose'];

export function claudeProbeCommand(cfg = C.loadConfig(), platform) {
  return prepareModelCall('claude', cfg.claude.command, PROBE_REST_ARGS, PROBE_PROMPT, { platform });
}

async function probeClaude(limit) {
  let stdout;
  try {
    const { cmd, args, stdin } = claudeProbeCommand();
    stdout = await new Promise((resolve) => {
      const child = execFile(cmd, args,
        { cwd: financeDir, env: C.workerEnv({ ZK_BACKGROUND: '1' }), timeout: limit, killSignal: 'SIGKILL' },
        (_, out) => resolve(out || '')); // 到期被杀或达到限额时，退出前给出的窗口数据照样能用
      writeChildStdin(child, stdin);
    });
  } catch { return null; }
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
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
  C.withLock(file, () => {
    const state = C.readJSON(file, {});
    const rates = { ...state.rate_limits };
    for (const [k, pct, reset] of [['five_hour', sample.five, sample.fiveResetsAt], ['seven_day', sample.seven, sample.sevenResetsAt]]) {
      if (pct !== null) rates[k] = { ...rates[k], used_percentage: pct, resets_at: reset };
    }
    C.writeJSON(file, { ...state, updated: t, rate_limits: rates });
  });
}

// 这段时间里 Claude 真有用量：主控对话（含子任务）有落在这段时间的回复计量，或有活着的 claude 外派任务、
// 已结束的 claude 外派任务或紧急会议里的 Claude 代表有落在这段时间的计量。
// 打开、空闲、关闭这类钩子事件和没有进程号的「进行中」都不算。
function claudeUsed(since, until) {
  const metered = (r) => ['input', 'cached', 'output', 'thinking'].some((k) => r[k] > 0);
  const fresh = (rows) => rows.some((r) => r.t > since && r.t <= until && metered(r));
  const touched = (file) => {
    try { return fs.statSync(file).mtimeMs > since; } catch { return false; }
  };
  for (const s of sessionIndex(historyEvents())) {
    if (!s.file || (s.engine && s.engine !== 'claude')) continue;
    if (touched(s.file)) {
      const { turns, ungrouped } = claudeTranscript(s.file);
      if (fresh(ungrouped) || turns.some((r) => fresh(r.usageRows))) return true;
    }
    const dir = path.join(s.file.replace(/\.jsonl$/, ''), 'subagents');
    let names = [];
    try { names = fs.readdirSync(dir).filter((f) => /^agent-.+\.jsonl$/.test(f)); } catch { /* 没有子任务 */ }
    if (names.some((f) => touched(path.join(dir, f)) && fresh(subagentRows(path.join(dir, f))))) return true;
  }
  const jobs = C.readJobs();
  return jobs.some((j) => {
    if (j.kind !== 'claude') return false;
    if (j.status === 'running') return C.isAlive(j.pid) && fresh(jobMetering(j, null, jobs).rows);
    const start = millis(j.started);
    return start != null && start <= until && (millis(j.ended) ?? start) > since && fresh(jobMetering(j, null, jobs).rows);
  }) || listMeetings().some((m) => m.seats.some((seat) => seat.engine === 'claude' && fresh(seat.usageLog || [])));
}

// Codex 额度记下数据自己的时间（at）和重置时间；同一份快照已经记过就不再记
function codexSample(usage) {
  if (!usage?.short && !usage?.long) return null;
  const at = usage.updated;
  if (!Number.isFinite(at) || quotaSamples().some((s) => s.codex?.at === at)) return null;
  return { at, short: usage.short?.used ?? null, long: usage.long?.used ?? null, shortResetsAt: usage.short?.resetsAt ?? null,
    longResetsAt: usage.long?.resetsAt ?? null, shortLabel: usage.shortLabel, longLabel: usage.longLabel };
}

const quotaClaims = path.join(financeDir, 'quota-claims');
function hourStart(t) {
  const d = new Date(t);
  return t - ((d.getMinutes() * 60 + d.getSeconds()) * 1000 + d.getMilliseconds());
}

// 每小时最多采一次：这一小时的认领文件原子建出才采，重启、探针挂住都不会在同一小时再起一次。
// 一天前的认领文件顺手清掉。probeLimit：探针最多跑这么久，到时杀掉。
export function quotaSampler(codexUsage, probeLimit = 60000) {
  return async function sample(t = Date.now()) {
    const slot = hourStart(t);
    if (!claim(path.join(quotaClaims, String(slot)), { t }).won) return;
    for (const name of fs.readdirSync(quotaClaims)) {
      if (Number(name) < slot - 86400000) fs.rmSync(path.join(quotaClaims, name), { force: true });
    }
    const codex = codexSample(codexUsage());
    const claude = claudeUsed(t - 3600000, t) ? await probeClaude(probeLimit) : null;
    if (claude) refreshClaude(claude, t);
    fs.appendFileSync(quotaFile, JSON.stringify({ t, claude, codex }) + '\n');
  };
}
