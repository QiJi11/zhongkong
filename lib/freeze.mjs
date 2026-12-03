import * as C from './core.mjs';
import { historyEvents } from './history.mjs';

// 状态修改事件也包括待验收 → 完成等操作。只有离开 doing 才是手头的工作结束。
function readWork(projects) {
  const doing = new Set();
  for (const e of historyEvents()) {
    const work = projects.get(e.project);
    if (e.event !== 'task' || !e.status || !work) continue;
    const key = e.project + '\0' + e.taskId;
    if (e.status === 'doing' && e.action !== 'remove') doing.add(key);
    else if (doing.delete(key) || (e.action === 'remove' && e.status === 'doing')) work.ended = e.t;
  }
  for (const j of C.readJobs()) {
    const work = projects.get(j.project);
    if (!work) continue;
    if (j.status === 'running') work.running = true;
    else if (j.ended) work.ended = Math.max(work.ended, Date.parse(j.ended) || 0);
  }
}

export function runFreezeReminders(quiet = C.freezeQuiet, now = Date.now(), notify = C.macNotify) {
  const cfg = C.loadConfig().watchdog;
  const projects = new Map();
  for (const { name } of C.listProjects()) {
    if (C.loadTasks(name).tasks.some((t) => t.frozenAt != null)) projects.set(name, { ended: 0, running: false });
  }
  if (projects.size) readWork(projects);
  for (const [name, work] of projects) {
    const reminder = C.withTaskGraph(name, (data) => {
      const frozen = data.tasks.filter((t) => t.frozenAt != null);
      if (!frozen.length) {
        projects.delete(name);
        return;
      }
      const busy = work.running || data.tasks.some((t) => t.status === 'doing');
      const firstFreeze = frozen.reduce((at, t) => Math.min(at, t.frozenAt), Infinity);
      const sinceEdit = quiet('edit:' + name, data.freezeTouchedAt ?? firstFreeze);
      const lastWork = Math.max(firstFreeze, work.ended);
      const idle = quiet('idle:' + name, busy ? now : lastWork);
      const last = data.freezeReminded;
      const sinceReminder = last ? quiet('reminder:' + name, last.at) : Infinity;
      // 只报上次提醒之后新达到的阈值；同一次检查里撞上两个，只报手头的活已做完。
      const due = (elapsed, minutes) => elapsed >= minutes * 60000 && elapsed - minutes * 60000 < sinceReminder;
      let kind, reason;
      if (!busy && due(idle, cfg.freezeIdleMin)) {
        kind = 'idle';
        reason = '手头的活已经做完了，后面的任务在等你解冻';
      } else if (due(sinceEdit, cfg.freezeQuietMin)) {
        kind = 'quiet';
        reason = '冻结后 ' + cfg.freezeQuietMin + ' 分钟没动过任务图';
      } else if (last && sinceReminder >= cfg.freezeRepeatMin * 60000) {
        kind = 'repeat';
        reason = '还有任务在等你解冻';
      } else return;

      const names = frozen.map((t) => t.id + '「' + t.title + '」').join('、');
      const title = name + ' · ' + reason + '（' + names + '）';
      data.freezeReminded = { kind, at: now };
      C.saveTasks(name, data);
      return { kind, reason, title, count: frozen.length, sinceEdit };
    });
    if (!reminder) continue;
    const { kind, reason, title, count, sinceEdit } = reminder;
    quiet('reminder:' + name, now);
    C.addInbox({ key: 'freeze:' + name, source: 'zk', session: null, project: name, title, detail: reason });
    C.appendEvent({ event: 'watchdog', action: 'remind', kind: 'freeze', project: name, reason });
    notify(...C.noticeArgs(kind === 'idle' ? 'freeze-idle' : 'freeze-quiet', { 项目: name, 个数: count, 时长: sinceEdit }, { link: C.pageLink({ project: name, view: 'flow' }) }));
  }
  for (const item of C.listInbox()) {
    if (item.key === 'freeze:' + item.project && !projects.has(item.project)) C.resolveInbox(item.id);
  }
}
