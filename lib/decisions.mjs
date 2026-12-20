// 决定分级与决定记录：记录各主控对话替用户做的小决定 / 大决定（state/decisions.jsonl），支持搜索、进待处理通知、撤回
import { pathKey, realPath, renameRetry, statePath } from './platform.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as C from './core.mjs';
import * as R from './relay.mjs';
import { sessionTitle } from './history.mjs';

export const DECISIONS_FILE = path.join(C.STATE, 'decisions.jsonl');
const SESSION_NOTICES = path.join(C.STATE, 'decision-notices');

export const LEVELS = ['small', 'big'];
export const LEVEL_LABEL = { small: '小决定', big: '大决定' };
export const STATUS_LABEL = { active: '有效', reverted: '已撤回' };

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    renameRetry(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

// 按仓库真实路径加锁，与 lib/zk.mjs 的 adopt / discard 共用同一把锁，避免同时动 git
function withRepoLock(repo, fn, opts = {}) {
  let real;
  try {
    real = realPath(repo);
  } catch {
    real = path.resolve(repo);
  }
  const file = path.join(C.STATE, 'locks', crypto.createHash('sha1').update(pathKey(real)).digest('hex').slice(0, 12));
  return C.withLock(file, fn, { staleMs: 10 * 60000, ...opts });
}

// 读取当前 main 的 HEAD（没有 main 分支时退回 master、再退回 HEAD）
export function mainHead(repo) {
  if (!repo || !fs.existsSync(repo)) return null;
  for (const ref of ['refs/heads/main', 'refs/heads/master', 'HEAD']) {
    const r = C.git(repo, ['rev-parse', '-q', '--verify', ref]);
    if (r.ok && r.out) return r.out;
  }
  return null;
}

// 判断一个提交是不是合并提交（至少有两个父提交）
export function isMergeCommit(repo, commit) {
  if (!repo || !commit) return false;
  return C.git(repo, ['rev-parse', '-q', '--verify', `${commit}^2`]).ok;
}

function mainRoleName() {
  return C.loadRoles().find((r) => r.main)?.name || '项目经理';
}

// 解析「谁定的」：显式指定 > 职位 > 当前主控对话（标题或前 8 位） > 主控职位名
export function resolveWho({ who, session, role } = {}) {
  if (typeof who === 'string' && who.trim()) {
    const hit = C.findRole(who.trim());
    return hit ? hit.name : who.trim();
  }
  if (role) {
    if (typeof role === 'string') return C.findRole(role)?.name || role;
    if (role.name) return role.name;
    if (role.id) return C.findRole(role.id)?.name || role.id;
  }
  const sid = C.cleanSession(session);
  if (sid) {
    const rec = C.readSessionState(sid);
    const title = rec?.transcript ? sessionTitle(rec.transcript) : null;
    return title ? `对话「${C.firstLine(title, 20)}」` : `对话 ${sid.slice(0, 8)}`;
  }
  return mainRoleName();
}

function resolveRepo({ repo, dir, project, job } = {}) {
  const candidates = [];
  if (repo) candidates.push(repo);
  if (dir) candidates.push(dir);
  if (project) candidates.push(C.projectDir(project));
  if (job) {
    const j = C.getJob(job);
    if (j?.repo) candidates.push(j.repo);
  }
  for (const d of candidates) {
    if (!d || !fs.existsSync(d)) continue;
    const root = C.repoRoot(d);
    if (root) return root;
  }
  return null;
}

function readRawDecisions() {
  const text = C.readText(DECISIONS_FILE, '');
  if (!text) return [];
  const byId = new Map();
  const order = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || !obj.id) continue;
    if (!byId.has(obj.id)) order.push(obj.id);
    byId.set(obj.id, obj);
  }
  return order.map((id) => byId.get(id));
}

function writeRawDecisions(rows) {
  const text = rows.length ? rows.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
  writeTextAtomic(DECISIONS_FILE, text);
}

