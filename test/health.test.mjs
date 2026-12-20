// 中控自查（lib/health.mjs）：职位模型可用性、最近 3 天模型报错、额度新鲜度、日报生成、外派失败立即进待处理、去重与修好自动关闭
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { platformName } from '../lib/platform.mjs';
import { api, fixture, until, writeCommand } from './fixture.mjs';

// 这台机器上真实的 Codex 会话记录不能影响测试
process.env.CODEX_HOME = path.join(os.tmpdir(), `zk-test-no-codex-${process.pid}`);

const HOUR = 3600000;
const DAY = 86400000;
const at = (y, m, d, h = 0, min = 0) => +new Date(y, m - 1, d, h, min);
const iso = (ms) => new Date(ms).toISOString();

async function load(f) {
  const imp = (file) => import(pathToFileURL(path.join(f.home, file)));
  return {
    H: await imp('lib/health.mjs'),
    M: await imp('lib/models.mjs'),
    FD: await imp('lib/finance-data.mjs'),
  };
}

function gitInit(project) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: project, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'a.txt'), 'init');
  git('add', '-A');
  git('commit', '-qm', 'init');
}

const GOOD_CATALOG = {
  at: Date.now(),
  versions: { codex: '0.177.4', gemini: '1.5.21' },
  codex: [
    { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  ],
  gemini: [
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon（极高）' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon（高）' },
  ],
};

// 自查会读命令行版本；在临时中控里模拟升级后的 Codex 和 agy，不碰本机账号。
function fakeModelCommands(f) {
  const command = (name, version, args, output) => {
    return writeCommand(path.join(f.root, name + '.mjs'), [
      "const cmd = process.argv.slice(2).join(' ');",
      "if (cmd === '--version') console.log(" + JSON.stringify(version) + ");",
      "else if (cmd === " + JSON.stringify(args) + ") console.log(" + JSON.stringify(output) + ");",
      'else process.exit(1);',
    ].join('\n'));
  };
  const models = [{ slug: 'gpt-6.3-astra' }, ...GOOD_CATALOG.codex.map((m) => ({ slug: m.id, display_name: m.label }))];
  f.config({
    codex: { command: command('codex', 'codex-cli 0.177.4', 'debug models', JSON.stringify({ models })) },
    gemini: { command: command('agy', '1.5.21', 'models', GOOD_CATALOG.gemini.map((m) => m.id + '\t' + m.label).join('\n')) },
  });
}

// 造一组隔离依赖，避免各用例之间相互干扰（固定上午 9 点，不触发日报缺报）
function baseOpts(overrides = {}) {
  return {
    now: at(2026, 12, 7, 9, 0),
    roles: [
      { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', model: 'claude-bad-self', main: true },
      { id: 'sage', name: '大贤者', engine: 'claude', mode: 'consult', model: 'claude-fable-5-2' },
      { id: 'backend', name: '后端大师', engine: 'codex', mode: 'write', model: 'gpt-6.2-astra' },
      { id: 'frontend', name: '前端大师', engine: 'gemini', mode: 'write', model: 'gemini-4-neon-xhigh' },
    ],
    enginesOff: {},
    cachedModels: GOOD_CATALOG,
    jobs: [],
    usage: { claude: null, codex: null, gemini: null },
    getReport: () => ({ status: 'done' }),
    inbox: [],
    readLog: () => '',
    ...overrides,
  };
}

test('批量写设置跳过坏文件，其他项目照写，启动和定时自查只提醒一次，修好自动关闭', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { H } = await load(f);
  const bad = path.join(f.project, C.PROJECT_SETTINGS);
  const good = path.join(f.root, '乙', C.PROJECT_SETTINGS);
  for (const file of [bad, good]) fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.from('{"用户": 1,}');
  fs.writeFileSync(bad, bytes);
  fs.writeFileSync(good, '\uFEFF{"用户": 2}');
  const notices = [];
  const opts = baseOpts({ notify: (...args) => notices.push(args) });
  const unrelated = C.addInbox({ key: 'health:job:keep', title: '其他问题', source: 'zk' });
  const invalid = C.writeAllProjectSettings();
  assert.deepEqual(invalid.map((p) => p.name), ['甲']);
  H.syncProjectSettingsInbox(invalid, opts);
  H.syncProjectSettingsInbox(C.writeAllProjectSettings(), opts);
  assert.deepEqual(fs.readFileSync(bad), bytes);
  assert.equal(C.readJSON(good).用户, 2);
  assert.ok(C.readJSON(good).hooks.SessionStart);
  assert.equal(C.getInbox(unrelated.id).status, 'open');
  const item = C.listInbox().find((i) => i.project === '甲');
  assert.match(item.title, /甲.*格式有误/);
  assert.match(item.detail, /settings\.local\.json/);
  assert.equal(H.syncHealthInbox(H.runHealthCheck(opts), opts).opened.length, 0);
  assert.equal(C.getInbox(item.id).status, 'open');
  assert.equal(notices.length, 1);
  fs.writeFileSync(bad, '\uFEFF{"用户": 3}');
  assert.deepEqual(H.resolveFixedHealthInbox(opts), [item.id]);
  assert.equal(C.getInbox(item.id).resolvedBy, 'health');
  assert.equal(C.readJSON(bad).用户, 3);
  fs.writeFileSync(bad, '[]');
  H.syncProjectSettingsInbox(C.writeAllProjectSettings(), opts);
  assert.equal(notices.length, 2);
  assert.equal(C.getInbox(item.id).status, 'open');
  fs.writeFileSync(bad, '{}');
  H.syncProjectSettingsInbox(C.writeAllProjectSettings(), opts);
  assert.equal(C.getInbox(item.id).status, 'resolved');
});

