// 全局总览首页：/api/overview 只汇总各项目任务图（doing / blocked / 24 小时内 done），以及页面接线与安全规范
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { api, fixture } from './fixture.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const HOUR = 3600000;

test('GET /api/overview 只汇总两个项目的任务分类（doing / blocked / 24 小时内 done），不返回 projects 与超过 24 小时的 done', async (t) => {
  const f = await fixture(t);
  const { C, root } = f;
  fs.mkdirSync(path.join(root, '乙'));

  C.addInbox({ project: '甲', title: '确认总览排版' });

  const aDoing = C.addTask('甲', { title: '实现总览页', who: 'frontend', status: 'doing' });
  const aBlocked = C.addTask('甲', { title: '等接口字段定稿', who: 'backend', status: 'blocked', note: '等字段名' });
  const aDone = C.addTask('甲', { title: '修排队原因显示', who: 'frontend', status: 'done' });
  C.addTask('甲', { title: '待开始的任务', who: 'pm', status: 'todo' });
  C.addTask('甲', { title: '待验收的任务', who: 'reviewer', status: 'review' });

  const bDoing = C.addTask('乙', { title: '补接口说明', who: 'copywriter', status: 'doing' });
  const bBlocked = C.addTask('乙', { title: '缺少测试环境', who: 'partner', status: 'blocked' });
  const bDoneRecent = C.addTask('乙', { title: '写单元测试', who: 'backend', status: 'done' });
  const bDoneOld = C.addTask('乙', { title: '超过 24 小时完成的任务', who: 'backend', status: 'done' });
  const bDoneNoTime = C.addTask('乙', { title: '没有时间的完成任务', who: 'pm', status: 'done' });

  const now = Date.now();
  const aDoneAt = new Date(now - 2 * HOUR).toISOString();
  const bDoneRecentAt = new Date(now - 23 * HOUR).toISOString();
  const bDoneOldAt = new Date(now - 25 * HOUR).toISOString();

  C.withTaskGraph('甲', (data) => {
    const tDone = data.tasks.find((x) => x.id === aDone.id);
    tDone.updated = aDoneAt;
    C.saveTasks('甲', data, 'zk');
  });
  C.withTaskGraph('乙', (data) => {
    const tRecent = data.tasks.find((x) => x.id === bDoneRecent.id);
    tRecent.updated = bDoneRecentAt;
    const tOld = data.tasks.find((x) => x.id === bDoneOld.id);
    tOld.updated = bDoneOldAt;
    tOld.created = bDoneOldAt;
    const tNoTime = data.tasks.find((x) => x.id === bDoneNoTime.id);
    delete tNoTime.updated;
    delete tNoTime.statusSince;
    delete tNoTime.created;
    C.saveTasks('乙', data, 'zk');
  });

  const request = await api(f);
  const res = await request('/api/overview');
  assert.equal(res.code, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['now', 'tasks'], '接口只返回 now 和 tasks，不重复返回 projects / jobs / inbox');
  assert.equal(typeof res.body.now, 'number');
  assert.equal(res.body.projects, undefined, '项目阶段已有 /api/state，不重复返回');
  assert.equal(res.body.jobs, undefined, '外派任务已有 /api/state，不重复返回');
  assert.equal(res.body.inbox, undefined, '待处理已有 /api/state，不重复返回');

  // doing 分类
  const doing = res.body.tasks.doing;
  assert.equal(doing.length, 2);
  assert.deepEqual(
    doing.map((x) => `${x.project}:${x.id}`).sort(),
    [`甲:${aDoing.id}`, `乙:${bDoing.id}`].sort(),
  );
  const doingA = doing.find((x) => x.project === '甲' && x.id === aDoing.id);
  assert.equal(doingA.title, '实现总览页');
  assert.equal(doingA.who, 'frontend');
  assert.equal(doingA.status, 'doing');
  assert.ok(doingA.updated);

  // blocked 分类
  const blocked = res.body.tasks.blocked;
  assert.equal(blocked.length, 2);
  assert.deepEqual(
    blocked.map((x) => `${x.project}:${x.id}`).sort(),
    [`甲:${aBlocked.id}`, `乙:${bBlocked.id}`].sort(),
  );
  const blockedA = blocked.find((x) => x.project === '甲' && x.id === aBlocked.id);
  assert.equal(blockedA.title, '等接口字段定稿');
  assert.equal(blockedA.who, 'backend');
  assert.equal(blockedA.status, 'blocked');
  assert.equal(blockedA.note, '等字段名');
  assert.ok(blockedA.updated);

  // done 分类：只保留 24 小时内，按更新时间新的在前
  const done = res.body.tasks.done;
  assert.deepEqual(
    done.map((x) => `${x.project}:${x.id}`),
    [`甲:${aDone.id}`, `乙:${bDoneRecent.id}`],
    '应只返回 24 小时内的 done，且按更新时间倒序',
  );
  assert.equal(done[0].updated, aDoneAt);
  assert.equal(done[1].updated, bDoneRecentAt);

  // todo、review、超过 24 小时的 done 与缺时间 done 均不出现
  const allTitles = [...doing, ...blocked, ...done].map((x) => x.title);
  assert.equal(allTitles.includes('待开始的任务'), false);
  assert.equal(allTitles.includes('待验收的任务'), false);
  assert.equal(allTitles.includes('超过 24 小时完成的任务'), false);
  assert.equal(allTitles.includes('没有时间的完成任务'), false);
});

