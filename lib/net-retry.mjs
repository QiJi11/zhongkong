// 网络错误只从工具的诊断中认，派活单、工具操作和正常回答里都可能引用同样的报错。
import fs from 'node:fs';
import * as C from './core.mjs';
import { clock, detectQuota, seatTask } from './relay.mjs';

const CONTINUE = '刚才网络断了，活没做完就停了。副本里你已经改了的都还在，先看一下现在的改动，接着把没做完的做完，按原来的格式交回。';
const CONNECTION = /no route to host|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)\b|socket hang up|(?:stream|connection) (?:was )?(?:reset|closed|lost|disconnected|timed out)|TLS handshake timeout|502(?:\s*[:-])?\s+Bad Gateway|503(?:\s*[:-])?\s+Service Unavailable|UNAVAILABLE \(code 503\)|(?:HTTP|status(?: code)?)\s*[:=]?\s*(?:502|503)\b/i;
const SERVICE = /\boverloaded(?:_error)?\b|\b529\b|fetch failed|failed to fetch|error sending request|network ?(?:error|issue)|connection error|stream ended before (?:the )?(?:response|turn)/i;
const NO_SESSION = /(?:no (?:saved )?(?:conversation|session|thread|rollout) found|(?:unknown|invalid) (?:conversation|session|thread)(?: id)?|(?:conversation|session|thread|rollout)\b[^\n]{0,100}?(?:not found|does not exist|no longer exists)|(?:cannot|could not|failed to) find (?:a |the )?(?:conversation|session|thread|rollout))/i;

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
  for (const line of String(log || '').split('\n')) {
    let row;
    if (line.trimStart().startsWith('{')) {
      try { row = JSON.parse(line); } catch {}
    }
    if (engine === 'gemini' && (/^jetski: no output produced.*required the ".+" permission/.test(line) ||
      (row?.event === 'result' && !String(row.result?.response || '').trim() && row.result?.denied_actions?.length))) return false;
    if (row?.is_error || row?.result?.status === 'ERROR' || row?.type === 'turn.failed') failed = true;
    const error = diagnosticLine(line, row);
    if (error) errors.push(error);
  }
  return failed && retryableDiagnostic(engine, errors.join('\n'));
}

function retryableDiagnostic(engine, text) {
  if (detectQuota(text) || /\b(?:cancelled|canceled|interrupted|aborted|stopped) by (?:the )?user\b/i.test(text)) return false;
  if (CONNECTION.test(text) || SERVICE.test(text)) return true;
  return engine === 'gemini' && text.split('\n').some((line) => {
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
    detail: `网络恢复后可以运行：${resumeTool} resume ${job.id} "接着把没做完的做完，按原来的格式交回。"` });
}

// 派活时就已独立启动的 _run 进程持有定时器，server 和 zk wait 都不用开着。
export async function retryNetworkJob(job, plan, follow, resumeTool) {
  const interrupted = await new Promise((resolve) => {
    const stop = () => finishWait(true);
    const timer = setTimeout(finishWait, Math.max(0, plan.at - Date.now()), false);
    function finishWait(stopped) {
      clearTimeout(timer);
      process.off('SIGTERM', stop);
      resolve(stopped);
    }
    process.once('SIGTERM', stop);
  });
  C.withLock(C.jobFile(job.id), () => {
    const current = C.getJob(job.id);
    if (!current?.retrying) return;
    if (interrupted || current.stopRequested) {
      C.saveJob({ ...current, status: 'stopped', stopRequested: true, retrying: undefined, statusNote: undefined, netRetryAt: undefined });
      C.settleTask(current, 'todo');
      return;
    }
    try {
      if (!fs.existsSync(current.cwd)) throw new Error('原来的工作目录已经不在了');
      const retry = follow(current, plan.fresh ? seatTask(current) : CONTINUE, {}, {
        netRetryCount: plan.count, fresh: plan.fresh,
      });
      C.saveJob({ ...current, retrying: undefined, retriedBy: retry.id });
    } catch (e) {
      const failed = C.saveJob({ ...current, retrying: undefined, retryError: e.message, statusNote: `网络断了，自动重试没能启动：${e.message}` });
      C.settleTask(failed, 'blocked');
      reportNetworkFailure(failed, resumeTool);
    }
  });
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
