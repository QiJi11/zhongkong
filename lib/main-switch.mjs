// 切换项目经理用哪家（Claude Code / Codex / Antigravity）。
// - 记录放 state/main-switch.json：{ engine, from, since, saved, hookSeen }
// - 切换时把所有 mode === 'self' 的职位一起换到目标那家，外派职位不动；
//   记下各职位在原那家的工具、模型、思考强度和 onLow，换回来时还原（中途用户手动改过的不动）。
// - 锁的先后和 lib/team-switch.mjs 一致：停用记录 → main-switch.json → 职位表，不会互相等死。
// - 不自动切换；不依赖模型调用，接手说明全部由中控生成。
import fs from 'node:fs';
import path from 'node:path';
import * as C from './core.mjs';
import * as R from './relay.mjs';
import * as U from './usage.mjs';
import * as P from './pause.mjs';
import { openClaude, setupEngines } from './setup.mjs';
import { ENGINE_IDS, assignOf, defaultAssign, sameAssign } from './team-switch.mjs';
import { installAgentHooks, removeAgentHooks } from './agent-hooks.mjs';
import { isWorktreeHome } from './global-hooks.mjs';
import { encodeLinkParam, gitBashPath, openAntigravity, openUrl, platformName, statePath } from './platform.mjs';

export const MAIN_SWITCH_FILE = path.join(C.STATE, 'main-switch.json');
export const HANDOFF_DIR = path.join(C.STATE, '接手');
const OFF_LOCK = { busy: '工具停用记录正忙，稍后再试' };
const MAIN_LOCK = { busy: '项目经理切换记录正忙，稍后再试' };
const EMPTY_TIE_ORDER = { codex: 0, gemini: 1, claude: 2 };

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function normalizeMainEngine(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (key === 'antigravity') return 'gemini';
  if (ENGINE_IDS.includes(key)) return key;
  throw fail('请指定 claude、codex 或 gemini（也认 antigravity）');
}

export function readMainRecord() {
  const d = C.readJSON(MAIN_SWITCH_FILE, null);
  const obj = d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  return {
    engine: ENGINE_IDS.includes(obj.engine) ? obj.engine : null,
    from: ENGINE_IDS.includes(obj.from) ? obj.from : null,
    since: Number.isFinite(obj.since) ? obj.since : null,
    saved: obj.saved && typeof obj.saved === 'object' && !Array.isArray(obj.saved) ? obj.saved : {},
    hookSeen: obj.hookSeen && typeof obj.hookSeen === 'object' && !Array.isArray(obj.hookSeen) ? obj.hookSeen : {},
  };
}

export function recordHookSeen(engine, now = Date.now()) {
  if (!ENGINE_IDS.includes(engine)) return;
  try {
    C.ensureDirs();
    C.withLock(MAIN_SWITCH_FILE, () => {
      const rec = readMainRecord();
      if (rec.hookSeen[engine]) return;
      rec.hookSeen = { ...rec.hookSeen, [engine]: now };
      C.writeJSON(MAIN_SWITCH_FILE, rec);
    }, MAIN_LOCK);
  } catch {}
}

export function handoffFile(projectName) {
  return statePath(HANDOFF_DIR, projectName, '.md');
}

export function defaultOpenPrompt(projectName, handoffPath) {
  return `你现在是「${projectName}」的项目经理。先读 ${handoffPath}，照里面做。`;
}

// Codex 官方链接：只填好文件夹和第一句话，不自动发送。Windows 链接最长约 2000 字符，放不下就只带路径
export function codexLink(dir, prompt = '') {
  const base = `codex://new?path=${encodeLinkParam(dir)}`;
  const full = prompt ? `${base}&prompt=${encodeLinkParam(prompt)}` : base;
  return full.length <= 2000 ? full : base;
}

function cmdPaths(bin = C.BIN, platform = platformName()) {
  if (platformName(platform) === 'win') {
    return {
      zk: path.win32.join(bin, 'zk.ps1'),
      codex: path.win32.join(bin, 'codex-worker.ps1'),
      gemini: path.win32.join(bin, 'agy-ask.ps1'),
    };
  }
  return {
    zk: path.posix.join(bin, 'zk'),
    codex: path.posix.join(bin, 'codex-worker'),
    gemini: path.posix.join(bin, 'agy-ask'),
  };
}

