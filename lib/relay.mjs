// 接力：有人倒下了（额度用完、被限流）换一家接着做；每个项目一份团队共享上下文，谁接手都知道前面做到哪了
import fs from 'node:fs';
import path from 'node:path';
import * as C from './core.mjs';

export const ENGINE_NAME = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

// ---------- 认出额度用完 ----------
// 只拿失败的外派任务的报错文字来认（不看它正常的输出，免得它写限流相关的代码时被误认）
const QUOTA_PATTERNS = [
  [/usage\s+limit/i, '套餐额度用完了'],
  [/\b5[- ]?hour\s+limit|weekly\s+limit|limit\s+will\s+reset/i, '周期额度用完了'],
  [/quota\s+(?:exceeded|exhausted)|resource[_\s]exhausted|exceeded\s+your\s+current\s+quota/i, '账号额度用完了'],
  [/insufficient[_\s]+(?:user[_\s]+)?(?:quota|balance|credits?)|credit\s+balance\s+is\s+too\s+low|payment\s+required|\b402\b/i, '余额不足'],
  [/rate[\s_-]?limit(?:ed|\s+exceeded|\s+reached)?|too\s+many\s+requests|\b429\b/i, '被限流了'],
  [/额度(?:已)?(?:用完|用尽|不足|耗尽)|余额不足|超出限额/, '额度用完了'],
];

// 返回 { reason, minutes, until } 或 null。minutes / until 是报错里写的多久后恢复（没写就是 null）
export function detectQuota(text) {
  const s = String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
  const hit = QUOTA_PATTERNS.find(([re]) => re.test(s));
  if (!hit) return null;
  // Claude：「Claude AI usage limit reached|1764633600」，竖线后面是恢复时间（秒）
  const epoch = s.match(/limit\s+reached\|(\d{10})\b/i);
  const hours = s.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|小时)/i);
  const mins = s.match(/(\d+)\s*(?:minutes?|mins?|分钟)/i);
  const minutes = hours ? Math.round(Number(hours[1]) * 60) : mins ? Number(mins[1]) : null;
  return { reason: hit[1], minutes, until: epoch ? Number(epoch[1]) * 1000 : null };
}

// ---------- 冷却：某一家额度用完了，到点之前不再派给它 ----------
const cooldownFile = () => path.join(C.STATE, 'cooldown.json');

export function cooldowns(nowMs = Date.now()) {
  const out = {};
  for (const [engine, r] of Object.entries(C.readJSON(cooldownFile(), {}) || {})) {
    if (ENGINE_NAME[engine] && r && r.until > nowMs) out[engine] = r;
  }
  return out;
}

// 冷却多久：报错里写了就按它（5 分钟到 10 小时之间），没写按 config 的 failover.cooldownMin
export function cooldownUntil(quota, nowMs = Date.now(), cfg = C.loadConfig()) {
  if (quota.until && quota.until > nowMs) return Math.min(quota.until, nowMs + 600 * 60000);
  const min = quota.minutes ?? cfg.failover?.cooldownMin ?? 60;
  return nowMs + Math.min(Math.max(min, 5), 600) * 60000;
}

export function setCooldown(engine, { until, reason, job = null }) {
  C.ensureDirs();
  const all = C.readJSON(cooldownFile(), {}) || {};
  all[engine] = { until, reason, job, at: Date.now() };
  C.writeJSON(cooldownFile(), all);
}

export function clearCooldown(engine) {
  const all = C.readJSON(cooldownFile(), {}) || {};
  if (!(engine in all)) return false;
  delete all[engine];
  C.writeJSON(cooldownFile(), all);
  return true;
}

export const minutesLeft = (r, nowMs = Date.now()) => Math.max(1, Math.ceil((r.until - nowMs) / 60000));

// ---------- 谁来接 ----------
// 位子还是原来的职位，只是换一家来坐。写代码的位子只有 Claude 能接（在同一个隔离副本里接着改）；
// 只读的位子按 config 的 failover.order 找第一家：没在冷却、这一串里还没试过、也不是这个位子本来那家
export function pickSubstitute(job, { cool = cooldowns(), order } = {}) {
  const seat = job.coveringFor || job.kind;
  const tried = new Set([seat, job.kind, ...(job.failoverTried || [])]);
  const candidates = job.mode === 'write' ? ['claude'] : order || C.loadConfig().failover?.order || ['claude', 'codex', 'gemini'];
  return candidates.find((e) => ENGINE_NAME[e] && !tried.has(e) && !cool[e]) || null;
}

export function substituteModel(engine, cfg = C.loadConfig()) {
  if (engine === 'claude') return { model: cfg.claude.model };
  if (engine === 'codex') return { model: cfg.codex.review.model, effort: cfg.codex.review.effort };
  return { model: cfg.gemini.model };
}

