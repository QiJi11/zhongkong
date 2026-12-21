// Mac 通知的文字：外派任务结束由职位自己报，其余通知按发送者报；表里不出现模型名、工具名，占位都认得
import test from 'node:test';
import assert from 'node:assert/strict';
import { VERBS, VOICES, NOTICES, jobNotice, jobKind, notice, shortTask, span, voiceLine } from '../lib/voices.mjs';
import { DEFAULT_ROLES } from '../lib/core.mjs';

const roles = DEFAULT_ROLES;
const job = (more) => ({ id: 'cx-1', kind: 'codex', mode: 'read', project: '中控', task: '# 目标\n查一下报表的数字', status: 'done',
  started: '2026-12-01T10:00:00Z', ended: '2026-12-01T10:12:20Z', role: { id: 'research', name: '调研员' }, ...more });

test('外派任务结束：标题是「项目 · 职位名 + 动词 +「任务简称」」，正文是这个职位自己的一句，不带任务名', () => {
  const n = jobNotice(job(), undefined, { roles, taskTitle: '报表数字核对：口径和出处（两份）' });
  assert.equal(n.title, '中控 · 调研员查完了「报表数字核对」');
  assert.equal(n.body, '查明白了，出处都在里头。');
  assert.equal(n.sender, 'research');

  const cases = [
    [{ role: { id: 'checker' } }, '核查员核完了', '逐项核完了，结果已提交。'],
    [{ role: { id: 'cfo' } }, '首席财务官算完了', '账算清了，明细已提交。'],
    [{ role: { id: 'ideas' }, kind: 'gemini', mode: 'plan' }, '点子王想好了', '想出新路子了，点开看看！'],
    [{ role: { id: 'copywriter' }, kind: 'gemini', mode: 'copy' }, '文案高手写完了', '写顺了，稿子已提交。'],
    [{ role: { id: 'sage' }, kind: 'claude', mode: 'consult' }, '大贤者看完了', '想透了，建议已提交。'],
    [{ role: { id: 'backend' }, mode: 'write' }, '后端大师写完了', '写妥了，就等主控验收。'],
    [{ role: { id: 'reviewer' }, mode: 'review', mustFix: 2 }, '审查官审完了', '拦下2处必改，点开看。'],
    [{ role: { id: 'reviewer' }, mode: 'review', mustFix: 0 }, '审查官审完了', '审完了，无必改，可放行。'],
    [{ role: { id: 'backend' }, mode: 'write', status: 'failed' }, '后端大师没做完', '已失败，没跑通，点开看。'],
    [{ role: { id: 'copywriter' }, status: 'stopped' }, '文案高手停下了', '先搁笔停下，需要再叫我。'],
    [{ role: { id: 'sage' }, status: 'lost' }, '大贤者中断了', '半途已中断，点开看记录。'],
    [{ role: { id: 'editor' }, mode: 'read' }, '主编查完了', '已完成，结果已提交。'],
  ];
  for (const [more, who, body] of cases) {
    const n = jobNotice(job(more), undefined, { roles, taskTitle: '报表数字' });
    assert.equal(n.title, `中控 · ${who}「报表数字」`, JSON.stringify(more));
    assert.equal(n.body, body, JSON.stringify(more));
  }
});

test('后端大师做完一般的活：有用时就报用时', () => {
  const n = jobNotice(job({ role: { id: 'backend' }, mode: 'read' }), undefined, { roles });
  assert.equal(n.body, '搞定了（12 分钟）。');
  assert.equal(voiceLine('backend', 'done', {}), '搞定了，结果已提交。', '没有用时就换下一句');
});

test('动了文件：只报一条，正文后面附上整份清单', () => {
  const n = jobNotice(job({ kind: 'gemini', mode: 'copy', role: { id: 'copywriter' } }), 'needs-human',
    { roles, taskTitle: '通知文案', files: ['改了：a.md', '改了：b.md'] });
  assert.equal(n.title, '中控 · 文案高手动了文件「通知文案」');
  assert.equal(n.body, '我不小心动了文件，请处理。\n改了：a.md\n改了：b.md');
});

test('找不到职位：职位名写「外派任务」、用兜底的话、不附头像；中断的改由进度监控报', () => {
  const n = jobNotice(job({ role: { id: 'gone', name: '已删的' }, mode: 'review', mustFix: 3, project: null }), undefined, { roles, taskTitle: '第 2 轮审查' });
  assert.equal(n.title, '中控 · 外派任务审完了「第 2 轮审查」');
  assert.equal(n.body, '审完，有3处必改。');
  assert.equal(n.sender, undefined);

  const lost = jobNotice(job({ role: null, status: 'lost', project: '甲' }), 'lost', { roles, taskTitle: '报表数字' });
  assert.deepEqual(lost, { title: '甲 · 进度监控：外派任务已中断', body: '「报表数字」运行进程已退出，外派任务已中断。点开看记录。', sender: undefined });
  const noTask = jobNotice(job({ role: null, status: 'lost', task: '' }), 'lost', { roles });
  assert.equal(noTask.body, 'cx-1 进程已退出，已中断。点开看记录。');
});

