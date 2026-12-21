// 中控自查：定期检查容易悄悄坏掉的事（职位模型不可用/报错、额度数据过期、日报未出、外派失败没人看），
// 坏了主动进待处理并发一次 Mac 通知，修好了自动关掉对应待处理。
import path from 'node:path';
import * as C from './core.mjs';
import { firstLine } from './feed.mjs';
import { dateId, kinds as reportKinds, midnight, reportFile } from './finance-data.mjs';
import { REPORT_RETRY_FIX } from './finance-text.mjs';
import { millis } from './history.mjs';
import { CLAUDE_MODELS, cachedModels as defaultCachedModels, isModelListCurrent, modelLabels } from './models.mjs';
import { FATAL_PREFIX, diagnosticLine, isFatalRow } from './net-retry.mjs';
import { platformName, platformWording } from './platform.mjs';
import { engineUsage as defaultEngineUsage } from './usage.mjs';
import { setupEngines } from './setup.mjs';

export const HEALTH_PREFIX = 'health:';
export const QUOTA_STALE_MS = 2 * 3600000;
export const JOB_LOOKBACK_MS = 3 * 86400000;
export const REPORT_CHECK_HOUR = 10;
export const REPORT_GENERATING_GRACE_MS = 3600000;
export const healthStateFile = () => path.join(C.STATE, 'health.json');

const ENGINES = ['claude', 'codex', 'gemini'];
const REPORT_OK = new Set(['done', 'closed', 'numbers-only']);
const REPORT_GENERATING = new Set(['computing', 'cfo', 'copy']);
const REPORT_STAGE = { computing: '统计数字', cfo: '财务官写要点', copy: '文案高手写文字' };
const REPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const defaultGetReport = (kind, id) => (reportKinds.includes(kind) && REPORT_DATE_RE.test(id) ? C.readJSON(reportFile(kind, id)) : null);
const CODEX_UPDATE_HINT = `${C.ENGINE_NAME.codex} 命令行可能太旧，先升级到最新版。`;
export const codexUpdateCmd = (platform = platformName()) => platformWording(platform).codexUpdate;

// 内置常见模型的展示名兜底（当 state/models.json 没收录或旧模型下线时仍给用户看易读名字）
const FALLBACK_MODEL_LABELS = {
  'claude-opus-5-5': 'Opus 5.5',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-haiku-5-5': 'Haiku 5.5',
  'claude-fable-5-2': 'Fable 5.2',
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-6.2-astra': 'GPT-6.2 Astra',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gemini-4-neon-medium': 'Gemini Neon（中）',
  'gemini-4-neon-high': 'Gemini Neon（高）',
  'gemini-4-neon-xhigh': 'Gemini Neon（极高）',
  'gemini-helium-medium': 'Gemini Helium（中）',
  'gemini-helium-high': 'Gemini Helium（高）',
  'gemini-helium-xhigh': 'Gemini Helium（极高）',
};

// 模型不可用 / 停用 / 不支持的报错特征表（同一句里须带 model 字样，方便以后增补）
export const MODEL_ERROR_PATTERNS = [
  /\bmodel\b[^\n]{0,80}\bnot supported\b/i,
  /\bnot supported\b[^\n]{0,80}\bmodel\b/i,
  /model metadata[^\n]*not found/i,
  /\bmodel\b[^\n]{0,80}\b(?:not found|unavailable|deprecated|does not exist|invalid|unknown|unsupported|disabled|retired)\b/i,
  /\b(?:invalid|unknown|unsupported|unavailable|deprecated)\s+model\b/i,
  /model_not_found/i,
  /no such model/i,
];

export function isModelError(text) {
  const s = String(text || '');
  return !!s && MODEL_ERROR_PATTERNS.some((re) => re.test(s));
}

// 自查启用时间（首次同步或首次启动时记进 state/health.json）：只把启用后结束的失败单放进待处理，避免上线报历史旧单
export function getHealthSince() {
  const data = C.readJSON(healthStateFile(), null);
  return Number.isFinite(data?.since) ? data.since : null;
}

export function ensureHealthSince(now = Date.now()) {
  const existing = getHealthSince();
  if (existing != null) return existing;
  const file = healthStateFile();
  try {
    C.ensureDirs();
    return C.withLock(
      file,
      () => {
        const cur = C.readJSON(file, null);
        if (Number.isFinite(cur?.since)) return cur.since;
        C.writeJSON(file, { since: now });
        return now;
      },
      { waitMs: 2000, busy: '自查状态正忙' },
    );
  } catch {
    return now;
  }
}

function defaultModelFor(engine, mode, cfg) {
  if (!cfg) return '';
  if (engine === 'claude') return cfg.claude?.model || '';
  if (engine === 'codex') return (mode === 'write' ? cfg.codex?.write?.model : cfg.codex?.review?.model) || '';
  return (mode === 'plan' && cfg.gemini?.planModel) || cfg.gemini?.model || '';
}

function jobTime(job) {
  return millis(job?.ended) ?? millis(job?.started);
}

function availableModels(engine, catalog, claudeModels) {
  const list = engine === 'claude' ? claudeModels : catalog?.[engine];
  if (!Array.isArray(list) || !list.length) return null;
  return list
    .map((m) => (typeof m === 'string' ? { id: m, label: m } : m && typeof m.id === 'string' ? { id: m.id, label: m.label || m.id } : null))
    .filter(Boolean);
}

