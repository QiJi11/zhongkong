'use strict';
// 决定记录页：按时间倒序列出小决定与大决定，支持搜索、按级别筛选、从通知直达高亮，以及大决定确认后撤回。
// 所有来自后台和文件的文字一律使用 textContent（h() 的 text），不拼 innerHTML。
(() => {
  const DAY = 86400000;
  const LEVEL_LABEL = { small: '小决定', big: '大决定' };
  const STATUS_LABEL = { active: '有效', reverted: '已撤回' };

  const st = {
    q: '',
    level: '', // '' | 'big' | 'small'
    items: null,
    err: null,
    loading: false,
    reverting: new Set(),
  };
  let loadSeq = 0;
  let searchTimer = null;
  let pendingFocus = null; // { id, flash }
  const ui = {};

  const pad = (n) => String(n).padStart(2, '0');
  const clock = (t) => {
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  function dayLabel(t) {
    const d = new Date(t);
    const a = new Date(t).setHours(0, 0, 0, 0);
    const b = new Date().setHours(0, 0, 0, 0);
    const diff = Math.round((a - b) / DAY);
    if (diff === 0) return '今天';
    if (diff === -1) return '昨天';
    const md = `${d.getMonth() + 1}月${d.getDate()}日`;
    return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}年${md}`;
  }
  const whenText = (t) => {
    const ms = typeof t === 'number' ? t : Date.parse(t || '');
    if (!Number.isFinite(ms)) return '';
    return dayLabel(ms) === '今天' ? clock(ms) : `${dayLabel(ms)} ${clock(ms)}`;
  };
  const fullTime = (t) => {
    const ms = typeof t === 'number' ? t : Date.parse(t || '');
    return Number.isFinite(ms) ? new Date(ms).toLocaleString('zh-CN') : '';
  };

  function buildBar() {
    const input = h('input', {
      id: 'decSearchInput',
      type: 'search',
      placeholder: '搜索决定内容、理由、项目、决定人、编号或提交号',
      autocomplete: 'off',
      value: st.q,
      oninput: (e) => {
        st.q = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => load(), 160);
      },
      onkeydown: (e) => {
        if (e.key === 'Enter') {
          clearTimeout(searchTimer);
          load();
        } else if (e.key === 'Escape' && st.q) {
          st.q = '';
          input.value = '';
          clearTimeout(searchTimer);
          load();
        }
      },
    });
    const levelBtns = [
      ['', '全部'],
      ['big', '大决定'],
      ['small', '小决定'],
    ].map(([val, label]) =>
      h('button', {
        type: 'button',
        'data-level': val,
        class: st.level === val ? 'on' : '',
        text: label,
        onclick: () => {
          if (st.level === val) return;
          st.level = val;
          syncBar();
          load();
        },
      }),
    );
    const count = h('span', { class: 'dec-count', text: '' });
    ui.input = input;
    ui.levelBtns = levelBtns;
    ui.count = count;

    fill(
      $('decBar'),
      h('label', { class: 'dec-search' }, icon('search'), input),
      h('div', { class: 'seg', role: 'group', 'aria-label': '按级别筛选' }, ...levelBtns),
      count,
    );
    fill(
      $('decActs'),
      h('button', {
        class: 'btn small',
        type: 'button',
        text: '刷新',
        onclick: () => load(),
      }),
    );
  }

  function syncBar() {
    if (ui.input && ui.input.value !== st.q) ui.input.value = st.q;
    for (const b of ui.levelBtns || []) b.classList.toggle('on', (b.dataset.level || '') === st.level);
    if (ui.count) {
      ui.count.textContent = Array.isArray(st.items) ? `共 ${st.items.length} 条` : '';
    }
  }

  async function doRevert(d) {
    const isMerge = d.kind === 'merge' || !!d.commit;
    const desc = isMerge
      ? `「${d.what}」\n会在主目录撤回这次合并并生成新提交（不改写历史）；如果遇到冲突会自动退回，不会弄乱主目录。`
      : `「${d.what}」\n会把这项决定标为已撤回，并通知发起这项决定的对话。`;
    const ok = await confirmDlg('撤回这项大决定？', desc, '确认撤回', true);
    if (!ok) return;
    st.reverting.add(d.id);
    render();
    try {
      const res = await api(`/api/decisions/${enc(d.id)}/revert`, { method: 'POST' });
      toast(res.message || '已撤回');
      await load();
      refresh();
    } catch (e) {
      toast(e.message, true);
    } finally {
      st.reverting.delete(d.id);
      render();
    }
  }

  function decisionRow(d) {
    const ts = Number.isFinite(d.t) ? d.t : Date.parse(d.at || '');
    const reverted = d.status === 'reverted';
    const busy = st.reverting.has(d.id);
    const refs = [h('span', {}, '编号 ', h('code', { text: d.id }))];
    if (d.job) {
      refs.push(
        h(
          'span',
          {},
          '外派任务 ',
          h('button', {
            class: 'link mono',
            type: 'button',
            text: d.job,
            title: '查看这项外派任务',
            onclick: () => openJob(d.job),
          }),
        ),
      );
    }
    if (d.commit) refs.push(h('span', { title: d.commit }, '合并提交 ', h('code', { text: d.commit.slice(0, 7) })));
    if (d.revertPoint) refs.push(h('span', { title: d.revertPoint }, '撤回点 ', h('code', { text: d.revertPoint.slice(0, 7) })));
    if (d.revertCommit) refs.push(h('span', { title: d.revertCommit }, '撤回提交 ', h('code', { text: d.revertCommit.slice(0, 7) })));

    const actBtn =
      d.level === 'big' && !reverted
        ? h('button', {
            class: 'btn small danger',
            type: 'button',
            disabled: busy,
            text: busy ? '撤回中…' : '撤回',
            title: '撤回这项大决定',
            onclick: () => doRevert(d),
          })
        : null;

    return h(
      'li',
      {
        class: `dec-row lv-${d.level || 'small'}${reverted ? ' is-reverted' : ''}`,
        'data-id': d.id,
      },
      h('span', { class: 'dec-time', text: Number.isFinite(ts) ? clock(ts) : '', title: fullTime(ts) }),
      h(
        'div',
        { class: 'dec-main' },
        h(
          'div',
          { class: 'dec-meta' },
          h('span', { class: `dec-badge lv-${d.level || 'small'}`, text: LEVEL_LABEL[d.level] || d.level }),
          h('span', { class: 'tag', text: d.project || '未归属项目' }),
          h('span', { class: 'dec-who', text: d.who || mainRole()?.name || '项目经理' }),
          h('span', { class: `dec-badge st-${d.status || 'active'}`, text: STATUS_LABEL[d.status] || d.status }),
          reverted && d.revertedAt ? h('span', { class: 'dec-rev-at', text: `${whenText(d.revertedAt)} 撤回`, title: fullTime(d.revertedAt) }) : null,
        ),
        h('div', { class: 'dec-what', text: d.what || '' }),
        d.why ? h('div', { class: 'dec-why', text: `理由：${d.why}` }) : null,
        h('div', { class: 'dec-refs' }, ...refs),
      ),
      h('div', { class: 'dec-acts' }, actBtn),
    );
  }

  function render() {
    if (page !== 'decisions') return;
    syncBar();
    const body = $('decBody');
    body.classList.toggle('loading', st.loading && Array.isArray(st.items));
    if (st.err && !Array.isArray(st.items)) {
      fill(
        body,
        h(
          'div',
          { class: 'dec-empty' },
          h('b', { text: '读取决定记录失败' }),
          h('span', { text: st.err }),
          h('button', { class: 'btn small', type: 'button', text: '重试', onclick: () => load() }),
        ),
      );
      return;
    }
    if (!Array.isArray(st.items)) {
      fill(body, h('div', { class: 'dec-empty', text: '读取中…' }));
      return;
    }
    if (!st.items.length) {
      const filtering = !!(st.q.trim() || st.level);
      fill(
        body,
        h(
          'div',
          { class: 'dec-empty' },
          h('b', { text: filtering ? '没有匹配的决定记录' : '还没有决定记录' }),
          h('span', {
            text: filtering
              ? '换个关键词试试，或切回「全部」查看。'
              : '主控对话记下的小决定、大决定，以及采纳合并记录都会集中显示在这里。',
          }),
        ),
      );
      return;
    }
    // 按天分组，保持后台返回的倒序
    const nodes = [];
    let curDay = null;
    let curList = null;
    for (const d of st.items) {
      const ts = Number.isFinite(d.t) ? d.t : Date.parse(d.at || '');
      const day = Number.isFinite(ts) ? dayLabel(ts) : '更早';
      if (day !== curDay) {
        curDay = day;
        nodes.push(h('div', { class: 'dec-day', text: day }));
        curList = h('ul', { class: 'dec-list' });
        nodes.push(curList);
      }
      curList.append(decisionRow(d));
    }
    fill(body, nodes);
  }

  function applyFocus() {
    if (!pendingFocus || page !== 'decisions') return;
    const { id, flash } = pendingFocus;
    pendingFocus = null;
    const row = $('decBody').querySelector(`[data-id="${CSS.escape(id)}"]`);
    if (!row) {
      toast('找不到这条决定记录', true);
      return;
    }
    row.scrollIntoView({ block: 'center' });
    if (flash) flashTarget(row);
  }

  async function load() {
    const seq = ++loadSeq;
    st.loading = true;
    st.err = null;
    render();
    const params = new URLSearchParams();
    if (st.q.trim()) params.set('q', st.q.trim());
    if (st.level) params.set('level', st.level);
    const qs = params.toString();
    try {
      const d = await api('/api/decisions' + (qs ? '?' + qs : ''));
      if (seq !== loadSeq) return;
      st.items = d.items || [];
      st.loading = false;
      render();
      applyFocus();
    } catch (e) {
      if (seq !== loadSeq) return;
      st.loading = false;
      st.err = e.message;
      render();
    }
  }

  function enter() {
    syncBar();
    return load();
  }

  function reload() {
    if (page === 'decisions') return load();
  }

  async function open(id, { flash = false } = {}) {
    if (id) {
      st.q = '';
      st.level = '';
      pendingFocus = { id, flash };
    }
    if (page !== 'decisions') {
      showPage('decisions');
    } else {
      await load();
    }
  }

  $('decisionsBtn').addEventListener('click', () => showPage('decisions'));
  buildBar();
  views.decisions = { enter, open, reload };
})();