test('用的是职位现在的名字', () => {
  const renamed = roles.map((r) => (r.id === 'research' ? { ...r, name: '小查' } : r));
  assert.equal(jobNotice(job(), undefined, { roles: renamed, taskTitle: '报表' }).title, '中控 · 小查查完了「报表」');
});

test('智能拆任务：标题取用户原话、动词是拆好了，正文说拆成了几个；没拆成照常报', () => {
  const plan = job({ kind: 'claude', mode: 'consult', source: 'task-plan', role: { id: 'pm', name: '项目经理' },
    task: '拆任务：测试：历史页加一个按日期筛选（只是试一下）\n你是项目经理，在项目目录里只读拆解需求。', summary: '拆成了 3 个任务，等你确认' });
  const n = jobNotice(plan, undefined, { roles });
  assert.equal(n.title, '中控 · 项目经理拆好了「历史页加一个按日期筛选」');
  assert.equal(n.body, '拆成了 3 个任务，等你确认');
  const failed = jobNotice({ ...plan, status: 'failed', summary: '' }, undefined, { roles });
  assert.match(failed.title, /^中控 · 项目经理没做完「历史页加一个按日期筛选」$/);
  assert.doesNotMatch(failed.title + failed.body, /你是/);
});

test('情形：审查按必改分，写代码单独一种，其余照结果', () => {
  assert.equal(jobKind({ status: 'done', mode: 'review', mustFix: 1 }), 'review-mustfix');
  assert.equal(jobKind({ status: 'done', mode: 'review', mustFix: 0 }), 'review-clean');
  assert.equal(jobKind({ status: 'done', mode: 'review' }), 'done', '审查结果没读出来');
  assert.equal(jobKind({ status: 'done', mode: 'write' }), 'write-done');
  for (const s of ['failed', 'lost', 'stopped']) assert.equal(jobKind({ status: s, mode: 'write' }), s);
});

test('任务简称：用冒号前的主题，跳过「目标」这类开头，到括号逗号为止，截到 12 个字', () => {
  assert.equal(shortTask('任务图改版后台：冻结（按任务、往下游传）'), '任务图改版后台');
  assert.equal(shortTask('审查第 2 轮（这一批的修改）'), '审查第 2 轮');
  assert.equal(shortTask('# 目标\n用户想在 Mac 屏幕边上常驻一条「侧边栏」，参考'), '用户想在 Mac 屏幕边…');
  assert.equal(shortTask('目标：查报表'), '查报表');
  assert.equal(shortTask('通知：每个职位用自己口气报「做完了」的句子，所有通知精简'), '每个职位用自己口气报做完…');
  assert.equal(shortTask(''), '');
  assert.equal(shortTask(null), '');
});

test('时长说成几分钟、几小时', () => {
  assert.equal(span(20 * 1000), '不到 1 分钟');
  assert.equal(span(30 * 60000), '30 分钟');
  assert.equal(span(120 * 60000), '2 小时');
  assert.equal(span(125 * 60000), '2 小时 5 分');
  assert.equal(span(NaN), '');
});

