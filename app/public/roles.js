'use strict';
// 职位页：工牌样式的职位卡，点开可以改名字、职责、模型、头像，也能新建。
(() => {
  // 模型下拉框的选项：后台问各家要的（/api/models，按你的账号能用的给）。还没拿到时先用设置里的默认模型顶着
  const CLAUDE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
  let catalog = null;
  let catalogLoad = null;
  function loadCatalog(refresh = false) {
    if (catalog && !refresh) return Promise.resolve(catalog);
    if (catalogLoad && !refresh) return catalogLoad;
    catalogLoad = api('/api/models' + (refresh ? '?refresh=1' : ''))
      .then((c) => (catalog = c))
      .catch(() => catalog)
      .finally(() => (catalogLoad = null));
    return catalogLoad;
  }
  const fallbackModels = (engine) =>
    [...new Set(engine === 'claude' ? CLAUDE_MODELS : engine === 'codex' ? [S.models?.codexWrite, S.models?.codexReview] : [S.models?.gemini])]
      .filter(Boolean)
      .map((id) => ({ id, label: prettyModel(id) }));
  const engineModels = (engine) => catalog?.engines?.[engine]?.models || fallbackModels(engine);
  // 思考强度：Codex 按所选模型支持的给；后台跑的 Claude Code 是 低 到 极高
  const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const CODEX_EFFORTS = ['medium', 'high', 'xhigh', 'ultra'];
  const EFFORT_TEXT = { low: '低', medium: '中', high: '高', xhigh: '很高', max: '极高', ultra: '最高' };
  const MODE_LABEL = { self: '由主控直接处理', consult: '后台顾问（只读，单独跑）', write: '写代码（在隔离副本中修改，采纳后合并）', review: '审查（只读）', read: '调研、核查（只读）', plan: '独立出方案（只读）', copy: '文案和交互（只读）', ask: '咨询（只读）' };
  // Claude Code 职位平时由主控切换身份来做，模型在 Claude 桌面软件里选；只有被单独请进紧急会议时才按职位上的模型跑。
  // 在会议里由固定席位代表（模型按会议设置）或不参会的职位，职位上的模型用不到（名单在 app.js）
  const MEETING_FIXED = { has: (id) => MEETING_COVERED.has(id) || MEETING_NO_JOIN.has(id) };
  const isEngineOff = (e) => (window.teamSwitch ? window.teamSwitch.isEngineOff(e) : !!S.enginesOff?.[e] || S.pauses?.[e]?.window === 'off');
  const hasEffortFor = (engine, mode) => engine === 'codex' || (engine === 'claude' && mode !== 'self');
  const effortListFor = (engine, modelId) =>
    engine === 'codex' ? engineModels('codex').find((m) => m.id === modelId)?.efforts || CODEX_EFFORTS : engine === 'claude' ? CLAUDE_EFFORTS : [];
  function defaultEffortFor(engine, modelId, cur, saved) {
    const list = effortListFor(engine, modelId);
    if (!list.length) return '';
    if (list.includes(cur)) return cur;
    if (list.includes(saved)) return saved;
    if (engine === 'claude') return 'high';
    return list.includes('xhigh') ? 'xhigh' : list[list.length - 1];
  }
  function friendlyErr(err) {
    const status = err?.status;
    const msg = String(err?.message || '').trim();
    if (!msg || /^请求失败（\d+）$/.test(msg) || !/[\u4e00-\u9fff]/.test(msg)) {
      return status >= 500 ? '中控后台暂时出错，请稍后重试' : '连不上中控后台，请确认中控正在运行后重试';
    }
    return msg;
  }
  function dispatchNoteFor(engine, mode) {
    const who = `派给它时，中控在后台用 ${S.engines?.[engine]?.label || ENGINE_NAME[engine] || engine} 跑${engine === 'claude' ? '这里选的模型' : ''}`;
    if (mode === 'write') return `${who}，在隔离副本里改文件，采纳后才合并。${engine === 'codex' ? '' : '它跑不了命令，测试由主控验收时跑。'}`;
    if (engine === 'claude' && ['read', 'consult', 'plan', 'copy', 'ask'].includes(mode)) {
      return `${who}，只读：看文件、能上网搜索，白名单里的网站能打开读全文，不改文件。`;
    }
    if (engine === 'gemini') return `${who}，只读：看文件、能上网搜索，不能打开网页读全文，不改文件。万一改了会在「等你处理」里提醒你。`;
    return `${who}，只读：只看文件，不改文件。`;
  }
  function roleImpactNoteFor(engine, mode, roleId, isMain) {
    if (mode !== 'self') return dispatchNoteFor(engine, mode);
    const engName = ENGINE_NAME[engine] || engine;
    const fixed = isMain || MEETING_FIXED.has(roleId);
    return fixed
      ? `由 ${engName} 直接切换为此身份处理，无需外派。`
      : `由 ${engName} 直接切换为此身份处理，无需外派，平时用的是${inMainApp('里')}选的模型；这里的模型只在它被请进紧急会议时使用。`;
  }
  const COLORS = ['#7b8494', '#4f4fc4', '#d6457a', '#2f62d6', '#1f8a64', '#d49a12', '#8a4fd1', '#1e8fa8', '#e0742f', '#c2410c'];
  const COLOR_NAME = {
    '#7b8494': '灰蓝',
    '#4f4fc4': '靛蓝',
    '#d6457a': '玫红',
    '#2f62d6': '钴蓝',
    '#1f8a64': '翠绿',
    '#d49a12': '琥珀',
    '#8a4fd1': '紫罗兰',
    '#1e8fa8': '青蓝',
    '#e0742f': '橙色',
    '#c2410c': '赤陶',
  };
  const hhmm = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  let sig = '';
  let tab = 'roles'; // 职位 | 技能库
  let queue = Promise.resolve(); // 技能库里点开关，一个一个排着存
  let pending = 0;

  function lanyard(color) {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(color))) color = '#7b8494';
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

  // 职位分到的技能：只算技能库里还在的，按技能库的顺序
  const ownSkills = (r) => {
    const want = new Set(r.skills || []);
    return (S.skills || []).filter((s) => want.has(s.id));
  };

  function skillTags(r) {
    const own = ownSkills(r);
    if (!own.length) return null;
    return h(
      'div',
      { class: 'badge-skills', title: '技能：' + own.map((s) => s.name).join('、') },
      own.slice(0, 3).map((s) => h('span', { class: 'sk-tag', text: s.name })),
      own.length > 3 ? h('span', { class: 'sk-tag more', text: `+${own.length - 3}` }) : null,
    );
  }

  const roleHealth = (id) => (S.health || []).find((x) => x.id === 'model:' + id || (x.role === id && String(x.id || '').startsWith('model:'))) || null;

  function badge(r) {
    const fig = h('div', { class: 'fig' });
    setBg(fig, r.avatarUrl, r.crop?.card);
    const isOff = isEngineOff(r.engine);
    const hp = roleHealth(r.id);
    const modelBad = hp?.level === 'bad';
    const healthTip = hp ? [hp.detail, hp.fix].filter(Boolean).join('\n') : '';
    const tags = [];
    if (r.main) tags.push(h('span', { class: 'tag main', text: '主控' }));
    if (r.readOnly) tags.push(h('span', { class: 'tag', text: '只读' }));
    if (isOff && !r.main) tags.push(h('span', { class: 'tag off', text: '已停用', title: `${ENGINE_NAME[r.engine]} 已停用，派给它的活会换别家做` }));
    if (hp) tags.push(h('span', { class: modelBad ? 'tag bad' : 'tag', text: modelBad ? '模型异常' : '核对模型中', title: healthTip }));
    const cov = S.covers?.[r.id];
    if (cov) {
      const tip = cov.until ? `现在由${standIn(cov.engine)}顶班，约 ${hhmm(cov.until)} 换回来` : `现在由${standIn(cov.engine)}顶班`;
      tags.push(h('span', { class: 'tag cover', text: `${standIn(cov.engine)}顶班`, title: tip }));
    }
    const hasMain = !!S.main?.engine;
    const pmEng = r.main && hasMain ? S.main.engine : r.engine;
    const pmEngName = ENGINE_NAME[pmEng] || pmEng;
    const model = prettyModel(r.model);
    const baseTip = [model, r.modeLabel].filter(Boolean).join(' · ');
    const offTip = isOff ? `${ENGINE_NAME[r.engine]} 已停用，派给它的活会换别家做` : '';
    const footTip = r.main
      ? hasMain
        ? `项目经理现在用 ${pmEngName}，点「换一家」可切换到别家`
        : `${r.name}是主控对话本身，只能用 Claude Code`
      : [baseTip, offTip, healthTip].filter(Boolean).join('\n');
    const footAttrs = r.main
      ? {
          class: hasMain ? 'badge-foot msw-role-foot' : 'badge-foot locked',
          title: footTip,
        }
      : {
          class: 'badge-foot clickable',
          role: 'button',
          tabindex: '0',
          'data-role-foot': r.id,
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
          'aria-label': `更换「${r.name}」的工具或模型：${baseTip}`,
          title: footTip,
          onclick: (e) => {
            e.stopPropagation();
            window.teamSwitch?.openRolePop?.(r, e.currentTarget);
          },
          onkeydown: (e) => {
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            e.stopPropagation();
            window.teamSwitch?.openRolePop?.(r, e.currentTarget);
          },
        };
    const footKids =
      r.main && hasMain
        ? [
            h(
              'span',
              { class: 'msw-role-cur' },
              h('span', { class: 'edot', style: { '--eng': ENGINE_COLOR[pmEng] } }),
              h('b', { text: `现在用 ${pmEngName}` }),
            ),
            h('button', {
              class: 'btn small msw-role-btn',
              type: 'button',
              'data-msw-trigger': 'role',
              'aria-label': '给项目经理换一家',
              text: '换一家',
              onclick: (e) => {
                e.stopPropagation();
                window.mainSwitch?.open?.(null, e.currentTarget);
              },
              onkeydown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
              },
            }),
          ]
        : [
            h('span', { class: 'edot' + (isOff ? ' off' : ''), style: isOff ? null : { '--eng': ENGINE_COLOR[r.engine] } }),
            h('b', { text: model }),
            r.modeLabel ? h('span', { class: 'mode', text: `· ${r.modeLabel}` }) : null,
          ];
    const el = h(
      'div',
      { class: 'badge' + (modelBad ? ' health-bad' : '') },
      lanyard(r.color),
      h(
        'div',
        {
          class: 'badge-card',
          tabindex: '0',
          role: 'button',
          title: healthTip || null,
          'aria-label': `编辑职位：${r.name}`,
          onclick: () => edit(r),
          onkeydown: (e) => {
            if (e.target !== e.currentTarget && e.target.closest?.('button')) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              edit(r);
            }
          },
        },
        h('div', { class: 'slot' }),
        h('div', { class: 'portrait' }, fig, h('span', { class: 'engine-tag', text: r.main && hasMain ? pmEngName : r.engineLabel })),
        h('div', { class: 'badge-body' }, h('div', { class: 'bn' }, h('h3', { text: r.name, title: r.name }), ...tags), h('p', { text: r.desc || '未填写职责' })),
        skillTags(r),
        h('div', footAttrs, ...footKids),
        modelBad
          ? h(
              'div',
              { class: 'badge-health', title: healthTip },
              h('span', { class: 'bh-why', text: hp.detail }),
              hp.fix ? h('span', { class: 'bh-fix', text: hp.fix }) : null,
            )
          : null,
      ),
    );
    el.style.setProperty('--tint', r.color);
    return el;
  }

  function render() {
    // 技能库里的开关还在保存时先不重画，免得刚点的开关闪回去；存完会再刷新一次
    if (tab === 'skills' && pending) return;
    const box = tab === 'roles' ? $('badgeGrid') : $('skillLib');
    const bar = $('teamSwitchBar');
    const s = JSON.stringify([tab, S.roles, S.skills, S.skillsMissing, S.covers, S.enginesOff || {}, S.teamPlans || [], S.pauses || {}, S.health || [], S.main?.engine || '', (S.main?.options || []).map((o) => [o.engine, o.state, !!o.full, !!o.off])]);
    if (s === sig && box.childElementCount && (tab !== 'roles' || !bar || bar.childElementCount)) return;
    sig = s;
    if (tab === 'roles') loadCatalog(); // 先在后台把模型列表拿好，点开职位时就不用等
    if (tab === 'skills') return renderSkills();
    if (bar) window.teamSwitch?.renderBar?.(bar);
    const add = h(
      'div',
      { class: 'badge add' },
      h('div', { class: 'badge-card', tabindex: '0', role: 'button', 'aria-label': '新建职位', onclick: () => edit(null) }, h('div', { style: { textAlign: 'center' } }, icon('plus'), h('div', { text: '新建职位' }))),
    );
    fill($('badgeGrid'), S.roles.map(badge), add);
    window.teamSwitch?.syncAnchor?.();
  }
  $('newRoleBtn').addEventListener('click', () => edit(null));

  // ---------- 职位 | 技能库 ----------
  const SUB = {
    roles: '给不同工作分配合适的 AI 模型；在对话里输入 @职位名 即可点名处理。',
    skills: '分配给职位的技能，在合适场景下会自动使用；未分配的技能，仅在你明确指定时才会使用。',
  };
  function showTab(t) {
    tab = t;
    document.querySelectorAll('#rolesTabs button').forEach((b) => {
      b.classList.toggle('on', b.dataset.tab === t);
      b.setAttribute('aria-selected', String(b.dataset.tab === t));
    });
    $('badgeGrid').hidden = t !== 'roles';
    $('skillLib').hidden = t !== 'skills';
    if ($('teamSwitchBar')) $('teamSwitchBar').hidden = t !== 'roles';
    if (t !== 'roles') window.teamSwitch?.close?.();
    $('newRoleBtn').hidden = t !== 'roles';
    $('openSkillsBtn').hidden = t !== 'skills';
    $('rolesSub').textContent = SUB[t];
    $('rolesSub').title = SUB[t];
    $('skillLib').closest('.roles-scroll').scrollTop = 0;
    sig = '';
    render();
  }
  document.querySelectorAll('#rolesTabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  $('rolesSub').textContent = SUB.roles;
  $('rolesSub').title = SUB.roles;

  async function openSkillFolder() {
    try {
      await api('/api/skills/open', { method: 'POST' });
    } catch (e) {
      toast(friendlyErr(e), true);
    }
  }
  $('openSkillsBtn').addEventListener('click', openSkillFolder);

  // ---------- 技能库视图 ----------
  function renderSkills() {
    const box = $('skillLib');
    const lib = S.skills || [];
    const missing = S.skillsMissing || [];
    const keep = document.activeElement?.closest?.('#skillLib [data-key]')?.dataset.key;
    fill(
      box,
      missing.length ? h('p', { class: 'warn skill-missing', text: `以下文件夹缺少技能说明文件（SKILL.md），暂时无法识别：${missing.join('、')}` }) : null,
      lib.length
        ? h('div', { class: 'skill-list' }, lib.map(skillItem))
        : h(
            'div',
            { class: 'skill-empty' },
            h(
              'div',
              { class: 'empty-card' },
              icon('folder', 'i sk-empty-icon'),
              h('h2', { text: '技能库还是空的' }),
              h('p', { text: '可以把技能的链接或文件发给主控，让它帮你安装；也可以把包含技能说明文件（SKILL.md）的文件夹放进技能目录。' }),
              h('div', { class: 'acts' }, h('button', { class: 'btn primary', type: 'button', text: '打开技能目录', onclick: openSkillFolder })),
            ),
          ),
    );
    if (keep) box.querySelector(`[data-key="${CSS.escape(keep)}"]`)?.focus();
  }

  function skillItem(s) {
    const none = h('p', { class: 'sk-none', text: '暂未分配给任何职位（仅在你明确指定时使用）' });
    none.hidden = S.roles.some((r) => (r.skills || []).includes(s.id));
    const chips = S.roles.map((r) => {
      const on = (r.skills || []).includes(s.id);
      const b = h(
        'button',
        {
          type: 'button',
          class: 'sk-who' + (on ? ' on' : ''),
          'aria-pressed': String(on),
          'data-key': `${s.id}::${r.id}`,
          title: on ? `点击取消分配给「${r.name}」` : `点击分配给「${r.name}」`,
          onclick: () => toggleSkill(s, r, b, none),
        },
        avatar(r, '', ''),
        h('span', { text: r.name }),
      );
      return b;
    });
    return h(
      'div',
      { class: 'skill-item' },
      h('h3', { text: s.name, title: `技能库里的文件夹：${s.id}` }),
      h('button', { class: 'btn small danger', type: 'button', text: `移到${TRASH}`, 'data-key': `${s.id}::trash`, onclick: () => trashSkill(s) }),
      h('p', { class: 'sk-desc', text: s.description || '暂无技能说明', title: s.description || null }),
      h('div', { class: 'sk-who-row' }, h('span', { class: 'lbl', text: '分配给' }), h('div', { class: 'sk-chips' }, chips)),
      none,
    );
  }

  // 存整张职位表：带上拿到这张表时的版本；这期间别处改过，后台会拒绝（「职位表在别处改过了，刷新后再改」），不会盖掉别人的改动
  // 存完不在这里更新 S.rolesVersion：S.roles 还是旧的，要等 refresh 一起换，免得旧表配上新版本
  function saveRoleList(roles, version) {
    return api('/api/roles', { method: 'POST', body: { roles, version } });
  }

  // 点一下就存：先改开关的样子，存的时候以后台最新的职位表为准
  function toggleSkill(s, role, btn, none) {
    const on = !btn.classList.contains('on');
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? `点击取消分配给「${role.name}」` : `点击分配给「${role.name}」`;
    none.hidden = !!btn.parentElement.querySelector('.sk-who.on');
    pending++;
    queue = queue.then(async () => {
      try {
        const st = await api('/api/state');
        const lib = new Set((st.skills || []).map((x) => x.id));
        if (!lib.has(s.id)) throw new Error(`技能库里已经没有「${s.name}」了`);
        if (!st.roles.some((x) => x.id === role.id)) throw new Error(`职位「${role.name}」已经不在了`);
        const roles = st.roles.map(clean).map((x) => {
          if (x.id !== role.id) return x;
          const { skills, ...rest } = x;
          const next = (skills || []).filter((id) => lib.has(id) && id !== s.id);
          if (on) next.push(s.id);
          return next.length ? { ...rest, skills: next } : rest;
        });
        await saveRoleList(roles, st.rolesVersion);
        toast(on ? `已将「${s.name}」分配给「${role.name}」` : `已取消「${role.name}」的「${s.name}」技能`);
      } catch (e) {
        toast(friendlyErr(e), true);
      }
      if (--pending) return;
      sig = '';
      await refresh();
    });
  }

  async function trashSkill(s) {
    const owners = S.roles.filter((r) => (r.skills || []).includes(s.id)).map((r) => `「${r.name}」`);
    const text = owners.length ? `移到${TRASH}后，会同时从${owners.join('、')}的技能列表中移除（清空${TRASH}前仍可找回）。` : `该技能目前未分配给任何职位，清空${TRASH}前仍可找回。`;
    if (!(await confirmDlg(`把「${s.name}」移到${TRASH}？`, text, `移到${TRASH}`, true))) return;
    try {
      const r = await api('/api/skills/trash', { method: 'POST', body: { id: s.id } });
      toast(`已把「${s.name}」移到${!r.where || isTrash(r.where) ? TRASH : ` ${r.where} 文件夹`}`);
    } catch (e) {
      toast(friendlyErr(e), true);
    }
    sig = '';
    refresh();
  }

  // ---------- 编辑 ----------
  const clean = (r) => {
    const { readOnly, engineLabel, modeLabel, avatarUrl, faceUrl, crop, customAvatar, ...rest } = r;
    return rest;
  };

  async function shrinkImage(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = () => rej(new Error('无法读取这张图片，请换一张重试'));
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
    window.teamSwitch?.close?.();
    const isNew = !role;
    // 打开弹窗时的快照：这个职位、整张职位表和版本都取自同一份 S。保存、删除都在这份表上改、带这份的版本，
    // 期间别处改过就会被后台拒绝（409），不会拿弹窗里的旧字段配上轮询拿到的新版本，把别人刚存的盖掉
    let snap = { roles: S.roles.map(clean), version: S.rolesVersion };
    const cur = role ? snap.roles.find((x) => x.id === role.id) : null;
    // 点的是还没刷新的旧卡片、职位已经不在最新的表里了：照旧打开，保存时报「改过了」
    const gone = !!role && !cur;
    const initEngine = ['codex', 'gemini', 'claude'].find((e) => !isEngineOff(e)) || 'claude';
    const initModel = initEngine === 'codex' ? S.models?.codexReview || '' : initEngine === 'gemini' ? S.models?.gemini || '' : S.models?.claude || '';
    const initEffort = initEngine === 'codex' ? 'xhigh' : initEngine === 'claude' ? 'high' : undefined;
    const r = role
      ? { ...(cur || clean(role)) }
      : { id: 'r' + Math.random().toString(16).slice(2, 8), name: '', engine: initEngine, mode: 'read', model: initModel, ...(initEffort ? { effort: initEffort } : {}), color: COLORS[(S.roles.length + 3) % COLORS.length], desc: '' };
    const av = { library: null, dataUrl: null, reset: false, focus: role?.focus ?? 20 };
    const lib = S.avatarLibrary || [];
    const form = $('roleForm');

    const fig = h('div', { class: 'fig' });
    const portrait = h('div', { class: 'portrait' }, fig);
    const paint = () => {
      portrait.parentElement?.style.setProperty('--tint', r.color);
      portrait.style.setProperty('--tint', r.color);
      fig.style.backgroundImage = '';
      const preview = roleOnEngine(av.reset || !role ? { id: r.id } : role, r.engine);
      const selected = lib.find((x) => av.library ? x.file === av.library : x.url === preview.avatarUrl);
      const uploaded = !av.library && !av.reset && role?.customAvatar && !selected;
      focusRow.hidden = !(av.dataUrl || uploaded);
      if (av.dataUrl || uploaded) setBg(fig, av.dataUrl || preview.avatarUrl, ['cover', 50, av.focus]);
      else setBg(fig, selected?.url || preview.avatarUrl, selected?.crop.card || preview.crop?.card);
      libBox.querySelectorAll('button').forEach((b) => b.classList.toggle('on', !av.dataUrl && b.dataset.file === selected?.file));
    };

    const libBox = h(
      'div',
      { class: 'lib' },
      lib.map((l) => {
        const a = h('span', { class: 'av', title: l.name });
        setBg(a, l.faceUrl, l.crop.face);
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
        toast(friendlyErr(e), true);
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
    const focusRow = h('label', { class: 'field' }, h('span', { text: '头像上下微调' }), focus);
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
    const desc = h('textarea', { placeholder: '这个职位负责什么、完成后需要提交什么。主控给它外派任务时会一并告诉它。' });
    desc.value = r.desc || '';
    const docUrl = `/api/roles/${enc(r.id)}/doc`;
    const docInput = h('textarea', { id: 'roleDocText', rows: 14, disabled: !isNew, placeholder: `# 职位名
## 一句话
## 负责什么
## 不负责什么
## 什么时候派给我
## 派活时要给我什么
## 怎么干活
## 提交什么
## 做完的标准` });
    const noDoc = '尚未填写详细职责说明';
    const docNote = h('small', { text: isNew ? noDoc : '正在读取职责说明…' });
    let savedDoc = isNew ? '' : null;
    const showDoc = (doc) => {
      docInput.value = doc.text;
      savedDoc = docInput.value;
      docInput.disabled = saveButton.disabled;
      docNote.textContent = doc.file ? (doc.custom ? '已自定义说明' : '使用默认说明') : noDoc;
      docNote.title = doc.file || '';
      docReset.hidden = !(doc.custom && doc.hasDefault);
    };
    const docReset = h('button', {
      type: 'button', class: 'link', text: '恢复默认', hidden: true,
      onclick: async () => {
        if (!(await confirmDlg('恢复默认职责说明？', '你保存的说明和当前修改会立即恢复为默认说明并保存。', '恢复默认', true))) return;
        docInput.disabled = docReset.disabled = saveButton.disabled = true;
        try {
          showDoc(await api(docUrl, { method: 'POST', body: { reset: true } }));
        } catch (e) {
          err.textContent = '恢复职责说明失败：' + friendlyErr(e);
        } finally {
          docInput.disabled = docReset.disabled = saveButton.disabled = false;
        }
      },
    });
    const engine = h(
      'select',
      {},
      Object.entries(ENGINE_NAME).map(([k, v]) => {
        const off = isEngineOff(k);
        return h('option', { value: k, text: off ? `${v}（已停用）` : v, disabled: off && (isNew || k !== r.engine) });
      }),
    );
    engine.value = r.engine;
    const mode = h('select');
    // 模型：下拉框列出这家能用的；列表里没有的选「自己填…」再输入。职位上原来填的不在列表里也照样保留，并提醒一句
    const OWN = '__own__';
    const origModel = r.model || '';
    let curModel = origModel;
    const modelSel = h('select');
    const modelOwn = h('input', { placeholder: '模型的完整名字，比如 gpt-6.2-sol', spellcheck: 'false', autocomplete: 'off', hidden: true });
    const modelNote = h('small', { class: 'model-note' });
    const model = h('div', { class: 'model-pick' }, modelSel, modelOwn, modelNote);
    const modelHint = h('span', { text: `${inMainApp('中')}切换`, style: { display: 'block', padding: '7px 0', fontSize: '13px', fontWeight: '400', color: 'var(--ink2)' } });
    const refreshLink = h('button', {
      class: 'link',
      type: 'button',
      text: '重新查一遍',
      onclick: async () => {
        modelNote.className = 'model-note';
        modelNote.textContent = '正在问各家能用哪些模型…';
        await loadCatalog(true);
        syncModels();
      },
    });
    const noteModels = () => {
      const info = catalog?.engines?.[r.engine];
      const listed = engineModels(r.engine).some((m) => m.id === curModel);
      const who = ENGINE_NAME[r.engine];
      modelNote.className = 'model-note';
      if (modelSel.value === OWN) return fill(modelNote, '填模型的完整名字。填错了派活时会失败，可以先在终端里试一下。');
      if (!catalog || !info) return fill(modelNote, '正在问各家能用哪些模型…');
      if (curModel && !listed && info?.detected) {
        modelNote.className = 'model-note warn';
        return fill(modelNote, `${who} 报上来的、你的账号能用的模型里没有它，派给这个职位的活可能会失败，建议换一个。要是它是刚出的新模型，可在终端运行`, ' ', h('code', { text: `${info.cli} update` }), ' 更新工具，再点「', refreshLink, '」。');
      }
      if (info?.fixed) return fill(modelNote, `${who} 没有查模型列表的办法，这里列的是常用的几个。`);
      if (info && !info.detected) {
        modelNote.className = 'model-note warn';
        return fill(modelNote, `没能从 ${who} 查到模型列表（${info.error}），先列出设置里的默认模型。`, ' ', refreshLink);
      }
      const ver = info?.version ? `当前版本 ${info.version}，` : '';
      fill(modelNote, `列表是 ${who} 按你的账号给的（${ver}${ago(catalog.at)} 查的）。缺新模型可在终端运行`, ' ', h('code', { text: `${info.cli} update` }), ' 更新工具，再点「', refreshLink, '」。');
    };
    const syncModels = () => {
      const list = engineModels(r.engine);
      const listed = list.some((m) => m.id === curModel);
      const opts = list.map((m) => h('option', { value: m.id, text: m.label && m.label !== m.id ? m.label : prettyModel(m.id) }));
      if (curModel && !listed) opts.unshift(h('option', { value: curModel, text: `${prettyModel(curModel)}（不在列表里）` }));
      opts.push(h('option', { value: OWN, text: '自己填…' }));
      fill(modelSel, opts);
      modelSel.value = modelOwn.hidden ? curModel || list[0]?.id || OWN : OWN;
      modelOwn.hidden = modelSel.value !== OWN;
      if (modelSel.value !== OWN) curModel = modelSel.value;
      noteModels();
      syncEffort();
    };
    modelSel.addEventListener('change', () => {
      modelOwn.hidden = modelSel.value !== OWN;
      if (modelSel.value === OWN) {
        modelOwn.value = curModel;
        setTimeout(() => modelOwn.focus(), 0);
      } else curModel = modelSel.value;
      noteModels();
      syncEffort();
    });
    modelOwn.addEventListener('input', () => {
      curModel = modelOwn.value.trim();
      syncEffort();
    });
    const effort = h('select');
    const hasEffort = () => hasEffortFor(r.engine, r.mode);
    const effortList = () => effortListFor(r.engine, curModel);
    const syncEffort = () => {
      const list = effortList();
      const keep = defaultEffortFor(r.engine, curModel, effort.value, r.effort);
      fill(effort, list.map((e) => h('option', { value: e, text: EFFORT_TEXT[e] })));
      effort.value = keep;
      effortRow.hidden = !hasEffort();
    };
    const effortRow = h('label', { class: 'field' }, h('span', { text: '思考强度' }), effort);
    const mainBox = h('input', { type: 'checkbox' });
    mainBox.checked = !!r.main;
    const mainRow = h('label', { class: 'field', style: { flexDirection: 'row', alignItems: 'center', gap: '8px' } }, mainBox, h('span', { text: `设为项目经理（${inMainApp('里')}跟你对话、给大家分配任务的就是它）` }));
    const note = h('p', { class: 'dlg-text', style: { fontSize: '12px', color: 'var(--ink3)' } });
    // 用不到职位上模型的项目经理同类职位：模型那一项只显示在哪里切换，不能编辑
    // 派出去跑的职位（工作方式不是「由主控直接处理」的）：说清用哪一家跑、改不改文件
    const syncModel = () => {
      const bg = r.mode !== 'self';
      const pmEng = mainEngine();
      const fixed = r.engine === pmEng && !bg && (mainBox.checked || MEETING_FIXED.has(r.id));
      model.hidden = fixed;
      modelHint.hidden = !fixed;
      mainRow.hidden = r.engine !== pmEng || bg;
      note.textContent = roleImpactNoteFor(r.engine, r.mode, r.id, mainBox.checked);
    };
    mainBox.addEventListener('change', syncModel);
    // 额度快用完时：自动交给谁顶班、先问我、不换；也能现在就让别家顶班或提前还回去。主控兼任的 Claude Code 职位换不了人，不显示
    const engineName = (e) => S.engines?.[e]?.label || e;
    const onLow = h('select');
    const coverInfo = h('small', { class: 'model-note' });
    const coverRow = h('div', { class: 'field' }, h('span', { text: '额度快用完时' }), onLow, coverInfo);
    // 手动选择按工具的显示顺序列，自动换人的优先级由设置决定。
    // 停用的工具不能新选；但职位已经保存的 onLow 如果是停用的那家，仍列出来标「（已停用）」并保持选中，免得保存时悄悄清掉
    const savedOnLow = isNew ? '' : r.onLow || '';
    const coverOrder = () => engineOrder.filter((e) => e !== r.engine);
    const coverTargets = () => coverOrder().filter((e) => !isEngineOff(e));
    const coverAct = (text, body) =>
      h('button', {
        class: 'link',
        type: 'button',
        text,
        onclick: async () => {
          try {
            S.covers = (await api('/api/cover', { method: 'POST', body: { role: r.id, ...body } })).covers;
            syncCover();
            sig = '';
            refresh();
          } catch (e) {
            err.textContent = friendlyErr(e);
          }
        },
      });
    const syncCover = () => {
      coverRow.hidden = r.mode === 'self';
      if (coverRow.hidden) return;
      const cur = onLow.dataset.touched ? onLow.value : savedOnLow;
      const opts = coverOrder()
        .filter((e) => !isEngineOff(e) || e === savedOnLow)
        .map((e) => {
          const off = isEngineOff(e);
          return h('option', {
            value: e,
            text: off ? `自动交给${standIn(e)}顶班（已停用）` : `自动交给${standIn(e)}顶班`,
            disabled: off,
            selected: cur === e,
          });
        });
      fill(
        onLow,
        h('option', { value: '', text: '先问我（放进「等你处理」，我来选谁顶班）' }),
        opts,
        h('option', { value: 'none', text: '不换，用到额度用完为止' }),
      );
      onLow.value = [...onLow.options].some((o) => o.value === cur) ? cur : '';
      const cov = !isNew && S.covers?.[r.id];
      if (cov) return fill(coverInfo, `现在由${standIn(cov.engine)}顶班，约 ${hhmm(cov.until)} 换回来。`, ' ', coverAct('现在就换回来', { off: true }));
      const low = S.lowQuota?.[r.engine];
      const now = !isNew && r.engine === startEngine ? coverTargets().flatMap((e) => [' ', coverAct(`由${standIn(e)}顶班`, { engine: e })]) : [];
      fill(
        coverInfo,
        `${engineName(r.engine)} 的 5 小时额度达到 ${S.warnAt ?? 85}% 时会先留交接，再按上方设置处理；额度恢复后自动换回。` +
          (low ? `现在已用 ${low.used}%。` : ''),
        ...now,
      );
    };
    onLow.addEventListener('change', () => (onLow.dataset.touched = '1'));
    const startEngine = r.engine;
    const syncEngine = () => {
      r.engine = engine.value;
      const pmEng = mainEngine();
      const rawModes = S.engines?.[r.engine]?.modes || ['self'];
      // 只有当前项目经理用的那家能选「由主控直接处理」（self），其余两家过滤掉
      const filtered = r.engine === pmEng ? rawModes : rawModes.filter((m) => m !== 'self');
      const modes = r.mode === 'self' && r.engine === pmEng && !filtered.includes('self') ? ['self', ...filtered] : filtered.length ? filtered : rawModes;
      fill(mode, modes.map((m) => h('option', { value: m, text: MODE_LABEL[m] || m })));
      if (!modes.includes(r.mode)) r.mode = modes[0];
      mode.value = r.mode;
      // 换了工具才换成那个工具的第一个模型；换回原来的工具时恢复职位上填的（哪怕不在列表里）
      const list = engineModels(r.engine);
      if (!list.some((m) => m.id === curModel)) curModel = r.engine === startEngine ? origModel : list[0]?.id || '';
      modelOwn.hidden = true;
      syncModels();
      syncModel();
      syncCover();
      paint();
    };
    engine.addEventListener('change', syncEngine);
    mode.addEventListener('change', () => {
      r.mode = mode.value;
      if (r.mode !== 'self') mainBox.checked = false;
      syncEffort();
      syncModel();
      syncCover();
    });
    const colorBox = h('div', { class: 'colors' });
    const drawColors = () =>
      fill(
        colorBox,
        COLORS.map((c) =>
          h('button', {
            type: 'button',
            class: c === r.color ? 'on' : '',
            style: { '--c': c },
            title: COLOR_NAME[c] || '',
            onclick: () => {
              r.color = c;
              drawColors();
              paint();
            },
          }),
        ),
      );
    drawColors();
    const libSkills = S.skills || [];
    const picked = new Set(r.skills || []);
    const skillBoxes = libSkills.map((s) => {
      const cb = h('input', { type: 'checkbox', value: s.id });
      cb.checked = picked.has(s.id);
      return h('label', { title: s.description ? `${s.name}：${s.description}` : s.name }, cb, h('b', { text: s.name }), h('span', { text: s.description || '' }));
    });
    const skillsBlock = h(
      'div',
      { class: 'role-skills' },
      h('div', { class: 'lbl' }, '技能', libSkills.length ? h('small', { text: '勾选的技能会在合适场景下自动使用' }) : null),
      libSkills.length
        ? h('div', { class: 'skill-pick' }, skillBoxes)
        : h('p', { class: 'role-skills-empty' }, h('span', { text: '技能库还是空的' }), h('button', { class: 'link', type: 'button', text: '打开技能目录', onclick: openSkillFolder })),
    );
    const err = h('p', { class: 'form-error' });

    let roleSaved = !isNew;
    const saveRole = async () => {
      r.name = name.value.trim();
      r.desc = desc.value.trim();
      // 模型那一项藏起来的（主控、会议席位的 Claude Code 职位）照旧用职位上原来的
      if (!model.hidden) r.model = modelSel.value === OWN ? modelOwn.value.trim() : modelSel.value;
      if (!model.hidden && !r.model) throw new Error('请选一个模型，或者在「自己填…」里写上模型名');
      r.mode = mode.value;
      if (hasEffort()) r.effort = effort.value;
      else delete r.effort;
      if (r.engine === mainEngine() && r.mode === 'self' && mainBox.checked) r.main = true;
      else delete r.main;
      const skills = skillBoxes.map((l) => l.querySelector('input')).filter((c) => c.checked).map((c) => c.value);
      if (skills.length) r.skills = skills;
      else delete r.skills;
      if (!coverRow.hidden && onLow.value) r.onLow = onLow.value;
      else delete r.onLow;
      if (!r.name) throw new Error('请填写职位名称');
      if (gone) throw new Error('职位表在别处改过了，刷新后再改');
      // 在打开弹窗时的那份表上改，带那份的版本
      let list = snap.roles.map((x) => ({ ...x }));
      if (r.main) list = list.map((x) => ({ ...x, main: false }));
      if (isNew && (!roleSaved || !list.some((x) => x.id === r.id))) list.push(r);
      else list = list.map((x) => (x.id === r.id ? r : x));
      const res = await saveRoleList(list, snap.version);
      // 存成功后，后台返回的表和版本来自同一次写入：接着存（重试、换头像）就以它为准
      snap = { roles: res.roles.map(clean), version: res.version };
      roleSaved = true;
    };
    // 换头像也带快照的版本（刚存完职位时就是那次写入的版本）；后台对不上同样拒绝
    const postAvatar = async (body) => {
      const res = await api(`/api/roles/${enc(r.id)}/avatar`, { method: 'POST', body: { ...body, version: snap.version } });
      snap = { roles: res.roles.map(clean), version: res.version };
    };
    const saveAvatar = async () => {
      if (av.reset || av.library || av.dataUrl) await postAvatar(av.reset ? { reset: true } : av.library ? { library: av.library } : { dataUrl: av.dataUrl, focus: av.focus });
      else if (!focusRow.hidden && av.focus !== role?.focus) await postAvatar({ focus: av.focus });
    };
    let docOnly = false;
    const save = async () => {
      if (saveButton.disabled) return;
      err.textContent = '';
      docInput.disabled = saveButton.disabled = docReset.disabled = true;
      try {
        if (!docOnly) {
          await saveRole();
          if (isNew) {
            await saveAvatar();
            docOnly = true;
          }
        }
        if (savedDoc !== null && docInput.value !== savedDoc) showDoc(await api(docUrl, { method: 'POST', body: { text: docInput.value } }));
        if (!isNew) await saveAvatar();
        // 保存期间点了取消、又打开了别的职位：弹框里已经是别人的表单，不能替它关掉（会丢它的草稿）
        if (form.contains(docInput)) $('roleDlg').close();
        toast(isNew ? `已新建「${r.name}」` : `已保存「${r.name}」`);
        sig = '';
        refresh();
      } catch (e) {
        const msg = friendlyErr(e);
        err.textContent = docOnly ? '职位已经建好了，职责说明没保存：' + msg : msg;
        if (docOnly && form.contains(docInput)) {
          saveButton.textContent = '保存说明';
          for (const group of form.querySelectorAll('.preview, .field, .role-skills')) {
            if (!group.contains(docInput)) group.inert = true;
          }
        }
      } finally {
        saveButton.disabled = docReset.disabled = false;
        docInput.disabled = savedDoc === null;
      }
    };
    const saveButton = h('button', { class: 'btn primary', type: 'button', text: isNew ? '新建' : '保存', onclick: save });
    const del = async () => {
      if (r.main) return (err.textContent = '项目经理不能删。先把别的同类职位设为项目经理。');
      if (!(await confirmDlg(`删除职位「${r.name}」？`, '任务图中分配给它的任务会保留，并显示为「原职位已删除」，请记得改派给其他职位。', '删除', true))) return;
      try {
        if (gone) throw new Error('职位表在别处改过了，刷新后再改');
        // 删的也是打开弹窗时那份表，带那份的版本（能不能删按那份表上的主控身份判断）
        await saveRoleList(snap.roles.filter((x) => x.id !== r.id), snap.version);
        $('roleDlg').close();
        toast(`已删除「${r.name}」`);
        sig = '';
        refresh();
      } catch (e) {
        err.textContent = friendlyErr(e);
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
        h('div', { class: 'row2' }, h('label', { class: 'field' }, h('span', { text: '职位名称' }), name), h('div', { class: 'field' }, h('span', { text: '工牌颜色' }), colorBox)),
        h('label', { class: 'field' }, h('span', { text: '职责' }), desc),
        h('div', { class: 'field role-doc' }, h('label', { for: 'roleDocText', text: '详细职责说明' }), docInput,
          h('div', { class: 'role-doc-note' }, docNote, docReset)),
        h('div', { class: 'row2' }, h('label', { class: 'field' }, h('span', { text: '使用工具' }), engine), h('label', { class: 'field' }, h('span', { text: '工作方式' }), mode)),
        h('div', { class: 'row2' }, h('div', { class: 'field' }, h('span', { text: '模型' }), model, modelHint), effortRow),
        coverRow,
        mainRow,
        note,
      ),
      skillsBlock,
      err,
      h(
        'div',
        { class: 'dlg-actions' },
        !isNew ? h('button', { class: 'btn danger', type: 'button', text: '删除职位', style: { marginRight: 'auto' }, onclick: del }) : null,
        h('button', { class: 'btn', type: 'button', text: '取消', 'data-close': '' }),
        saveButton,
      ),
    );
    form.onsubmit = (e) => {
      e.preventDefault();
      save();
    };
    syncEngine();
    $('roleDlg').showModal();
    if (!isNew) api(docUrl).then(showDoc).catch((e) => { docNote.textContent = '读取职责说明失败：' + friendlyErr(e); });
    // 模型列表还没拿到：拿到后把下拉框换成真的列表（对话框还开着、还是这个职位时）
    if (!catalog)
      loadCatalog().then(() => {
        if ($('roleDlg').open && form.contains(modelSel)) syncModels();
      });
    setTimeout(() => name.focus(), 40);
  }

  function invalidate() {
    sig = '';
  }

  window.teamSwitch?.init?.({
    loadCatalog,
    hasCatalog: () => !!catalog,
    engineModels,
    hasEffort: hasEffortFor,
    effortList: effortListFor,
    defaultEffort: defaultEffortFor,
    MODE_LABEL,
    roleImpactNote: roleImpactNoteFor,
    invalidate,
  });

  views.roles = { render, invalidate };
})();
