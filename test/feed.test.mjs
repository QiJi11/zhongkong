import test from 'node:test';
import assert from 'node:assert/strict';
import { describeToolUse, firstLine, jobTitle, latestMainAction, parseReview, projectFeed, resultSummary } from '../lib/feed.mjs';

test('审查从同一份 JSON 取结论和条数，保留零条', () => {
  const issue = { file: 'a.mjs', line: '8', problem: '重复计数', why: '总数会翻倍', fix: '移除重复累加' };
  const data = { summary: '需要修正计数', must_fix: [issue], suggestions: [issue, issue] };
  assert.deepEqual(parseReview(JSON.stringify(data)), { data, mustFix: 1, suggestions: 2 });
  const empty = { summary: '可以合并', must_fix: [], suggestions: [] };
  assert.deepEqual(parseReview(JSON.stringify(empty)), { data: empty, mustFix: 0, suggestions: 0 });
});

test('审查 JSON 解析失败或缺少列表时没有计数', () => {
  for (const raw of ['', '执行中断', '{', 'null', '[]', '{"summary":"完成","must_fix":[]}']) {
    assert.equal(parseReview(raw), null);
  }
});

test('结果摘要跳过标题、分隔线和空行，清理正文标记并限制为 120 字', () => {
  assert.equal(resultSummary('\r\n  ## 改了什么\r\n---\r\n * * * \n___\n\n- **修好**了 `file_name`\n下一行'), '修好了 file_name');
  assert.equal(resultSummary('第一行\n第二行'), '第一行');
  assert.equal(resultSummary('**\n核对 `**/*.mjs` 和 `__init__.py`'), '核对 **/*.mjs 和 __init__.py');
  assert.equal(resultSummary('  # 标题\n----\n  '), '');
  assert.equal(resultSummary(''), '');
  const long = '字'.repeat(119) + '🌱后续';
  assert.equal(resultSummary(long), '字'.repeat(119) + '🌱');
  assert.equal(firstLine(long + '\n第二行', 120), '字'.repeat(119) + '🌱');
  assert.equal(firstLine('# 派活\r\n详情', 120), '# 派活');
  // 外派任务的名字不能是派活单的小标题
  assert.equal(jobTitle('# 目标\n\n把报表页做成两栏\n# 接口'), '把报表页做成两栏');
  assert.equal(jobTitle('**目标：**\n- 修好额度环'), '修好额度环');
  assert.equal(jobTitle('目标：修好额度环'), '目标：修好额度环');
  assert.equal(jobTitle('拆任务：加搜索框\n你是项目经理'), '拆任务：加搜索框');
});

test('主控动作按工具取描述、文件名或模式，命令只取首行的前 60 字', () => {
  const describe = (name, input) => describeToolUse({ type: 'tool_use', name, input });
  assert.equal(describe('Bash', { description: '运行测试', command: 'node --test' }), '运行测试');
  assert.equal(describe('Bash', { command: 'pwd\n下一句' }), 'pwd');
  assert.equal(describe('Bash', { command: '字'.repeat(59) + '🌱后续' }), '字'.repeat(59) + '🌱');
  for (const name of ['Edit', 'Write', 'MultiEdit']) assert.equal(describe(name, { file_path: '/目录/甲.js' }), '改 甲.js');
  assert.equal(describe('NotebookEdit', { notebook_path: '/目录/分析.ipynb' }), '改 分析.ipynb');
  assert.equal(describe('Read', { file_path: '/目录/乙.js' }), '看 乙.js');
  for (const name of ['Grep', 'Glob']) assert.equal(describe(name, { pattern: '*.mjs' }), '搜 *.mjs');
  for (const name of ['Agent', 'Task']) assert.equal(describe(name, { description: '核对计数', prompt: '详细要求' }), '派子任务：核对计数');
  for (const name of ['WebSearch', 'WebFetch']) assert.equal(describe(name, { url: '网页地址' }), '查网页');
  assert.equal(describe('KillShell', { shell_id: '对话内容' }), '用 KillShell');
  // 主控写的描述是英文时，页面那句中文里换成笼统的说法
  assert.equal(describe('Bash', { description: 'Read the notification text tab', command: 'cat 通知.txt' }), '运行命令');
  assert.equal(describe('Bash', { description: 'Run 测试', command: 'node --test' }), 'Run 测试');
  for (const name of ['Agent', 'Task']) assert.equal(describe(name, { description: 'Check counts' }), '派子任务');
});

test('工具缺字段时仍有简短动作，缺工具名时返回空', () => {
  assert.equal(describeToolUse(), null);
  assert.equal(describeToolUse({ input: { command: 'pwd' } }), null);
  for (const [name, expected] of [['Bash', '运行命令'], ['Read', '看文件'], ['Edit', '改文件'], ['Glob', '搜索'], ['Agent', '派子任务']]) {
    assert.equal(describeToolUse({ name }), expected);
  }
});

test('只取主对话最后一条助手消息里的最后一个工具以及毫秒时间', () => {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const record = { type: 'assistant', timestamp, message: { content: [
    { type: 'text', text: '详细说明' },
    { type: 'tool_use', name: 'Bash', input: { command: 'pwd' } },
    { type: 'tool_use', name: 'Read', input: { file_path: '/目录/甲.js' } },
  ] } };
  const transcript = [
    '不完整的行', JSON.stringify(record), JSON.stringify({ ...record, type: 'user' }),
    JSON.stringify({ ...record, isSidechain: true, message: { content: [] } }), '{"type":',
  ].join('\n');
  assert.deepEqual(latestMainAction(transcript), { text: '看 甲.js', t: Date.parse(timestamp) });
  assert.equal(latestMainAction(transcript + '\n' + JSON.stringify({ ...record, message: { content: '接下来处理' } })), null);
  assert.equal(latestMainAction(JSON.stringify({ ...record, timestamp: undefined })), null);
  assert.equal(latestMainAction(''), null);
});

test('动态包含本项目的会话和编排事件，按时间返回最近的指定条数', () => {
  const events = Array.from({ length: 1010 }, (_, t) => ({ project: '甲', t, event: t % 2 ? 'prompt' : 'return' }));
  const input = [{ project: '乙', t: 1200, event: 'stop' }, ...events.toReversed()];
  assert.deepEqual(projectFeed(input, '甲', '3'), events.slice(-3));
  assert.deepEqual(projectFeed(input, '甲'), events.slice(-300));
  assert.deepEqual(projectFeed(input, '甲', '无效'), events.slice(-300));
  assert.deepEqual(projectFeed(input, '甲', '2000'), events.slice(-1000));
  assert.deepEqual(projectFeed(input, '甲', '0'), []);
});

test('外接工具和技能说人话，不露出 mcp__ 开头的英文名', () => {
  assert.equal(describeToolUse({ name: 'mcp__Claude_Browser__browser_batch', input: {} }), '用浏览器查看页面');
  assert.equal(describeToolUse({ name: 'mcp__computer-use__app_click', input: {} }), '操作电脑上的软件');
  assert.equal(describeToolUse({ name: 'mcp__ccd_turn__update_plan', input: {} }), '更新计划');
  assert.equal(describeToolUse({ name: 'mcp__something__else', input: {} }), '用外接工具');
  assert.equal(describeToolUse({ name: 'Skill', input: { skill: 'pdf' } }), '用技能 pdf');
  assert.equal(describeToolUse({ name: 'ToolSearch', input: {} }), '找工具');
});