test('职位模型检查：不在可用列表里标严重并给页面修法（不写命令和模型 id）；命令仅在 cmd 与 zk health 输出；读不到列表按未知不误报；主控处理与停用工具跳过', async (t) => {
  const f = await fixture(t);
  fakeModelCommands(f);
  const { H, M } = await load(f);
  await M.cliVersions();

  // 全部在列表里（pm 的 mode=self 不查）：无问题
  assert.deepEqual(H.runHealthCheck(baseOpts()), []);

  // Codex / Gemini / Claude 非主控职位配置了不在列表里的模型 -> 各自报 model:<id>
  const badRoles = [
    { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', model: 'claude-not-exist', main: true },
    { id: 'sage', name: '大贤者', engine: 'claude', mode: 'consult', model: 'claude-ghost-9' },
    { id: 'backend', name: '后端大师', engine: 'codex', mode: 'write', model: 'gpt-5-deprecated' },
    { id: 'frontend', name: '前端大师', engine: 'gemini', mode: 'write', model: 'gemini-2-retired' },
  ];
  const problems = H.runHealthCheck(baseOpts({ roles: badRoles }));
  assert.deepEqual(problems.map((p) => [p.id, p.level, p.role, p.engine]), [
    ['model:sage', 'bad', 'sage', 'claude'],
    ['model:backend', 'bad', 'backend', 'codex'],
    ['model:frontend', 'bad', 'frontend', 'gemini'],
  ]);
  for (const p of problems) {
    assert.match(p.detail, /不在.*可用列表/);
    assert.doesNotMatch(`${p.title}\n${p.detail}\n${p.fix}`, /zk role set|zk engine|agy usage|gpt-6\.2-astra|gemini-4-neon/);
    assert.match(p.cmd, /^zk role set /);
  }
  const backendP = problems.find((p) => p.id === 'model:backend');
  assert.match(backendP.fix, /在团队页把「后端大师」换成 GPT-6\.2 Astra/);
  assert.equal(backendP.cmd, 'zk role set 后端大师 codex --model gpt-6.2-astra');
  assert.match(H.formatHealthReport(problems), /命令：zk role set 后端大师 codex --model gpt-6\.2-astra/);

  // 已知模型号（如 gpt-6.2-sol）从可用列表消失时，页面标题/说明仍显示友好名「GPT-6.2 Sol」，不露模型 id
  const retiredSol = H.runHealthCheck(baseOpts({
    roles: [{ id: 'reviewer', name: '审查官', engine: 'codex', mode: 'review', model: 'gpt-6.2-sol' }],
    cachedModels: { ...GOOD_CATALOG, codex: [{ id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }] },
  }));
  assert.equal(retiredSol.length, 1);
  assert.match(retiredSol[0].title, /GPT-6\.2 Sol/);
  assert.match(retiredSol[0].detail, /GPT-6\.2 Sol/);
  assert.match(retiredSol[0].fix, /在团队页把「审查官」换成 GPT-6\.2 Astra/);
  assert.doesNotMatch(`${retiredSol[0].title}\n${retiredSol[0].detail}\n${retiredSol[0].fix}`, /gpt-6\.2-sol|gpt-6\.2-astra|zk role set/);
  assert.equal(retiredSol[0].cmd, 'zk role set 审查官 codex --model gpt-6.2-astra');

  // 列表读不到（cachedModels 为 null 或某家为空数组）：Codex / Gemini 按未知处理不误报；Claude 用固定列表照查
  const unknownList = H.runHealthCheck(baseOpts({ roles: badRoles, cachedModels: null }));
  assert.deepEqual(unknownList.map((p) => p.id), ['model:sage']);
  const emptyList = H.runHealthCheck(baseOpts({ roles: badRoles, cachedModels: { codex: [], gemini: [] } }));
  assert.deepEqual(emptyList.map((p) => p.id), ['model:sage']);

  // 停用的工具不查
  const codexOff = H.runHealthCheck(baseOpts({ roles: badRoles, enginesOff: { codex: { at: Date.now() } } }));
  assert.deepEqual(codexOff.map((p) => p.id), ['model:sage', 'model:frontend']);
});

test('同步自查：版本未核实、不一致或目录过期时只提醒，不建议把新型号换回旧型号', async (t) => {
  const f = await fixture(t);
  fakeModelCommands(f);
  const { H, M } = await load(f);
  const roles = [f.C.loadRoles().find((r) => r.id === 'backend')];
  const check = (cachedModels) => H.runHealthCheck(baseOpts({ roles, cachedModels }))[0];
  const warn = (cat) => {
    const problem = check(cat);
    assert.equal(problem.level, 'warn');
    assert.match(problem.detail, /模型列表可能过时，正在重新查/);
    assert.doesNotMatch(H.formatHealthReport([problem]), /严重|不能用|换成|zk role set/);
  };
  warn(GOOD_CATALOG); // 进程刚启动，还没有查过版本
  await M.cliVersions();
  warn({ ...GOOD_CATALOG, versions: { ...GOOD_CATALOG.versions, codex: '0.173.0' } });
  warn({ ...GOOD_CATALOG, versions: {} });
  warn({ ...GOOD_CATALOG, at: Date.now() - 12 * HOUR });
  assert.equal(check(GOOD_CATALOG).level, 'bad');
  writeCommand(path.join(f.root, 'codex.mjs'), 'process.exit(1);');
  await M.cliVersions(f.C.loadConfig(), { force: true });
  warn({ ...GOOD_CATALOG, versions: { ...GOOD_CATALOG.versions, codex: null } });
});

test('Codex 模型不支持时，职位和外派失败提示先升级，终端给出升级命令，报错显示模型友好名', async (t) => {
  const f = await fixture(t);
  fakeModelCommands(f);
  const { H, M } = await load(f);
  const backend = f.C.loadRoles().find((r) => r.id === 'backend');
  const model = 'gpt-6.3-astra';
  const now = at(2026, 12, 7, 9);
  const job = {
    id: 'cx-old-cli',
    kind: 'codex',
    role: { id: backend.id, name: backend.name },
    model,
    status: 'failed',
    ended: iso(now - HOUR),
    firstError: `The '${model}' model is not supported when using Codex with a ChatGPT account.`,
  };
  const opts = baseOpts({ now, roles: [backend], jobs: [job] });
  const pending = H.runHealthCheck(opts);
  assert.deepEqual(pending.map((p) => [p.id, p.level]), [['model:backend', 'warn'], ['job:cx-old-cli', 'bad']]);
  assert.match(pending[0].detail, /模型列表可能过时，正在重新查.*not supported/);
  const problems = H.runHealthCheck({ ...opts, cachedModels: await M.ensureFreshModels() });
  assert.deepEqual(problems.map((p) => p.id), ['model:backend', 'job:cx-old-cli']);
  const wantUpdate = platformName() === 'win' ? 'npm install -g @openai/codex@latest' : 'codex update';
  for (const p of problems) {
    assert.match(p.detail, /'GPT-6\.3 Astra' model is not supported/);
    assert.match(p.fix, /Codex 命令行可能太旧，先升级到最新版/);
    assert.doesNotMatch(`${p.title}\n${p.detail}\n${p.fix}`, /gpt-6\.3-astra|codex update|npm install/);
    assert.ok(H.formatHealthReport([p]).includes(`命令：${wantUpdate}\n  命令：zk `));
  }
  assert.match(problems[0].title, /GPT-6\.3 Astra/);
});

test('职位模型检查：最近 3 天模型报错仅查 firstError 与日志致命行；not supported 须同行含 model；summary/warnings 不误报；超 3 天、换模型、跑通、停用不报', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);
  const now = at(2026, 12, 7, 9, 0);

  // 特征表覆盖常见三家模型报错，且单独的 not supported 或跨行不误判
  assert.equal(H.isModelError("The 'gpt-5.3' model is not supported when using Codex with a ChatGPT account."), true);
  assert.equal(H.isModelError('This endpoint is not supported for model gpt-5'), true);
  assert.equal(H.isModelError('Model metadata for gemini-3-old not found'), true);
  assert.equal(H.isModelError('Error: model claude-x not found'), true);
  assert.equal(H.isModelError('invalid model requested'), true);
  assert.equal(H.isModelError('this command is not supported'), false);
  assert.equal(H.isModelError('feature not supported on macOS'), false);
  assert.equal(H.isModelError('model gpt-6\nthis command is not supported'), false);
  assert.equal(H.isModelError('TypeError: cannot read property of undefined'), false);

  // 即使 cachedModels 为 null（列表未知），firstError 或运行记录致命行里的模型报错也会报出来
  const jobs = [
    {
      id: 'cx-1',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      model: 'gpt-6.2-astra',
      status: 'failed',
      started: iso(now - 2 * HOUR),
      ended: iso(now - 2 * HOUR),
      firstError: "The 'gpt-6.2-astra' model is not supported when using Codex with a ChatGPT account.",
    },
    {
      id: 'gm-1',
      kind: 'gemini',
      role: { id: 'frontend', name: '前端大师' },
      model: 'gemini-4-neon-xhigh',
      status: 'failed',
      started: iso(now - 4 * HOUR),
      ended: iso(now - 4 * HOUR),
    },
  ];
  const readLog = (id) => (id === 'gm-1' ? 'AGY_ERROR: Model metadata for gemini-4-neon-xhigh not found\n' : '');
  const hit = H.runHealthCheck(baseOpts({ now, cachedModels: null, jobs, readLog }));
  assert.deepEqual(hit.filter((p) => p.id.startsWith('model:')).map((p) => p.id), ['model:backend', 'model:frontend']);
  assert.match(hit.find((p) => p.id === 'model:backend').detail, /not supported/);
  assert.match(hit.find((p) => p.id === 'model:frontend').detail, /Model metadata/);

  // summary / warnings 或不带 model 的 not supported 均不触发模型报错
  const falsePositiveJobs = [
    {
      id: 'cx-fp-1',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      model: 'gpt-6.2-astra',
      status: 'failed',
      started: iso(now - HOUR),
      ended: iso(now - HOUR),
      summary: 'this command is not supported',
    },
    {
      id: 'cx-fp-2',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      model: 'gpt-6.2-astra',
      status: 'failed',
      started: iso(now - HOUR),
      ended: iso(now - HOUR),
      summary: 'Model metadata for gpt-6.2-astra not found',
      warnings: ['model gpt-6.2-astra not found'],
    },
    {
      id: 'cx-fp-3',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      model: 'gpt-6.2-astra',
      status: 'failed',
      started: iso(now - HOUR),
      ended: iso(now - HOUR),
      firstError: 'this command is not supported',
    },
  ];
  assert.deepEqual(
    H.runHealthCheck(baseOpts({ now, cachedModels: null, jobs: falsePositiveJobs })).filter((p) => p.id.startsWith('model:')),
    [],
  );

  // 超过 3 天的报错不报
  const tooOld = [{ ...jobs[0], started: iso(now - 4 * DAY), ended: iso(now - 4 * DAY) }];
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, cachedModels: null, jobs: tooOld })).filter((p) => p.id.startsWith('model:')), []);

  // 报错之后同模型成功跑通（status: done）不再报
  const recovered = [
    jobs[0],
    {
      id: 'cx-2',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      model: 'gpt-6.2-astra',
      status: 'done',
      started: iso(now - HOUR),
      ended: iso(now - HOUR),
    },
  ];
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, cachedModels: null, jobs: recovered })).filter((p) => p.id.startsWith('model:')), []);

  // 职位换了新模型后，旧模型的报错不再归到当前模型
  const switchedRoles = baseOpts().roles.map((r) => (r.id === 'backend' ? { ...r, model: 'gpt-6.2-sol' } : r));
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, roles: switchedRoles, cachedModels: null, jobs: [jobs[0]] })).filter((p) => p.id.startsWith('model:')), []);

  // 工具停用时也不报
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, cachedModels: null, jobs: [jobs[0]], enginesOff: { codex: { at: now } } })).filter((p) => p.id.startsWith('model:')), []);
});

