// 派活单、返回结果按 Markdown 排版（app/public/md.js 的 mdView）：每种写法、不误判、不丢字、不执行内容里的标签、不卡；
// 外派详情和记录页的详情抽屉用它显示，用户自己说的话不排版，重画时滚动位置不变
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(REPO, file), 'utf8');

// ---------- 假的 DOM：文字都在文字节点里（textContent 由子节点拼出来），能克隆；谁用 innerHTML 就报错 ----------
class Nod {
  constructor() {
    this.parentNode = null;
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
}
class Txt extends Nod {
  constructor(data) {
    super();
    this.nodeType = 3;
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
  cloneNode() {
    return new Txt(this.data);
  }
}
class Style {
  setProperty(k, v) {
    this[k] = String(v);
  }
}
class El extends Nod {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.id = '';
    this.className = '';
    this.children = [];
    this.attrs = {};
    this.dataset = {};
    this.listeners = {};
    this.style = new Style();
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.scrollHeight = 0;
  }
  get textContent() {
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.replaceChildren(...(v == null || v === '' ? [] : [v]));
  }
  set innerHTML(_) {
    throw new Error('不许用 innerHTML');
  }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    const put = (list) => (this.className = [...new Set(list)].join(' '));
    return {
      add: (...c) => put([...names(), ...c]),
      remove: (...c) => put(names().filter((x) => !c.includes(x))),
      toggle: (c, on = !names().includes(c)) => (put(on ? [...names(), c] : names().filter((x) => x !== c)), on),
      contains: (c) => names().includes(c),
    };
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'id') this.id = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
    if (k === 'hidden' || k === 'disabled') this[k] = true;
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  append(...kids) {
    for (const kid of kids) {
      const node = kid instanceof Nod ? kid : new Txt(kid);
      node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  replaceChildren(...kids) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    this.append(...kids);
  }
  cloneNode(deep) {
    const copy = new El(this.tagName);
    copy.className = this.className;
    Object.assign(copy.attrs, this.attrs);
    Object.assign(copy.style, this.style);
    if (deep) for (const c of this.children) copy.append(c.cloneNode(true));
    return copy;
  }
  all() {
    return this.children.flatMap((c) => (c instanceof El ? [c, ...c.all()] : []));
  }
  // 只认「标签、.类名」和逗号；按文档里的先后返回，和浏览器一样
  querySelectorAll(sel) {
    const groups = sel.split(',').map((s) => s.trim());
    const hit = (el, s) => {
      const tag = /^[a-z]\w*/i.exec(s)?.[0];
      return (!tag || el.tagName === tag.toUpperCase()) && [...s.matchAll(/\.([\w-]+)/g)].every(([, c]) => el.classList.contains(c));
    };
    return this.all().filter((el) => groups.some((s) => hit(el, s)));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
}

function page(files) {
  const ids = new Map();
  const byId = (id) => {
    if (!ids.has(id)) {
      const el = new El('div');
      el.id = id;
      if (id === 'newProjectForm') el.elements = { folder: new El('input'), name: new El('input'), idea: new El('textarea') };
      ids.set(id, el);
    }
    return ids.get(id);
  };
  const doc = {
    made: 0, // 一共造了几个元素（克隆的不算）
    body: new El('body'),
    documentElement: new El('html'),
    activeElement: null,
    hidden: false,
    getElementById: byId,
    createElement: (tag) => (doc.made++, new El(tag)),
    createElementNS: (_ns, tag) => new El(tag),
    createTextNode: (s) => new Txt(s),
    querySelector: (sel) => (sel.includes('zk-token') ? { content: 'tok' } : null),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const ctx = vm.createContext({
    document: doc,
    Node: Nod,
    navigator: { userAgent: '' },
    localStorage: storage,
    sessionStorage: storage,
    location: { hash: '', pathname: '/', search: '' },
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    console,
  });
  vm.runInContext('globalThis.window = globalThis; window.addEventListener = () => {};', ctx);
  for (const file of files) vm.runInContext(read(`app/public/${file}`), ctx, { filename: file });
  return { ctx, doc, $: byId, run: (code) => vm.runInContext(code, ctx) };
}

// 把节点写成一行标签，方便对照（文字不转义）
function html(node) {
  if (node.nodeType === 3) return node.data;
  const tag = node.tagName.toLowerCase();
  const attrs = [node.className ? `class="${node.className}"` : '', ...Object.entries(node.attrs).map(([k, v]) => `${k}="${v}"`)].filter(Boolean);
  const open = `<${[tag, ...attrs].join(' ')}>`;
  return tag === 'br' || tag === 'hr' ? open : `${open}${node.children.map(html).join('')}</${tag}>`;
}

const { ctx, doc } = page(['md.js']);
const mdView = (text) => ctx.mdView(text);
const md = (text) => mdView(text).children.map(html).join('');
const WEB = 'target="_blank" rel="noopener noreferrer"';

// ---------- 每种写法 ----------
test('标题分三档，段落里单个换行照样换行', () => {
  assert.equal(md('# 一\n## 二\n### 三\n###### 六 ##\n#没空格'), '<h4>一</h4><h5>二</h5><h6>三</h6><h6>六</h6><p>#没空格</p>');
  assert.equal(md('第一行\r\n第二行  \n\n\n第二段'), '<p>第一行<br>第二行</p><p>第二段</p>');
  assert.equal(md('## **粗** 标题'), '<h5><strong>粗</strong> 标题</h5>');
  assert.equal(md(''), '');
  assert.equal(md(undefined), '');
});

test('粗体、斜体、删除线、行内代码；中文标点挨着 ** 也算；没配上对的原样显示', () => {
  assert.equal(md('**粗体** 和 *斜体*，`a **b** c`，~~旧的~~'), '<p><strong>粗体</strong> 和 <em>斜体</em>，<code>a **b** c</code>，<del>旧的</del></p>');
  assert.equal(md('**注意：**后面'), '<p><strong>注意：</strong>后面</p>');
  assert.equal(md('**“引号”**、**再来**'), '<p><strong>“引号”</strong>、<strong>再来</strong></p>');
  assert.equal(md('甲**乙**丙**丁**戊'), '<p>甲<strong>乙</strong>丙<strong>丁</strong>戊</p>');
  assert.equal(md('***又粗又斜***'), '<p><em><strong>又粗又斜</strong></em></p>');
  assert.equal(md('**甲 *乙* 丙**'), '<p><strong>甲 <em>乙</em> 丙</strong></p>');
  assert.equal(md('**`zk adopt`** 采纳'), '<p><strong><code>zk adopt</code></strong> 采纳</p>');
  assert.equal(md('`` `a` ``'), '<p><code>`a`</code></p>');
  assert.equal(md('\\*不是斜体\\*'), '<p>*不是斜体*</p>');
  for (const s of ['**没写完', '*没写完', '没写完**', '`没写完', '~~没写完', '****', 'C:\\dir\\a.txt']) assert.equal(md(`看 ${s}`), `<p>看 ${s}</p>`);
});

test('不误判：下划线、乘号、乘方、文件通配符、参数展开、波浪号、方括号都原样留着', () => {
  for (const s of [
    'snake_case_name 和 __init__.py',
    '2*3*4 = 24，a * b * c',
    'x**2 + y**2，2**10',
    '看 test/*.mjs、lib/*.mjs 和 src/**/*.js',
    '*.js、*.css',
    'f(**kwargs) 和 g(**opts)',
    '好的~~ 1~3 天~',
    'list[i](x) 和 [必须修] 两条',
    '100%*2',
    '2026 年 12 月、1、先看',
  ])
    assert.equal(md(s), `<p>${s}</p>`);
  assert.equal(md('`a ** b ** c` 和 `[x](y.z)`'), '<p><code>a ** b ** c</code> 和 <code>[x](y.z)</code></p>');
});

test('列表：2 个、4 个空格和 Tab 缩进都能嵌套，编号照原文，待办显示成方框，项里可以有续行和代码块', () => {
  const nested = '<ul><li><p>一</p><ul><li><p>二</p><ul><li><p>三</p></li></ul></li></ul></li><li><p>四</p></li></ul>';
  assert.equal(md('- 一\n  - 二\n    - 三\n- 四'), nested);
  assert.equal(md('- 一\n    - 二\n        - 三\n- 四'), nested);
  assert.equal(md('* 一\n\t* 二\n\t\t* 三\n* 四'), nested);
  assert.equal(md('1. 甲\n  - 子\n\n2. 乙'), '<ol><li><p>甲</p><ul><li><p>子</p></li></ul></li><li><p>乙</p></li></ol>');
  assert.equal(
    md('3. 甲\n4. 乙\n   续行\n\n7. 丙'),
    '<ol start="3"><li><p>甲</p></li><li><p>乙<br>续行</p></li><li value="7"><p>丙</p></li></ol>',
  );
  assert.equal(md('1. 甲\n1. 乙'), '<ol><li><p>甲</p></li><li><p>乙</p></li></ol>');
  assert.equal(mdView('98. 甲\n99. 乙\n100. 丙').children[0].style.paddingLeft, '2.8em', '三位编号要多留缩进，不然被框边切掉');
  assert.equal(md('- [ ] 没做\n- [x] 做了'), '<ul><li class="md-task"><p>☐ 没做</p></li><li class="md-task"><p>☑ 做了</p></li></ul>');
  assert.equal(md('要点：\n- 一\n后面'), '<p>要点：</p><ul><li><p>一</p></li></ul><p>后面</p>');
  assert.equal(
    md('1. 跑测试：\n\n   ```bash\n   node --test\n   ```\n2. 看结果'),
    '<ol><li><p>跑测试：</p><pre><code>node --test</code></pre></li><li><p>看结果</p></li></ol>',
  );
  // 项里的代码顶格写：还算这一项的，不把后面的内容带乱
  assert.equal(md('- 例子：\n  ```\n顶格\n  ```\n- 下一条'), '<ul><li><p>例子：</p><pre><code>顶格</code></pre></li><li><p>下一条</p></li></ul>');
});

test('代码块：里面的记号不解析；没写结束围栏的到结尾都算代码，不丢字', () => {
  assert.equal(md('```js\nconst a = 1;\n\n  b();\n```\n后面'), '<pre><code>const a = 1;\n\n  b();</code></pre><p>后面</p>');
  assert.equal(md('~~~\n```\n**x**\n~~~'), '<pre><code>```\n**x**</code></pre>');
  assert.equal(md('前面\n```\n# 不是标题\n- 也不是列表'), '<p>前面</p><pre><code># 不是标题\n- 也不是列表</code></pre>');
  assert.equal(md('```说明 一\nx\n```'), '<p class="md-cap">说明 一</p><pre><code>x</code></pre>');
  assert.equal(md('```写在一行里```'), '<p><code>写在一行里</code></p>');
});

test('表格：对齐、转义的竖线、缺列、多出来的列、行内代码里没转义的竖线', () => {
  assert.equal(
    md('| 名字 | 数量 | 备注 |\n|:---|:--:|---:|\n| `a\\|b` | 1 |\n| **粗** | 2 | 好 | 多 |\n说明'),
    '<div class="md-table"><table>' +
      '<thead><tr><th>名字</th><th class="md-c">数量</th><th class="md-r">备注</th></tr></thead>' +
      '<tbody><tr><td><code>a|b</code></td><td class="md-c">1</td><td></td></tr>' +
      '<tr><td><strong>粗</strong></td><td class="md-c">2</td><td class="md-r">好</td><td>多</td></tr></tbody>' +
      '</table></div><p>说明</p>',
  );
  const cells = mdView('命令 | 说明\n--- | ---\n`set <claude|codex>` | 换工具').querySelectorAll('td');
  assert.deepEqual(cells.map((c) => c.textContent), ['set <claude|codex>', '换工具']);
  assert.equal(md('甲 | 乙\n没有分隔行'), '<p>甲 | 乙<br>没有分隔行</p>');
});

test('引用、分隔线', () => {
  assert.equal(md('> 引用 **一**\n> 第二行\n\n---\n\n完'), '<blockquote><p>引用 <strong>一</strong><br>第二行</p></blockquote><hr><p>完</p>');
  assert.equal(md('> - 甲\n>   - 乙'), '<blockquote><ul><li><p>甲</p><ul><li><p>乙</p></li></ul></li></ul></blockquote>');
  assert.equal(md('***\n* * *\n___'), '<hr><hr><hr>');
});

// ---------- 链接和安全 ----------
test('链接：只有 http、https 能点，别的协议和相对路径只显示文字；图片只写文字说明', () => {
  assert.equal(
    md('[文档](https://a.com/x_(1) "看这里") 见 https://b.com/q?a=1。(https://c.com/d)'),
    `<p><a href="https://a.com/x_(1)" ${WEB} title="看这里">文档</a> 见 <a href="https://b.com/q?a=1" ${WEB}>https://b.com/q?a=1</a>。(<a href="https://c.com/d" ${WEB}>https://c.com/d</a>)</p>`,
  );
  assert.equal(md('**https://d.com/**'), `<p><strong><a href="https://d.com/" ${WEB}>https://d.com/</a></strong></p>`);
  for (const url of ['javascript:alert(1)', 'JavaScript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'app/public/app.js', '#top', '//evil.com/a'])
    assert.equal(md(`[点我](${url})`), `<p><span title="${url}">点我</span></p>`, url);
  assert.equal(md('javascript:alert(1)'), '<p>javascript:alert(1)</p>');
  assert.equal(
    md('![示意图](https://c.com/i.png) ![本地](a.png)'),
    `<p><a href="https://c.com/i.png" ${WEB}>图片：示意图</a> <span title="a.png">图片：本地</span></p>`,
  );
});

test('内容里的标签一律当普通文字；源码里不拼 HTML', () => {
  const src = '<script>alert(1)</script>\n<img src=x onerror=alert(1)>\n\n| <b>x</b> |\n|---|\n| <img src=x onerror="alert(1)"> |\n\n- [<svg onload=alert(1)>](https://a.com)\n\n```\n</code><script>\n```';
  const root = mdView(src);
  const known = new Set(['P', 'BR', 'DIV', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'UL', 'LI', 'A', 'PRE', 'CODE']);
  for (const el of root.all()) {
    assert.ok(known.has(el.tagName), el.tagName);
    assert.deepEqual(Object.keys(el.attrs).filter((k) => !['href', 'target', 'rel'].includes(k)), []);
  }
  for (const s of ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<b>x</b>', '<img src=x onerror="alert(1)">', '<svg onload=alert(1)>', '</code><script>'])
    assert.ok(root.textContent.includes(s), s);
  assert.doesNotMatch(read('app/public/md.js'), /innerHTML|outerHTML|insertAdjacentHTML|DOMParser|document\.write/);
});

// ---------- 不丢字、不卡 ----------
const DOC = [
  '# t90：外派详情按 Markdown 排版显示',
  '',
  '## 背景',
  '现在点开一项外派任务，「任务内容」是**原样贴出来的纯文本**，满屏 `**`、`##`、反引号。',
  '第二行接着说：看的人*不写代码*，~~先不管~~ 见 https://example.com/a_b?x=1。',
  '',
  '### 要改的位置',
  '1. `app/public/app.js` 约 2207 行：`j.task`、`data.result`。',
  "   - 注意 `askOf(cc)` 在 `kind === 'turn'` 时是用户的话",
  '     续行写在这里',
  '2. `app/public/history.js`：',
  '',
  '   ```js',
  "   const askOf = (c) => (c.kind === 'turn' ? c.prompt : c.task);",
  '   ```',
  '- [ ] 还没做的',
  '- [x] 做完的',
  '',
  '| 项目 | 结果 |',
  '| --- | :---: |',
  '| 性能 | 10 万字 200 毫秒 |',
  '| `zk role set <claude\\|codex>` | 换工具 |',
  '',
  '> 用户原话：不要换视觉风格',
  '',
  '---',
  '```',
  '没写结束围栏的代码 a*b*c',
].join('\n');

test('长的派活单、规则文件排完以后，去掉记号的每个词都还在，先后不变', () => {
  for (const [name, src] of [['派活单', DOC], ['会议规矩', read('rules/MEETING.md')]]) {
    const shown = mdView(src).textContent;
    // 编号、方框、代码的语言名由样式或符号表示，不算字
    const words = src
      .replace(/^\s*\d+[.)]\s/gm, '')
      .replace(/^(\s*[-*] )\[[ xX]\]/gm, '$1')
      .replace(/^\s*```\w*$/gm, '')
      .match(/[\p{L}\p{N}_]+/gu);
    assert.ok(words.length > 50);
    let at = 0;
    for (const w of words) {
      const k = shown.indexOf(w, at);
      assert.ok(k >= 0, `${name}：「${w}」不见了，前面是「${shown.slice(Math.max(0, at - 30), at)}」`);
      at = k + w.length;
    }
  }
});

// 跑三次取最快的（机器忙时偶尔慢一下不算）；每次换一点内容，不然第二次直接用记住的结果
const fastest = (src) =>
  Math.min(
    ...[1, 2, 3].map((k) => {
      const one = `${src}\n\n${k}`;
      const t0 = performance.now();
      mdView(one);
      return performance.now() - t0;
    }),
  );

test('10 万字的返回结果 200 毫秒内排完', () => {
  const long = `${DOC}\n\`\`\`\n\n`.repeat(300).slice(0, 100000);
  assert.equal(long.length, 100000);
  const ms = fastest(long);
  assert.ok(ms < 200, `用了 ${Math.round(ms)} 毫秒`);
});

test('一长串记号也不会卡住', () => {
  const N = 100000;
  for (const [name, src] of [
    ['*', 'x' + '*'.repeat(N)],
    ['* 单独一行', '*'.repeat(N)],
    ['[', '['.repeat(N)],
    ['`', 'x' + '`'.repeat(N)],
    ['*a ', '*a '.repeat(N / 3)],
    ['开头一半、结尾一半', '*a '.repeat(N / 6) + 'a* '.repeat(N / 6)],
    ['**a ', '**a '.repeat(N / 4)],
    ['~~a ', '~~a '.repeat(N / 4)],
    ['[a](', '[a]('.repeat(N / 4)],
    ['[a](b.c 和一串右括号', '[a](b.c'.repeat(N / 10) + ')'.repeat(N / 10)],
    ['![', '!['.repeat(N / 2) + ']('.repeat(10)],
    ['` `` ', '` `` '.repeat(N / 5)],
    ['一样多种长度的反引号', Array.from({ length: 440 }, (_, i) => '`'.repeat(i + 1)).join(' ')],
    ['网址后面一串右括号', 'https://a.com/' + ')'.repeat(N)],
    ['http://', 'http://'.repeat(N / 7)],
    ['> ', '> '.repeat(N / 2) + 'x'],
    ['- ', '- '.repeat(N / 2) + 'x'],
    ['# 和一串空格', '# a' + ' '.repeat(N) + '# b'],
    ['一串空格', ' '.repeat(N) + 'x'],
    ['|', '|'.repeat(N)],
    ['很宽的表格', '|a'.repeat(N / 4) + '\n' + '|-'.repeat(N / 4)],
    ['很多行短表格', '|a|b|c|\n|-|-|-|\n' + '|\n'.repeat(N / 4)],
    ['很多项', '- a\n'.repeat(N / 4)],
    ['很多没结束的代码块', '- ```\n'.repeat(N / 6)],
    ['越缩越深', Array.from({ length: 440 }, (_, i) => ' '.repeat(i) + '- a').join('\n')],
    ['空行', '- a\n' + '\n'.repeat(N) + 'x'],
  ]) {
    const ms = fastest(src);
    assert.ok(ms < 1000, `「${name}」用了 ${Math.round(ms)} 毫秒`);
  }
});

test('同一段文字不重复解析，每次给的是新节点；超过 20 万字按原文显示', () => {
  const src = '## 只排一次\n**甲**';
  const a = mdView(src);
  const made = doc.made;
  const b = mdView(src);
  assert.equal(doc.made, made, '第二次直接克隆，不再造节点');
  assert.notEqual(a, b);
  assert.equal(html(a), html(b));
  // 改了拿到手的节点，不影响下一次
  a.replaceChildren();
  assert.equal(html(mdView(src)), html(b));

  const huge = '**甲** '.repeat(40001);
  const plain = mdView(huge);
  assert.equal(plain.className, 'md md-plain');
  assert.equal(plain.children.length, 1);
  assert.equal(plain.textContent, huge);
});

// ---------- 页面上 ----------
const BACKEND = { id: 'backend', name: '后端大师', engine: 'codex', mode: 'write' };
const MAIN = { id: 'pm', name: '项目经理', engine: 'claude', mode: 'self', main: true };
const tick = () => new Promise((r) => setTimeout(r, 10));

test('外派详情：任务内容、返回结果排版显示，空的写「暂无输出」；在跑时重画，滚到哪还在哪，重新点开从头看', async () => {
  const p = page(['md.js', 'app.js', 'monitor.js']);
  const started = new Date().toISOString();
  const job = { id: 'cx-1', kind: 'codex', mode: 'write', role: { id: 'backend' }, status: 'running', started, model: 'gpt-6.3-astra', task: '## 目标\n改 **导航**\n\n| 文件 | 说明 |\n|---|---|\n| a.js | 左栏 |' };
  p.run(`
    avatar = () => null;
    S.roles = [${JSON.stringify(BACKEND)}];
    var DATA = ${JSON.stringify({ job, result: '', hasDiff: false, maxFollowRound: 0 })};
    api = async (url) => (url.includes('/log?') ? { text: '', next: 0 } : DATA);
  `);
  await p.run("openJob('cx-1')");
  const sheet = p.$('jobDetail');
  const boxes = () => sheet.querySelectorAll('.box').filter((el) => !el.classList.contains('log'));
  const spots = () => [sheet.querySelector('.sb').scrollTop, boxes()[0].scrollTop, sheet.querySelector('.md-table').scrollLeft];
  assert.equal(boxes().length, 1, '在跑的时候还没有返回结果');
  assert.equal(boxes()[0].querySelector('h5').textContent, '目标');
  assert.equal(boxes()[0].querySelector('strong').textContent, '导航');
  assert.doesNotMatch(boxes()[0].textContent, /\*\*|##|\|/);

  const before = boxes()[0];
  sheet.querySelector('.sb').scrollTop = 140;
  before.scrollTop = 60;
  sheet.querySelector('.md-table').scrollLeft = 30;
  await p.run('renderJobDetail()');
  assert.notEqual(boxes()[0], before, '应重画过');
  assert.deepEqual(spots(), [140, 60, 30]);

  // 做完了：多出返回结果，前面几处的位置不变，返回结果从头看
  p.run(`DATA.job.status = 'done'; DATA.job.ended = DATA.job.started; DATA.result = ${JSON.stringify('**改好了**\n- 一处')};`);
  await p.run('renderJobDetail()');
  assert.deepEqual(spots(), [140, 60, 30]);
  assert.equal(html(boxes()[1].children[0]), '<div class="md"><p><strong>改好了</strong></p><ul><li><p>一处</p></li></ul></div>');
  assert.equal(boxes()[1].scrollTop, 0);

  for (const empty of ['', ' \n']) {
    p.run(`DATA.result = ${JSON.stringify(empty)};`);
    await p.run('renderJobDetail()');
    assert.equal(boxes()[1].textContent, '暂无输出');
  }

  await p.run("openJob('cx-1')");
  assert.deepEqual(spots(), [0, 0, 0]);
});

test('记录页的详情抽屉：派活单和返回结果排版，用户自己说的话原样显示', async () => {
  const p = page(['md.js', 'app.js', 'monitor.js', 'history.js']);
  const said = '把 **标题** 改大一点\n- 别的不动';
  const common = { project: '甲', started: Date.now() - 60000, ended: Date.now(), durationMs: 60000, problems: [], skills: [] };
  const turn = { call: { ...common, kind: 'turn', id: 'cl-s1-1', session: 's1', turn: 1, model: 'claude-opus-5-5', prompt: said }, steps: [], dispatched: [] };
  const job = {
    call: { ...common, kind: 'job', id: 'cx-1', engine: 'codex', mode: 'write', role: { id: 'backend' }, status: 'done', model: 'gpt-6.3-astra', task: '给 **标题** 加粗', summary: '改好了 `a.js`' },
    steps: [],
  };
  p.run(`
    avatar = () => null;
    showPage = () => views.history.enter();
    S.roles = ${JSON.stringify([MAIN, BACKEND])};
    var TURN = ${JSON.stringify(turn)}, JOB = ${JSON.stringify(job)};
    api = async (url) => (url.includes('/detail/turn/') ? TURN : url.includes('/detail/job/') ? JOB : { items: [] });
  `);
  const boxes = () => p.$('histDrawer').querySelectorAll('.box');

  p.run("views.history.open({ call: { kind: 'turn', id: 'cl-s1-1', session: 's1', turn: 1 } })");
  await tick();
  assert.deepEqual(boxes().map(html), [`<div class="box hd-task">${said}</div>`]);

  p.run("views.history.open({ call: { kind: 'job', id: 'cx-1' } })");
  await tick();
  assert.deepEqual(boxes().map(html), [
    '<div class="box hd-task"><div class="md"><p>给 <strong>标题</strong> 加粗</p></div></div>',
    '<div class="box"><div class="md"><p>改好了 <code>a.js</code></p></div></div>',
  ]);
});

test('md.js 在 app.js 之前引入；会前简报也用它；表格在自己的框里横着滚', () => {
  const index = read('app/public/index.html');
  assert.ok(index.indexOf('src="/md.js"') > 0 && index.indexOf('src="/md.js"') < index.indexOf('src="/app.js"'));
  assert.match(read('app/public/meeting.js'), /class: 'mt-text' \}, mdView\(m\.text\)/);
  const css = read('app/public/style.css');
  assert.match(css, /\.md \{[^}]*white-space: normal/);
  assert.match(css, /\.md-table \{[^}]*overflow-x: auto/);
});
