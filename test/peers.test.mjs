import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './fixture.mjs';

// 钩子给这个对话加的提示；什么都没加时是空字符串
function hooks(f) {
  return (event, session, more = {}) => {
    const out = f.zk(['hook', event], JSON.stringify({ session_id: session, transcript_path: path.join(f.root, session + '.jsonl'), ...more }));
    return out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
  };
}

const messagesDir = (C) => path.join(C.TASKS, C.sessionName('甲') + '.messages');

test('中控的留言每个对话各收一次；新开的对话只收开始之后的；超过 7 天的清掉；清空任务图时留言目录一起删', async (t) => {
  const f = await fixture(t);
  const { C } = f;
  const hook = hooks(f);
  C.addTask('甲', { title: '登录页' });
  hook('start', 'aaaa1111');
  hook('start', 'bbbb2222');
  C.setTasksFrozen('甲', ['t1'], true);
  for (const s of ['aaaa1111', 'bbbb2222']) {
    assert.match(hook('prompt', s), /用户在中控里冻结了 t1「登录页」/, s);
    assert.doesNotMatch(hook('prompt', s), /用户在中控里/, s);
  }
  // 留言文件不再读完就删
  assert.equal(fs.readdirSync(messagesDir(C)).filter((n) => n.endsWith('.json')).length, 1);
  // 新开的对话 C：start 之前的不给，之后的给
  hook('start', 'cccc3333');
  assert.doesNotMatch(hook('prompt', 'cccc3333'), /冻结了/);
  C.setTasksFrozen('甲', ['t1'], false);
  const c = hook('prompt', 'cccc3333');
  assert.match(c, /用户在中控里解冻了 t1「登录页」/);
  assert.doesNotMatch(c, /冻结了 t1/);
  assert.match(hook('prompt', 'aaaa1111'), /解冻了 t1/);

  // 超过 7 天的：写新留言或读的时候顺手清掉
  const old = (n) => {
    const file = path.join(messagesDir(C), (Date.now() - 8 * 86400000) + '-' + n + '-旧.json');
    C.writeJSON(file, '很久以前的留言');
    return file;
  };
  const a = old(1);
  C.setTasksFrozen('甲', ['t1'], true);
  assert.ok(!fs.existsSync(a));
  const b = old(2);
  assert.ok(!C.taskContext('甲', 'dddd4444').includes('很久以前的留言'));
  assert.ok(!fs.existsSync(b));

  C.clearTasks('甲');
  assert.ok(!fs.existsSync(messagesDir(C)));
});

test('别的主控对话在做什么、刚做完什么：有变化才提醒，只剩一个时说一次', async (t) => {
  const f = await fixture(t);
  const { C, root } = f;
  const hook = hooks(f);
  const A = 'aaaa1111', B = 'bbbb2222';
  fs.writeFileSync(path.join(root, B + '.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: '登录页重构' }) + '\n');
  C.addTask('甲', { title: '登录页' });

  // 只有一个对话：没有这段
  assert.doesNotMatch(hook('start', A), /主控对话/);
  assert.doesNotMatch(hook('prompt', A), /主控对话/);

  hook('start', B);
  hook('prompt', B);
  C.updateTask('甲', 't1', { status: 'doing' }, 'claude', { session: B });
  const first = hook('prompt', A);
  assert.match(first, /同一个项目里另外还有 1 个主控对话开着：「登录页重构」在做 t1「登录页」。/);
  assert.match(first, /别去做它们手上的任务/);
  assert.doesNotMatch(first, /aaaa1111/);
  // 什么都没变：不再提
  assert.doesNotMatch(hook('prompt', A), /主控对话|刚做完/);
  // B 只是一轮做完、空闲下来（认领的任务没变）：不算变化，不提
  hook('stop', B);
  assert.doesNotMatch(hook('prompt', A), /主控对话|刚做完/);
  hook('prompt', B);
  assert.doesNotMatch(hook('prompt', A), /主控对话|刚做完/);

  // B 把 t1 做完：A 下一轮知道一次
  C.updateTask('甲', 't1', { status: 'done' }, 'claude', { session: B });
  const done = hook('prompt', A);
  assert.match(done, /刚做完：「登录页重构」把 t1「登录页」标成了已完成（\d\d:\d\d）/);
  assert.match(done, /「登录页重构」在干活/);
  assert.doesNotMatch(hook('prompt', A), /刚做完|主控对话/);

  // B 结束：A 收到一次「只剩这一个」，之后不再有
  hook('end', B);
  assert.match(hook('prompt', A), /同一个项目里现在只剩这一个主控对话了。/);
  assert.doesNotMatch(hook('prompt', A), /主控对话/);
});

test('别的对话没变化时不读它的记录文件（不读标题）；有变化时照常带上新标题', async (t) => {
  const f = await fixture(t);
  const { C, root } = f;
  const hook = hooks(f);
  const A = 'aaaa1111', B = 'bbbb2222';
  const file = path.join(root, B + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: '登录页重构' }) + '\n');
  C.addTask('甲', { title: '登录页' });
  hook('start', A);
  hook('start', B);
  hook('prompt', B);
  assert.match(hook('prompt', A), /「登录页重构」/);
  // 读过一次，state/titles.json 里记着 B 的记录读到哪了
  const cached = () => C.readJSON(path.join(C.STATE, 'titles.json'), {})[file];
  const before = cached();
  assert.equal(before.title, '登录页重构');
  // B 改了标题，但有哪些对话、各认领什么都没变：A 这一轮不读 B 的记录，缓存原样
  fs.appendFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: '改名以后' }) + '\n');
  assert.doesNotMatch(hook('prompt', A), /主控对话|刚做完/);
  assert.deepEqual(cached(), before);
  // B 认领了任务：有变化，照常读到新标题
  C.updateTask('甲', 't1', { status: 'doing' }, 'claude', { session: B });
  assert.match(hook('prompt', A), /「改名以后」在做 t1「登录页」/);
  assert.equal(cached().size, fs.statSync(file).size);
});

test('别的对话没有标题时用对话号前 8 位，多于 3 个时写还有几个；空闲的写空闲', async (t) => {
  const f = await fixture(t);
  const hook = hooks(f);
  for (const s of ['p1111111xx', 'p2222222xx', 'p3333333xx', 'p4444444xx']) hook('start', s);
  const out = hook('prompt', 'me000000');
  assert.match(out, /另外还有 4 个主控对话开着：/);
  assert.match(out, /「对话 p\d{7}」空闲/);
  assert.match(out, /；还有 1 个。/);
  assert.ok(out.split('\n').length <= 6);
});