test('额度数据新鲜度：闲置过期不报；仅在有运行或排队外派且超 2 小时未更新时提醒；页面修法不含命令', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);
  const now = at(2026, 12, 7, 9, 0);

  const usage = {
    claude: { updated: now - 3 * HOUR - 60000, short: { used: 30 } },
    codex: { updated: now - HOUR, short: { used: 20 } },
    gemini: { updated: now - 5 * HOUR, short: { used: 40 }, error: '读取超时' },
  };

  // 闲置时（没有 running / queued 外派）：即使超过 2 小时也不报、不进待处理
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, usage, jobs: [] })), []);
  const doneOnlyJobs = [
    { id: 'cc-done', kind: 'claude', status: 'done', started: iso(now - HOUR), ended: iso(now - HOUR) },
    { id: 'gm-done', kind: 'gemini', status: 'done', started: iso(now - HOUR), ended: iso(now - HOUR) },
  ];
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, usage, jobs: doneOnlyJobs })), []);

  // 有在跑或排队的外派任务且超过 2 小时未更新 -> 报提醒；1 小时内的不报
  const activeJobs = [
    { id: 'cc-run', kind: 'claude', status: 'running', started: iso(now - 60000) },
    { id: 'cx-run', kind: 'codex', status: 'running', started: iso(now - 60000) },
    { id: 'gm-q', kind: 'gemini', status: 'queued', started: iso(now - 60000) },
  ];
  const problems = H.runHealthCheck(baseOpts({ now, usage, jobs: activeJobs }));
  assert.deepEqual(problems.map((p) => [p.id, p.level, p.engine]), [
    ['quota-stale:claude', 'warn', 'claude'],
    ['quota-stale:gemini', 'warn', 'gemini'],
  ]);
  assert.match(problems[0].title, /3 小时前/);
  assert.match(problems[1].title, /5 小时前/);
  assert.match(problems[1].detail, /读取超时/);
  for (const p of problems) assert.doesNotMatch(`${p.title}\n${p.detail}\n${p.fix}`, /zk engine|agy usage/);
  assert.equal(problems[1].cmd, 'agy usage');

  // Codex 在跑且超 2 小时未更新：fix 只写页面操作，命令放在 cmd 与 zk health 输出
  const staleCodex = H.runHealthCheck(baseOpts({
    now,
    usage: { ...usage, codex: { updated: now - 3 * HOUR, short: { used: 20 } } },
    jobs: [{ id: 'cx-run', kind: 'codex', status: 'running', started: iso(now - 60000) }],
  }));
  assert.equal(staleCodex.length, 1);
  assert.equal(staleCodex[0].id, 'quota-stale:codex');
  assert.doesNotMatch(staleCodex[0].fix, /zk engine/);
  assert.equal(staleCodex[0].cmd, 'zk engine off codex');
  assert.match(H.formatHealthReport(staleCodex), /命令：zk engine off codex/);

  // 停用的工具跳过（即使有排队单且 5 小时前）
  const offGemini = H.runHealthCheck(baseOpts({ now, usage, jobs: activeJobs, enginesOff: { gemini: { at: now } } }));
  assert.deepEqual(offGemini.map((p) => p.id), ['quota-stale:claude']);

  // 从未采集过（null 或 updated 缺失）不误报
  const emptyUsage = { claude: null, codex: { updated: null, error: '未采集' }, gemini: undefined };
  assert.deepEqual(H.runHealthCheck(baseOpts({ now, usage: emptyUsage, jobs: activeJobs })), []);
});

