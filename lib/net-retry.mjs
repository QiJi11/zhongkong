// 网络错误只从工具的诊断中认，派活单、工具操作和正常回答里都可能引用同样的报错。
import { watchStop } from './platform.mjs';
import fs from 'node:fs';
import * as C from './core.mjs';
import { REPORT_RETRY_FIX } from './finance-text.mjs';
import { clock, detectQuota, seatTask } from './relay.mjs';

const CONTINUE = '刚才网络断了，活没做完就停了。副本里你已经改了的都还在，先看一下现在的改动，接着把没做完的做完，按原来的格式交回。';
const CONNECTION = /no route to host|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|socket hang up|(?:stream|connection) (?:was )?(?:reset|closed|lost|disconnected|timed out)|TLS handshake timeout|502(?:\s*[:-])?\s+Bad Gateway|503(?:\s*[:-])?\s+Service Unavailable|UNAVAILABLE \(code 503\)|(?:HTTP|status(?: code)?)\s*[:=]?\s*(?:502|503)\b/i;
const SERVICE = /\boverloaded(?:_error)?\b|\b529\b|fetch failed|failed to fetch|error sending request|network ?(?:error|issue)|connection error|stream ended before (?:the )?(?:response|turn)/i;
const NO_SESSION = /(?:no (?:saved )?(?:conversation|session|thread|rollout) found|(?:unknown|invalid) (?:conversation|session|thread)(?: id)?|(?:conversation|session|thread|rollout)\b[^\n]{0,100}?(?:not found|does not exist|no longer exists)|(?:cannot|could not|failed to) find (?:a |the )?(?:conversation|session|thread|rollout))/i;

// 运行器记诊断时，给「这一单就此失败」的那几种行加这个前缀，判断网络错误时只看最后那条致命错误
export const FATAL_PREFIX = 'error[final]: ';
// 工具自己会恢复的瞬时报错（比如 Codex 的「stream disconnected, retrying」），不算这一单失败的原因
const RECOVERABLE = /\b(?:retrying|reconnecting)\b/i;
const CODEX_RECONNECT_END = /\breconnecting(?:\.{3}|…)?\s*([1-9]\d*)\s*\/\s*\1\b/i;
const CODEX_CONNECTION = /\bworkspace routing discovery (?:failed|timed out)\b|\bconnection refused\b/i;
// 没有致命错误标记（纯文本报错）时，只看最后这么多行
const TAIL_LINES = 10;

// 这一行是不是让这一单失败的那条致命错误：Codex 的 turn.failed、Claude 出错的 result、Gemini 出错的 result
export function isFatalRow(row) {
  if (!row) return false;
  return row.type === 'turn.failed' || (row.type === 'result' && !!row.is_error)
    || ((!row.event || row.event === 'result') && (row.result?.status === 'ERROR' || !!row.result?.error));
}

function isFatalLine(line, row) {
  return isFatalRow(row) || line.startsWith(FATAL_PREFIX) || /^\s*AGY_ERROR:/.test(line);
}

export function diagnosticLine(line, row) {
  if (!row) return line.startsWith('# ') ? '' : line;
  if (!row.type && !row.event && row.code) return line;
  if ((!row.event || row.event === 'result') && row.result?.error) return JSON.stringify(row.result.error);
  if (row.error || row.is_error || /error|fail/i.test([row.type, row.event, row.subtype, row.item?.type].join(' '))) {
    return [row.error, row.errors, row.result, row.message, row.item?.message].filter(Boolean).map((value) =>
      typeof value === 'string' ? value : JSON.stringify(value)).join(' ') || line;
  }
  return '';
}

