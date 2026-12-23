import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../lib/zk.mjs', import.meta.url));

test('WorkBuddy manual handoff: no dispatch, no re-claim, and no acceptance by file existence', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zk-wb-fixture-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const prompt = path.join(root, 'prompt.md');
  const reply = path.join(root, 'result.md');
  fs.writeFileSync(prompt, 'Synthetic task: 2 + 3.');
  fs.writeFileSync(reply, 'Synthetic result: 5.');
  const env = { ...process.env, HOME:root, USERPROFILE:root };
  delete env.ZK_JOB;
  const run = (stage, ...args) => spawnSync(process.execPath, [entry, 'workbuddy', stage, root, 'demo', ...args], {
    cwd:root, encoding:'utf8', env, timeout:5000,
  });
  const runOk = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const denied = (...args) => assert.notEqual(run(...args).status, 0);
  const prepared = runOk('prepare', prompt);
  assert.equal(prepared.phase, 'prepared_not_sent');
  assert.equal(prepared.automaticDispatch, false);
  assert.equal(runOk('prepare', prompt).phase, 'prepared_not_sent');
  denied('claim', '0.00x');
  denied('claim', '0.01x', '--approved');
  denied('claim', '0.00x', '--unknown');
  assert.equal(fs.existsSync(path.join(root, 'demo', 'claim.json')), false);
  denied('observe');
  assert.equal(runOk('claim', '0.00x', '--approved').phase, 'claimed_unknown_no_resend');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'demo', 'claim.json'), 'utf8')).operatorApproved, true);
  denied('claim', '0.00x', '--approved');
  denied('record', 'completed', reply);
  assert.equal(runOk('status').phase, 'claimed_unknown_no_resend');
  assert.equal(runOk('observe').phase, 'operator_observed_waiting_receipt');
  assert.equal(runOk('record', 'completed', reply).phase, 'local_receipt_needs_review');
  assert.equal(runOk('record', 'completed', reply).outcomeReported, 'completed');
  const stagedReceipt = runOk('status');
  assert.equal(stagedReceipt.accepted, false);
  assert.equal(stagedReceipt.receiptSourceAuthenticated, false);
  fs.appendFileSync(path.join(root, 'demo', 'reply.md'), ' changed');
  assert.equal(runOk('status').phase, 'receipt_changed_no_resend');
  denied('claim', '0.00x', '--approved');
});