test('日报检查：10 点前不查；生成中不到 1 小时跳过，满 1 小时报卡住；缺失与 text-failed 立即报；done / closed / numbers-only 正常', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);

  // 上午 9:59 即使没有昨天的日报也不报
  assert.deepEqual(H.runHealthCheck(baseOpts({ now: at(2026, 12, 7, 9, 59), getReport: () => null })), []);

  const after10 = at(2026, 12, 7, 10, 5);
  // 缺失昨天（2026-12-06）日报
  const missing = H.runHealthCheck(baseOpts({ now: after10, getReport: (kind, id) => (assert.deepEqual([kind, id], ['daily', '2026-12-06']), null) }));
  assert.deepEqual(missing.map((p) => [p.id, p.level]), [['report:2026-12-06', 'bad']]);
  assert.match(missing[0].title, /2026-12-06 日报还没生成/);
  assert.doesNotMatch(missing[0].fix, /zk /);

  // text-failed（即使刚创建不久也要报）
  const textFailed = H.runHealthCheck(baseOpts({
    now: after10,
    getReport: () => ({ status: 'text-failed', created: iso(after10 - 10 * 60000), error: 'JSON 解析失败' }),
  }));
  assert.equal(textFailed.length, 1);
  assert.equal(textFailed[0].id, 'report:2026-12-06');
  assert.match(textFailed[0].detail, /JSON 解析失败/);
  assert.match(textFailed[0].fix, /在「用量报表」页打开这一期，点「重新写一次」/);

  // 生成中（computing / cfo / copy）：开始不到 1 小时跳过；满 1 小时（或缺少开始时间）才报卡住，命令只放 cmd
  for (const stage of ['computing', 'cfo', 'copy']) {
    const fresh = H.runHealthCheck(baseOpts({
      now: after10,
      getReport: () => ({ status: stage, created: iso(after10 - 30 * 60000), jobs: { [stage]: 'cx-1207-093500-aa11' } }),
    }));
    assert.deepEqual(fresh, [], `${stage} 生成不到 1 小时应跳过`);

    const stuck = H.runHealthCheck(baseOpts({
      now: after10,
      getReport: () => ({ status: stage, created: iso(after10 - 70 * 60000), jobs: { [stage]: 'cx-1207-080000-aa11' } }),
    }));
    assert.equal(stuck.length, 1, stage);
    assert.equal(stuck[0].id, 'report:2026-12-06');
    assert.doesNotMatch(stuck[0].fix, /zk result/);
    assert.equal(stuck[0].cmd, 'zk result cx-1207-080000-aa11');

    const noTime = H.runHealthCheck(baseOpts({
      now: after10,
      getReport: () => ({ status: stage, jobs: { [stage]: 'cx-1207-080000-aa11' } }),
    }));
    assert.equal(noTime.length, 1, `${stage} 无开始时间兜底报卡住`);
  }

  // done / closed / numbers-only 都算正常
  for (const okStatus of ['done', 'closed', 'numbers-only']) {
    assert.deepEqual(H.runHealthCheck(baseOpts({ now: after10, getReport: () => ({ status: okStatus }) })), [], okStatus);
  }
});

test('外派失败扫描：按接力链首去重，排除额度/网络/手动停/已接替做完/只读改文件；模型报错换了工具或模型后不报', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);
  const now = at(2026, 12, 7, 9, 0);

  const jobs = [
    // 普通失败：应报
    { id: 'cx-plain', kind: 'codex', role: { id: 'backend', name: '后端大师' }, task: '修分页查询', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), firstError: 'SQL syntax error' },
    // 仅 summary 含 not supported（无 model 字样）：按普通失败报，不当模型故障
    { id: 'cx-not-model', kind: 'codex', role: { id: 'backend', name: '后端大师' }, model: 'gpt-6.2-astra', task: '执行构建', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), summary: 'this command is not supported' },
    // 财务出报失败（source: finance）：应报
    { id: 'cx-fin', kind: 'codex', source: 'finance', role: { id: 'cfo', name: '首席财务官' }, task: '写日报（2026-12-06）的要点\n本期数据', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), firstError: 'schema validation failed' },
    // 接力/续接链：a -> b 连续失败，只报一条，id 用链首 job:cx-chain-a，内容用链尾报错
    { id: 'cx-chain-a', kind: 'codex', role: { id: 'backend', name: '后端大师' }, task: '重构导入', status: 'failed', started: iso(now - 2 * HOUR), ended: iso(now - 2 * HOUR), substitutedBy: 'gm-chain-b', quota: { reason: '额度用完' } },
    { id: 'gm-chain-b', kind: 'gemini', role: { id: 'backend', name: '后端大师' }, task: '重构导入', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), substituteFor: 'cx-chain-a', firstError: 'permission denied on disk' },
    // 接力链最终成功：不报
    { id: 'cx-ok-a', kind: 'codex', role: { id: 'backend', name: '后端大师' }, task: '改接口', status: 'failed', started: iso(now - 2 * HOUR), ended: iso(now - 2 * HOUR), substitutedBy: 'gm-ok-b', firstError: 'boom' },
    { id: 'gm-ok-b', kind: 'gemini', role: { id: 'backend', name: '后端大师' }, task: '改接口', status: 'done', started: iso(now - HOUR), ended: iso(now - HOUR), substituteFor: 'cx-ok-a' },
    // 额度用完（单独失败）：不报
    { id: 'cx-quota', kind: 'codex', role: { id: 'backend', name: '后端大师' }, task: '额度失败', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), quota: { reason: '套餐额度用完了' } },
    // 网络重试失败：不报
    { id: 'gm-net', kind: 'gemini', role: { id: 'frontend', name: '前端大师' }, task: '网络失败', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), networkError: true },
    // 用户手动停止：不报
    { id: 'cx-stop', kind: 'codex', role: { id: 'backend', name: '后端大师' }, task: '手动停止', status: 'stopped', started: iso(now - HOUR), ended: iso(now - HOUR), stopRequested: true },
    // 只读改文件已有人工干预待处理：不报
    { id: 'gm-human', kind: 'gemini', role: { id: 'ideas', name: '点子王' }, task: '越界改文件', status: 'failed', started: iso(now - HOUR), ended: iso(now - HOUR), needsHuman: true },
  ];

  const getReport = () => ({ status: 'text-failed' });
  const problems = H.runHealthCheck(baseOpts({ now, jobs, getReport }));
  assert.deepEqual(problems.map((p) => p.id).sort(), ['job:cx-chain-a', 'job:cx-fin', 'job:cx-not-model', 'job:cx-plain']);

  const plain = problems.find((p) => p.id === 'job:cx-plain');
  assert.match(plain.detail, /后端大师/);
  assert.match(plain.detail, /修分页查询/);
  assert.match(plain.detail, /SQL syntax error/);
  assert.doesNotMatch(plain.fix, /zk result/);
  assert.equal(plain.cmd, 'zk result cx-plain');

  const notModel = problems.find((p) => p.id === 'job:cx-not-model');
  assert.doesNotMatch(notModel.fix, /模型不可用/);

  const chain = problems.find((p) => p.id === 'job:cx-chain-a');
  assert.equal(chain.jobId, 'gm-chain-b');
  assert.match(chain.detail, /接力链首 cx-chain-a/);
  assert.match(chain.detail, /permission denied on disk/);

  const fin = problems.find((p) => p.id === 'job:cx-fin');
  assert.match(fin.detail, /首席财务官/);
  assert.match(fin.detail, /schema validation failed/);

  // 模型报错的失败单：职位换了工具或换了模型就不再报；还用着旧工具+旧模型才报
  const cfoModelFail = {
    id: 'cx-cfo-model',
    kind: 'codex',
    source: 'finance',
    role: { id: 'cfo', name: '首席财务官' },
    model: 'gpt-5-old',
    task: '写日报（2026-12-06）的要点',
    status: 'failed',
    started: iso(now - HOUR),
    ended: iso(now - HOUR),
    firstError: "The 'gpt-5-old' model is not supported",
  };
  const cfoSame = [...baseOpts().roles, { id: 'cfo', name: '首席财务官', engine: 'codex', mode: 'read', model: 'gpt-5-old' }];
  const cfoNewEngine = [...baseOpts().roles, { id: 'cfo', name: '首席财务官', engine: 'claude', mode: 'read', model: 'claude-opus-5-5' }];
  const cfoNewModel = [...baseOpts().roles, { id: 'cfo', name: '首席财务官', engine: 'codex', mode: 'read', model: 'gpt-6.2-astra' }];

  const sameHit = H.runHealthCheck(baseOpts({ now, roles: cfoSame, cachedModels: null, jobs: [cfoModelFail], getReport }));
  const jobHit = sameHit.find((p) => p.id === 'job:cx-cfo-model');
  assert.ok(jobHit);
  assert.match(jobHit.fix, /这像模型不可用/);
  const resolved = H.runHealthCheck(baseOpts({ now, roles: cfoSame, cachedModels: null, jobs: [cfoModelFail],
    getReport: () => ({ status: 'done' }) }));
  assert.deepEqual(resolved, [], '报表恢复后，职位模型检查也不再用这张旧单报错');

  assert.equal(H.runHealthCheck(baseOpts({ now, roles: cfoNewEngine, cachedModels: null, jobs: [cfoModelFail], getReport })).find((p) => p.id === 'job:cx-cfo-model'), undefined);
  assert.equal(H.runHealthCheck(baseOpts({ now, roles: cfoNewModel, cachedModels: null, jobs: [cfoModelFail], getReport })).find((p) => p.id === 'job:cx-cfo-model'), undefined);
  assert.equal(H.checkFailedJob(cfoModelFail, { roles: cfoNewEngine, inbox: [] }), null);
  assert.equal(H.checkFailedJob(cfoModelFail, { roles: cfoNewModel, inbox: [] }), null);

  // 非模型报错即使职位换了工具也仍要报
  const nonModelStill = H.runHealthCheck(baseOpts({ now, roles: cfoNewEngine, cachedModels: null, jobs: [jobs[2]], getReport }));
  assert.ok(nonModelStill.find((p) => p.id === 'job:cx-fin'));
});