export function isNetworkError(engine, log, exitCode) {
  if (!['gemini', 'codex', 'claude'].includes(engine) || exitCode == null || [130, 137, 143].includes(exitCode)) return false;
  let failed = exitCode !== 0;
  const errors = [];
  for (const line of String(log || '').split(/\r?\n/)) {
    let row;
    if (line.trimStart().startsWith('{')) {
      try { row = JSON.parse(line); } catch {}
    }
    if (engine === 'gemini' && (/^jetski: no output produced.*required the ".+" permission/.test(line) ||
      (row?.event === 'result' && !String(row.result?.response || '').trim() && row.result?.denied_actions?.length))) return false;
    if (row?.is_error || row?.result?.status === 'ERROR' || row?.type === 'turn.failed') failed = true;
    const error = diagnosticLine(line, row);
    if (!error) continue;
    const fatal = isFatalLine(line, row);
    const recovering = !fatal && (RECOVERABLE.test(error) ||
      (engine === 'codex' && /Falling back from WebSockets to HTTPS transport/i.test(error)));
    if (recovering && engine !== 'codex') continue;
    errors.push({ text: error, fatal, recovering });
  }
  return failed && retryableDiagnostic(engine, finalErrors(engine, errors));
}

// 只留最后那条致命错误：Gemini 紧挨着的 AGY_ERROR 和出错的 result 算同一次失败，
// 它后面的诊断也带上（比如随后报的额度用完、用户取消）。中途报过又自己恢复了的错误不再算进来。
// 没有致命行的纯文本报错只看最后几行
function finalErrors(engine, errors) {
  let last = -1;
  for (let i = errors.length - 1; i >= 0; i--) {
    if (errors[i].fatal) { last = i; break; }
  }
  if (last < 0) return errors.slice(-TAIL_LINES);
  let start = last;
  if (engine !== 'codex') {
    while (start > 0 && errors[start - 1].fatal) start--;
  }
  return errors.slice(start);
}

function retryableDiagnostic(engine, errors) {
  const text = errors.map((e) => e.text).join('\n');
  if (detectQuota(text) || /\b(?:cancelled|canceled|interrupted|aborted|stopped) by (?:the )?user\b/i.test(text)) return false;
  // Codex 换传输方式时也会重连到 5/5。只有它是最终诊断（或 turn.failed 本身）才算用尽。
  if (engine === 'codex') {
    const causes = errors[0]?.fatal ? [errors[0]] : errors;
    const last = causes.at(-1);
    if (!last) return false;
    if (CODEX_RECONNECT_END.test(last.text)) return true;
    if (!last.recovering && CODEX_CONNECTION.test(last.text)) return true;
    return causes.some((e) => !e.recovering && (CONNECTION.test(e.text) || SERVICE.test(e.text)));
  }
  if (CONNECTION.test(text) || SERVICE.test(text)) return true;
  return engine === 'gemini' && text.split(/\r?\n/).some((line) => {
    const match = line.match(/^\s*AGY_ERROR:\s*(\{.*\})\s*$/);
    if (!match) return false;
    try { return JSON.parse(match[1]).retryable === true; } catch { return false; }
  });
}

// 接不上旧会话时，当前这次重试直接改派原派活单，不再消耗一次网络重试。
export function networkPlan(job, errors, exitCode, cfg, now = Date.now()) {
  const count = job.netRetryCount || 0;
  const fresh = count > 0 && job.resumeSession && NO_SESSION.test(errors);
  if ([130, 137, 143].includes(exitCode)) return null;
  if (!fresh && !isNetworkError(job.kind, errors, exitCode)) return null;
  if (!fresh && count >= cfg.netRetry.max) {
    return { exhausted: true, statusNote: count ? `网络断了，重试 ${count} 次都没连上` : '网络断了，未自动重试' };
  }
  const delays = cfg.netRetry.delaysMin;
  const at = now + (fresh ? 0 : (delays[count] ?? delays.at(-1)) * 60000);
  const next = fresh ? count : count + 1;
  return {
    count: next, at, fresh: fresh || !job.sessionId || (job.kind === 'gemini' && !cfg.gemini.resumeFlag),
    statusNote: fresh ? '原对话无法续接，在原目录重新派出任务' : `网络断了，第 ${next} 次自动重试（约 ${clock(at)}）`,
  };
}

