// 报表页文字格式化（M7：5 位以上裸整数换成「万」并补齐中英文/数字空格）与本批前端文件术语统一检查
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));

function loadReportPolish() {
  const ctx = vm.createContext({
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
  assert.equal(polishCopy('20点那一波，Claude用量冲到1166527'), '20 点那一波，Claude 用量冲到 116.7 万');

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
  assert.equal(polishCopy('用Gemini和Codex跑了100000'), '用 Gemini 和 Codex 跑了 10.0 万');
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