// 照 state/接手/项目经理.md 的样子生成一份项目专属的接手说明（全部由中控生成，不调模型）
export function generateHandoff(project, { from, to, platform = platformName(), bin = C.BIN } = {}) {
  const fromName = C.ENGINE_NAME[from] || from || '上一家';
  const toName = C.ENGINE_NAME[to] || to;
  const cmds = cmdPaths(bin, platform);
  const quote = (s) => (platformName(platform) === 'win' ? `'${String(s).replace(/'/g, "''")}'` : C.shQuote(s));
  const zkRun = platformName(platform) === 'win' ? `& ${quote(cmds.zk)}` : quote(cmds.zk);
  const rootRules = path.join(C.ROOT, 'CLAUDE.md');
  const projectRules = path.join(project.dir, 'CLAUDE.md');
  const hasProjectRules = fs.existsSync(projectRules);
  const selfRoles = C.loadRoles().filter((r) => r.mode === 'self' && !r.main).map((r) => r.name);

  let recentLines = [];
  try {
    const roles = C.loadRoles();
    recentLines = R.readContext(project.name, 5).map((e) => R.contextLine(e, roles));
  } catch {}
  let taskLines = [];
  try {
    const tasks = (C.loadTasks(project.name).tasks || []).filter((t) => ['doing', 'blocked', 'review'].includes(t.status));
    taskLines = tasks.slice(0, 8).map((t) => `- ${t.id} [${C.TASK_STATUS[t.status] || t.status}] ${t.title}${t.who ? `（${t.who}）` : ''}`);
  } catch {}
  let inboxLines = [];
  try {
    const open = C.listInbox().filter((i) => !i.project || i.project === project.name);
    inboxLines = open.slice(0, 6).map((i) => `- ${i.title}${i.project ? `（${i.project}）` : ''}`);
  } catch {}

  const lines = [
    `# 接手说明：你现在是「${project.name}」的项目经理`,
    '',
    `用户原来跟 ${fromName} 说话，现在换你（${toName}）来当项目经理。用户只跟你说话、拍板；你把活想清楚、分出去、验收。`,
    '',
    '## 先做这几步（只读，别改东西）',
    '',
    `1. 读规矩：\`${rootRules}\`${hasProjectRules ? `，以及项目自己的说明 \`${projectRules}\`` : ''}。文件名里有 Claude，但对你同样生效。`,
    `2. 看交接和最近做过的事：\`${zkRun} context --project ${quote(project.dir)}\``,
    `3. 看任务图：\`${zkRun} task list --project ${quote(project.dir)}\``,
    '4. 用三四句话告诉用户：做到哪了、下一件做什么、在等他定什么。然后等他说话。',
    '',
  ];

  if (recentLines.length || taskLines.length || inboxLines.length) {
    lines.push('## 现在做到哪了（切换那一刻的快照）', '');
    if (taskLines.length) {
      lines.push('### 正在做 / 受阻 / 待验收', ...taskLines, '');
    }
    if (recentLines.length) {
      lines.push('### 团队共享上下文（最近几件）', ...recentLines, '');
    }
    if (inboxLines.length) {
      lines.push('### 等用户的待处理', ...inboxLines, '');
    }
  }

  lines.push(
    '## 和规矩里写的不一样的地方',
    '',
    `- 命令用完整路径：\`${cmds.zk}\`、\`${cmds.codex}\`、\`${cmds.gemini}\`。`,
    '- 如果对话钩子没自动接上环境变量，按钩子给的对话号在命令前面加 `ZK_SESSION=<对话号>`。',
    ...(platformName(platform) === 'win'
      ? [`- Windows 上也要手动带对话号：PowerShell 用 \`$env:ZK_SESSION='<对话号>'; & ${quote(cmds.zk)} task list\`；Git Bash 用 \`ZK_SESSION=<对话号> ${C.shQuote(gitBashPath(cmds.zk))} task list\`。`]
      : []),
    ...(selfRoles.length ? [`- 标着「主控处理」的职位（${selfRoles.join('、')}）已一起切到 ${toName}，由你自己以那个身份做。`] : []),
    '- 外派职位（写代码、审查、调研等）没动，照常派就行。',
    '- 改代码照样派出去，在隔离副本里改，验收后再 `zk adopt`。不要直接改正在运行的中控本体代码。',
    `- 停手前写交接：\`${zkRun} handoff "做到哪了、下一步、在等用户定什么" --project ${quote(project.dir)}\`。`,
    '',
    '## 一定要先问用户的',
    '',
    '删东西、花钱、对外发布或发消息、推送、上线、改权限、改方向、新的视觉风格。每次推送都要单独问。',
    '',
    '## 说话的规矩',
    '',
    '- 用中文，简短，说人话。',
    '- 三家工具永远写 Claude Code、Codex、Antigravity。',
    '- 用户的邮箱、真实项目名不能出现在公开仓库里。',
    '',
  );

  const file = handoffFile(project.name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  C.writeTextAtomic(file, lines.join('\n'));
  return file;
}

