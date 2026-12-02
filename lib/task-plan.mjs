import path from 'node:path';
import * as C from './core.mjs';
import { firstLine } from './feed.mjs';
import { readOnlyRoleJob } from './zk.mjs';

export function startTaskPlan(project, text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('请先写下你想做什么');
  const roles = C.loadRoles();
  const main = roles.find((r) => r.main);
  if (!main || main.engine !== 'claude') throw new Error('职位表里缺少 Claude 主控');
  const roster = roles.map((role) => {
    const { id, name, desc, engine, mode } = role;
    const when = C.roleDocSection(C.roleDoc(role).text, '什么时候派给我');
    return { id, name, desc, engine, mode, when: Array.from(when).slice(0, 400).join('') };
  });
  const tasks = C.loadTasks(project.name).tasks.map(({ id, title, who, status, after, desc }) =>
    ({ id, title, who, status, after: after || [], desc: desc || '' }));
  // 第一行是给人看的任务名：页面、历史和通知都取派活单第一行
  const prompt = [
    '拆任务：' + firstLine(text, 60),
    '你是' + main.name + '，在项目目录里只读拆解需求。可以读文件，只给建议，等用户预览确认。',
    '把需求拆到可执行的具体每一步。只有真正用到前一步的结果才把它写进 after，可以并行的步骤分别列出。',
    '每项的 desc 要能直接用于派活，写清目标、范围、怎样算做完、要用到上游的什么结果。why 说明拆分、依赖和分工的理由。',
    '回复只放一个 ```json 代码块，里面是 {"proposals":[{"key":"p1","title":"…","who":"…","after":[],"desc":"…","why":"…"}]}。',
    '用唯一的 key，每个 who 填职位 id 或 user（用户本人），after 填现有任务号或本批 key。不要复用现有任务号作 key。',
    '项目说明：' + path.join(project.dir, 'CLAUDE.md'),
    '职位表里的 when 说明这个职位适合接什么活。',
    '职位表（职责和工具）：' + JSON.stringify(roster),
    '现有任务图：' + JSON.stringify(tasks),
    '用户原话：\n' + text,
  ].join('\n\n');
  const job = readOnlyRoleJob(project.dir, prompt, {}, main, { source: 'task-plan' });
  return { job: job.id };
}

export function taskPlanResult(project, id) {
  let job = /^cc-\d{4}-\d{6}-[a-f0-9]{4}$/.test(id) && C.getJob(id);
  if (!job || job.project !== project || job.source !== 'task-plan') {
    throw Object.assign(new Error('这个项目没有这份拆解建议'), { status: 404 });
  }
  // 后台顾问超时后可能已在同一会话接着做，预览继续跟同一份请求。
  if (job.retriedBy) job = C.getJob(job.retriedBy) || job;
  if (job.status === 'running') job = C.markLostJob(job.id) || job;
  if (job.status === 'running' || (job.retrying && C.isAlive(job.pid))) return { status: 'running', proposals: [], error: null };
  if (job.status !== 'done') {
    return { status: 'failed', proposals: [], error: job.warnings?.at(-1) || job.summary || '拆解任务没有完成' };
  }
  try {
    const reply = C.readText(C.jobResult(job.id)).trim();
    const block = reply.match(/^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/);
    if (!block) throw new Error('回复需要只包含一个 JSON 代码块');
    const parsed = JSON.parse(block[1]);
    const proposals = C.validateTaskBatch(C.loadTasks(project).tasks, parsed?.proposals, true);
    return { status: 'done', proposals, error: null };
  } catch (e) {
    return { status: 'failed', proposals: [], error: e instanceof SyntaxError ? '回复里的 JSON 格式不正确' : e.message };
  }
}