const FAIL_WARN_RE = /失败|错误|拦下|超时|没有返回|退出|异常|不可用|不支持|找不到/;
const EMPTY_SUMMARY_RE = /^（没有拿到回复内容/;

function buildModelLabels(catalog, claudeModels) {
  const map = { ...FALLBACK_MODEL_LABELS, ...modelLabels() };
  for (const m of [...(claudeModels || []), ...(catalog?.codex || []), ...(catalog?.gemini || [])]) {
    if (m && typeof m.id === 'string' && m.label) map[m.id] = m.label;
  }
  return map;
}

function displayModelName(id, labels) {
  if (!id) return '';
  const label = labels?.[id];
  return label && label !== id ? label : FALLBACK_MODEL_LABELS[id] || id;
}

function logDiagnosticLines(raw) {
  const fatals = [];
  const others = [];
  if (!raw) return { fatals, others };
  for (const line of String(raw).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('# ')) continue;
    let row = null;
    if (t.startsWith('{')) {
      try { row = JSON.parse(t); } catch {}
    }
    const diag = diagnosticLine(t, row);
    if (!diag) continue;
    if (isFatalRow(row) || t.startsWith(FATAL_PREFIX) || /^\s*AGY_ERROR:/.test(t)) fatals.push(firstLine(diag, 200));
    else others.push(firstLine(diag, 200));
  }
  return { fatals, others };
}

function logErrorLine(raw) {
  const { fatals, others } = logDiagnosticLines(raw);
  return fatals[0] || others[0] || '';
}

// 尽量给出最有用的报错第一句：优先 firstError → 失败类 warning → 非占位 summary → 运行记录末尾诊断行
export function extractJobError(job, { readLog } = {}) {
  if (!job) return '';
  if (job.firstError && String(job.firstError).trim()) return firstLine(job.firstError, 200);
  const warn = (job.warnings || []).find((w) => FAIL_WARN_RE.test(String(w || '')));
  if (warn) return firstLine(warn, 200);
  if (job.summary && String(job.summary).trim() && !EMPTY_SUMMARY_RE.test(String(job.summary).trim())) {
    return firstLine(job.summary, 200);
  }
  const read = readLog === undefined ? (id) => C.tailText(C.jobLog(id), 16 * 1024) : readLog;
  if (typeof read === 'function' && job.id) {
    try {
      const fromLog = logErrorLine(read(job.id));
      if (fromLog) return fromLog;
    } catch {}
  }
  if (job.exitCode != null && job.exitCode !== 0) return `进程异常退出（退出码 ${job.exitCode}）`;
  return '外派任务执行失败（请查看运行记录）';
}

// 只看 firstError 和运行记录里的致命行，不看 summary / warnings，避免普通回答或提示里出现 "not supported" 误报
function modelErrorLine(job, { readLog } = {}) {
  if (!job) return '';
  if (isModelError(job.firstError)) return firstLine(job.firstError, 200);
  const read = readLog === undefined ? (id) => C.tailText(C.jobLog(id), 16 * 1024) : readLog;
  if (typeof read === 'function' && job.id) {
    try {
      for (const line of logDiagnosticLines(read(job.id)).fatals) {
        if (isModelError(line)) return line;
      }
    } catch {}
  }
  return '';
}

function suggestModel(role, list, cfg, badModel, labels) {
  const def = defaultModelFor(role.engine, role.mode, cfg);
  if (list?.length) {
    const defHit = def && def !== badModel ? list.find((m) => m.id === def) : null;
    if (defHit) return { id: defHit.id, label: displayModelName(defHit.id, labels) };
    const alt = list.find((m) => m.id !== badModel);
    if (alt) return { id: alt.id, label: displayModelName(alt.id, labels) };
  }
  if (def && def !== badModel) return { id: def, label: displayModelName(def, labels) };
  return null;
}

// fix 只写页面上怎么做、用易读模型名；命令行放在 cmd 字段供 zk health 输出
function modelFixInfo(role, list, cfg, badModel, labels) {
  const sug = suggestModel(role, list, cfg, badModel, labels);
  const engLabel = C.ENGINES[role.engine]?.label || role.engine;
  if (sug) {
    return {
      fix: `在团队页把「${role.name}」换成 ${sug.label}。`,
      cmd: `zk role set ${role.name} ${role.engine} --model ${sug.id}`,
    };
  }
  return {
    fix: `在团队页给「${role.name}」换一个可用的 ${engLabel} 模型。`,
    cmd: `zk role set ${role.name} ${role.engine} --model <模型>`,
  };
}

