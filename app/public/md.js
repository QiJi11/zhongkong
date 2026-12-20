'use strict';
// 把模型写的 Markdown（派活单、返回结果、会前简报）排成标题、列表、表格，全局只有一个函数 mdView(文字)，返回一个新节点。在 app.js 之前引入。
// 内容不可信：只用 createElement / createTextNode 拼节点，标签字样一律当普通文字；链接只认 http、https，图片只写文字说明、不加载。
// 看不懂的写法原样显示，不丢字。每一步都只往前走，没有来回试的正则，一长串记号也不会卡。
(function (global) {
  const MAX_CHARS = 200000; // 超过这么多字不排版，按原文显示
  const KEEP = 8; // 记住最近排过的几份：外派详情在跑的时候反复重画，同一段文字不重复排
  const MAX_DEPTH = 12; // 列表、引用最多套几层，再深的按普通文字显示
  const MAX_OPEN = 32; // 还没配上对的 ** 最多记几个，也就是粗体、斜体最多套几层

  const text = (s) => document.createTextNode(s);
  function el(tag, cls, ...kids) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    for (const kid of kids) node.append(kid);
    return node;
  }

  // ---------- 一行里的：粗体、斜体、删除线、行内代码、链接 ----------
  const STOP = /[\\`*~[!\n]|https?:\/\//gi;
  const ESCAPED = /[*_`~]/; // \* 这类写法只显示后面那个字；别的反斜杠（路径、正则）原样留着
  const WORD = /[A-Za-z0-9_]/;
  const LEFT = '([{（【「『《〈“‘';
  const RIGHT = ')]}）】」』》〉”’，。、；：！？,;';
  const WEB = /^https?:\/\/\S/i;
  const URL_RUN = /[\w\-.~:/?#@!$&()+,;=%]+/y;

  // 从 at 起连着几个一样的字
  function runOf(s, at) {
    let n = 1;
    while (s[at + n] === s[at]) n++;
    return n;
  }

  // 反引号成对：返回 (at, n) => 后面第一串同样是 n 个的位置，没有是 -1。at 只会越来越大，每种长度各记着找到哪了
  function tickRuns(s) {
    const runs = new Map(); // 长度 → { list: 各串的起点, k: 找到第几个 }
    const re = /`+/g;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      const n = m[0].length;
      if (!runs.has(n)) runs.set(n, { list: [], k: 0 });
      runs.get(n).list.push(m.index);
    }
    return (at, n) => {
      const r = runs.get(n);
      if (!r) return -1;
      while (r.k < r.list.length && r.list[r.k] <= at) r.k++;
      return r.k < r.list.length ? r.list[r.k] : -1;
    };
  }
  // `` `a` `` 这种为了放反引号多写的一对空格不算内容
  const codeText = (s) => (s.length > 2 && s[0] === ' ' && s.endsWith(' ') && s.trim() ? s.slice(1, -1) : s);

  // 方括号、圆括号怎么配对，一遍扫完：左边的位置 → 右边的位置
  function pairsOf(s) {
    const pairs = new Map();
    const square = [];
    let round = [];
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '\\') i++;
      else if (c === '[') square.push(i);
      else if (c === '(') round.push(i);
      else if (c === ']' && square.length) pairs.set(square.pop(), i);
      else if (c === ')' && round.length) pairs.set(round.pop(), i);
      else if (c === '\n') round = []; // 地址不会跨行
    }
    return pairs;
  }
  // [文字](地址 "说明")：不像地址的（比如 list[i](x)）不算链接，返回 null、原样显示
  function linkAt(s, open, pairs) {
    if (s[open] !== '[') return null;
    const mid = pairs.get(open);
    if (mid === undefined || s[mid + 1] !== '(') return null;
    const end = pairs.get(mid + 1);
    if (end === undefined || end - mid > 4000) return null;
    let url = s.slice(mid + 2, end).trim();
    let tip = '';
    if (url[0] === '<' && url.endsWith('>')) url = url.slice(1, -1);
    else {
      const gap = url.search(/\s/);
      if (gap >= 0) {
        tip = url.slice(gap).trim();
        if (!/^["'(]/.test(tip)) return null;
        tip = tip.slice(1, -1);
        url = url.slice(0, gap);
      }
    }
    if (!/[./:#]/.test(url)) return null;
    return { label: s.slice(open + 1, mid), url, tip, end: end + 1 };
  }
  // 只有 http、https 能点；别的协议和相对路径只显示文字，地址放在悬停提示里
  function linkNode({ label, url, tip }, img, inLink) {
    const web = !inLink && WEB.test(url);
    const node = el(web ? 'a' : 'span');
    if (web) {
      node.setAttribute('href', url);
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
    const hint = web ? tip : url;
    if (hint) node.setAttribute('title', hint);
    if (img) node.append(text(`图片：${label || url}`));
    else if (label.trim()) inline(label, node, true);
    else node.append(text(url));
    return node;
  }
  // 直接写的网址到哪为止：只认英文、数字和网址用的符号，句尾的标点和多出来的右括号不算
  function urlEnd(s, at) {
    URL_RUN.lastIndex = at;
    const run = URL_RUN.exec(s)[0];
    let end = at + run.length;
    let extra = 0;
    for (const c of run) extra += c === ')' ? 1 : c === '(' ? -1 : 0;
    for (;;) {
      const c = s[end - 1];
      if ('.,;:!?~'.includes(c)) end--;
      else if (c === ')' && extra > 0) {
        end--;
        extra--;
      } else return end;
    }
  }

  // 一串 * 或 ~~ 能不能当开头、结尾；都不能就返回 null，当普通文字。和标准写法有两处不同：
  // 中文里「**注意：**后面」照样算粗体；2*3*4、x**2、*.js、src/**/a.js、f(**kw) 里的 * 不当记号，免得把字吃掉
  function delim(ch, n, prev = '', next = '') {
    if (ch === '~' ? n !== 2 : n > 3) return null;
    const p = prev.trim();
    const q = next.trim();
    if ((WORD.test(p) && WORD.test(q)) || (p === '/' && q === '/')) return null;
    let open = q !== '' && q !== '/' && !RIGHT.includes(q);
    const close = p !== '' && !LEFT.includes(p);
    if (n === 1 && (q === '.' || !(p === '' || p > '\x7f' || LEFT.includes(p) || '"\':,;'.includes(p)))) open = false;
    if (!open && !close) return null;
    // one、two：还有一个的（斜体）、两个的（粗体、删除线）没配上；opens、closes：配上以后在这里开始、结束的标签，从里到外
    return { ch, open, close, one: n !== 2, two: n !== 1, opens: [], closes: [] };
  }
  function pairUp(toks) {
    const stack = [];
    for (const t of toks) {
      if (!t.ch) continue;
      while (t.close && (t.one || t.two)) {
        let k = stack.length - 1;
        while (k >= 0 && !(stack[k].ch === t.ch && ((stack[k].two && t.two) || (stack[k].one && t.one)))) k--;
        if (k < 0) break;
        const o = stack[k];
        const kind = o.two && t.two ? 'two' : 'one';
        const tag = t.ch === '~' ? 'del' : kind === 'two' ? 'strong' : 'em';
        o.opens.push(tag);
        t.closes.push(tag);
        o[kind] = t[kind] = false;
        // 夹在中间没配上的当普通文字
        stack.length = o.one || o.two ? k + 1 : k;
      }
      if (t.open && (t.one || t.two)) {
        stack.push(t);
        if (stack.length > MAX_OPEN) stack.shift();
      }
    }
  }
  function build(toks, out) {
    const at = [out];
    let buf = '';
    const add = (node) => at[at.length - 1].append(node);
    const flush = () => {
      if (buf) add(text(buf));
      buf = '';
    };
    for (const t of toks) {
      if (t.node) {
        flush();
        add(t.node);
      } else if (t.ch) {
        if (t.closes.length) {
          flush();
          at.length -= t.closes.length;
        }
        buf += t.ch.repeat((t.one ? 1 : 0) + (t.two ? 2 : 0));
        for (const tag of t.opens.reverse()) {
          flush();
          const node = el(tag);
          add(node);
          at.push(node);
        }
      } else buf += t.text;
    }
    flush();
  }

  // inLink：在链接的文字里，不再认链接和网址
  function inline(s, out, inLink = false) {
    const toks = []; // { text } 普通文字 | { node } 拼好的节点 | delim() 的记号
    const ticks = s.includes('`') ? tickRuns(s) : null;
    const pairs = s.includes('](') ? pairsOf(s) : null;
    let from = 0; // 还没放进 toks 的普通文字从哪开始
    let i = 0;
    const put = (to, tok, next) => {
      if (to > from) toks.push({ text: s.slice(from, to) });
      if (tok) toks.push(tok);
      from = i = next;
    };
    for (;;) {
      STOP.lastIndex = i;
      const m = STOP.exec(s);
      if (!m) break;
      const at = m.index;
      const c = m[0];
      if (c === '\n') put(at, { node: el('br') }, at + 1);
      else if (c === '\\') {
        if (ESCAPED.test(s[at + 1] || '')) {
          put(at, null, at + 1);
          i = at + 2;
        } else i = at + 1;
      } else if (c === '`') {
        const n = runOf(s, at);
        const end = ticks(at, n);
        if (end < 0) i = at + n;
        else put(at, { node: el('code', '', text(codeText(s.slice(at + n, end)))) }, end + n);
      } else if (c === '*' || c === '~') {
        const n = runOf(s, at);
        const tok = delim(c, n, s[at - 1], s[at + n]);
        if (tok) put(at, tok, at + n);
        else i = at + n;
      } else if (c === '[' || c === '!') {
        const img = c === '!';
        const link = pairs && (img || !inLink) ? linkAt(s, img ? at + 1 : at, pairs) : null;
        if (link) put(at, { node: linkNode(link, img, inLink) }, link.end);
        else i = at + 1;
      } else {
        const end = inLink ? 0 : urlEnd(s, at);
        if (end > at + c.length) put(at, { node: linkNode({ label: '', url: s.slice(at, end) }) }, end);
        else i = at + c.length;
      }
    }
    put(s.length, null, s.length);
    pairUp(toks);
    build(toks, out);
  }

  // ---------- 一块一块的：标题、列表、表格、代码、引用 ----------
  // 行首空白有几列宽（Tab 补到 4 的倍数）；cut 从行首去掉这么多列
  function indentOf(line) {
    let col = 0;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === ' ') col++;
      else if (line[i] === '\t') col += 4 - (col % 4);
      else break;
    }
    return col;
  }
  function cut(line, cols) {
    let col = 0;
    let i = 0;
    for (; i < line.length && col < cols; i++) {
      if (line[i] === ' ') col++;
      else if (line[i] === '\t') col += 4 - (col % 4);
      else break;
    }
    return ' '.repeat(Math.max(0, col - cols)) + line.slice(i);
  }

  // 代码块的围栏。反引号围栏后面又有反引号的，是写在一行里的行内代码
  function fenceOf(line) {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (!m) return null;
    const info = line.slice(m[0].length).trim();
    if (m[1][0] === '`' && info.includes('`')) return null;
    return { ch: m[1][0], n: m[1].length, indent: indentOf(line), info };
  }
  function closes(line, fence) {
    const s = line.trim();
    return s[0] === fence.ch && s.length >= fence.n && runOf(s, 0) === s.length;
  }
  // 没写结束围栏的，到结尾都算代码
  function codeBlock(lines, i, fence, out) {
    const body = [];
    for (i++; i < lines.length && !closes(lines[i], fence); i++) body.push(cut(lines[i], fence.indent));
    // 围栏后面的语言名（js、diff）不显示；写的是别的话就留着
    if (fence.info && !/^[\w+#.-]+$/.test(fence.info)) out.append(el('p', 'md-cap', text(fence.info)));
    out.append(el('pre', '', el('code', '', text(body.join('\n')))));
    return i + 1;
  }

  function headingOf(line) {
    const m = /^ {0,3}(#{1,6})[ \t]+(?=[^ \t])/.exec(line);
    if (!m) return null;
    let s = line.slice(m[0].length).trimEnd();
    // 「## 标题 ##」结尾的 # 也是记号
    let k = s.length;
    while (s[k - 1] === '#') k--;
    if (k > 0 && k < s.length && !s[k - 1].trim()) s = s.slice(0, k).trimEnd();
    return { level: m[1].length, text: s };
  }

  function isRule(line) {
    const s = line.trim();
    if (s[0] !== '-' && s[0] !== '*' && s[0] !== '_') return false;
    let n = 0;
    for (const c of s) {
      if (c === s[0]) n++;
      else if (c !== ' ' && c !== '\t') return false;
    }
    return n >= 3;
  }

  const QUOTE = /^[ \t]*> ?/;
  function quote(lines, i, out, depth) {
    const body = [];
    for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ''));
    const node = el('blockquote');
    blocks(body, node, depth + 1);
    out.append(node);
    return i;
  }

  // 列表里的一项：indent 标记前面的缩进，inner 内容从第几列开始
  function itemOf(line) {
    const m = /^[ \t]*([-*+]|\d{1,9}[.)])([ \t]+)(?=[^ \t])/.exec(line);
    if (!m || isRule(line)) return null;
    const indent = indentOf(line);
    return { indent, inner: indent + m[1].length + (m[2].length > 4 ? 1 : m[2].length), ordered: m[1].length > 1, num: parseInt(m[1], 10), rest: line.slice(m[0].length) };
  }
  // 比这一层多缩进 2 列以上的都归上一项（2 个空格、4 个空格、Tab 都行）；没缩进的文字算列表结束，另起一段
  function list(lines, i, out, depth) {
    const first = itemOf(lines[i]);
    const root = el(first.ordered ? 'ol' : 'ul');
    if (first.ordered && first.num !== 1) root.setAttribute('start', String(first.num));
    let shown = first.num - 1; // 上一项显示的编号
    let wrote = null; // 上一项原文写的编号（有人每项都写 1.）
    let most = 0;
    while (i < lines.length) {
      const it = itemOf(lines[i]);
      if (!it || it.ordered !== first.ordered || Math.abs(it.indent - first.indent) > 1) break;
      const li = el('li');
      if (it.ordered) {
        // 原文跳号、重新从 1 数的，照原文的编号
        if (it.num === shown + 1 || it.num === wrote) shown++;
        else {
          shown = it.num;
          li.setAttribute('value', String(shown));
        }
        wrote = it.num;
        most = Math.max(most, shown);
      }
      const box = /^\[([ xX])\](?=[ \t]|$)/.exec(it.rest);
      if (box && !it.ordered) li.className = 'md-task';
      const body = [box ? (box[1] === ' ' ? '☐' : '☑') + it.rest.slice(3) : it.rest];
      let fence = fenceOf(body[0]); // 在代码块里：缩进不够的行也算这一项的，直到围栏结束
      let strip = -1; // 这一项的内容缩进几列：看第一行续行
      let gap = 0;
      for (i++; i < lines.length; i++) {
        if (!lines[i].trim()) {
          gap++;
          continue;
        }
        const w = indentOf(lines[i]);
        if (!fence && w < first.indent + 2) break;
        if (strip < 0) strip = Math.min(it.inner, w);
        for (; gap; gap--) body.push('');
        const line = cut(lines[i], strip);
        body.push(line);
        if (!fence) fence = fenceOf(line);
        else if (closes(line, fence)) fence = null;
      }
      blocks(body, li, depth + 1);
      root.append(li);
    }
    // 三位以上的编号放不进平常的缩进，会被框边切掉
    const digits = String(most).length;
    if (digits > 2) root.style.paddingLeft = `${(digits * 0.6 + 1).toFixed(1)}em`;
    out.append(root);
    return i;
  }

  // 拆一行表格，\| 是格子里的竖线。whole：行内代码里的竖线也不拆
  function cellsOf(line, whole) {
    const s = line.trim();
    const ticks = whole ? tickRuns(s) : null;
    const out = [];
    let from = s[0] === '|' ? 1 : 0;
    const take = (to) => out.push(s.slice(from, to).replace(/\\\|/g, '|').trim());
    for (let i = from; i < s.length; i++) {
      if (s[i] === '\\') i++;
      else if (whole && s[i] === '`') {
        const n = runOf(s, i);
        const end = ticks(i, n);
        i = (end < 0 ? i : end) + n - 1;
      } else if (s[i] === '|') {
        take(i);
        from = i + 1;
      }
    }
    if (from < s.length) take(s.length);
    return out;
  }
  // 格子比表头多，多半是行内代码里的竖线没转义（`a|b`）：按行内代码整个不拆再来一次
  function rowOf(line, cols) {
    const cells = cellsOf(line, false);
    if (cells.length <= cols || !line.includes('`')) return cells;
    const whole = cellsOf(line, true);
    return whole.length >= cols ? whole : cells;
  }
  // 表头下面那一行（|---|:--:|--:|）：每一列的对齐；不是就返回 null
  function alignsOf(line) {
    if (!line || !line.includes('|') || !/^[ \t|:-]+$/.test(line)) return null;
    const cells = cellsOf(line, false);
    if (!cells.length || !cells.every((c) => /^:?-+:?$/.test(c))) return null;
    return cells.map((c) => (!c.endsWith(':') ? '' : c[0] === ':' ? 'md-c' : 'md-r'));
  }
  function table(lines, i, aligns, out) {
    const row = (line, tag) => {
      const cells = rowOf(line, aligns.length);
      const tr = el('tr');
      cells.forEach((c, k) => {
        const cell = el(tag, aligns[k]);
        inline(c, cell);
        tr.append(cell);
      });
      // 缺的几列合成一个空格子；多出来的列照样显示
      const lack = aligns.length - cells.length;
      if (lack > 0) {
        const rest = el(tag);
        if (lack > 1) rest.setAttribute('colspan', String(lack));
        tr.append(rest);
      }
      return tr;
    };
    const node = el('table', '', el('thead', '', row(lines[i], 'th')));
    const body = el('tbody');
    for (i += 2; i < lines.length && lines[i].includes('|') && !fenceOf(lines[i]) && !headingOf(lines[i]) && !QUOTE.test(lines[i]) && !itemOf(lines[i]); i++) body.append(row(lines[i], 'td'));
    node.append(body);
    out.append(el('div', 'md-table', node));
    return i;
  }

  function blocks(lines, out, depth) {
    let para = [];
    // 段落里单个换行照样换行，行首的缩进留着（样式里 p 是 pre-wrap）
    const flush = () => {
      if (!para.length) return;
      const p = el('p');
      inline(para.map((l) => l.trimEnd()).join('\n'), p);
      out.append(p);
      para = [];
    };
    const deep = depth >= MAX_DEPTH;
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        flush();
        i++;
        continue;
      }
      const fence = fenceOf(line);
      const head = fence ? null : headingOf(line);
      const aligns = line.includes('|') ? alignsOf(lines[i + 1]) : null;
      if (fence) {
        flush();
        i = codeBlock(lines, i, fence, out);
      } else if (head) {
        flush();
        const node = el(`h${Math.min(head.level, 3) + 3}`);
        inline(head.text, node);
        out.append(node);
        i++;
      } else if (isRule(line)) {
        flush();
        out.append(el('hr'));
        i++;
      } else if (!deep && QUOTE.test(line)) {
        flush();
        i = quote(lines, i, out, depth);
      } else if (!deep && itemOf(line)) {
        flush();
        i = list(lines, i, out, depth);
      } else if (aligns) {
        flush();
        i = table(lines, i, aligns, out);
      } else {
        para.push(line);
        i++;
      }
    }
    flush();
  }

  // ---------- 给页面用的 ----------
  const cache = new Map(); // 原文 → 排好的节点，最近用过的在后面
  function mdView(value) {
    const src = String(value ?? '');
    if (src.length > MAX_CHARS) return el('div', 'md md-plain', text(src));
    let root = cache.get(src);
    if (root) cache.delete(src);
    else {
      root = el('div', 'md');
      blocks(src.replace(/\r\n?/g, '\n').split('\n'), root, 0);
    }
    cache.set(src, root);
    if (cache.size > KEEP) cache.delete(cache.keys().next().value);
    return root.cloneNode(true);
  }
  global.mdView = mdView;
})(globalThis);