function updateDecision(id, updater) {
  return C.withLock(DECISIONS_FILE, () => {
    const rows = readRawDecisions();
    const idx = rows.findIndex((r) => r.id === id);
    if (idx < 0) throw Object.assign(new Error(`找不到决定记录 ${id}`), { status: 404 });
    const next = updater(rows[idx]);
    rows[idx] = next;
    writeRawDecisions(rows);
    return next;
  });
}

export function getDecision(id) {
  if (!id) return null;
  return readRawDecisions().find((d) => d.id === id) || null;
}

// 列出和搜索决定记录，按时间倒序（同毫秒按后记的在前）
export function listDecisions(filter = {}) {
  const opts = typeof filter === 'string' ? { q: filter } : filter || {};
  const indexed = readRawDecisions().map((d, idx) => ({ d, idx }));
  indexed.sort((a, b) => (b.d.t || 0) - (a.d.t || 0) || b.idx - a.idx);
  let out = indexed.map((x) => x.d);
  if (opts.project) out = out.filter((d) => d.project === opts.project);
  if (opts.level && LEVELS.includes(opts.level)) out = out.filter((d) => d.level === opts.level);
  if (opts.status && (opts.status === 'active' || opts.status === 'reverted')) out = out.filter((d) => d.status === opts.status);
  const q = String(opts.q || '').trim().toLowerCase();
  if (q) {
    const tokens = q.split(/\s+/).filter(Boolean);
    out = out.filter((d) => {
      const hay = [
        d.id,
        d.project || '',
        d.who || '',
        d.level || '',
        LEVEL_LABEL[d.level] || '',
        d.what || '',
        d.why || '',
        d.job || '',
        d.commit || '',
        d.revertPoint || '',
        d.revertCommit || '',
        d.status || '',
        STATUS_LABEL[d.status] || '',
      ]
        .join('\n')
        .toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }
  return out;
}

// 大决定进待处理（带「撤回」「知道了」选项）并发一条 Mac 通知，链接直达这条记录。
// 去重：同一决定 id 永不重复进待处理；同项目、同内容的未处理大决定也不重复建第二条
export function ensureDecisionInbox(decision, { notify = C.macNotify } = {}) {
  if (!decision || decision.level !== 'big' || decision.status === 'reverted') return null;
  const key = `decision:${decision.id}`;
  const all = C.listInbox(true);
  if (all.some((i) => i.key === key)) return null;
  const title = `已替你决定：${C.firstLine(decision.what, 80)}`;
  const openSame = all.find(
    (i) => i.status === 'open' && String(i.key || '').startsWith('decision:') && (i.project ?? null) === (decision.project ?? null) && i.title === title,
  );
  if (openSame) return null;

  const bits = [];
  if (decision.why) bits.push(`理由：${decision.why}`);
  if (decision.who) bits.push(`决定人：${decision.who}`);
  if (decision.job) bits.push(`关联外派任务：${decision.job}`);
  if (decision.revertPoint) bits.push(`撤回点：${decision.revertPoint.slice(0, 7)}`);
  const detail = bits.join('\n') || '点「撤回」可以撤回这项大决定。';

  const item = C.addInbox({
    key,
    once: true,
    project: decision.project ?? null,
    jobId: decision.job || null,
    source: 'zk',
    session: null,
    title,
    detail,
    choices: [
      { label: '撤回', action: 'decision-revert', decisionId: decision.id },
      { label: '知道了', action: 'none' },
    ],
  });
  if (item && typeof notify === 'function') {
    notify(
      ...C.noticeArgs(
        'decide',
        { 项目: decision.project, 内容: decision.what },
        { link: C.pageLink({ decision: decision.id }) },
      ),
    );
  }
  return item;
}

// 记一条决定：small 只记一笔；big 默认记下当前 main HEAD 作为撤回点，并进待处理 + 发 Mac 通知（adopt 可设 inbox: false, notify: false）
export function recordDecision(opts = {}) {
  const what = String(opts.what || '').trim();
  if (!what) throw new Error('请写明决定了什么');
  const level = String(opts.level || '').trim().toLowerCase();
  if (!LEVELS.includes(level)) throw new Error('决定级别只能是 small（小决定）或 big（大决定）');
  const why = String(opts.why || '').trim();
  const job = opts.job ? String(opts.job).trim() : null;
  const session = opts.session !== undefined ? C.cleanSession(opts.session) : C.currentSession();

  let project = opts.project !== undefined ? opts.project || null : null;
  if (opts.project === undefined) {
    if (opts.dir) project = C.projectOf(opts.dir);
    if (!project && opts.repo) project = C.projectOf(opts.repo);
    if (!project && job) project = C.getJob(job)?.project || null;
  }

  const repo = resolveRepo({ repo: opts.repo, dir: opts.dir, project, job });
  const kind = opts.kind === 'merge' ? 'merge' : 'decision';
  const commit = opts.commit ? String(opts.commit).trim() : null;
  const branch = typeof opts.branch === 'string' && opts.branch.trim() && opts.branch.trim() !== 'HEAD' ? opts.branch.trim() : null;
  const revertPoint = opts.revertPoint !== undefined ? opts.revertPoint || null : level === 'big' ? mainHead(repo) : null;

  let role = null;
  if (opts.role && typeof opts.role === 'object' && opts.role.id) {
    role = { id: opts.role.id, name: opts.role.name || C.findRole(opts.role.id)?.name || opts.role.id };
  } else if (typeof opts.who === 'string' && opts.who.trim()) {
    const r = C.findRole(opts.who.trim());
    if (r) role = { id: r.id, name: r.name };
  }
  const who = resolveWho({ who: opts.who, session, role });
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  let entry = {
    id: opts.id || C.newId('dec'),
    t: nowMs,
    at: new Date(nowMs).toISOString(),
    project,
    who,
    ...(session ? { session } : {}),
    ...(role ? { role } : {}),
    level,
    kind,
    what,
    why,
    job,
    commit,
    ...(branch ? { branch } : {}),
    revertPoint,
    ...(repo ? { repo } : {}),
    status: 'active',
  };

  C.withLock(DECISIONS_FILE, () => {
    fs.mkdirSync(path.dirname(DECISIONS_FILE), { recursive: true });
    fs.appendFileSync(DECISIONS_FILE, JSON.stringify(entry) + '\n');
  });

  C.appendEvent({
    event: 'decision',
    action: 'add',
    project: entry.project ?? undefined,
    decision: entry.id,
    level: entry.level,
    kind: entry.kind,
    what: C.firstLine(entry.what, 120),
    job: entry.job ?? undefined,
  });

  if (level === 'big' && opts.inbox !== false) {
    const notifyFn = typeof opts.notify === 'function' ? opts.notify : opts.notify === false ? () => {} : C.macNotify;
    const item = ensureDecisionInbox(entry, { notify: notifyFn });
    if (item?.id) {
      entry = updateDecision(entry.id, (d) => ({ ...d, inboxId: item.id }));
    }
  }
  return entry;
}

// 无所属项目时按对话号暂存撤回提醒，供该对话下次 prompt 钩子取出
function sessionNoticeFile(session) {
  const id = C.cleanSession(session);
  return id ? statePath(SESSION_NOTICES, id, '.jsonl') : null;
}

function queueSessionNotice(session, text) {
  const file = sessionNoticeFile(session);
  if (!file || !text) return;
  C.withLock(file, () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ t: Date.now(), text }) + '\n');
  });
}