test('真实外派失败立即进待处理（含财务出报失败），同链续接再失败不重复，续接成功后自动关掉', async (t) => {
  const f = await fixture(t);
  const { C, home, project, zk } = f;
  gitInit(project);

  const okFlag = path.join(home, 'allow-succeed');
  const fakeCodex = path.join(home, 'fake-codex.mjs');
  writeCommand(fakeCodex, [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-health-sess' }));",
    `if (!fs.existsSync(${JSON.stringify(okFlag)})) {`,
    "  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'boom: database locked' } }));",
    '  process.exit(1);',
    '}',
    "const o = args.indexOf('-o'); if (o >= 0 && args[o + 1]) fs.writeFileSync(args[o + 1], '修好了');",
  ].join('\n'));

  f.config({ codex: { command: fakeCodex } });

  // 1. 普通外派失败：结束瞬间立即进待处理，不靠定时自查
  const out1 = zk(['codex', 'write', project, '修一个后台报错']);
  const id1 = out1.match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => C.getJob(id1)?.status === 'failed', 8000), true);
  const key1 = `health:job:${id1}`;
  const item1 = C.listInbox().find((i) => i.key === key1);
  assert.ok(item1, '普通外派失败应立刻进待处理');
  assert.equal(item1.jobId, id1);
  assert.match(item1.detail, /后端大师/);
  assert.match(item1.detail, /修一个后台报错/);
  assert.match(item1.detail, /boom: database locked/);
  assert.match(item1.detail, /建议：/);
  assert.doesNotMatch(item1.detail, /zk result/);
  assert.ok(fs.existsSync(path.join(C.STATE, 'health.json')), '首次外派失败进箱应写下自查启用时间');

  // 2. 同链续接再次失败：不新增第二条待处理，仍只有 health:job:<id1>
  const out2 = zk(['codex', 'resume', id1, '再试一次']);
  const id2 = out2.match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => C.getJob(id2)?.status === 'failed', 8000), true);
  const healthJobItems = C.listInbox(true).filter((i) => String(i.key || '').startsWith('health:job:'));
  assert.deepEqual(healthJobItems.map((i) => i.key), [key1]);

  // 3. 续接成功：该接力链的失败待处理自动关掉
  fs.writeFileSync(okFlag, 'ok');
  const out3 = zk(['codex', 'resume', id2, '这次能成功']);
  const id3 = out3.match(/工单号：(\S+)/)[1];
  assert.equal(await until(() => C.getJob(id3)?.status === 'done', 8000), true);
  assert.equal(C.listInbox().find((i) => i.key === key1), undefined, '续接成功后应自动关掉失败待处理');
  const closed = C.listInbox(true).find((i) => i.key === key1);
  assert.equal(closed.status, 'resolved');
  assert.equal(closed.resolvedBy, 'health');

  // 4. 财务出报失败（source === 'finance'）：也会立即进待处理
  fs.rmSync(okFlag, { force: true });
  const finDir = path.join(C.STATE, 'finance');
  fs.mkdirSync(path.join(finDir, 'daily'), { recursive: true });
  const finId = 'cx-1207-080000-ab12';
  C.writeJSON(path.join(finDir, 'daily', '2026-12-06.json'), {
    kind: 'daily', id: '2026-12-06', status: 'cfo', jobs: { cfo: finId, copy: null },
  });
  zk(['role', '首席财务官', finDir, '写日报（2026-12-06）的要点'], undefined, { ZK_FINANCE_JOB: finId });
  assert.equal(await until(() => C.getJob(finId)?.status === 'failed', 8000), true);
  const finItem = C.listInbox().find((i) => i.key === `health:job:${finId}`);
  assert.ok(finItem, '财务出报失败也要进待处理');
  assert.match(finItem.detail, /首席财务官/);
  assert.match(finItem.detail, /boom: database locked/);
  assert.match(finItem.detail, /重新写一次/);
});