// 接替的人看的说明：前一位是谁、为什么停、停之前做到哪了
export function handoffNote(prev, reason, { output = '', changes = [] } = {}) {
  const seat = ENGINE_NAME[prev.coveringFor || prev.kind] || prev.kind;
  const who = prev.role?.name ? `「${prev.role.name}」这个位子` : '这个位子';
  const lines = [
    '# 接替说明',
    `${who}原来由 ${ENGINE_NAME[prev.kind] || prev.kind} 在做${prev.kind !== seat ? `（它也是替 ${seat} 顶上的）` : ''}，它${reason}，中途停了，现在换你接着做。`,
    '不要从头再来：先看清它已经做到哪，接着把没做完的做完；交回格式照下面的规矩。',
  ];
  if (changes.length) lines.push('', '隔离副本里已经有它留下的改动（git status）：', ...changes.slice(0, 40).map((c) => '  ' + c));
  const tail = String(output || '').trim();
  if (tail) lines.push('', '它停下前最后说的：', tail.length > 1500 ? '…' + tail.slice(-1500) : tail);
  return lines.join('\n');
}

// 续接过的外派任务，派活单只是最后追加的那句：往前找回原来的派活单，接替的人要看全
export function seatTask(job, getJob = C.getJob) {
  const parts = [];
  let cur = job;
  for (let i = 0; cur && i < 6; i++) {
    parts.unshift(cur.task || '');
    if (!cur.parent || cur.substituteFor) break;
    cur = getJob(cur.parent);
  }
  if (parts.length === 1) return parts[0];
  return `${parts[0]}\n\n后来追加的要求（按先后）：\n${parts.slice(1).map((t, i) => `${i + 1}. ${t}`).join('\n')}`;
}

// ---------- 团队共享上下文 ----------
// 每个项目一份：每项外派任务结束时记一条（谁、做了什么、结果、还剩什么），派活时带最近几条，
// 新开的主控对话开头也带上。这样谁倒下了、换谁接手，都能从同一份记录接着做
const CONTEXT_DIR = () => path.join(C.STATE, 'context');
export const contextFile = (project) => path.join(CONTEXT_DIR(), `${C.sessionName(project)}.jsonl`);
const KEEP = 200;

// 「没做完 / 拿不准的地方」那一节（写代码的交回格式里有），写「无」就是没有
export function openItems(result) {
  const m = String(result || '').match(/^#{1,4}\s*没做完[^\n]*\n([\s\S]*?)(?=^#{1,4}\s|(?![\s\S]))/m);
  const text = m?.[1].replace(/\s+/g, ' ').trim() || '';
  return !text || /^[（(]?无[)）。.]?$/.test(text) ? '' : text.slice(0, 200);
}

export function recordContext(job, result = '') {
  if (!job.project || ['finance', 'task-plan'].includes(job.source)) return null;
  if (!['done', 'failed'].includes(job.status)) return null;
  const entry = {
    t: Date.now(),
    job: job.id,
    role: job.role ? { id: job.role.id, name: job.role.name } : null,
    engine: job.kind,
    mode: job.mode,
    ...(job.coveringFor ? { coveringFor: job.coveringFor } : {}),
    task: C.firstLine(job.task, 80),
    status: job.status,
    summary: job.quota ? `${ENGINE_NAME[job.kind]}${job.quota.reason}` : job.summary || '',
    ...(job.status === 'done' && openItems(result) ? { open: openItems(result) } : {}),
    ...(job.changes?.length ? { changes: job.changes.length } : {}),
  };
  fs.mkdirSync(CONTEXT_DIR(), { recursive: true });
  const file = contextFile(job.project);
  fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  // 只留最近的，免得越来越大
  const rows = C.readText(file).split('\n').filter(Boolean);
  if (rows.length > KEEP * 1.5) fs.writeFileSync(file, rows.slice(-KEEP).join('\n') + '\n');
  return entry;
}

export function readContext(project, limit = 20) {
  if (!project) return [];
  const out = [];
  for (const line of C.readText(contextFile(project)).split('\n').filter(Boolean).slice(-limit)) {
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

const pad = (n) => String(n).padStart(2, '0');
const stamp = (t) => { const d = new Date(t); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

export function contextLine(e) {
  const who = e.role?.name || ENGINE_NAME[e.engine] || e.engine;
  const how = e.coveringFor ? `${ENGINE_NAME[e.engine]} 替 ${ENGINE_NAME[e.coveringFor]} 顶上` : ENGINE_NAME[e.engine] || e.engine;
  const st = e.status === 'done' ? '完成' : '没做完';
  return `- ${stamp(e.t)} ${who}（${how}）「${e.task}」${st}${e.summary ? '：' + e.summary : ''}` +
    `${e.changes ? `（改了 ${e.changes} 个文件）` : ''}${e.open ? `；还剩：${e.open}` : ''}（${e.job}）`;
}

// 派活单和主控对话里用的那一节；没有记录时是空字符串
export function contextBrief(project, { limit = 8, exclude = null } = {}) {
  const rows = readContext(project, limit + 1).filter((e) => e.job !== exclude).slice(-limit);
  if (!rows.length) return '';
  return `# 团队共享上下文（这个项目最近 ${rows.length} 件事：谁做了什么、还剩什么。接着做时以这里和任务图为准）\n${rows.map(contextLine).join('\n')}\n\n`;
}