test('其余通知：标题是「项目 · 发送者：短事由」，发送者是职位的带上它的头像', () => {
  assert.deepEqual(notice('approval', { 项目: '中控', 内容: '运行 rm 命令。' }, roles),
    { title: '中控 · 项目经理：等你批准', body: '运行 rm 命令。去 Claude 桌面软件批准。', sender: 'pm' });
  assert.equal(notice('approval', { 项目: '中控', 内容: '' }, roles).body, '有操作等你批准，去 Claude 桌面软件确认。');
  assert.deepEqual(notice('stall', { 项目: null, 分钟: 30 }, roles),
    { title: '中控 · 进度监控：主控可能已卡住', body: '主控已 30 分钟没动静，可能已卡住。去 Claude 桌面软件看一眼。', sender: undefined });
  assert.deepEqual(notice('daily', { 头条: '今天花得不多' }, roles), { title: '中控 · 首席财务官：日报已出', body: '今天花得不多', sender: 'cfo' });
  assert.equal(notice('weekly', { 头条: null }, roles).body, '点开看报表。');
  assert.equal(notice('freeze-quiet', { 项目: '甲', 时长: 125 * 60000 }, roles).body, '任务已冻结 2 小时 5 分 没动过，点开看看要不要解冻，免得耽误进度。');
  assert.equal(notice('meeting', { 项目: '甲', 议题: '一二三四五六七八九十一二三四五六七八九十' }, roles).body, '议题「一二三四五六七八九十一二三四五六七八…」，人齐了，点开进会议室。');
  const mainRenamed = roles.map((r) => (r.main ? { ...r, name: '经理' } : r));
  assert.equal(notice('ask', { 项目: '甲', 内容: '选哪个' }, mainRenamed).title, '甲 · 经理：需要你拍板');
  assert.equal(notice('ask', { 项目: '甲', 内容: '选哪个' }, []).title, '甲 · 项目经理：需要你拍板', '职位表里找不到也有名字');
  assert.throws(() => notice('没有这种'), /没有这种通知/);
  // 同一项目开着几个主控对话：完成通知写是哪个对话；只有一个对话时不写
  assert.equal(notice('main-done', { 项目: '甲', 对话: '额度显示改进' }, roles).body, '「额度显示改进」这轮活已处理完，去 Claude 桌面软件看结果。');
  assert.equal(notice('main-done', { 项目: '甲', 对话: null }, roles).body, '这轮活已处理完，去 Claude 桌面软件看结果。');
  assert.equal(notice('main-done', { 项目: '甲', 对话: '一二三四五六七八九十一二三四五六七八九十' }, roles).body, '「一二三四五六七八九十一二三四五六七八…」这轮活已处理完，去 Claude 桌面软件看结果。');
});

// 用户定的：通知里只说职位，不出现模型名或工具名（「Claude 桌面软件」是用户自己用的软件，正文里可以提）
test('通知文字里不出现模型名、工具名，占位和情形都是认得的', () => {
  const TOOL = /Claude Code|Codex|Antigravity|Gemini|GPT|ChatGPT|gpt-|claude-|gemini-|Opus|Fable|Astra|Sol\b|Neon/i;
  const KNOWN = new Set(['任务', '必改', '用时', '单号', '职位', '分钟', '比例', '内容', '议题', '状态', '小时', '头条', '个数', '时长', '对话']);
  const KINDS = new Set(['done', 'write-done', 'review-mustfix', 'review-clean', 'failed', 'lost', 'stopped', 'needs-human']);
  const lines = (v) => [v].flat(2);
  const check = (text, where) => {
    assert.doesNotMatch(text, TOOL, where);
    for (const [, k] of text.matchAll(/\{([^{}]+)\}/g)) assert.ok(KNOWN.has(k), `${where} 里的占位 {${k}} 不认得`);
  };
  for (const [role, table] of Object.entries(VOICES)) {
    for (const [kind, v] of Object.entries(table)) {
      assert.ok(KINDS.has(kind), `VOICES.${role} 里的情形 ${kind} 不认得`);
      for (const l of lines(v)) check(l, `VOICES.${role}.${kind}`);
    }
  }
  for (const [kind, n] of Object.entries(NOTICES)) {
    assert.doesNotMatch(n.title + n.from, /Claude/, `NOTICES.${kind} 的标题`);
    check(n.title + n.from, `NOTICES.${kind}`);
    for (const l of lines(n.body)) check(l, `NOTICES.${kind}`);
  }
  for (const v of [...Object.values(VERBS.roles), ...Object.values(VERBS.modes), VERBS.done]) check(v, 'VERBS');
  for (const kind of KINDS) assert.ok(VOICES._兜底[kind], `兜底缺 ${kind}`);
  // 默认职位表里能派出去的职位，标题里也不出现工具名
  for (const r of roles) {
    for (const kind of KINDS) {
      const n = jobNotice(job({ role: { id: r.id }, mode: r.mode, kind: r.engine }), kind, { roles, taskTitle: '报表' });
      assert.doesNotMatch(n.title, /Claude|Codex|Antigravity|Gemini/, `${r.name} ${kind}`);
      assert.ok(n.body, `${r.name} ${kind} 没有正文`);
    }
  }
});

test('项目经理换到别家后，通知里让人去的软件跟着换；没换的一个字不变', () => {
  const at = (engine) => roles.map((r) => (r.main ? { ...r, engine } : r));
  assert.equal(notice('approval', { 项目: '甲', 内容: '运行 rm 命令' }, at('codex'), () => 0).body, '运行 rm 命令。去 Codex 批准。');
  assert.equal(notice('main-done', { 项目: '甲' }, at('gemini'), () => 0).body, '这轮活已处理完，去 Antigravity 看结果。');
  assert.equal(notice('main-done', { 项目: '甲' }, at('claude'), () => 0).body, '这轮活已处理完，去 Claude 桌面软件看结果。');
  // 出事的对话是另一家的，按那个对话说
  assert.match(notice('stall', { 项目: '甲', 分钟: 30, engine: 'claude' }, at('codex')).body, /去 Claude 桌面软件看一眼/);
});