test('syncHealthInbox：去重、发一次通知、修好自动关、用户/总秘书关掉后消失再复发重开、不误关超窗旧失败单', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { H } = await load(f);
  const now = at(2026, 12, 7, 11, 0);

  // 先放一条无关的普通待处理，验证同步不会动它
  const unrelated = C.addInbox({ title: '请你决定一件事', detail: '普通待处理', source: 'claude' });
  // 再放一条 5 天前失败但磁盘上仍未解决的旧失败单与对应待处理
  const oldJob = {
    id: 'cx-old-fail',
    kind: 'codex',
    role: { id: 'backend', name: '后端大师' },
    task: '五天前的失败',
    status: 'failed',
    started: iso(now - 5 * DAY),
    ended: iso(now - 5 * DAY),
    firstError: 'old crash',
  };
  C.saveJob(oldJob);
  C.addInbox({ key: 'health:job:cx-old-fail', once: true, title: '旧失败', detail: '旧失败', source: 'zk' });

  const notices = [];
  const notify = (...args) => notices.push(args);
  const pModel = {
    id: 'model:backend',
    level: 'bad',
    title: '后端大师的模型「gpt-bad」不能用',
    detail: '「后端大师」配置的 Codex 模型「gpt-bad」不在 Codex 当前可用列表里，派活可能会失败。',
    fix: '在团队页把「后端大师」换成 GPT-6.2 Astra。',
    cmd: 'zk role set 后端大师 codex --model gpt-6.2-astra',
    role: 'backend',
    engine: 'codex',
  };

  // 首次同步：进待处理 + 发 1 次 Mac 通知
  const r1 = H.syncHealthInbox([pModel], { now, notify });
  assert.equal(r1.opened.length, 1);
  assert.equal(r1.resolved.length, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0][0], /中控自查/);
  assert.match(notices[0][1], /后端大师的模型「gpt-bad」不能用/);
  assert.ok(C.listInbox().some((i) => i.key === 'health:model:backend'));
  assert.ok(C.listInbox().some((i) => i.key === 'health:job:cx-old-fail'), '超 3 天但仍失败的链不被误关');
  assert.ok(C.listInbox().some((i) => i.id === unrelated.id), '普通待处理不受影响');

  // 重复同步同一问题：不重复建、不重发通知
  const r2 = H.syncHealthInbox([pModel], { now: now + 60000, notify });
  assert.equal(r2.opened.length, 0);
  assert.equal(r2.resolved.length, 0);
  assert.equal(notices.length, 1);
  assert.equal(C.listInbox(true).filter((i) => i.key === 'health:model:backend').length, 1);

  // 修好后再同步：自动关掉，resolvedBy === 'health'
  const r3 = H.syncHealthInbox([], { now: now + 120000, notify });
  assert.equal(r3.resolved.length, 1);
  assert.equal(C.listInbox().find((i) => i.key === 'health:model:backend'), undefined);
  const autoClosed = C.listInbox(true).find((i) => i.key === 'health:model:backend');
  assert.equal(autoClosed.status, 'resolved');
  assert.equal(autoClosed.resolvedBy, 'health');

  // 修好后又复发：重新打开并发 1 次新通知
  const r4 = H.syncHealthInbox([pModel], { now: now + 180000, notify });
  assert.equal(r4.opened.length, 1);
  assert.equal(notices.length, 2);
  assert.equal(C.listInbox().find((i) => i.key === 'health:model:backend')?.status, 'open');

  // 用户点「已处理」关掉后，问题还在：不重开、不发通知
  C.resolveInbox('health:model:backend');
  const r5 = H.syncHealthInbox([pModel], { now: now + 240000, notify });
  assert.equal(r5.opened.length, 0);
  assert.equal(notices.length, 2);
  assert.equal(C.listInbox().find((i) => i.key === 'health:model:backend'), undefined);

  // 问题消失一次：把已关条目标成 resolvedBy: 'health'（问题已消失）
  const r6 = H.syncHealthInbox([], { now: now + 300000, notify });
  assert.equal(r6.resolved.length, 0);
  const cleared = C.listInbox(true).find((i) => i.key === 'health:model:backend');
  assert.equal(cleared.status, 'resolved');
  assert.equal(cleared.resolvedBy, 'health');
  assert.equal(cleared.resolvedNote, '问题已消失');

  // 消失之后再次复发：重开并发通知
  const r7 = H.syncHealthInbox([pModel], { now: now + 360000, notify });
  assert.equal(r7.opened.length, 1);
  assert.equal(notices.length, 3);
  assert.equal(C.listInbox().find((i) => i.key === 'health:model:backend')?.status, 'open');

  // 总秘书关掉后同理：问题还在不重开，消失一次后再复发重开并发通知
  C.resolveInbox('health:model:backend', { resolvedBy: 'chief-secretary' });
  assert.equal(H.syncHealthInbox([pModel], { now: now + 420000, notify }).opened.length, 0);
  assert.equal(notices.length, 3);
  H.syncHealthInbox([], { now: now + 480000, notify });
  assert.equal(C.listInbox(true).find((i) => i.key === 'health:model:backend')?.resolvedBy, 'health');
  const r8 = H.syncHealthInbox([pModel], { now: now + 540000, notify });
  assert.equal(r8.opened.length, 1);
  assert.equal(notices.length, 4);
});

test('首次启用自查记下开始时间：之前的失败单仍可在自查结果里看到，但不进待处理、不发通知', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const { H } = await load(f);
  const now = at(2026, 12, 7, 11, 0);

  const jobs = [
    {
      id: 'cx-before',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      task: '启用前的历史失败',
      status: 'failed',
      started: iso(now - 2 * HOUR),
      ended: iso(now - HOUR),
      firstError: 'old error',
    },
    {
      id: 'cx-after',
      kind: 'codex',
      role: { id: 'backend', name: '后端大师' },
      task: '启用后的新失败',
      status: 'failed',
      started: iso(now + 1000),
      ended: iso(now + 5000),
      firstError: 'new error',
    },
  ];
  const problems = H.runHealthCheck(baseOpts({ now, jobs }));
  assert.deepEqual(problems.map((p) => p.id).sort(), ['job:cx-after', 'job:cx-before'], '自查结果应包含启用前后的全部失败单');

  const notices = [];
  const res = H.syncHealthInbox(problems, { now, notify: (...args) => notices.push(args) });
  assert.equal(H.getHealthSince(), now, '首次同步应将启用时间写入 state/health.json');
  assert.deepEqual(res.opened.map((i) => i.key), ['health:job:cx-after']);
  assert.equal(notices.length, 1);
  assert.equal(C.listInbox(true).find((i) => i.key === 'health:job:cx-before'), undefined);
  assert.ok(C.listInbox().find((i) => i.key === 'health:job:cx-after'));
});

