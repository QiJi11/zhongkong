// 页面用词守卫：界面上不许再出现用户定过要换掉的旧说法。
// 只查页面文件（app/public 的 js 和 html），注释不算。后台 lib/ 里给命令行和主控看的输出也用「工单」，分不开，所以不查。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'app', 'public');

// 旧说法 → 该怎么写
const BANNED = [
  [/工单|这一单/, '写「外派任务」（指那一项时写「这项外派任务」）'],
  [/卡住了/, '任务状态写「已卡住」'],
  [/看门狗/, '界面上叫「进度监控」'],
  [/交回/, '写「提交」或「返回结果」'],
  [/挪到/, '写「移至」或「移到」'],
  [/没归属项目|没归到项目/, '写「未归属项目」'],
  [/(?<!Claude )桌面软件/, '写「Claude 桌面软件」'],
  [/(Claude Code|Codex|Antigravity) ?(接替|顶班|顶上|替 )|交给 ?(Claude Code|Codex|Antigravity)/, '接手、顶班的人写「小时工」（用 standIn），原来的位子写职位名'],
  // 主控开着几个对话时：写人用职位名（mainRole().name），不把工具名当人称呼
  [/(Claude Code|Codex|Antigravity) ?(开着|的对话|个对话|在工作|在做|等你批准|空闲)/, '写人用职位名（mainRole().name），对话写对话标题'],
];

// 模型名、桌面产品和账号保留原名。标识符（如 isClaudeWho）不算页面文字。
const OLD_TOOL = /\bGemini\b(?! (?:Neon|Helium)\b)|\bClaude\b(?! (?:Code\b|桌面软件|订阅|对话|里))/;

// 已有的违规（欠账）：只许减少，新代码一处也不许有。改掉以后把这里的数字一起调小
const DEBT = {};

// 去掉注释：/* */ 块、<!-- -->、以及行首或空白后面的 // 注释（网址里的 :// 不算）
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .map((line) => line.replace(/(^|[^:\S])\s*\/\/.*$/, '$1'))
    .join('\n');
}

test('页面上没有用户定过要换掉的旧说法', () => {
  const problems = [];
  for (const file of fs.readdirSync(PUBLIC).filter((f) => /\.(js|html)$/.test(f)).sort()) {
    const lines = stripComments(fs.readFileSync(path.join(PUBLIC, file), 'utf8')).split('\n');
    const hits = [];
    lines.forEach((line, i) => {
      // 报表补空格要匹配旧数据，只跳过 replace 的正则，替换后的文字照查。
      const copy = file === 'report.js' ? line.replace(/\.replace\(\/[^/]*\/g,/g, '') : line;
      const old = copy.replace(/\\[nrt]/g, ' ').match(OLD_TOOL);
      if (old) hits.push(`  ${file}:${i + 1}「${old[0]}」→ 工具名写 Claude Code、Codex、Antigravity`);
      for (const [re, fix] of BANNED) if (re.test(line)) hits.push(`  ${file}:${i + 1}「${line.match(re)[0]}」→ ${fix}`);
      if (['now.js', 'flow.js', 'time.js', 'app.js'].includes(file) && /\bstandInTag\s*\(/.test(line))
        hits.push(`  ${file}:${i + 1} → 干活的人写小时工，接替说明写原职位`);
    });
    const allowed = DEBT[file] || 0;
    if (hits.length > allowed) problems.push(`${file} 有 ${hits.length} 处旧说法（欠账 ${allowed} 处）：\n${hits.join('\n')}`);
  }
  assert.equal(problems.length, 0, '页面里出现了要换掉的旧说法：\n' + problems.join('\n'));
});

// 按对话分开显示的文字（「N 个对话」「对话 2e21b76f」）：同一行里不出现工具名，主控写职位名
test('按对话分开显示的文字里写职位名，不写 Claude Code、Codex、Antigravity', () => {
  let seen = 0;
  for (const file of fs.readdirSync(PUBLIC).filter((f) => /\.js$/.test(f)).sort()) {
    stripComments(fs.readFileSync(path.join(PUBLIC, file), 'utf8')).split('\n').forEach((line, i) => {
      if (!/个对话|`对话 /.test(line)) return;
      seen++;
      assert.doesNotMatch(line, /Claude Code|Codex|Antigravity/, `${file}:${i + 1}`);
    });
  }
  assert.ok(seen >= 4, '页面上应该有按对话分开显示的文字');
  const now = fs.readFileSync(path.join(PUBLIC, 'now.js'), 'utf8');
  assert.match(now, /\$\{main\?\.name \|\| '主控'\}开着 \$\{ss\.length\} 个对话/, '「现在」页第一句用主控的职位名');
});