export function decisionContext(session) {
  const file = sessionNoticeFile(session);
  if (!file || !fs.existsSync(file)) return [];
  return C.withLock(file, () => {
    if (!fs.existsSync(file)) return [];
    const lines = C.readText(file, '').split(/\r?\n/).filter(Boolean);
    fs.rmSync(file, { force: true });
    const out = [];
    for (const l of lines) {
      try {
        const o = JSON.parse(l);
        if (typeof o?.text === 'string' && o.text) out.push(o.text);
      } catch {}
    }
    return out;
  });
}

// 撤回一条决定：
// - 合并类（有合并提交）：在主目录执行 git revert -m 1 <合并提交>，生成新提交、不改历史；有冲突则自动 abort 退回并报错，不标已撤回。
// - 其他类：标成已撤回，写入项目共享上下文并递话通知发起的对话。
export function revertDecision(
  id,
  { nowMs = Date.now(), waitMs = 2 * 60000, busy = '另一个对话正在操作这个仓库，等了 2 分钟还没完，稍后再撤回。' } = {},
) {
  const key = String(id || '').trim();
  if (!key) throw Object.assign(new Error('请提供要撤回的决定编号'), { status: 400 });
  const cur = getDecision(key);
  if (!cur) throw Object.assign(new Error(`找不到决定记录 ${key}`), { status: 404 });
  if (cur.status === 'reverted') throw Object.assign(new Error(`决定 ${key} 已经撤回过了`), { status: 409 });

  const repo = resolveRepo({ repo: cur.repo, project: cur.project, job: cur.job });
  const mergeType = Boolean(cur.commit && (cur.kind === 'merge' || (repo && isMergeCommit(repo, cur.commit))));
  let revertCommit = null;

  if (mergeType) {
    if (!repo) throw Object.assign(new Error('找不到这个决定对应的代码仓库目录，没法自动撤回合并'), { status: 400 });
    try {
      revertCommit = withRepoLock(
        repo,
        () => {
          const latest = getDecision(key);
          if (!latest) throw Object.assign(new Error(`找不到决定记录 ${key}`), { status: 404 });
          if (latest.status === 'reverted') throw Object.assign(new Error(`决定 ${key} 已经撤回过了`), { status: 409 });
          const gitDirRes = C.git(repo, ['rev-parse', '--git-dir']);
          const gitDir = gitDirRes.ok && gitDirRes.out ? path.resolve(repo, gitDirRes.out) : path.join(repo, '.git');
          if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
            throw Object.assign(new Error('主目录正在进行 git rebase，请先处理完再撤回。'), { status: 409 });
          }
          for (const ref of ['MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD']) {
            if (C.git(repo, ['rev-parse', '-q', '--verify', ref]).ok) {
              throw Object.assign(new Error('主目录正在进行其他 git 合并或撤回操作，请先处理完再撤回。'), { status: 409 });
            }
          }
          const rawBranch = typeof latest.branch === 'string' && latest.branch.trim() ? latest.branch.trim() : 'main';
          const expectedRef = rawBranch.startsWith('refs/') ? rawBranch : `refs/heads/${rawBranch}`;
          const expectedName = rawBranch.startsWith('refs/heads/') ? rawBranch.slice('refs/heads/'.length) : rawBranch;
          const sym = C.git(repo, ['symbolic-ref', '-q', 'HEAD']);
          if (!sym.ok) {
            throw Object.assign(new Error(`主目录当前处于游离状态（不在 ${expectedName} 分支上），请先切回 ${expectedName} 再撤回。`), { status: 409 });
          }
          if (sym.out !== expectedRef) {
            const curName = sym.out.startsWith('refs/heads/') ? sym.out.slice('refs/heads/'.length) : sym.out;
            throw Object.assign(new Error(`主目录当前在 ${curName} 分支，不在合并时的 ${expectedName} 分支上，请先切回 ${expectedName} 再撤回。`), { status: 409 });
          }
          if (!C.git(repo, ['rev-parse', '-q', '--verify', `${latest.commit}^{commit}`]).ok) {
            throw Object.assign(new Error(`在主目录里找不到提交 ${latest.commit}，没法自动撤回。`), { status: 400 });
          }
          if (!C.git(repo, ['merge-base', '--is-ancestor', latest.commit, 'HEAD']).ok) {
            throw Object.assign(new Error(`提交 ${latest.commit.slice(0, 7)} 不在当前分支 ${expectedName} 的历史里，没法自动撤回。`), { status: 409 });
          }
          const hasParent2 = isMergeCommit(repo, latest.commit);
          const hasId = C.git(repo, ['config', 'user.email']).ok && C.git(repo, ['config', 'user.name']).ok;
          const idArgs = hasId ? [] : ['-c', 'user.name=中控', '-c', 'user.email=zhongkong@localhost'];
          const args = hasParent2
            ? [...idArgs, 'revert', '--no-edit', '-m', '1', latest.commit]
            : [...idArgs, 'revert', '--no-edit', latest.commit];
          const r = C.git(repo, args);
          if (!r.ok) {
            const conflicts = C.git(repo, ['diff', '--name-only', '-z', '--diff-filter=U'])
              .out.split('\0')
              .filter(Boolean);
            const reverting = C.git(repo, ['rev-parse', '-q', '--verify', 'REVERT_HEAD']).ok;
            if (reverting) {
              const ab = C.git(repo, ['revert', '--abort']);
              if (!ab.ok) C.git(repo, ['reset', '--merge']);
            }
            const shortSha = latest.commit.slice(0, 7);
            const detail = conflicts.length
              ? `撤回合并提交 ${shortSha} 时有冲突（${conflicts.join('、')}），已自动退回，主目录没有改动。`
              : `撤回合并提交 ${shortSha} 失败：${(r.err || r.out || '未知错误').split(/\r?\n/)[0]}${reverting ? '（已自动退回，主目录没有改动）' : ''}`;
            throw Object.assign(new Error(detail), { status: 409, conflicts, aborted: reverting });
          }
          return C.git(repo, ['rev-parse', 'HEAD']).out || null;
        },
        { waitMs, busy },
      );
    } catch (e) {
      if (e instanceof C.LockBusyError) throw Object.assign(new Error(e.message), { status: 409 });
      throw e;
    }
  }

  const revertedAt = new Date(nowMs).toISOString();
  const revertNote = mergeType
    ? `已在主目录撤回合并提交 ${cur.commit.slice(0, 7)}，生成新提交 ${revertCommit?.slice(0, 7) || ''}`
    : '已标成已撤回并通知发起对话';

  const updated = updateDecision(key, (d) => {
    if (d.status === 'reverted') throw Object.assign(new Error(`决定 ${key} 已经撤回过了`), { status: 409 });
    return {
      ...d,
      status: 'reverted',
      revertedAt,
      ...(revertCommit ? { revertCommit } : {}),
      revertNote,
    };
  });

  // 顺手关掉对应的待处理
  try {
    C.resolveInbox((i) => i.key === `decision:${key}` || (Array.isArray(i.choices) && i.choices.some((c) => c.decisionId === key)));
  } catch {}

  const noticeMsg = mergeType
    ? `用户撤回了决定 ${updated.id}「${updated.what}」（已在主目录生成撤回提交 ${revertCommit?.slice(0, 7) || ''}）。请据此调整后续工作。`
    : `用户撤回了决定 ${updated.id}「${updated.what}」（原由 ${updated.who} 决定）。请据此调整后续工作。`;
  try {
    if (updated.project) {
      R.recordDecisionRevert(updated.project, updated, noticeMsg);
      C.queueTaskMessage(updated.project, noticeMsg);
    } else if (updated.session) {
      queueSessionNotice(updated.session, noticeMsg);
    }
  } catch {}

  C.appendEvent({
    event: 'decision',
    action: 'revert',
    project: updated.project ?? undefined,
    decision: updated.id,
    level: updated.level,
    kind: updated.kind,
    what: C.firstLine(updated.what, 120),
    ...(revertCommit ? { revertCommit } : {}),
  });

  const message = mergeType
    ? `已撤回合并「${C.firstLine(updated.what, 40)}」，生成新提交 ${revertCommit?.slice(0, 7) || ''}`
    : `已撤回决定「${C.firstLine(updated.what, 40)}」，并已通知发起对话`;
  return { decision: updated, message };
}
