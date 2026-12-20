// 报表页文字格式化（M7：5 位以上裸整数换成「万」并补齐中英文/数字空格）与本批前端文件术语统一检查
import test from 'node:test';
import { ENGINE_NAME } from '../lib/core.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

function loadReportPolish() {
  const ctx = vm.createContext({
    ENGINE_NAME,
    document: { querySelectorAll: () => [] },
    $: () => ({ addEventListener() {} }),
    views: {},
  });
  vm.runInContext(fs.readFileSync(path.join(REPO, 'app/public/report.js'), 'utf8'), ctx, { filename: 'report.js' });
  return ctx.views.report.polishCopy;
}

test('报表文字格式化：5 位以上裸整数换「万」并补空格，年份、时间、百分比、小数和单号里的数字不换', () => {
  const polishCopy = loadReportPolish();

  // 两句走查原话
  assert.equal(polishCopy('Codex额度触顶100%，白花171634用量'), 'Codex 额度触顶 100%，白花 17.2 万用量');
  assert.equal(polishCopy('20点那一波，Claude Code用量冲到1166527'), '20 点那一波，Claude Code 用量冲到 116.7 万');

  // 年份、时间、百分比、小数、单号里的数字不换单位
  assert.equal(polishCopy('2026年12月16日，20:30开始，同比+100%'), '2026 年 12 月 16 日，20:30 开始，同比+100%');
  assert.equal(polishCopy('2026-12-16'), '2026-12-16');
  assert.equal(
    polishCopy('用了10000%，2026年共12345.6用量，单号cx-1216-120637-f303，占比0.12345'),
    '用了 10000%，2026 年共 12345.6 用量，单号cx-1216-120637-f303，占比 0.12345',
  );

  // 4 位整数与带「点」的不换，5 位裸整数起换「万」
  assert.equal(polishCopy('9999次正常，10000次起换万，12345点不开会'), '9999 次正常，1.0 万次起换万，12345 点不开会');

  // 中英文名之间补空格；已格式化的文本保持幂等
  const spaced = '用 Claude Code 和 Codex、Antigravity 跑了 10.0 万';
  assert.equal(polishCopy('用Claude Code和Codex、Antigravity跑了100000'), spaced);
  assert.equal(polishCopy(spaced), spaced);
  assert.equal(polishCopy('旧报表里Claude和Gemini的用量'), '旧报表里 Claude 和 Gemini 的用量');
  assert.equal(polishCopy('用Antigravity和Codex跑了100000'), '用 Antigravity 和 Codex 跑了 10.0 万');
  assert.equal(polishCopy('Codex 额度触顶 100%，白花 17.2 万用量'), 'Codex 额度触顶 100%，白花 17.2 万用量');
  assert.equal(polishCopy(''), '');
  assert.equal(polishCopy(null), '');
});

test('报表、侧边栏、职位、一键换人、额度暂停和会议室源码不包含已淘汰旧词', () => {
  const files = [
    'app/public/report.js',
    'app/public/sidebar.js',
    'app/public/sidebar.html',
    'app/public/roles.js',
    'app/public/team-switch.js',
    'app/public/pause.js',
    'app/public/meeting.js',
  ];
  const banned = ['重置', '干活方式', '再试一次', '停用中', '历时', '快捷条'];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    for (const word of banned) {
      assert.equal(src.includes(word), false, `${rel} 不应再出现「${word}」`);
    }
  }
});