test('空任务图时 GET /api/overview 返回空分类，无效子路径返回 404', async (t) => {
  const f = await fixture(t);
  const request = await api(f);

  const res = await request('/api/overview');
  assert.equal(res.code, 200);
  assert.deepEqual(Object.keys(res.body).sort(), ['now', 'tasks']);
  assert.equal(res.body.projects, undefined);
  assert.deepEqual(res.body.tasks, { blocked: [], doing: [], done: [] });

  const extra = await request('/api/overview/extra');
  assert.equal(extra.code, 404);
});

test('总览页面接线、默认首页、导航复用与安全规范', () => {
  const indexHtml = fs.readFileSync(path.join(REPO, 'app/public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(REPO, 'app/public/app.js'), 'utf8');
  const ovJs = fs.readFileSync(path.join(REPO, 'app/public/overview.js'), 'utf8');
  const ovCss = fs.readFileSync(path.join(REPO, 'app/public/overview.css'), 'utf8');

  assert.match(indexHtml, /href="\/overview\.css"/);
  assert.match(indexHtml, /src="\/overview\.js"/);
  assert.match(indexHtml, /id="overviewBtn"/);
  assert.match(indexHtml, /id="overviewView"/);
  assert.ok(
    indexHtml.indexOf('id="overviewBtn"') < indexHtml.indexOf('id="newProjectBtn"'),
    '「总览」按钮应在「新建项目」之上',
  );

  assert.match(appJs, /let page = 'overview'/);
  assert.match(appJs, /showPage\('overview'\)/);
  assert.match(appJs, /async function goTo\(/);
  assert.match(appJs, /function inboxChoiceButtons\(/);

  assert.doesNotMatch(indexHtml, /id="inboxBtn"|id="inboxPanel"/, '左栏已取消待处理入口和浮层');
  assert.doesNotMatch(ovJs, /\.innerHTML\b/);
  assert.doesNotMatch(ovJs, /st\.data\?\.projects/);
  assert.match(ovJs, /\/api\/overview/);
  assert.match(ovJs, /OVERVIEW_POLL_MS\s*=\s*10000/);
  assert.match(ovJs, /inboxChoiceButtons\(/);
  assert.match(ovJs, /inboxLinkButton\(/);
  assert.match(ovJs, /inboxResolveButton\(/);
  assert.match(ovJs, /inboxDetail\(/);
  assert.match(ovJs, /goTo\(/);
  assert.match(ovJs, /views\.overview\s*=\s*\{[^}]*reveal[^}]*tasks/);
  assert.match(ovJs, /一切正常，没有要你管的事/);
  assert.match(ovJs, /没有等你处理的事/);
  assert.match(ovJs, /件在跑/);
  assert.match(ovJs, /未归属项目/);
  assert.match(ovJs, /还没有项目/);
  assert.match(ovCss, /prefers-reduced-motion:\s*reduce/);
});
