// 项目阶段：左侧栏每个项目按优先级只显示一个当前阶段（跟 Claude 窗口实时同步）。
// 优先级从高到低：有 N 件事等你 > 整理对话中 > 正在创建流程 > 工作中 > 未运行。
import { isSessionEvent, projectEventStates, projectSessionStates } from './feed.mjs';

export const SETUP_WINDOW_MS = 3 * 60 * 1000;
export const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;

export const STAGES = {
  waiting: 'waiting',
  compacting: 'compacting',
  planning: 'planning',
  working: 'working',
  off: 'off',
};

function isFreshCompact(at, now, timeoutMs) {
  return typeof at === 'number' && Number.isFinite(at) && now - at <= timeoutMs;
}

function isCompactingFromSessions(sessions, project, now, timeoutMs) {
  return sessions.some((r) => {
    if (!r || r.project !== project || r.event === 'end') return false;
    if (typeof r.compacting === 'number') return isFreshCompact(r.compacting, now, timeoutMs);
    if (r.compacting === true || r.event === 'compact') return isFreshCompact(r.t, now, timeoutMs);
    return false;
  });
}

function isCompactingFromEvents(events, project, now, timeoutMs) {
  const last = new Map();
  for (const e of events || []) {
    if (!e || e.project !== project) continue;
    if (e.event === 'compact' || isSessionEvent(e)) {
      last.set(e.session || '\0' + project, e);
    }
  }
  for (const e of last.values()) {
    if (e.event === 'compact' && isFreshCompact(e.t, now, timeoutMs)) return true;
  }
  return false;
}

function isPlanning(project, events, projectJobs, now, windowMs) {
  const windowStart = now - windowMs;
  let recentTaskAdd = false;
  let recentDispatch = false;
  let hadEarlierDispatch = false;
  let hadReturnEvent = false;
  for (const e of events || []) {
    if (!e || e.project !== project || typeof e.t !== 'number' || e.t > now) continue;
    if (e.event === 'task' && (e.action === 'add' || e.action === 'plan-added') && e.t >= windowStart) {
      recentTaskAdd = true;
    } else if (e.event === 'dispatch') {
      if (e.t >= windowStart) recentDispatch = true;
      else hadEarlierDispatch = true;
    } else if (e.event === 'return') {
      hadReturnEvent = true;
    }
  }
  if (recentTaskAdd) return true;
  if (!recentDispatch || hadEarlierDispatch || hadReturnEvent) return false;
  // 还没有已结束的历史外派任务时，算「在派第一批活」
  return !projectJobs.some((j) => j.status && j.status !== 'running');
}

export function projectStage({
  project,
  inbox = [],
  sessions = null,
  events = [],
  jobs = [],
  now = Date.now(),
  setupWindowMs = SETUP_WINDOW_MS,
  compactTimeoutMs = COMPACT_TIMEOUT_MS,
} = {}) {
  if (!project) return { id: STAGES.off, label: '未运行' };

  // 1. 有 N 件事等你：这个项目还没处理的待处理数
  const waitingCount = (inbox || []).filter((i) => i && i.project === project && (!i.status || i.status === 'open')).length;
  if (waitingCount > 0) {
    return { id: STAGES.waiting, label: `有 ${waitingCount} 件事等你`, count: waitingCount };
  }

  // 2. 整理对话中：对话正在压缩上下文（超过 10 分钟视为已取消或丢下，不再算整理中）
  const hasSessionRecords = Array.isArray(sessions);
  const compacting = hasSessionRecords
    ? isCompactingFromSessions(sessions, project, now, compactTimeoutMs)
    : isCompactingFromEvents(events, project, now, compactTimeoutMs);
  if (compacting) {
    return { id: STAGES.compacting, label: '整理对话中' };
  }

  const projectJobs = (jobs || []).filter((j) => j && j.project === project && j.source !== 'finance');
  const runningJobs = projectJobs.filter((j) => j.status === 'running').length;

  // 3. 正在创建流程：最近 3 分钟里在加任务或派第一批活，且还没有外派任务在跑
  if (runningJobs === 0 && isPlanning(project, events, projectJobs, now, setupWindowMs)) {
    return { id: STAGES.planning, label: '正在创建流程' };
  }

  // 4. 工作中：有对话正在跑一轮，或者有外派任务在跑
  const sessionState = hasSessionRecords
    ? projectSessionStates(sessions).get(project)?.state
    : projectEventStates(events).get(project)?.state;
  if (sessionState === 'working' || runningJobs > 0) {
    return { id: STAGES.working, label: '工作中' };
  }

  // 5. 未运行：都没有
  return { id: STAGES.off, label: '未运行' };
}