// 1. 职位的模型还能不能用
function checkRoleModels({ now, roles, enginesOff, catalog, claudeModels, cfg, jobs, readLog, getJob, getReport, platform }) {
  const problems = [];
  const cutoff = now - JOB_LOOKBACK_MS;
  const labels = buildModelLabels(catalog, claudeModels);
  for (const r of roles) {
    if (!r || r.mode === 'self' || !C.ENGINES[r.engine] || enginesOff[r.engine]) continue;
    const model = String(r.model || '').trim() || defaultModelFor(r.engine, r.mode, cfg);
    if (!model) continue;
    const list = availableModels(r.engine, catalog, claudeModels);
    const notListed = !!(list && !list.some((m) => m.id === model));

    // 最近 3 天同一职位、同一工具、当前模型的外派任务里有没有模型相关报错；
    // 若在报错之后同模型已经成功跑通，则不再报模型报错。
    const related = jobs
      .filter((j) => {
        if (!j || j.role?.id !== r.id || j.kind !== r.engine || j.model !== model) return false;
        const t = jobTime(j);
        return t != null && t >= cutoff;
      })
      .sort((a, b) => (jobTime(b) ?? 0) - (jobTime(a) ?? 0));

    let errLine = '';
    for (const j of related) {
      if (j.status === 'done') break;
      if (j.status !== 'failed' || j.quota || j.stopRequested || j.pausedByMeeting) continue;
      const hit = modelErrorLine(j, { readLog });
      if (hit) {
        if (j.source === 'finance' && financeFailure(j, chainRootId(j, getJob), getJob, getReport)?.resolved) continue;
        errLine = hit;
        break;
      }
    }

    if (!notListed && !errLine) continue;
    const engLabel = C.ENGINES[r.engine].label;
    const modelName = displayModelName(model, labels);
    const errorDetail = errLine.replaceAll(model, () => modelName);
    // 升级前的目录和报错不能证明现在的模型不能用。外派失败本身仍由 job: 单独报告。
    if (r.engine !== 'claude' && !isModelListCurrent(catalog, r.engine, cfg)) {
      problems.push({
        id: `model:${r.id}`,
        level: 'warn',
        title: `正在核对${r.name}的模型「${modelName}」`,
        detail: `${engLabel} 模型列表可能过时，正在重新查。` + (errLine ? `最近 3 天外派报错：${errorDetail}` : ''),
        fix: '',
        role: r.id,
        engine: r.engine,
        model,
      });
      continue;
    }
    const detail =
      notListed && errLine
        ? `「${r.name}」配置的 ${engLabel} 模型「${modelName}」不在当前可用列表里，且最近 3 天外派报错：${errorDetail}`
        : notListed
          ? `「${r.name}」配置的 ${engLabel} 模型「${modelName}」不在 ${engLabel} 当前可用列表里，派活可能会失败。`
          : `「${r.name}」使用的 ${engLabel} 模型「${modelName}」最近 3 天外派报错：${errorDetail}`;
    const { fix, cmd } = modelFixInfo(r, list, cfg, model, labels);
    const suggestUpgrade = r.engine === 'codex' && !!errLine;
    const updateCmd = codexUpdateCmd(platform);
    problems.push({
      id: `model:${r.id}`,
      level: 'bad',
      title: `${r.name}的模型「${modelName}」不能用`,
      detail,
      fix: suggestUpgrade ? `${CODEX_UPDATE_HINT}升级后还是报错，${fix}` : fix,
      cmd: suggestUpgrade ? `${updateCmd}\n${cmd}` : cmd,
      role: r.id,
      engine: r.engine,
      model,
    });
  }
  return problems;
}

