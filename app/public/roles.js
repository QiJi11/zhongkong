'use strict';
// 职位页：工牌样式的职位卡，点开可以改名字、职责、模型、头像，也能新建。
(() => {
  const MODELS = {
    claude: ['claude-opus-5-5', 'claude-sonnet-5-5'],
    codex: ['gpt-6.2-astra', 'gpt-6.2-sol'],
    gemini: ['gemini-4-neon-high', 'gemini-4-neon-xhigh'],
  };
  const MODE_LABEL = { self: '主控自己做', write: '写代码（在独立的副本里改）', review: '审查（只读）', read: '调研、核查（只读）', plan: '独立出方案（只读）', copy: '文案和交互（只读）', ask: '咨询（只读）' };
  const COLORS = ['#7b8494', '#4f4fc4', '#d6457a', '#2f62d6', '#1f8a64', '#d49a12', '#8a4fd1', '#1e8fa8', '#e0742f', '#c2410c'];
  let sig = '';

  function lanyard(color) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'lanyard');
    svg.setAttribute('viewBox', '0 0 96 56');
    svg.innerHTML = `
      <defs><linearGradient id="clip-metal" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#f4f5f8"/><stop offset=".55" stop-color="#c3c7d0"/><stop offset="1" stop-color="#9aa0ac"/></linearGradient></defs>
      <path d="M14 0h13l23 44h-8z" fill="${color}"/>
      <path d="M69 0h13L54 44h-8z" fill="${color}" style="filter:brightness(.82)"/>
      <path d="M17 0h3l23 40h-2z" fill="#fff" opacity=".22"/>
      <rect x="40" y="38" width="16" height="11" rx="3" fill="url(#clip-metal)" stroke="rgba(0,0,0,.18)" stroke-width=".6"/>
      <rect x="45" y="47" width="6" height="9" rx="2" fill="url(#clip-metal)" stroke="rgba(0,0,0,.18)" stroke-width=".6"/>`;
    return svg;
  }

  function badge(r) {
    const fig = h('div', { class: 'fig' });
    setBg(fig, r.avatarUrl, r.crop?.card);
    const tags = [];
    if (r.main) tags.push(h('span', { class: 'tag main', text: '主控' }));
    if (r.readOnly) tags.push(h('span', { class: 'tag', text: '只读' }));
    const el = h(
      'div',
      { class: 'badge' },
      lanyard(r.color),
      h(
        'div',
        { class: 'badge-card', tabindex: '0', role: 'button', 'aria-label': `编辑职位：${r.name}`, onclick: () => edit(r), onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), edit(r)) },
        h('div', { class: 'slot' }),
        h('div', { class: 'portrait' }, fig, h('span', { class: 'engine-tag', text: r.engineLabel })),
        h('div', { class: 'badge-body' }, h('div', { class: 'bn' }, h('h3', { text: r.name }), ...tags), h('p', { text: r.desc || '（还没写职责）' })),
        h('div', { class: 'badge-foot' }, h('span', { class: 'edot', style: { '--eng': ENGINE_COLOR[r.engine] } }), h('b', { text: prettyModel(r.model) }), `· ${r.modeLabel || ''}`),
      ),
    );
    el.style.setProperty('--tint', r.color);
    return el;
  }

  function render() {
    const s = JSON.stringify(S.roles);
    if (s === sig && $('badgeGrid').childElementCount) return;
    sig = s;
    const add = h(
      'div',
      { class: 'badge add' },
      h('div', { class: 'badge-card', tabindex: '0', role: 'button', 'aria-label': '新建职位', onclick: () => edit(null) }, h('div', { style: { textAlign: 'center' } }, icon('plus'), h('div', { text: '新建职位' }))),
    );
    fill($('badgeGrid'), S.roles.map(badge), add);
  }
  $('newRoleBtn').addEventListener('click', () => edit(null));

  // ---------- 编辑 ----------
  const clean = (r) => {
    const { readOnly, engineLabel, modeLabel, avatarUrl, crop, customAvatar, ...rest } = r;
    return rest;
  };

  async function shrinkImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('这张图打不开'));
        i.src = url;
      });
      const k = Math.min(1, 1100 / img.naturalHeight, 1100 / img.naturalWidth);
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.naturalWidth * k);
      cv.height = Math.round(img.naturalHeight * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      const alpha = /png|webp|gif/.test(file.type);
      return cv.toDataURL(alpha ? 'image/png' : 'image/jpeg', 0.9);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function edit(role) {
    const isNew = !role;
    const r = role
      ? { ...clean(role) }
      : { id: 'r' + Math.random().toString(16).slice(2, 8), name: '', engine: 'codex', mode: 'read', model: 'gpt-6.2-sol', effort: 'xhigh', color: COLORS[(S.roles.length + 3) % COLORS.length], desc: '' };
    const av = { library: null, dataUrl: null, reset: false, focus: role?.focus ?? 20, url: role?.avatarUrl || null, crop: role?.crop || null };
    const lib = S.avatarLibrary || [];
    const form = $('roleForm');

    const fig = h('div', { class: 'fig' });
    const portrait = h('div', { class: 'portrait' }, fig);
    const paint = () => {
      portrait.parentElement?.style.setProperty('--tint', r.color);
      portrait.style.setProperty('--tint', r.color);
      fig.style.backgroundImage = '';
      if (av.dataUrl) setBg(fig, av.dataUrl, ['cover', 50, av.focus]);
      else if (av.library) {
        const l = lib.find((x) => x.file === av.library);
        if (l) setBg(fig, l.url, l.crop.card);
      } else if (av.reset || !av.url) {
        const l = lib.find((x) => x.engine === r.engine) || lib[0];
        if (l) setBg(fig, l.url, l.crop.card);
      } else setBg(fig, av.url, role?.customAvatar && !lib.some((x) => av.url.endsWith(encodeURIComponent(x.file))) ? ['cover', 50, av.focus] : av.crop?.card);
      focusRow.hidden = !(av.dataUrl || (role?.customAvatar && role?.image && !lib.some((x) => x.file === role.image) && !av.library && !av.reset));
      libBox.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.file === (av.library || (!av.reset && !av.dataUrl ? role?.image : null))));
    };

    const libBox = h(
      'div',
      { class: 'lib' },
      lib.map((l) => {
        const a = h('span', { class: 'av', title: l.name });
        setBg(a, l.url, l.crop.face);
        return h(
          'button',
          {
            type: 'button',
            'data-file': l.file,
            title: l.name,
            onclick: () => {
              av.library = l.file;
              av.dataUrl = null;
              av.reset = false;
              paint();
            },
          },
          a,
        );
      }),
    );
    const fileInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true });
    const drop = h('div', { class: 'drop-zone' }, '把图片拖到这里，或 ', h('button', { class: 'link', type: 'button', text: '选一张', onclick: () => fileInput.click() }));
    const takeFile = async (file) => {
      if (!file || !/^image\//.test(file.type)) return toast('只支持图片', true);
      try {
        av.dataUrl = await shrinkImage(file);
        av.library = null;
        av.reset = false;
        av.focus = 15;
        focus.value = 15;
        paint();
      } catch (e) {
        toast(e.message, true);
      }
    };
    fileInput.addEventListener('change', () => takeFile(fileInput.files[0]));
    drop.addEventListener('dragover', (e) => {
      e.preventDefault();
      drop.classList.add('over');
    });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('over');
      takeFile(e.dataTransfer.files[0]);
    });
    const focus = h('input', { type: 'range', min: '0', max: '100', value: String(av.focus) });
    focus.addEventListener('input', () => {
      av.focus = Number(focus.value);
      paint();
    });
    const focusRow = h('label', { class: 'field' }, h('span', { text: '上下位置' }), focus);
    const resetBtn = h('button', {
      class: 'link',
      type: 'button',
      text: '用默认头像',
      onclick: () => {
        av.reset = true;
        av.library = null;
        av.dataUrl = null;
        paint();
      },
    });

    const name = h('input', { value: r.name, maxlength: '12', placeholder: '比如：测试员', required: true });
    const desc = h('textarea', { placeholder: '这个职位负责什么、怎么交活。派活时会告诉它。' });
    desc.value = r.desc || '';
    const engine = h('select', {}, Object.entries(ENGINE_NAME).map(([k, v]) => h('option', { value: k, text: v })));
    engine.value = r.engine;
    const mode = h('select');
    const model = h('input', { list: 'modelList', value: r.model || '' });
    const modelList = h('datalist', { id: 'modelList' });
    const effort = h('select', {}, ['medium', 'high', 'xhigh', 'ultra'].map((e) => h('option', { value: e, text: { medium: '中', high: '高', xhigh: '很高（xhigh）', ultra: '最高（ultra）' }[e] })));
    effort.value = r.effort || 'xhigh';
    const effortRow = h('label', { class: 'field' }, h('span', { text: '思考强度' }), effort);
    const mainBox = h('input', { type: 'checkbox' });
    mainBox.checked = !!r.main;
    const mainRow = h('label', { class: 'field', style: { flexDirection: 'row', alignItems: 'center', gap: '8px' } }, mainBox, h('span', { text: '设为主控（项目里跟你对话、派活的就是它）' }));
    const note = h('p', { class: 'dlg-text', style: { fontSize: '12px', color: 'var(--ink3)' } });
    const syncEngine = () => {
      r.engine = engine.value;
      const modes = S.engines?.[r.engine]?.modes || ['self'];
      fill(mode, modes.map((m) => h('option', { value: m, text: MODE_LABEL[m] || m })));
      if (!modes.includes(r.mode)) r.mode = modes[0];
      mode.value = r.mode;
      fill(modelList, (MODELS[r.engine] || []).map((m) => h('option', { value: m })));
      if (!MODELS[r.engine]?.includes(model.value)) model.value = MODELS[r.engine]?.[0] || '';
      effortRow.hidden = r.engine !== 'codex';
      mainRow.hidden = r.engine !== 'claude';
      note.textContent =
        r.engine === 'claude'
          ? 'Claude Code 上的职位都由项目里那一个 Claude 会话担任：@ 到它时，Claude 换成这个身份自己做。主控的模型就是会话的模型。'
          : r.engine === 'codex'
            ? '派给它时，中控用 Codex 在后台跑。只有「写代码」会改文件，而且是在独立的副本里改，采纳了才合并。'
            : '派给它时，中控用 Antigravity 在后台跑，只读，不改文件。';
      paint();
    };
    engine.addEventListener('change', syncEngine);
    mode.addEventListener('change', () => (r.mode = mode.value));
    const colorBox = h('div', { class: 'colors' });
    const drawColors = () =>
      fill(
        colorBox,
        COLORS.map((c) =>
          h('button', {
            type: 'button',
            class: c === r.color ? 'on' : '',
            style: { '--c': c },
            title: c,
            onclick: () => {
              r.color = c;
              drawColors();
              paint();
            },
          }),
        ),
      );
    drawColors();
    const err = h('p', { class: 'form-error' });

    const save = async () => {
      err.textContent = '';
      r.name = name.value.trim();
      r.desc = desc.value.trim();
      r.model = model.value.trim();
      r.mode = mode.value;
      if (r.engine === 'codex') r.effort = effort.value;
      else delete r.effort;
      if (r.engine === 'claude' && mainBox.checked) r.main = true;
      else delete r.main;
      if (!r.name) return (err.textContent = '职位要有个名字');
      let list = S.roles.map(clean);
      if (r.main) list = list.map((x) => ({ ...x, main: false }));
      if (isNew) list.push(r);
      else list = list.map((x) => (x.id === r.id ? r : x));
      try {
        await api('/api/roles', { method: 'POST', body: { roles: list } });
        if (av.reset || av.library || av.dataUrl) await api(`/api/roles/${enc(r.id)}/avatar`, { method: 'POST', body: av.reset ? { reset: true } : av.library ? { library: av.library } : { dataUrl: av.dataUrl, focus: av.focus } });
        else if (!focusRow.hidden && av.focus !== role?.focus) await api(`/api/roles/${enc(r.id)}/avatar`, { method: 'POST', body: { focus: av.focus } });
        $('roleDlg').close();
        toast(isNew ? `已新建「${r.name}」` : `已保存「${r.name}」`);
        sig = '';
        refresh();
      } catch (e) {
        err.textContent = e.message;
      }
    };
    const del = async () => {
      if (r.main) return (err.textContent = '主控不能删。先把别的 Claude Code 职位设为主控。');
      if (!(await confirmDlg(`删除职位「${r.name}」？`, '任务图里分给它的任务会留着，但显示成未知职位，记得改派。', '删除', true))) return;
      try {
        await api('/api/roles', { method: 'POST', body: { roles: S.roles.filter((x) => x.id !== r.id).map(clean) } });
        $('roleDlg').close();
        toast(`已删除「${r.name}」`);
        sig = '';
        refresh();
      } catch (e) {
        err.textContent = e.message;
      }
    };

    fill(
      form,
      h('h3', { text: isNew ? '新建职位' : `编辑「${r.name}」` }),
      h(
        'div',
        { class: 'preview' },
        portrait,
        h('div', { class: 'block-title' }, '头像库', resetBtn),
        libBox,
        drop,
        fileInput,
        focusRow,
      ),
      h(
        'div',
        {},
        h('div', { class: 'row2' }, h('label', { class: 'field' }, h('span', { text: '职位名' }), name), h('div', { class: 'field' }, h('span', { text: '工牌颜色' }), colorBox)),
        h('label', { class: 'field' }, h('span', { text: '职责' }), desc),
        h('div', { class: 'row2' }, h('label', { class: 'field' }, h('span', { text: '用哪个工具' }), engine), h('label', { class: 'field' }, h('span', { text: '怎么干活' }), mode)),
        h('div', { class: 'row2' }, h('label', { class: 'field' }, h('span', { text: '模型' }), model, modelList), effortRow),
        mainRow,
        note,
      ),
      err,
      h(
        'div',
        { class: 'dlg-actions' },
        !isNew ? h('button', { class: 'btn danger', type: 'button', text: '删除职位', style: { marginRight: 'auto' }, onclick: del }) : null,
        h('button', { class: 'btn', type: 'button', text: '取消', 'data-close': '' }),
        h('button', { class: 'btn primary', type: 'button', text: isNew ? '新建' : '保存', onclick: save }),
      ),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      save();
    };
    syncEngine();
    model.value = r.model || MODELS[r.engine]?.[0] || '';
    $('roleDlg').showModal();
    setTimeout(() => name.focus(), 40);
  }

  views.roles = { render };
})();
