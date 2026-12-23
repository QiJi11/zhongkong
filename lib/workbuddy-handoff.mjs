// Manual, opt-in WorkBuddy handoff. This module never starts WorkBuddy, accesses its account, or sends anything.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const MAX_BYTES = 64 * 1024;
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const OUTCOMES = new Set(['completed', 'blocked', 'failed']);
const USAGE = '用法：zk workbuddy prepare|claim|observe|record|status <本机工单目录> <工单号> [文件|0.00x --approved|结果 文件]';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function bounded(file) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BYTES) throw new Error('需要普通且不超过 64 KiB 的本机文件。');
    fd = fs.openSync(file, 'r');
    const opened = fs.fstatSync(fd);
    if (opened.ino !== st.ino || opened.dev !== st.dev || opened.size !== st.size) throw new Error('文件已改变。');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const count = fs.readSync(fd, buffer);
    const end = fs.fstatSync(fd);
    if (count !== st.size || end.size !== st.size || end.mtimeMs !== st.mtimeMs) throw new Error('读取时文件已改变。');
    return buffer.subarray(0, count);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function publish(file, content, idempotent = false) {
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const temp = path.join(path.dirname(file), '.pending-' + randomUUID());
  try {
    fs.writeFileSync(temp, bytes, { flag:'wx', mode:0o600 });
    try {
      fs.linkSync(temp, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!idempotent || !bounded(file).equals(bytes)) throw new Error('同单记录已存在或内容冲突；不要重复提交。');
    }
  } finally {
    fs.rmSync(temp, { force:true });
  }
}

function readRecord(file) {
  try {
    return JSON.parse(bounded(file).toString('utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function hasFile(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function confirmRecord(file, expected) {
  const stored = readRecord(file);
  if (stored && Object.keys(stored).length === Object.keys(expected).length &&
      Object.entries(expected).every(([key, value]) => stored[key] === value)) return true;
  if (!stored) return false;
  throw new Error('工单身份、内容或阶段与登记不符；不要重复提交。');
}

function publishRecord(file, record, idempotent = false) {
  publish(file, JSON.stringify(record) + '\n', idempotent);
}

function summarize(files, order, claimed, observed) {
  const view = { ...order, provider:'workbuddy', mode:'manual', automaticDispatch:false, receiptSourceAuthenticated:false, accepted:false };
  if (!claimed && observed) return { ...view, phase:'conflicting_local_records_no_resend' };
  if (!claimed) return { ...view, phase:'prepared_not_sent' };
  if (!observed) return { ...view, phase:'claimed_unknown_no_resend' };
  const receipt = readRecord(files.receipt);
  if (!receipt || !hasFile(files.done)) return { ...view, phase:'operator_observed_waiting_receipt' };
  try {
    const reply = bounded(files.reply);
    if (receipt.task !== order.task || receipt.attempt !== order.attempt || !OUTCOMES.has(receipt.outcome) ||
        receipt.taskSha256 !== order.taskSha256 || receipt.replySha256 !== sha(reply) || bounded(files.done).length !== 0) {
      return { ...view, phase:'receipt_changed_no_resend' };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { ...view, phase:'receipt_changed_no_resend' };
  }
  return { ...view, phase:'local_receipt_needs_review', outcomeReported:receipt.outcome, replySha256:receipt.replySha256 };
}

export function workbuddyHandoff([action, rootInput, task, ...args]) {
  if (!action || action === '--help' || action === 'help') return USAGE;
  const arity = { prepare:1, claim:2, observe:0, record:2, status:0 };
  if (!Object.hasOwn(arity, action) || args.length !== arity[action] || !rootInput ||
      !TASK_ID.test(task ?? '')) throw new Error(USAGE);
  const root = fs.realpathSync(rootInput);
  const job = path.join(root, task);
  if (action === 'prepare') {
    try { fs.mkdirSync(job, { mode:0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!fs.lstatSync(job).isDirectory() || fs.realpathSync(job) !== job) throw new Error('需要非链接工单目录。');
  const files = Object.fromEntries(Object.entries({
    prompt:'task.md', order:'work-order.json', claim:'claim.json', observed:'operator-observed.json',
    reply:'reply.md', receipt:'receipt.json', done:'reply.done',
  }).map(([name, file]) => [name, path.join(job, file)]));
  if (action === 'prepare') {
    const prompt = bounded(args[0]);
    if (!prompt.toString('utf8').trim()) throw new Error('工单正文不能是空的。');
    publish(files.prompt, prompt, true);
    publishRecord(files.order, { task, attempt:'a1', taskSha256:sha(prompt) }, true);
  }
  const order = { task, attempt:'a1', taskSha256:sha(bounded(files.prompt)) };
  if (!confirmRecord(files.order, order)) throw new Error('工单没有完成登记。');
  const claim = { ...order, operatorModelLabel:'0.00x', operatorApproved:true };
  if (action === 'claim') {
    if (args[0] !== claim.operatorModelLabel || args[1] !== '--approved') {
      throw new Error('只有操作者现场确认显示 0.00x、已获人工批准并显式给出 --approved 后才可占单。');
    }
    publishRecord(files.claim, claim);
  }
  const claimed = confirmRecord(files.claim, claim);
  const observation = { ...order, operatorObserved:true };
  if (action === 'observe') {
    if (!claimed) throw new Error('未占单，不能登记已观察提交。');
    publishRecord(files.observed, observation, true);
  }
  const observed = confirmRecord(files.observed, observation);
  if (action === 'record') {
    const [outcome, replyPath] = args;
    if (!claimed || !observed || !OUTCOMES.has(outcome)) throw new Error('需有人工提交记录和 completed|blocked|failed 结果。');
    const reply = bounded(replyPath);
    if (!reply.length) throw new Error('回执不能为空。');
    publish(files.reply, reply, true);
    publishRecord(files.receipt, { ...order, outcome, replySha256:sha(reply) }, true);
    publish(files.done, '', true);
  }
  return summarize(files, order, claimed, observed);
}