function fmtClock(t) {
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function quotaFixInfo(engine) {
  const name = C.ENGINE_NAME[engine];
  if (engine === 'claude') {
    return {
      fix: `在 Claude 桌面软件发一句话，或等中控后台自动刷新 ${name} 额度。`,
    };
  }
  if (engine === 'codex') {
    return {
      fix: `${name} 额度在派一次外派任务后更新；暂时不用的话可在团队页停用 ${name}。`,
      cmd: 'zk engine off codex',
    };
  }
  return {
    fix: `中控会定期刷新 ${name} 额度；一直没更新请检查 ${name} 登录状态，或先在团队页停用 ${name}。`,
    cmd: 'agy usage',
  };
}

// 2. 额度数据是不是新的：平时闲置过期只在右侧额度栏变灰标出，不进待处理；
// 只有这家工具当前有外派任务在跑或排队、且额度数据超过 2 小时没更新时才报异常（说明读额度可能坏了）。
function checkQuotaFreshness({ now, enginesOff, usage, jobs }) {
  const problems = [];
  for (const engine of ENGINES) {
    if (enginesOff[engine]) continue;
    const hasActiveJob = jobs.some((j) => j && j.kind === engine && (j.status === 'running' || j.status === 'queued'));
    if (!hasActiveJob) continue;
    const u = usage?.[engine];
    if (!u || !Number.isFinite(u.updated)) continue;
    const age = now - u.updated;
    if (age <= QUOTA_STALE_MS) continue;
    const hours = Math.max(2, Math.floor(age / 3600000));
    const label = C.ENGINES[engine]?.label || engine;
    const errPart = u.error ? `（最近读取失败：${u.error}）` : '';
    const { fix, cmd } = quotaFixInfo(engine);
    problems.push({
      id: `quota-stale:${engine}`,
      level: 'warn',
      title: `${label} 额度数据已过期（${hours} 小时前）`,
      detail: `${label} 当前有外派任务在运行或排队，但额度数据仍停留在 ${hours} 小时前（${fmtClock(u.updated)}），已超过 2 小时未更新${errPart}。`,
      fix,
      ...(cmd ? { cmd } : {}),
      engine,
    });
  }
  return problems;
}

// 3. 日报出没出（每天上午 10 点以后，当天该出的昨天日报还没生成、失败或生成超过 1 小时仍未完成）
function checkDailyReport({ now, getReport, failedDays }) {
  if (new Date(now).getHours() < REPORT_CHECK_HOUR) return [];
  const date = dateId(midnight(now, -1));
  const report = getReport('daily', date);
  if (report && REPORT_OK.has(report.status)) return [];
  if (!report) {
    return [{
      id: `report:${date}`,
      level: 'bad',
      title: `${date} 日报还没生成`,
      detail: `已过上午 10 点，今天该出的 ${date} 日报尚未生成（正常在 8 点后自动出报）。`,
      fix: '确认中控正式后台正在运行；若财务官或文案高手模型异常，先在团队页更换模型。',
    }];
  }
  // 外派已经失败、调度器还没写回 text-failed 时，也只保留带单号和具体报错的提醒。
  if (failedDays.has(date)) return [];
  if (report.status === 'text-failed') {
    return [{
      id: `report:${date}`,
      level: 'bad',
      title: `${date} 日报文字解读失败`,
      detail: `${date} 日报未能完成文字解读${report.error ? `（原因：${report.error}）` : ''}。`,
      fix: REPORT_RETRY_FIX,
    }];
  }
  // 仍在生成中（computing / cfo / copy）且开始不到 1 小时：正常出报途中，跳过不误报
  if (REPORT_GENERATING.has(report.status)) {
    const startedAt = millis(report.textRetryAt) ?? millis(report.created) ?? millis(report.updated);
    if (startedAt != null && now - startedAt < REPORT_GENERATING_GRACE_MS) return [];
  }
  const stage = REPORT_STAGE[report.status] || report.status;
  const stageJob = report.jobs?.[report.status];
  return [{
    id: `report:${date}`,
    level: 'bad',
    title: `${date} 日报停在「${stage}」未完成`,
    detail: `已过上午 10 点，${date} 日报仍停留在「${stage}」阶段${report.error ? `（${report.error}）` : ''}。`,
    fix: stageJob
      ? '在「记录」页查看出报外派任务是否已卡住、排队或失败，必要时先停止并在团队页检查财务官和文案高手的模型。'
      : '在「记录」页检查出报相关的外派任务是否已卡住或失败，并在团队页检查财务官和文案高手的模型。',
    ...(stageJob ? { cmd: `zk result ${stageJob}` } : {}),
  }];
}

// 顺着 substituteFor / parent 找接力链的链首单号
export function chainRootId(job, jobsOrGet = C.getJob) {
  if (!job?.id) return null;
  const lookup = typeof jobsOrGet === 'function'
    ? jobsOrGet
    : jobsOrGet instanceof Map
      ? (id) => jobsOrGet.get(id) || null
      : Array.isArray(jobsOrGet)
        ? ((map) => (id) => map.get(id) || null)(new Map(jobsOrGet.map((j) => [j.id, j])))
        : C.getJob;
  let cur = job;
  let rootId = job.id;
  const seen = new Set([job.id]);
  for (;;) {
    const prevId = cur.substituteFor || cur.parent;
    if (!prevId || seen.has(prevId)) return rootId;
    seen.add(prevId);
    rootId = prevId;
    const prev = lookup(prevId);
    if (!prev) return rootId;
    cur = prev;
  }
}

function isJobActive(j) {
  return !!(j && (j.status === 'running' || j.status === 'queued' || j.retrying || j.failingOver || C.waitingNetworkRetry(j)));
}

function hasHandledFailureInbox(jobId, inbox) {
  if (!jobId || !Array.isArray(inbox)) return false;
  return inbox.some((it) => it && (it.key === `net-retry:${jobId}` || it.key === `failover:${jobId}` || it.key === `watchdog:${jobId}` || it.key === `gemini-write:${jobId}`));
}

function shouldReportFailedTail(job, inbox) {
  if (!job || job.status !== 'failed') return false;
  if (job.quota) return false;
  if (job.networkError) return false;
  if (job.needsHuman) return false;
  if (job.stopRequested || job.pausedByMeeting) return false;
  if (job.retrying || job.failingOver || job.retriedBy || job.substitutedBy) return false;
  if (hasHandledFailureInbox(job.id, inbox)) return false;
  return true;
}

// 自动续接的任务只写了「接着做」，期次在链首的 reportPrompt 标题里。补写后原单号会从报表中移除。
function financeFailure(job, rootId, getJob, getReport = defaultGetReport) {
  if (job.source !== 'finance') return null;
  const root = rootId === job.id ? job : getJob(rootId);
  const title = firstLine(root?.task);
  const match = /^写(日报|最近 7 天报告)（(\d{4}-\d{2}-\d{2})(?: 起 7 天)?）的(?:要点|文字)$/.exec(title);
  if (!match) return null;
  const kind = match[1] === '日报' ? 'daily' : '7d';
  const id = match[2];
  const report = getReport(kind, id);
  if (!report) return null;
  const generating = REPORT_GENERATING.has(report.status);
  const current = generating ? report.jobs?.[report.status] : report.jobs?.copy || report.jobs?.cfo;
  // 当前单的失败比调度器写回报表更早。补写换了单号后，停单、没派出去、交稿不合格都没有新的失败提醒。
  const awaitingReport = generating && current === rootId;
  const resolved = !awaitingReport && (report.status !== 'text-failed' ||
    (!!current && current !== rootId && getJob(current)?.status === 'failed'));
  return { kind, id, title, resolved };
}

// 模型类报错的失败单：若这个职位现在用的工具或模型已经换了，不再报旧失败
function isObsoleteModelFailure(job, { roles, cfg, readLog } = {}) {
  if (!job || !job.role?.id || !Array.isArray(roles)) return false;
  if (!modelErrorLine(job, { readLog })) return false;
  const role = roles.find((r) => r && r.id === job.role.id);
  if (!role) return false;
  if (job.kind && role.engine && role.engine !== job.kind) return true;
  const curModel = String(role.model || '').trim() || defaultModelFor(role.engine, role.mode, cfg);
  if (job.model && curModel && curModel !== job.model) return true;
  return false;
}

function buildFailedJobProblem(job, rootId, { roles, readLog, finance, platform } = {}) {
  const roleName = roles?.find((r) => r.id === job.role?.id)?.name || job.role?.name || C.ENGINES[job.kind]?.label || '外派任务';
  const fullTask = finance?.title || C.jobTaskTitle(job) || firstLine(job.task, 80) || job.id;
  const shortTask = firstLine(fullTask, 32);
  const errLine = extractJobError(job, { readLog });
  const isModErr = !!modelErrorLine(job, { readLog });
  const suggestUpgrade = job.kind === 'codex' && isModErr;
  const updateCmd = codexUpdateCmd(platform);
  const errorDetail = isModErr && job.model
    ? errLine.replaceAll(job.model, () => displayModelName(job.model, modelLabels()))
    : errLine;
  const modelFix = `在团队页给「${roleName}」换模型或换人，查看运行记录后再重派。`;
  const fix = isModErr
    ? `建议：这像模型不可用。${suggestUpgrade ? `${CODEX_UPDATE_HINT}升级后还是报错，` : ''}${modelFix}`
    : `建议：点开查看这次外派任务的运行记录确认原因，可重新派活或在团队页给「${roleName}」换人后再试。`;
  return {
    id: `job:${rootId}`,
    level: 'bad',
    title: `${roleName}外派失败：${shortTask}`,
    detail: `职位：${roleName}（${job.id}${rootId !== job.id ? `，接力链首 ${rootId}` : ''}）\n任务：${fullTask}\n报错：${errorDetail}`,
    fix: finance ? (isModErr ? fix : '') + REPORT_RETRY_FIX : fix,
    cmd: suggestUpgrade ? `${updateCmd}\nzk result ${job.id}` : `zk result ${job.id}`,
    role: job.role?.id || undefined,
    engine: job.kind || undefined,
    jobId: job.id,
    project: job.project ?? null,
    endedAt: jobTime(job),
  };
}

// 把一组工单按 parent / substituteFor / substitutedBy / retriedBy 合成接力链
function groupChains(jobs) {
  const parent = new Map();
  const find = (id) => {
    let cur = id;
    while (parent.has(cur) && parent.get(cur) !== cur) cur = parent.get(cur);
    let p = id;
    while (p !== cur) {
      const next = parent.get(p);
      parent.set(p, cur);
      p = next;
    }
    return cur;
  };
  const unite = (a, b) => {
    if (!a || !b) return;
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  for (const j of jobs) {
    if (!j?.id) continue;
    if (!parent.has(j.id)) parent.set(j.id, j.id);
    for (const link of [j.parent, j.substituteFor, j.substitutedBy, j.retriedBy]) {
      if (link) unite(j.id, link);
    }
  }
  const groups = new Map();
  for (const j of jobs) {
    if (!j?.id) continue;
    const key = find(j.id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(j);
  }
  return [...groups.values()];
}

// 4. 外派失败了没人看（扫描最近 3 天内的接力链，同一条接力链只报一条）
function checkFailedJobs({ now, jobs, roles, cfg, getInbox, readLog, getJob, getReport, platform }) {
  const problems = [];
  const failedDays = new Set();
  const cutoff = now - JOB_LOOKBACK_MS;
  let inboxCache = null;
  const readInbox = () => (inboxCache ??= getInbox());

  for (const chain of groupChains(jobs)) {
    const latestTime = chain.reduce((m, j) => Math.max(m, jobTime(j) ?? -Infinity), -Infinity);
    if (latestTime < cutoff) continue;
    if (chain.some(isJobActive)) continue;

    // 链的末尾：没有被链内其他单指为上游、自身也没有后续的单
    const hasChild = new Set();
    for (const j of chain) {
      if (j.parent) hasChild.add(j.parent);
      if (j.substituteFor) hasChild.add(j.substituteFor);
      if (j.retriedBy || j.substitutedBy) hasChild.add(j.id);
    }
    const tails = chain.filter((j) => !hasChild.has(j.id)).sort((a, b) => (jobTime(b) ?? 0) - (jobTime(a) ?? 0));
    const tail = tails[0] || [...chain].sort((a, b) => (jobTime(b) ?? 0) - (jobTime(a) ?? 0))[0];
    if (!tail || !shouldReportFailedTail(tail, readInbox())) continue;
    if (isObsoleteModelFailure(tail, { roles, cfg, readLog })) continue;

    // 链首：优先从链尾往回追溯到没有上游的那一单
    const rootId = chainRootId(tail, getJob) || [...chain].sort((a, b) => (millis(a.started) ?? 0) - (millis(b.started) ?? 0))[0].id;
    const finance = financeFailure(tail, rootId, getJob, getReport);
    if (finance?.resolved) continue;
    if (finance?.kind === 'daily') failedDays.add(finance.id);
    problems.push(buildFailedJobProblem(tail, rootId, { roles, readLog, finance, platform }));
  }
  return { problems, failedDays };
}

// 单个刚结束的外派任务是否应进失败待处理（外派结束时立即调用）
export function checkFailedJob(job, { roles, cfg, getJob = C.getJob, getReport, inbox, readLog, platform } = {}) {
  if (!job || isJobActive(job)) return null;
  const allInbox = inbox ?? C.listInbox(true);
  if (!shouldReportFailedTail(job, allInbox)) return null;
  const roleList = roles ?? C.loadRoles();
  const curCfg = cfg ?? C.loadConfig();
  if (isObsoleteModelFailure(job, { roles: roleList, cfg: curCfg, readLog })) return null;
  const rootId = chainRootId(job, getJob) || job.id;
  const finance = financeFailure(job, rootId, getJob, getReport);
  if (finance?.resolved) return null;
  return buildFailedJobProblem(job, rootId, { roles: roleList, readLog, finance, platform });
}

function projectSettingsProblem(name) {
  return {
    id: 'project-settings:' + name,
    project: name,
    level: 'bad',
    title: `项目「${name}」的设置文件无法读取或格式有误`,
    detail: C.projectSettingsWarning(name),
    fix: '修好后重开中控，让项目重新接上钩子。',
  };
}

// 启动时只同步项目设置，其他自查仍按原来的时间运行。
export function syncProjectSettingsInbox(invalid, opts = {}) {
  const problems = invalid.map((p) => projectSettingsProblem(p.name));
  const keys = new Set(problems.map((p) => HEALTH_PREFIX + p.id));
  clearDisappearedHealthInbox(keys, opts, HEALTH_PREFIX + 'project-settings:');
  for (const p of problems) upsertHealthInbox(p, opts);
}

// 只有当前项目经理那家异常才进红点列表，其余在系统检查清单里提示。
export function setupHealth(engines = setupEngines(), main = C.mainEngine()) {
  const key = engines[main] ? main : 'claude';
  const bad = ['missing', 'signed-out'].includes(engines[key].state);
  const detail = ENGINES.map((e) => {
    const { state, fix, checkedAt } = engines[e];
    if (state === 'ready') return `${C.ENGINE_NAME[e]} 已登录`;
    if (state === 'checking') return fix.text;
    if (!checkedAt) return `${C.ENGINE_NAME[e]} 尚未检查`;
    return `${fix.text}，运行 ${fix.command}`;
  }).join('。');
  return { key: 'setup', ok: !bad, title: '三家能不能用', detail };
}

// 中控自查总入口：所有依赖均可传进来，方便测试
export function runHealthCheck(opts = {}) {
  const now = opts.now ?? Date.now();
  const platform = opts.platform;
  const roles = opts.roles ?? C.loadRoles();
  const enginesOff = opts.enginesOff ?? C.enginesOff();
  const cfg = opts.cfg ?? C.loadConfig();
  const catalog = typeof opts.cachedModels === 'function'
    ? opts.cachedModels()
    : opts.cachedModels !== undefined
      ? opts.cachedModels
      : defaultCachedModels();
  const claudeModels = opts.claudeModels !== undefined ? opts.claudeModels : CLAUDE_MODELS;
  const jobs = opts.jobs ?? C.listJobs(500);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const getJob = opts.getJob ?? ((id) => byId.get(id) ?? C.getJob(id));
  const usage = opts.usage !== undefined ? opts.usage : defaultEngineUsage();
  const getReport = opts.getReport ?? defaultGetReport;
  const getInbox = () => (opts.inbox !== undefined ? opts.inbox : C.listInbox(true));
  const readLog = opts.readLog;
  const failed = checkFailedJobs({ now, jobs, roles, cfg, getInbox, readLog, getJob, getReport, platform });
  const setup = setupHealth(opts.setupEngines, C.mainEngine(roles));

  return [
    ...(!setup.ok ? [{ id: setup.key, level: 'bad', title: setup.title, detail: setup.detail }] : []),
    ...(opts.projects ?? C.listProjects()).filter((p) => !p.missing && C.readProjectSettings(p.dir) === null)
      .map((p) => projectSettingsProblem(p.name)),
    ...checkRoleModels({ now, roles, enginesOff, catalog, claudeModels, cfg, jobs, readLog, getJob, getReport, platform }),
    ...checkQuotaFreshness({ now, enginesOff, usage, jobs }),
    ...checkDailyReport({ now, getReport, failedDays: failed.failedDays }),
    ...failed.problems,
  ];
}

export function notifyHealthProblem(problem, item = null, notify = C.macNotify) {
  if (!problem || typeof notify !== 'function') return;
  const link = item?.id ? C.pageLink({ inbox: item.id }) : problem.jobId ? C.pageLink({ job: problem.jobId }) : undefined;
  notify(...C.noticeArgs('health', { 项目: problem.project || null, 内容: problem.title }, link ? { link } : {}));
}

function inboxPayload(p) {
  const fixLine = p.fix ? (p.fix.startsWith('建议') ? p.fix : `修法：${p.fix}`) : '';
  const detail = [p.detail, fixLine].filter(Boolean).join('\n');
  return {
    key: HEALTH_PREFIX + p.id,
    once: true,
    source: 'zk',
    session: null,
    project: p.project ?? null,
    jobId: p.jobId ?? null,
    title: p.title,
    detail,
  };
}

function upsertHealthInbox(p, { notify = C.macNotify, sendNotice = true, now = Date.now() } = {}) {
  const payload = inboxPayload(p);
  const created = C.addInbox({ ...payload, createdAt: now });
  if (created) {
    if (sendNotice) notifyHealthProblem(p, created, notify);
    return { item: created, created: true };
  }
  const existing = C.listInbox(true).find((i) => i.key === payload.key);
  if (!existing) return { item: null, created: false };
  if (existing.status === 'open') {
    if (existing.title !== payload.title || existing.detail !== payload.detail || existing.jobId !== payload.jobId) {
      const updated = C.updateInbox(existing.id, (cur) =>
        cur.status === 'open' ? { ...cur, title: payload.title, detail: payload.detail, jobId: payload.jobId, updated: C.now() } : null,
      );
      return { item: updated || existing, created: false };
    }
    return { item: existing, created: false };
  }
  // 上一次是自查修好后自动关掉的，现在同问题再次出现（复发）：重新打开并发一次通知
  if (existing.status === 'resolved' && existing.resolvedBy === 'health') {
    const reopened = C.updateInbox(existing.id, (cur) => {
      if (cur.status !== 'resolved' || cur.resolvedBy !== 'health') return null;
      const next = {
        ...cur,
        project: payload.project,
        jobId: payload.jobId,
        title: payload.title,
        detail: payload.detail,
        created: new Date(now).toISOString(),
        createdAt: now,
        status: 'open',
      };
      delete next.resolved;
      delete next.resolvedBy;
      delete next.resolvedNote;
      delete next.relayed;
      delete next.relayedAt;
      delete next.relayedNote;
      return next;
    });
    if (reopened) {
      if (sendNotice) notifyHealthProblem(p, reopened, notify);
      return { item: reopened, created: true };
    }
  }
  return { item: existing, created: false };
}

// 超过 3 天扫描窗口的旧外派失败待处理：只要这条链在磁盘上仍是未解决的失败态（且不是已换模型/工具的旧模型报错），就不因超窗被误关
function isOldUnresolvedJobChain(rootId, now, jobs, { roles, cfg, readLog, getReport } = {}) {
  const list = jobs ?? C.readJobs();
  if (!list.length) return false;
  const chains = groupChains(list);
  const chain = chains.find((g) => g.some((j) => j.id === rootId));
  if (!chain) return false;
  const latestTime = chain.reduce((m, j) => Math.max(m, jobTime(j) ?? -Infinity), -Infinity);
  if (latestTime >= now - JOB_LOOKBACK_MS) return false;
  if (chain.some(isJobActive)) return false;
  const hasChild = new Set();
  for (const j of chain) {
    if (j.parent) hasChild.add(j.parent);
    if (j.substituteFor) hasChild.add(j.substituteFor);
    if (j.retriedBy || j.substitutedBy) hasChild.add(j.id);
  }
  const tails = chain.filter((j) => !hasChild.has(j.id)).sort((a, b) => (jobTime(b) ?? 0) - (jobTime(a) ?? 0));
  const tail = tails[0];
  if (!tail || !shouldReportFailedTail(tail, C.listInbox(true))) return false;
  if (financeFailure(tail, rootId, (id) => list.find((j) => j.id === id), getReport)?.resolved) return false;
  if (isObsoleteModelFailure(tail, { roles: roles ?? C.loadRoles(), cfg: cfg ?? C.loadConfig(), readLog })) return false;
  return true;
}

// 把已消失问题的 health:* 待处理标成恢复：未关的自动关掉，用户/总秘书手动关掉的改成 resolvedBy: 'health' 以便复发时重新提醒
function clearDisappearedHealthInbox(activeKeys, { now, jobs, roles, cfg, readLog, getReport } = {}, onlyPrefix) {
  const resolved = [];
  for (const it of C.listInbox(true)) {
    const key = String(it.key || '');
    if (onlyPrefix && !key.startsWith(onlyPrefix)) continue;
    if (it.status === 'open' && key.startsWith('net-retry:')) {
      // 网络重试用尽的提醒由运行器单独写入；只收起已经补写的报表单。
      const getJob = jobs ? (id) => jobs.find((j) => j.id === id) : C.getJob;
      const job = getJob(it.jobId);
      if (job?.source !== 'finance') continue;
      const finance = financeFailure(job, chainRootId(job, getJob), getJob, getReport);
      if (!finance?.resolved) continue;
    } else if (!key.startsWith(HEALTH_PREFIX) || activeKeys.has(key)) continue;
    if (key.startsWith(`${HEALTH_PREFIX}job:`)) {
      const rootId = key.slice(`${HEALTH_PREFIX}job:`.length);
      if (isOldUnresolvedJobChain(rootId, now, jobs, { roles, cfg, readLog, getReport })) continue;
    }
    if (it.status === 'open') {
      C.resolveInbox(it.id, { resolvedBy: 'health', resolvedNote: '中控自查已恢复' });
      resolved.push(it.id);
    } else if (it.status === 'resolved' && it.resolvedBy !== 'health') {
      C.updateInbox(it.id, (cur) =>
        cur.status === 'resolved' && cur.resolvedBy !== 'health'
          ? { ...cur, resolvedBy: 'health', resolvedNote: '问题已消失' }
          : null,
      );
    }
  }
  return resolved;
}

// 把自查结果同步到待处理：新问题进待处理（key: health:<id>，once）并发一次 Mac 通知，修好的自动关掉；
// 首次启用自查时记下开始时间，只把启用之后结束的失败单放进待处理。
export function syncHealthInbox(problems, { now = Date.now(), notify = C.macNotify, jobs, roles, cfg, readLog, getReport, since } = {}) {
  const list = Array.isArray(problems) ? problems : [];
  const cutoff = since !== undefined ? since : ensureHealthSince(now);
  const activeKeys = new Set(list.map((p) => HEALTH_PREFIX + p.id));
  const opened = [];
  const resolved = clearDisappearedHealthInbox(activeKeys, { now, jobs, roles, cfg, readLog, getReport });

  for (const p of list) {
    if (p.id === 'setup') continue;
    if (String(p.id || '').startsWith('job:') && cutoff != null && Number.isFinite(p.endedAt) && p.endedAt < cutoff) {
      continue;
    }
    const res = upsertHealthInbox(p, { notify, sendNotice: true, now });
    if (res.created && res.item) opened.push(res.item);
  }

  return { opened, resolved };
}

// 只关掉已经修好的自查待处理（含把已消失的人工已处理项标回 resolvedBy: 'health'），不新建条目
export function resolveFixedHealthInbox(opts = {}) {
  const pending = C.listInbox(true).some((i) =>
    (i.key?.startsWith(HEALTH_PREFIX) && (i.status === 'open' || i.resolvedBy !== 'health')) ||
    (i.status === 'open' && i.key?.startsWith('net-retry:')));
  if (!pending) return [];
  const now = opts.now ?? Date.now();
  const problems = runHealthCheck({ ...opts, now });
  const activeKeys = new Set(problems.map((p) => HEALTH_PREFIX + p.id));
  return clearDisappearedHealthInbox(activeKeys, { ...opts, now });
}

// 外派任务结束时立即处理第 4 项：符合条件就马上进待处理（同一接力链只进一次）
export function reportFailedJob(job, { notify = C.macNotify, sendNotice = true, roles, cfg, getJob = C.getJob, getReport, inbox, readLog, now = Date.now() } = {}) {
  const problem = checkFailedJob(job, { roles, cfg, getJob, getReport, inbox, readLog });
  if (!problem) return null;
  ensureHealthSince(Math.min(now, problem.endedAt ?? now));
  const { item, created } = upsertHealthInbox(problem, { notify, sendNotice, now });
  return { problem, item, created };
}

// 接力或续接的后续单成功做完时，立刻关掉这条接力链的失败待处理
export function resolveJobHealth(job, { getJob = C.getJob } = {}) {
  if (!job?.id) return false;
  const rootId = chainRootId(job, getJob) || job.id;
  const key = `${HEALTH_PREFIX}job:${rootId}`;
  const hit = C.listInbox(true).find((i) => i.key === key);
  if (!hit) return false;
  if (hit.status === 'open') {
    C.resolveInbox(hit.id, { resolvedBy: 'health', resolvedNote: `后续外派任务 ${job.id} 已完成` });
    return true;
  }
  if (hit.status === 'resolved' && hit.resolvedBy !== 'health') {
    C.updateInbox(hit.id, (cur) =>
      cur.status === 'resolved' && cur.resolvedBy !== 'health'
        ? { ...cur, resolvedBy: 'health', resolvedNote: cur.resolvedNote || `后续外派任务 ${job.id} 已完成` }
        : null,
    );
  }
  return false;
}

// 给 zk health 打印用（页面和待处理不显示命令行，命令行只在这里拼出来）
export function formatHealthReport(problems) {
  const list = Array.isArray(problems) ? problems : [];
  if (!list.length) return '中控自查：一切正常';
  const lines = [`中控自查：发现 ${list.length} 个问题`];
  for (const p of list) {
    const tag = p.level === 'bad' ? '[严重]' : '[提醒]';
    lines.push(`${tag} ${p.title}`);
    for (const l of String(p.detail || '').split('\n').filter(Boolean)) lines.push(`  ${l}`);
    if (p.fix) lines.push(`  ${p.fix.startsWith('建议') ? p.fix : '修法：' + p.fix}`);
    if (p.cmd) for (const cmd of p.cmd.split('\n')) lines.push(`  命令：${cmd}`);
  }
  return lines.join('\n');
}