function activeWindow(w, now) {
  if (!w || w.used == null || !Number.isFinite(Number(w.used))) return null;
  const resetAt = Number.isFinite(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null;
  if (resetAt && resetAt <= now) return null;
  return { used: Math.round(Number(w.used)), resetsAt: resetAt };
}

function fullResetsAt({ short, long, cool, pause }) {
  const times = [];
  if (long && long.used >= 97 && long.resetsAt) times.push(long.resetsAt);
  if (short && short.used >= 97 && short.resetsAt) times.push(short.resetsAt);
  if (times.length) return Math.max(...times);
  if (pause?.paused && pause.window !== 'off' && Number.isFinite(pause.resetAt) && pause.resetAt > 0) return pause.resetAt;
  if (cool && Number.isFinite(cool.until) && cool.until > 0) return cool.until;
  return null;
}

// /api/state 的 main 字段（每 2 秒轮询一次：只读小状态文件和已经拿到的内存值，不起进程、不读大文件）
export function mainState({
  now = Date.now(),
  usage = U.engineUsage(),
  cfg = C.loadConfig(),
  roles = C.loadRoles(),
  off = C.enginesOff(),
  setup = setupEngines(),
  cool = R.cooldowns(now),
  pauses = P.allPauseStates({ usage, cfg, now }),
} = {}) {
  const engine = C.mainEngine(roles);
  const rec = readMainRecord();
  const options = ENGINE_IDS.map((e) => {
    const u = usage?.[e];
    const short = activeWindow(u?.short, now);
    const long = activeWindow(u?.long, now);
    const isOff = !!off?.[e];
    const pause = pauses?.[e];
    const inCool = !!cool?.[e];
    const pausedNotOff = !!(pause?.paused && pause.window !== 'off');
    const full = (short != null && short.used >= 97) || (long != null && long.used >= 97) || inCool || pausedNotOff;
    const st = setup?.[e];
    const fix = st?.fix ? { text: st.fix.text, command: st.fix.command } : null;
    return {
      engine: e,
      name: C.ENGINE_NAME[e],
      current: e === engine,
      state: st?.state || 'unknown',
      fix,
      usedShort: short ? short.used : null,
      usedLong: long ? long.used : null,
      resetsAt: fullResetsAt({ short, long, cool: cool?.[e], pause }),
      full,
      off: isOff,
    };
  });

  const curOpt = options.find((o) => o.engine === engine);
  const curLow = U.lowQuota(engine, { usage, cfg, now });
  const curLongHigh = curOpt?.usedLong != null && curOpt.usedLong >= 90;
  const nearFull = !!curLow || curLongHigh || !!curOpt?.full;

  let suggest = null;
  if (nearFull) {
    const candidates = options.filter((o) => o.engine !== engine && o.state === 'ready' && !o.off && !o.full);
    if (candidates.length) {
      candidates.sort((a, b) => {
        const loadA = Math.max(a.usedShort ?? 0, a.usedLong ?? 0);
        const loadB = Math.max(b.usedShort ?? 0, b.usedLong ?? 0);
        if (loadA !== loadB) return loadA - loadB;
        const knownA = a.usedShort != null || a.usedLong != null ? 0 : 1;
        const knownB = b.usedShort != null || b.usedLong != null ? 0 : 1;
        if (knownA !== knownB) return knownA - knownB;
        return (EMPTY_TIE_ORDER[a.engine] ?? 9) - (EMPTY_TIE_ORDER[b.engine] ?? 9);
      });
      const reason = curLow
        ? `${C.ENGINE_NAME[engine]} ${curLow.label}额度已用 ${curLow.used}%`
        : curLongHigh
          ? `${C.ENGINE_NAME[engine]} 7 天额度已用 ${curOpt.usedLong}%`
          : cool?.[engine]
            ? `${C.ENGINE_NAME[engine]}${cool[engine].reason}`
            : `${C.ENGINE_NAME[engine]} 额度暂停中`;
      suggest = { engine: candidates[0].engine, reason };
    }
  }

  return {
    engine,
    since: rec.since,
    from: rec.from,
    options,
    suggest,
  };
}

function hookOptsFor(engine, hookOpts = {}) {
  const base = {
    zkHome: hookOpts.zkHome,
    platform: hookOpts.platform,
    nodePath: hookOpts.nodePath,
    env: hookOpts.env,
    home: hookOpts.home,
  };
  if (engine === 'codex') return { ...base, settingsFile: hookOpts.codexSettingsFile ?? hookOpts.settingsFile };
  if (engine === 'gemini') return { ...base, settingsFile: hookOpts.geminiSettingsFile ?? hookOpts.settingsFile };
  return base;
}

function openInfoFor(engine, project, handoffPath, prompt, rec) {
  const how = engine === 'gemini' ? 'folder' : 'link';
  const copy = engine === 'gemini';
  const needTrust = engine === 'codex' && !rec.hookSeen?.codex;
  const info = { engine, how, prompt, copy, needTrust, ...(handoffPath ? { handoffPath } : {}) };
  if (engine === 'codex' && project?.dir) info.url = codexLink(project.dir, prompt);
  return info;
}

function withAssign(r, a, onLow) {
  const { engine, mode, model, effort, ...rest } = r;
  const next = { ...rest, engine: a.engine, mode: a.mode, model: a.model, ...(a.effort ? { effort: a.effort } : {}) };
  if (!next.onLow && onLow && onLow !== a.engine) next.onLow = onLow;
  return next;
}

// 从 Codex、Antigravity 换走后，它们的钩子已卸掉、收不到后续事件：把还开着的对话收尾成 end，
// 清掉 approval/compacting，补记 end 事件，关掉对应的 claude-wait: 和 stall: 待处理。
// Claude Code 不走这里：换走之前开着的 Claude 对话由 lib/zk.mjs 的 hook 照旧管到底。
function closeEngineSessions(engine, now = Date.now()) {
  if (engine !== 'codex' && engine !== 'gemini') return;
  const recs = C.readSessionStates(7 * 86400000, now) || [];
  for (const r of recs) {
    if (!r?.session || r.engine !== engine || r.event === 'end') continue;
    try {
      const { approval, compacting, waitKind, message, relayedAt, ...rest } = r;
      C.writeSessionState({ ...rest, event: 'end', t: now });
    } catch {}
    try {
      C.appendEvent({
        event: 'end',
        engine,
        project: r.project ?? null,
        session: r.session,
        transcript: r.transcript || undefined,
        reason: 'main-switch',
        t: now,
      });
    } catch {}
    try {
      C.resolveInbox(`claude-wait:${r.project}:${r.session}`);
      C.resolveInbox(`stall:${r.session}`);
    } catch {}
  }
}

// 切换项目经理用哪家：没装、没登录、停用返回 400 中文错；满了允许换。
// 返回 { ok, main, changed:[{id,name,from,to}], project, handoffPath, open }
export function switchMain(targetRaw, {
  project = null,
  prompt: givenPrompt,
  now = Date.now(),
  cfg = C.loadConfig(),
  setup = setupEngines(),
  hookOpts = {},
  bin = C.BIN,
  platform = platformName(),
} = {}) {
  const target = normalizeMainEngine(targetRaw);
  const targetName = C.ENGINE_NAME[target];
  const st = setup?.[target]?.state || 'unknown';
  if (st === 'missing') throw fail(`还没装 ${targetName}，先装好再切换`);
  if (st === 'signed-out') throw fail(`还没登录 ${targetName}，先登录再切换`);

  let proj = null;
  if (project) {
    if (typeof project === 'object' && project.name && project.dir) proj = project;
    else {
      proj = C.listProjects().find((p) => p.name === String(project)) || null;
      if (!proj) throw fail('没有这个项目');
    }
  }

  let prev = 'claude';
  let changed = [];
  let savedRec = null;
  let updatedRoles = null;
  let hookWarning = null;
  const zkHome = hookOpts.zkHome || C.ZK_HOME;

  C.withLock(C.ENGINES_OFF_FILE, () => {
    if (C.engineIsOff(target)) throw fail(`${targetName} 停用中，先启用再切换`);
    C.withLock(MAIN_SWITCH_FILE, () => {
      const rec = readMainRecord();
      const saved = structuredClone(rec.saved || {});
      const out = C.updateRoles((list) => {
        prev = C.mainEngine(list);
        if (prev === target) return list;

        const nextList = list.map((r) => {
          if (r.mode !== 'self') return r;
          const cur = assignOf(r);
          // 每家的设置各记各的：离开时记下在这家的设置，换到哪家就用上次在那家的，没有才用默认。
          // 模型名不跨家带：Codex 的模型换到 Antigravity 上跑不了
          const byEngine = { ...(saved[r.id]?.byEngine || {}) };
          byEngine[r.engine] = { assign: cur, ...(r.onLow ? { onLow: r.onLow } : {}) };
          saved[r.id] = { byEngine };
          const back = byEngine[target];
          const nextRole = withAssign(r, back?.assign || defaultAssign(target, 'self', cfg), back?.onLow);

          const toAssign = assignOf(nextRole);
          if (!sameAssign(cur, toAssign)) {
            changed.push({ id: r.id, name: r.name, from: cur, to: toAssign });
          }
          return nextRole;
        });

        return nextList;
      });
      updatedRoles = out;
      if (prev !== target) {
        savedRec = {
          engine: target,
          from: prev,
          since: now,
          saved,
          hookSeen: rec.hookSeen || {},
        };
        C.writeJSON(MAIN_SWITCH_FILE, savedRec);
      } else {
        savedRec = { ...rec, engine: prev };
      }

      // 装卸钩子放在 MAIN_SWITCH_FILE 锁里，避免快速连切两次并发乱序残留旧钩子；
      // Claude Code 的钩子照旧不变；隔离副本里不碰真实用户设置（测试传了 settingsFile 除外）。
      if (!hookOpts.skip) {
        if (prev !== target && (prev === 'codex' || prev === 'gemini')) {
          const opts = hookOptsFor(prev, hookOpts);
          if (!isWorktreeHome(zkHome) || opts.settingsFile) {
            try {
              const res = removeAgentHooks(prev, opts);
              if (res?.warning) hookWarning = res.warning;
            } catch (e) {
              hookWarning = e.message;
            }
          }
        }
        if (target === 'codex' || target === 'gemini') {
          const opts = hookOptsFor(target, hookOpts);
          if (!isWorktreeHome(zkHome) || opts.settingsFile) {
            try {
              const res = installAgentHooks(target, opts);
              if (res?.warning) hookWarning = hookWarning ? `${hookWarning}；${res.warning}` : res.warning;
            } catch (e) {
              hookWarning = hookWarning ? `${hookWarning}；${e.message}` : e.message;
            }
          }
        }
      }
    }, MAIN_LOCK);
  }, OFF_LOCK);

  if (prev !== target && (prev === 'codex' || prev === 'gemini')) {
    closeEngineSessions(prev, now);
  }

  let handoffPath = null;
  let open = null;
  if (proj) {
    handoffPath = generateHandoff(proj, { from: prev, to: target, platform, bin });
    const promptText = typeof givenPrompt === 'string' && givenPrompt.trim()
      ? givenPrompt.trim()
      : defaultOpenPrompt(proj.name, handoffPath);
    open = openInfoFor(target, proj, handoffPath, promptText, savedRec);
  }

  if (prev !== target) {
    try {
      C.appendEvent({
        event: 'main-switch',
        from: prev,
        to: target,
        project: proj?.name || null,
        changed: changed.map(({ id, name }) => ({ id, name })),
        text: `项目经理从 ${C.ENGINE_NAME[prev]} 换到 ${C.ENGINE_NAME[target]}（一起换了 ${changed.length} 个主控处理职位）`,
      });
    } catch {}
  }

  return {
    ok: true,
    main: mainState({ now, cfg, roles: updatedRoles || C.loadRoles(), setup }),
    changed,
    project: proj?.name || null,
    handoffPath,
    open,
    ...(hookWarning ? { warning: hookWarning } : {}),
  };
}

// 真正打开当前项目经理对应的桌面软件
export async function openMain(proj, {
  prompt,
  engine,
  open = openUrl,
  openApp = openAntigravity,
  openClaudeFn = openClaude,
  platform = platformName(),
} = {}) {
  const target = engine ? normalizeMainEngine(engine) : C.mainEngine();
  if (!proj || proj.missing || !fs.existsSync(proj.dir)) {
    return { ok: false, engine: target, how: target === 'gemini' ? 'folder' : 'link', error: '找不到项目文件夹' };
  }
  const text = typeof prompt === 'string' ? prompt.trim() : '';
  const rec = readMainRecord();

  if (target === 'claude') {
    const r = await openClaudeFn(proj, { prompt: text, open });
    if (r?.ok) return { ok: true, engine: 'claude', how: 'link', prompt: text, copy: false, needTrust: false };
    return { ok: false, engine: 'claude', how: 'link', error: r?.error || '没找到 Claude 桌面软件，先下载安装', ...(r?.url ? { url: r.url } : {}) };
  }

  if (target === 'codex') {
    const url = codexLink(proj.dir, text);
    const ok = await open(url, platform);
    if (ok) return { ok: true, engine: 'codex', how: 'link', prompt: text, copy: false, needTrust: !rec.hookSeen?.codex };
    return { ok: false, engine: 'codex', how: 'link', error: '没找到 Codex 桌面软件，先下载安装', url };
  }

  const r = await openApp(proj.dir, platform);
  if (r?.ok) return { ok: true, engine: 'gemini', how: 'folder', prompt: text, copy: true, needTrust: false };
  return {
    ok: false,
    engine: 'gemini',
    how: 'folder',
    error: r?.error || '没能打开 Antigravity，请手动打开并选这个项目文件夹',
    prompt: text,
    copy: true,
    needTrust: false,
  };
}

export function formatMainStatus(state = mainState()) {
  const lines = [`现在项目经理是：${C.ENGINE_NAME[state.engine]}${state.from ? `（从 ${C.ENGINE_NAME[state.from]} 换过来的）` : ''}`];
  for (const o of state.options) {
    const tags = [];
    if (o.current) tags.push('当前');
    if (o.off) tags.push('已停用');
    else if (o.state === 'missing') tags.push('没装');
    else if (o.state === 'signed-out') tags.push('没登录');
    else if (o.state === 'ready') tags.push('可用');
    else tags.push('未检查');
    if (o.full) tags.push('额度满');
    const q = [];
    if (o.usedShort != null) q.push(`5 小时 ${o.usedShort}%`);
    if (o.usedLong != null) q.push(`7 天 ${o.usedLong}%`);
    lines.push(`  ${o.engine.padEnd(6)} ${o.name}：${tags.join('、')}${q.length ? `（${q.join('，')}）` : ''}${o.fix ? `\n         ${o.fix.text}：${o.fix.command}` : ''}`);
  }
  if (state.suggest) lines.push(`建议：${state.suggest.reason}，可以考虑 zk main ${state.suggest.engine}`);
  return lines.join('\n');
}