test('zk health 命令行与 /api/state 的 health 字段：终端带命令、页面无命令和模型 id、60 秒缓存及变更失效、启用前失败单不入箱', async (t) => {
  const f = await fixture(t);
  fakeModelCommands(f);
  const { C, zk } = f;
  const { FD, M } = await load(f);

  // 写入昨天的休市日报，保证无论几点跑测试都只测我们人为制造的问题
  const yesterday = FD.dateId(FD.midnight(Date.now(), -1));
  const repFile = FD.reportFile('daily', yesterday);
  fs.mkdirSync(path.dirname(repFile), { recursive: true });
  C.writeJSON(repFile, { id: yesterday, kind: 'daily', status: 'closed' });
  // 旧版刚写过目录，只有升级后的命令才列出后端大师用的新型号。
  const file = path.join(C.STATE, 'models.json');
  C.writeJSON(file, {
    ...GOOD_CATALOG,
    versions: { ...GOOD_CATALOG.versions, codex: '0.173.0' },
  });

  // 没有访问任何页面，zk health 先刷新再判断，不误报也不入箱
  assert.equal(zk(['health']).trim(), '中控自查：一切正常');
  assert.equal(C.readJSON(file).versions.codex, '0.177.4');
  assert.ok(C.readJSON(file).codex.some((m) => m.id === 'gpt-6.3-astra'));
  assert.ok(!C.listInbox(true).some((i) => i.key === 'health:model:backend'));
  const request = await api(f);
  await M.ensureFreshModels(); // api(f) 不监听端口，手动模拟正式后台启动时的检查
  assert.deepEqual((await request('/api/state')).body.health, []);

  // 把后端大师改成不存在的模型
  C.saveRoles(C.loadRoles().map((r) => (r.id === 'backend' ? { ...r, model: 'gpt-9.9-ghost' } : r)));

  // zk health 打印异常、页面修法与终端命令，并写入 health:model:backend 待处理（待处理里不带命令和模型 id）
  const badOut = zk(['health']);
  assert.match(badOut, /中控自查：发现 1 个问题/);
  assert.match(badOut, /后端大师的模型「gpt-9\.9-ghost」不能用/);
  assert.match(badOut, /在团队页把「后端大师」换成 GPT-6\.3 Astra/);
  assert.match(badOut, /命令：zk role set 后端大师 codex --model gpt-6\.3-astra/);
  const badInbox = C.listInbox().find((i) => i.key === 'health:model:backend');
  assert.ok(badInbox);
  assert.match(badInbox.detail, /在团队页把「后端大师」换成 GPT-6\.3 Astra/);
  assert.doesNotMatch(badInbox.detail, /zk role set|gpt-6\.3-astra/);

  // /api/state 包含该健康异常（供团队页标红），文案不含命令和推荐模型 id
  const stBad = (await request('/api/state')).body;
  assert.equal(stBad.health.length, 1);
  assert.equal(stBad.health[0].id, 'model:backend');
  assert.equal(stBad.health[0].role, 'backend');
  assert.match(stBad.health[0].fix, /在团队页把「后端大师」换成 GPT-6\.3 Astra/);
  assert.doesNotMatch(`${stBad.health[0].detail}\n${stBad.health[0].fix}`, /zk role set|gpt-6\.3-astra/);

  // 60 秒缓存验证：职位表和停用状态未变时，刚落盘的新失败单 60 秒内走缓存不重算
  C.saveJob({
    id: 'cx-cache-probe',
    kind: 'codex',
    role: { id: 'backend', name: '后端大师' },
    task: '缓存测试单',
    status: 'failed',
    started: iso(Date.now() - 60000),
    ended: iso(Date.now() - 30000),
    firstError: 'disk full',
  });
  const stCached = (await request('/api/state')).body;
  assert.deepEqual(stCached.health.map((p) => p.id), ['model:backend'], '60 秒内应命中 /api/state 自查缓存');
  fs.rmSync(C.jobFile('cx-cache-probe'), { force: true });

  // 用 zk role set 换回可用模型：对应待处理立刻自动关掉，/api/state 缓存因职位表版本变化立即失效
  zk(['role', 'set', '后端大师', 'codex', '--model', 'gpt-6.3-astra']);
  assert.equal(C.listInbox().find((i) => i.key === 'health:model:backend'), undefined, '改回可用模型后应自动关掉待处理');
  assert.equal(zk(['health']).trim(), '中控自查：一切正常');
  assert.deepEqual((await request('/api/state')).body.health, []);

  // 启用时间之前结束的历史失败单：zk health 照样打印出来并带命令，但不进待处理
  const healthState = C.readJSON(path.join(C.STATE, 'health.json'));
  assert.ok(Number.isFinite(healthState?.since));
  C.saveJob({
    id: 'cx-pre-since',
    kind: 'codex',
    role: { id: 'backend', name: '后端大师' },
    task: '启用前的历史旧单',
    status: 'failed',
    started: iso(healthState.since - 3 * HOUR),
    ended: iso(healthState.since - 2 * HOUR),
    firstError: 'legacy crash',
  });
  const oldOut = zk(['health']);
  assert.match(oldOut, /后端大师外派失败：启用前的历史旧单/);
  assert.match(oldOut, /命令：zk result cx-pre-since/);
  assert.equal(C.listInbox(true).find((i) => i.key === 'health:job:cx-pre-since'), undefined, '启用前的历史失败单不进待处理');
});

test('核心模块独立加载无循环引用报错（sidebar / team-switch / zk / health / finance）', async (t) => {
  const f = await fixture(t);
  for (const rel of ['lib/sidebar.mjs', 'lib/team-switch.mjs', 'lib/zk.mjs', 'lib/health.mjs', 'lib/finance.mjs']) {
    const url = pathToFileURL(path.join(f.home, rel)).href;
    const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(url)})`], {
      cwd: f.home,
      env: f.env,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, `${rel} 加载失败：\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /ReferenceError|Cannot access|ERR_MODULE_NOT_FOUND/, `${rel} 出现加载报错：\n${r.stderr}`);
  }
});

test('财务外派失败：日报不重复报，7 天报告按链首找期次，补写中或写成后关闭，同期再失败只报新单', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);
  const now = at(2026, 12, 7, 12);
  const common = { source: 'finance', kind: 'codex', status: 'failed', started: iso(now - 3 * HOUR),
    ended: iso(now - 2 * HOUR), firstError: 'workspace routing discovery failed' };
  const daily = { ...common, id: 'cx-daily', task: '写日报（2026-12-06）的要点\n本期数据', role: { id: 'cfo' } };
  const weekly = { ...common, id: 'cx-recent', task: '写最近 7 天报告（2026-11-30 起 7 天）的文字', role: { id: 'copywriter' },
    retriedBy: 'cx-follow', networkError: true };
  const tail = { ...common, id: 'cx-follow', task: '接着做', parent: weekly.id, role: weekly.role, firstError: 'invalid response' };
  const jobs = [daily, weekly, tail];
  const reports = {
    'daily/2026-12-06': { status: 'text-failed', created: iso(now - 4 * HOUR), jobs: { cfo: daily.id } },
    '7d/2026-11-30': { status: 'text-failed', jobs: { cfo: 'cx-ok', copy: weekly.id } },
  };
  const opts = baseOpts({ now, jobs, getReport: (kind, id) => reports[kind + '/' + id],
    getJob: (id) => jobs.find((j) => j.id === id), since: 0, notify() {} });
  const problems = H.runHealthCheck(opts);
  assert.deepEqual(problems.map((p) => p.id), ['job:cx-daily', 'job:cx-recent']);
  reports['daily/2026-12-06'].status = 'cfo';
  assert.deepEqual(H.runHealthCheck(opts).map((p) => p.id), ['job:cx-daily', 'job:cx-recent'], '调度结算前也不重复报日报卡住');
  reports['daily/2026-12-06'].status = 'text-failed';
  assert.equal(problems[1].jobId, tail.id);
  assert.match(problems[1].detail, /最近 7 天报告（2026-11-30 起 7 天）/);
  for (const p of problems) assert.match(p.fix, /在「用量报表」页打开这一期，点「重新写一次」/);
  assert.equal(H.syncHealthInbox(problems, opts).opened.length, 2);
  Object.assign(reports['daily/2026-12-06'], { status: 'cfo', textRetryAt: now, jobs: { cfo: null } });
  reports['7d/2026-11-30'].status = 'done';
  assert.deepEqual(H.runHealthCheck(opts), []);
  assert.equal(H.checkFailedJob(tail, opts), null);
  assert.equal(H.reportFailedJob(daily, opts), null);
  assert.equal(H.resolveFixedHealthInbox(opts).length, 2);
  assert.deepEqual(f.C.listInbox(true).map((i) => [i.status, i.resolvedBy]), [['resolved', 'health'], ['resolved', 'health']]);
  assert.match(H.runHealthCheck({ ...opts, now: now + HOUR })[0].title, /日报停在/);
  const again = { ...daily, id: 'cx-again', ended: iso(now) };
  jobs.push(again);
  Object.assign(reports['daily/2026-12-06'], { status: 'text-failed', jobs: { cfo: again.id } });
  assert.deepEqual(H.runHealthCheck(opts).map((p) => p.id), ['job:cx-again']);
  assert.equal(H.checkFailedJob(daily, opts), null);
  assert.equal(H.checkFailedJob(again, opts).id, 'job:cx-again');
});