function reportPage(post) {
  let now = Date.now();
  const daily = { kind: 'daily', id: '2026-12-16', from: now, to: now + 86400000, status: 'text-failed' };
  const older = { ...daily, id: '2026-12-15' };
  const reports = [daily, older, { ...daily, kind: '7d' }, { ...daily, kind: 'weekly' }];
  const posts = [], messages = [];
  const bar = {}, body = { dataset: {}, classList: { add() {}, remove() {} } };
  const ctx = vm.createContext({
    ENGINE_NAME,
    page: 'report', views: {}, enc: encodeURIComponent,
    Date: class extends Date { static now() { return now; } },
    document: { querySelectorAll: () => [], querySelector: () => null },
    $: (id) => ({ rpBar: bar, rpBody: body })[id] || { addEventListener() {} },
    h: (tag, attrs, ...kids) => ({ tag, ...attrs, kids: kids.flat().filter(Boolean) }),
    fill: (el, ...kids) => { el.kids = kids.flat().filter(Boolean); },
    icon: () => null,
    toast: (...args) => messages.push(args),
    api: async (url, opts) => {
      if (opts?.method === 'POST') {
        posts.push(url);
        return post(url);
      }
      if (url.includes('?kind=')) return { items: reports.filter((r) => url.endsWith('=' + r.kind)) };
      const r = reports.find((r) => url === '/api/reports/' + r.kind + '/' + r.id);
      return { ...r };
    },
  });
  vm.runInContext(fs.readFileSync(path.join(REPO, 'app/public/report.js'), 'utf8'), ctx, { filename: 'report.js' });
  const view = ctx.views.report;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const nodes = (el) => [el, ...(el.kids || []).flatMap(nodes)];
  return {
    daily, posts, messages, bar, reports, ctx, body,
    button: () => nodes(body).find((el) => el.tag === 'button'),
    text: () => nodes(body).map((el) => el.text || (typeof el === 'string' ? el : '')).join(''),
    open: async (r) => { view.open(r.kind, r.id); await flush(); },
    poll: async () => { now += 11000; view.update(); await flush(); },
    flush,
  };
}

test('报表页：按期禁用补写按钮，重画、翻期、重进不重复提交，轮询写成后显示文字', async () => {
  const pending = Promise.withResolvers();
  const p = reportPage(() => pending.promise);
  await p.open(p.daily);
  assert.match(p.text(), /这期的文字解读没生成出来，数字和图表可以正常看。重新写一次/);
  const button = p.button();
  assert.equal(button.class, 'btn small');
  const sending = button.onclick();
  button.onclick();
  assert.equal(p.button().disabled, true);
  assert.equal(p.button().text, '正在写…');
  p.bar.kids[0].onclick(); // 翻到另一期，读完之前页面调暗、还留着上一期的按钮
  await p.flush();
  assert.equal(p.button().disabled, false);
  p.bar.kids[2].onclick();
  assert.equal(p.button().disabled, true);
  await p.open(p.daily);
  assert.equal(p.button().disabled, true);
  p.button().onclick();
  assert.deepEqual(p.posts, ['/api/reports/daily/2026-12-16/retry']);
  p.bar.kids[0].onclick();
  await p.flush();
  Object.assign(p.daily, { status: 'cfo', textRetryAt: Date.now() });
  pending.resolve({ ...p.daily });
  await sending;
  assert.equal(p.button().text, '重新写一次', '上一期的请求结束不改当前期次');
  p.bar.kids[2].onclick();
  assert.equal(p.button().text, '正在写…');
  assert.equal(p.button().disabled, true);
  Object.assign(p.daily, { status: 'done', copy: { headline: '这期写好了', mood: '平稳' } });
  await p.poll();
  assert.match(p.text(), /这期写好了/);
  assert.equal(p.button(), undefined);
  assert.deepEqual(p.messages, []);
});

test('最近 7 天补写出错用页面提示，409 跟进真实进度，晚到的读取不覆盖补写，旧周报只读', async () => {
  const pending = Promise.withResolvers();
  const p = reportPage(() => {
    if (p.posts.length === 1) throw new Error('Failed to fetch');
    if (p.posts.length === 2) throw Object.assign(new Error('这一期正在写'), { status: 409 });
    return pending.promise;
  });
  const [, , recent, weekly] = p.reports;
  await p.open(weekly);
  assert.match(p.text(), /文字解读没生成出来/);
  assert.equal(p.button(), undefined);
  await p.open(recent);
  await p.button().onclick();
  assert.deepEqual(p.messages[0], ['连不上中控后台，请确认中控正在运行后重试', true]);
  assert.equal(p.button().disabled, false);
  Object.assign(recent, { status: 'copy', textRetryAt: Date.now() });
  await p.button().onclick();
  assert.deepEqual(p.messages[1], ['这一期正在写', true]);
  assert.equal(p.button().disabled, true);
  recent.status = 'text-failed';
  await p.poll();
  assert.equal(p.button().disabled, false);
  const sending = p.button().onclick();
  const old = Promise.withResolvers();
  const api = p.ctx.api;
  p.ctx.api = (url) => url.includes('/reports/7d/') ? old.promise : api(url);
  await p.open(recent);
  pending.resolve({ ...recent, status: 'copy' });
  await sending;
  old.resolve({ ...recent });
  await p.flush();
  assert.equal(p.button().text, '正在写…');
  assert.deepEqual(p.posts, Array(3).fill('/api/reports/7d/2026-12-16/retry'));
});