export function reportNetworkFailure(job, resumeTool) {
  const role = C.findRole(job.role?.id)?.name || job.role?.name;
  C.addInbox({ key: `net-retry:${job.id}`, once: true, project: job.project, jobId: job.id, source: 'zk',
    title: `${role ? role + '的' : ''}外派任务${job.statusNote}`,
    detail: job.source === 'finance' ? `${C.jobTaskTitle({ task: seatTask(job) })}。网络恢复后，${REPORT_RETRY_FIX}`
      : `网络恢复后可以运行：${resumeTool} resume ${job.id} "接着把没做完的做完，按原来的格式交回。" --keep-round` });
}

// 派活时就已独立启动的 _run 进程持有定时器，server 和 zk wait 都不用开着。
export async function retryNetworkJob(job, plan, follow, resumeTool) {
  const interrupted = await new Promise((resolve) => {
    const stop = () => finishWait(true);
    const timer = setTimeout(finishWait, Math.max(0, plan.at - Date.now()), false);
    function finishWait(stopped) {
      clearTimeout(timer);
      unwatch();
      resolve(stopped);
    }
    const unwatch = watchStop(C.jobStop(job.id), stop);
  });
  try {
    const after = C.withLock(C.jobFile(job.id), () => {
      const current = C.getJob(job.id);
      if (!current?.retrying) return null;
      if (interrupted || current.stopRequested) {
        return { stopped: C.saveJob({ ...current, status: 'stopped', stopRequested: true, retrying: undefined, statusNote: undefined, netRetryAt: undefined }) };
      }
      try {
        if (!fs.existsSync(current.cwd)) throw new Error('原来的工作目录已经不在了');
        const retry = follow(current, plan.fresh ? seatTask(current) : CONTINUE, {}, {
          netRetryCount: plan.count, fresh: plan.fresh,
        });
        C.saveJob({ ...current, retrying: undefined, retriedBy: retry.id });
        return null;
      } catch (e) {
        return { failed: C.saveJob({ ...current, ...retryFailedPatch(e) }) };
      }
    });
    // 任务图和待处理放到工单锁外面写：任务图正忙时不影响工单已经落下的终态
    if (after?.stopped) {
      try { C.settleTask(after.stopped, 'todo'); } catch {}
    } else if (after?.failed) {
      settleRetryFailure(after.failed, resumeTool);
    }
  } catch (e) {
    failNetworkRetry(job, e, resumeTool);
  }
}

function retryFailedPatch(e) {
  const message = e?.message || String(e);
  return { retrying: undefined, retryError: message, statusNote: `网络断了，自动重试没能启动：${message}` };
}

function settleRetryFailure(failed, resumeTool) {
  try { C.settleTask(failed, 'blocked'); } catch {}
  try { reportNetworkFailure(failed, resumeTool); } catch {}
}

// 等完以后的处理出错（比如工单锁一直拿不到）：也要落到一个终态，任务图标受阻、进待处理，
// 不能让旧单一直停在「正在等重试」
export function failNetworkRetry(job, e, resumeTool) {
  const patch = retryFailedPatch(e);
  let failed;
  try {
    failed = C.updateJob(job.id, patch);
  } catch {
    // 锁还是拿不到：直接写，免得旧单永远停在 retrying
    try {
      failed = C.saveJob({ ...(C.getJob(job.id) || job), ...patch });
    } catch {
      failed = { ...job, ...patch };
    }
  }
  settleRetryFailure(failed, resumeTool);
  return failed;
}

export function latestRetry(id) {
  let job = C.markLostJob(id);
  while (job?.retriedBy) {
    const next = C.markLostJob(job.retriedBy);
    if (!next) break;
    job = next;
  }
  return job;
}