test('7 天报告补写后仍是 text-failed：新单被停、没有派出或交回内容不合格时，恢复旧提醒', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);
  const now = at(2026, 12, 7, 9);
  const old = { id: 'gm-old', kind: 'gemini', source: 'finance', role: { id: 'copywriter' }, status: 'failed',
    task: '写最近 7 天报告（2026-11-30 起 7 天）的文字', ended: iso(now - HOUR), firstError: 'invalid response' };
  const jobs = [old];
  const report = { status: 'copy', jobs: { cfo: 'cx-ok', copy: old.id } };
  const opts = baseOpts({ now, jobs, getJob: (id) => jobs.find((j) => j.id === id), getReport: () => report, since: 0, notify() {} });
  const item = H.reportFailedJob(old, opts)?.item;
  assert.ok(item, '调度器还没结算 copy 阶段，当前单失败也要立刻提醒');
  for (const status of ['stopped', 'missing', 'done']) {
    report.status = 'copy';
    report.jobs.copy = null;
    assert.deepEqual(H.resolveFixedHealthInbox(opts), [item.id]);
    report.jobs.copy = 'gm-' + status;
    assert.equal(H.checkFailedJob(old, opts), null, '换了单号、仍在补写');
    if (status !== 'missing') jobs.push({ ...old, id: report.jobs.copy, status, ended: iso(now) });
    report.status = 'text-failed';
    const problems = H.runHealthCheck(opts);
    assert.deepEqual(problems.map((p) => p.id), ['job:gm-old'], status);
    assert.deepEqual(H.syncHealthInbox(problems, opts).opened.map((i) => i.id), [item.id], status);
    assert.equal(f.C.getInbox(item.id).status, 'open');
  }
  // 旧提醒过了三天，补写另起一条链。只有新单自己能报失败时，才从旧提醒换到新提醒。
  old.ended = iso(now - 4 * DAY);
  assert.deepEqual(H.syncHealthInbox(H.runHealthCheck(opts), opts).resolved, []);
  report.jobs.copy = 'gm-failed';
  jobs.push({ ...old, id: report.jobs.copy, ended: iso(now) });
  const changed = H.syncHealthInbox(H.runHealthCheck(opts), opts);
  assert.deepEqual(changed.resolved, [item.id]);
  assert.deepEqual(changed.opened.map((i) => i.jobId), ['gm-failed']);
});

test('已过三天的出报失败：没补写时待处理保留，点补写就关闭，设置页缓存一起失效', async (t) => {
  const f = await fixture(t);
  const { H, FD } = await load(f);
  const request = await api(f);
  const now = Date.now();
  const jobs = [4, 1].map((days) => ({
    id: 'cx-fin-' + days, source: 'finance', kind: 'codex', status: 'failed', role: { id: 'cfo' },
    started: iso(now - days * DAY - HOUR), ended: iso(now - days * DAY), task: '写日报（2026-12-0' + days + '）的要点',
    firstError: 'workspace routing discovery failed',
  }));
  for (const j of jobs) {
    f.C.saveJob(j);
    const id = j.task.match(/\d{4}-\d{2}-\d{2}/)[0];
    const file = FD.reportFile('daily', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    f.C.writeJSON(file, { kind: 'daily', id, status: 'text-failed', jobs: { cfo: j.id }, error: '文字解读外派任务未完成' });
    f.C.addInbox({ key: 'health:job:' + j.id, jobId: j.id, once: true, source: 'zk', title: '旧提醒', detail: '' });
  }
  const state = async () => (await request('/api/state')).body.health.filter((p) => p.id.startsWith('job:'));
  assert.deepEqual((await state()).map((p) => p.id), ['job:cx-fin-1']);
  const opts = baseOpts({ now, jobs, getReport: undefined });
  assert.deepEqual(H.syncHealthInbox(H.runHealthCheck(opts), { now, since: 0, notify() {} }).resolved, []);
  for (const day of [4, 1]) {
    assert.equal((await request('/api/reports/daily/2026-12-0' + day + '/retry', 'POST')).code, 200);
    const item = f.C.listInbox(true).find((i) => i.key === 'health:job:cx-fin-' + day);
    assert.deepEqual([item.status, item.resolvedBy], ['resolved', 'health']);
  }
  assert.deepEqual(await state(), []);
});

test('报表网络重试用尽：指明期次，调度结算前和文字失败时保留，补写后只收起这一期的网络提醒', async (t) => {
  const f = await fixture(t);
  const { H } = await load(f);
  const { reportNetworkFailure } = await import(pathToFileURL(path.join(f.home, 'lib/net-retry.mjs')));
  const first = { id: 'cx-first', source: 'finance', kind: 'codex', status: 'failed', role: { id: 'cfo' },
    task: '写最近 7 天报告（2026-12-10 起 7 天）的要点', networkError: true, retriedBy: 'cx-last', netRetryAt: Date.now() };
  const last = { ...first, id: 'cx-last', parent: first.id, task: '接着做', netRetryCount: 3, retriedBy: undefined,
    statusNote: '网络断了，重试 3 次都没连上' };
  const plain = { ...first, id: 'cx-plain', source: 'zk', retriedBy: undefined };
  const jobs = [first, last, plain];
  for (const j of jobs) f.C.saveJob(j);
  reportNetworkFailure(last, 'codex-worker');
  reportNetworkFailure(plain, 'codex-worker');
  const item = f.C.listInbox().find((i) => i.jobId === last.id);
  assert.match(item.detail, /2026-12-10.*在「用量报表」页打开这一期，点「重新写一次」/);
  const report = { status: 'cfo', jobs: { cfo: first.id } };
  const opts = baseOpts({ jobs, getReport: () => report });
  assert.deepEqual(H.resolveFixedHealthInbox(opts), []);
  report.status = 'text-failed';
  assert.deepEqual(H.resolveFixedHealthInbox(opts), []);
  report.status = 'cfo';
  report.jobs.cfo = null;
  assert.deepEqual(H.resolveFixedHealthInbox(opts), [item.id]);
  assert.equal(f.C.getInbox(item.id).resolvedBy, 'health');
  assert.deepEqual(f.C.listInbox().map((i) => i.jobId), [plain.id]);
});
