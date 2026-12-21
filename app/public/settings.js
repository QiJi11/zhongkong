'use strict';
// 设置弹窗，顶上两个分页：
// 「偏好设置」——通知、免打扰、额度、换人顺序、忽略的项目文件夹、调研网站、提醒间隔与只读默认模型；
// 「系统检查」——检查清单、各项目的对话容量（读和画都在 history.js 的 systemCheck）。
// 所有来自后台和用户的文字一律用 textContent（h() 的 text），不拼 innerHTML。
(() => {
  const FIELDS = [
    'notify.mac',
    'notify.jobs',
    'notify.claudeDone',
    'notify.quiet.enabled',
    'notify.quiet.from',
    'notify.quiet.to',
    'sidebar.enabled',
    'failover.warnAt',
    'failover.enabled',
    'failover.cooldownMin',
    'failover.order',
    'failover.writeOrder',
    'pause.threshold',
    'projects.ignore',
    'research.webFetchDomains',
    'watchdog.mainSilentMin',
    'watchdog.jobSilentMin',
    'watchdog.permissionRemindMin',
  ];

  const isEngineOff = (e) => (window.teamSwitch ? window.teamSwitch.isEngineOff(e) : !!S.enginesOff?.[e] || S.pauses?.[e]?.window === 'off');
  const TABS = [
    ['prefs', '偏好设置'],
    ['check', '系统检查'],
  ];

  let tab = 'prefs'; // 开着哪个分页
  let orig = null;
  let defaults = null;
  let draft = null;
  let saving = false;
  let loadSeq = 0;

  function clone(v) {
    return JSON.parse(JSON.stringify(v));
  }

  function getPath(obj, dot) {
    let cur = obj;
    for (const seg of dot.split('.')) {
      if (!cur || typeof cur !== 'object') return undefined;
      cur = cur[seg];
    }
    return cur;
  }

  function setPath(obj, dot, val) {
    const segs = dot.split('.');
    let cur = obj;
    for (let i = 0; i < segs.length - 1; i++) {
      if (!cur[segs[i]] || typeof cur[segs[i]] !== 'object') cur[segs[i]] = {};
      cur = cur[segs[i]];
    }
    cur[segs[segs.length - 1]] = Array.isArray(val) ? [...val] : val;
  }

  function sameVal(a, b) {
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i]);
    }
    return a === b;
  }

  function parseNumRaw(raw) {
    const s = String(raw ?? '').trim();
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : s;
  }

  function computeDiff() {
    const diff = {};
    if (!orig || !draft) return diff;
    for (const key of FIELDS) {
      const a = getPath(draft, key);
      const b = getPath(orig, key);
      if (!sameVal(a, b)) diff[key] = Array.isArray(a) ? [...a] : a;
    }
    return diff;
  }

  function quietSummaryText() {
    const from = String(getPath(draft, 'notify.quiet.from') || '');
    const to = String(getPath(draft, 'notify.quiet.to') || '');
    const enabled = !!getPath(draft, 'notify.quiet.enabled');
    const re = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
    if (!re.test(from) || !re.test(to)) return { text: '请选择完整的时间', bad: enabled };
    if (from === to) return { text: '开始时间和结束时间不能相同', bad: enabled };
    if (from > to) return { text: `跨午夜：当天 ${from} 到次日 ${to}`, bad: false };
    return { text: `当天 ${from} 到 ${to}`, bad: false };
  }

  function setError(msg, field = null) {
    const errEl = $('settingsError');
    if (errEl) errEl.textContent = msg || '';
    const body = $('settingsBody');
    if (!body) return;
    body.querySelectorAll('.is-invalid').forEach((el) => el.classList.remove('is-invalid'));
    if (field) {
      const target = body.querySelector(`[data-field="${CSS.escape(field)}"]`);
      if (target) {
        target.classList.add('is-invalid');
        target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        target.focus?.();
      }
    }
  }

  function updateDirtyBadge() {
    const badge = $('settingsDirty');
    if (!badge) return;
    badge.hidden = Object.keys(computeDiff()).length === 0;
  }

  function switchRow(field, label, hint, { first = false, onToggle } = {}) {
    const input = h('input', {
      type: 'checkbox',
      'data-field': field,
      'aria-label': label,
      onchange: (e) => {
        setPath(draft, field, e.target.checked);
        setError('');
        updateDirtyBadge();
        onToggle?.(e.target.checked);
      },
    });
    input.checked = !!getPath(draft, field);
    return h(
      'div',
      { class: 'st-row' + (first ? ' first' : ''), 'data-row': field },
      h('div', { class: 'st-info' }, h('span', { class: 'st-label', text: label }), h('span', { class: 'st-hint', text: hint })),
      h('label', { class: 'st-switch' }, input, h('span', { class: 'st-track', 'aria-hidden': 'true' })),
    );
  }

  function pctRow(field, label, hint, { first = false } = {}) {
    const cur = getPath(draft, field);
    const numVal = typeof cur === 'number' && Number.isFinite(cur) ? cur : 0;
    const unitEl = h('span', { class: 'st-unit' });
    const updateUnit = (val) => {
      if (val === 0) {
        unitEl.textContent = '已关闭';
        unitEl.className = 'st-unit off';
      } else if (typeof val === 'number' && Number.isInteger(val) && val > 0 && val <= 100) {
        unitEl.textContent = `${val}%`;
        unitEl.className = 'st-unit';
      } else {
        unitEl.textContent = '请填 0–100';
        unitEl.className = 'st-unit bad';
      }
    };
    updateUnit(cur);

    const range = h('input', {
      type: 'range',
      min: '0',
      max: '100',
      step: '1',
      value: String(Math.max(0, Math.min(100, Math.round(numVal)))),
      'aria-label': `${label}滑块`,
      oninput: (e) => {
        const n = Number(e.target.value);
        num.value = String(n);
        setPath(draft, field, n);
        updateUnit(n);
        setError('');
        updateDirtyBadge();
      },
    });

    const num = h('input', {
      type: 'number',
      class: 'st-num',
      min: '0',
      max: '100',
      step: '1',
      value: cur == null ? '' : String(cur),
      'data-field': field,
      'aria-label': label,
      oninput: (e) => {
        const parsed = parseNumRaw(e.target.value);
        setPath(draft, field, parsed);
        if (typeof parsed === 'number' && Number.isFinite(parsed)) {
          range.value = String(Math.max(0, Math.min(100, Math.round(parsed))));
        }
        updateUnit(parsed);
        setError('');
        updateDirtyBadge();
      },
    });

    return h(
      'div',
      { class: 'st-row st-row-col' + (first ? ' first' : '') },
      h('div', { class: 'st-info' }, h('span', { class: 'st-label', text: label }), h('span', { class: 'st-hint', text: hint })),
      h('div', { class: 'st-range-ctl' }, range, h('div', { class: 'st-num-wrap' }, num, unitEl)),
    );
  }

  function minutesRow(field, label, hint, { min = 1, max = 1440, first = false } = {}) {
    const cur = getPath(draft, field);
    const num = h('input', {
      type: 'number',
      class: 'st-num',
      min: String(min),
      max: String(max),
      step: '1',
      value: cur == null ? '' : String(cur),
      'data-field': field,
      'aria-label': label,
      oninput: (e) => {
        setPath(draft, field, parseNumRaw(e.target.value));
        setError('');
        updateDirtyBadge();
      },
    });
    return h(
      'div',
      { class: 'st-row' + (first ? ' first' : '') },
      h('div', { class: 'st-info' }, h('span', { class: 'st-label', text: label }), h('span', { class: 'st-hint', text: hint })),
      h('div', { class: 'st-num-wrap' }, num, h('span', { class: 'st-unit', text: '分钟' })),
    );
  }

  function orderCard(field, title, sub) {
    const ul = h('ul', { class: 'st-order-list', 'data-field': field });
    function drawList(focusIdx = null, focusDir = null) {
      const list = getPath(draft, field) || [];
      fill(
        ul,
        list.map((eng, i) => {
          const off = isEngineOff(eng);
          const name = ENGINE_NAME[eng] || eng;
          const upBtn = h('button', {
            type: 'button',
            class: 'st-move',
            text: '↑',
            title: '上移一位',
            'aria-label': `将${name}上移一位`,
            disabled: i === 0,
            onclick: () => {
              if (i <= 0) return;
              const next = [...list];
              [next[i - 1], next[i]] = [next[i], next[i - 1]];
              setPath(draft, field, next);
              setError('');
              updateDirtyBadge();
              drawList(i - 1, 'up');
            },
          });
          const downBtn = h('button', {
            type: 'button',
            class: 'st-move',
            text: '↓',
            title: '下移一位',
            'aria-label': `将${name}下移一位`,
            disabled: i === list.length - 1,
            onclick: () => {
              if (i >= list.length - 1) return;
              const next = [...list];
              [next[i], next[i + 1]] = [next[i + 1], next[i]];
              setPath(draft, field, next);
              setError('');
              updateDirtyBadge();
              drawList(i + 1, 'down');
            },
          });
          if (focusIdx === i) {
            setTimeout(() => (focusDir === 'up' ? (upBtn.disabled ? downBtn : upBtn) : downBtn.disabled ? upBtn : downBtn).focus(), 0);
          }
          return h(
            'li',
            { class: 'st-order-item' + (off ? ' off' : '') },
            h('span', { class: 'st-rank', text: String(i + 1) }),
            h('span', { class: 'st-edot', style: { '--eng': ENGINE_COLOR[eng] || 'var(--ink3)' } }),
            h('span', { class: 'st-ename', text: name }),
            off ? h('span', { class: 'tag off', text: '已停用', title: '这家工具目前已在「团队」页停用，启用后会按这个顺序顶上' }) : null,
            h('span', { class: 'st-order-acts' }, upBtn, downBtn),
          );
        }),
      );
    }
    drawList();
    return h(
      'div',
      { class: 'st-order-card' },
      h('div', { class: 'st-order-title', text: title }),
      h('div', { class: 'st-order-sub', text: sub }),
      ul,
    );
  }

  function buildListSection(field, { title, description, placeholder, empty }) {
    const folders = field === 'projects.ignore';
    const listEl = h('ul', { class: 'st-ignore-list', 'data-field': field });
    const input = h('input', {
      type: 'text',
      class: 'st-ignore-input',
      placeholder,
      'aria-label': title,
      autocomplete: 'off',
      spellcheck: 'false',
      onkeydown: (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addEntry(input.value);
        }
      },
    });

    function drawList() {
      const items = getPath(draft, field) || [];
      if (!items.length) {
        fill(listEl, h('li', { class: 'st-ignore-empty', text: empty }));
        return;
      }
      fill(
        listEl,
        items.map((item, idx) =>
          h(
            'li',
            { class: 'st-ignore-item' },
            h('span', { class: 'st-ignore-name', text: item, title: item }),
            h('button', {
              type: 'button',
              class: 'btn small danger',
              text: '移除',
              'aria-label': `移除 ${item}`,
              onclick: () => {
                const next = items.filter((_, i) => i !== idx);
                setPath(draft, field, next);
                setError('');
                updateDirtyBadge();
                drawList();
              },
            }),
          ),
        ),
      );
    }

    function addEntry(raw) {
      const s = String(raw || '').trim();
      if (!s) return;
      const cur = getPath(draft, field) || [];
      if (folders ? cur.includes(s) : cur.some((host) => host.toLowerCase() === s.toLowerCase())) {
        toast(folders ? '这个文件夹已经在忽略名单里了' : '这个域名已经在名单里了');
        input.value = '';
        return;
      }
      setPath(draft, field, [...cur, s]);
      input.value = '';
      setError('');
      updateDirtyBadge();
      drawList();
    }

    const pickBtn = folders ? h('button', {
      type: 'button',
      class: 'btn',
      text: '选择文件夹…',
      onclick: async () => {
        pickBtn.disabled = true;
        pickBtn.textContent = '正在选择…';
        setError('');
        try {
          const r = await api('/api/pick-folder', { method: 'POST', body: { purpose: 'ignore' } });
          if (r.cancelled) return;
          if (r.error) return setError(r.error, field);
          if (r.path) addEntry(r.path);
        } catch (err) {
          setError(err.message, field);
        } finally {
          pickBtn.disabled = false;
          pickBtn.textContent = '选择文件夹…';
        }
      },
    }) : null;

    drawList();
    return h(
      'section',
      { class: 'st-sec' },
      h(
        'div',
        { class: 'st-sec-head' },
        h('h4', { text: title }),
        h('p', { class: 'st-sec-desc', text: description }),
      ),
      h(
        'div',
        { class: 'st-ignore-add' },
        input,
        h('button', { type: 'button', class: 'btn', text: '添加', onclick: () => addEntry(input.value) }),
        pickBtn,
      ),
      listEl,
    );
  }

  function buildReadOnlyModels() {
    const m = S.models || {};
    const main = mainRole();
    return h(
      'section',
      { class: 'st-sec st-sec-readonly' },
      h(
        'div',
        { class: 'st-sec-head' },
        h('h4', { text: '默认模型（只读）' }),
        h('p', { class: 'st-sec-desc', text: `以下为未指定职位时的默认模型。各职位的模型可在「团队」页单独修改；主控用的模型${inMainApp('中')}切换。` }),
      ),
      h(
        'dl',
        { class: 'settings-list' },
        h('dt', { text: '主控' }),
        h('dd', { text: `${main?.name || ''} · ${inMainApp('中')}切换` }),
        h('dt', { text: '写代码' }),
        h('dd', { text: prettyModel(m.codexWrite) }),
        h('dt', { text: '审查' }),
        h('dd', { text: prettyModel(m.codexReview) }),
        h('dt', { text: '方案与文案（Antigravity）' }),
        h('dd', { text: prettyModel(m.gemini) }),
        h('dt', { text: '语言' }),
        h('dd', { text: '中文' }),
      ),
    );
  }

  // 免打扰的时间：时、分两个下拉框，固定 24 小时制（浏览器自带的时间框跟着电脑的地区走，会显示成 AM、PM）
  function clockPick(field, label, fallback, onChange) {
    const pad = (n) => String(n).padStart(2, '0');
    const [hh, mm] = String(getPath(draft, field) || fallback).split(':');
    const pick = (count, cur, unit, attrs) => {
      const sel = h('select', { class: 'st-time-input', 'aria-label': `${label}（${unit}）`, onchange: () => save(), ...attrs }, Array.from({ length: count }, (_, i) => h('option', { value: pad(i), text: pad(i) })));
      sel.value = cur;
      return sel;
    };
    // 保存出错时 setError 按 data-field 找到「时」这个框
    const hour = pick(24, hh, '时', { 'data-field': field });
    const minute = pick(60, mm, '分');
    const save = () => {
      setPath(draft, field, `${hour.value}:${minute.value}`);
      onChange();
    };
    return h('span', { class: 'st-clock' }, hour, h('span', { 'aria-hidden': 'true', text: ':' }), minute);
  }

  function renderForm() {
    const jobsRow = switchRow('notify.jobs', '外派任务做完通知', '团队成员做完一项外派任务后弹出系统通知提醒。');
    const doneRow = switchRow('notify.claudeDone', '主控回复完成通知', `主控${inMainApp('里')}每答完一轮都弹一次通知，嫌吵可以关掉。`);
    const syncNotifyDim = (macOn) => {
      jobsRow.classList.toggle('dim', !macOn);
      doneRow.classList.toggle('dim', !macOn);
    };
    const macRow = switchRow('notify.mac', '系统通知总开关', `打开后，有需要你拍板、外派任务完成或出现异常时会在${IS_WIN ? '右下角' : '右上角'}弹通知。`, {
      first: true,
      onToggle: syncNotifyDim,
    });
    syncNotifyDim(!!getPath(draft, 'notify.mac'));

    const quietNote = h('span', { class: 'st-time-note' });
    const updateQuietNote = () => {
      const info = quietSummaryText();
      quietNote.textContent = info.text;
      quietNote.className = 'st-time-note' + (info.bad ? ' bad' : '');
    };
    const quietChanged = () => {
      updateQuietNote();
      setError('');
      updateDirtyBadge();
    };
    const quietRangeRow = h(
      'div',
      { class: 'st-row st-row-col' },
      h(
        'div',
        { class: 'st-time-bar' },
        h('div', { class: 'st-time-field' }, h('span', { text: '开始' }), clockPick('notify.quiet.from', '免打扰开始时间', '22:00', quietChanged)),
        h('span', { class: 'st-hint', text: '到' }),
        h('div', { class: 'st-time-field' }, h('span', { text: '结束' }), clockPick('notify.quiet.to', '免打扰结束时间', '08:00', quietChanged)),
        quietNote,
      ),
    );
    const syncQuietDim = (on) => {
      quietRangeRow.classList.toggle('dim', !on);
      updateQuietNote();
    };
    const quietSwitchRow = switchRow('notify.quiet.enabled', '开启免打扰时段', '时段内不弹系统通知，待处理照常进入列表；结束后补发一条汇总提醒，点开进总览。', {
      first: true,
      onToggle: syncQuietDim,
    });
    syncQuietDim(!!getPath(draft, 'notify.quiet.enabled'));

    const saveBtn = h('button', { type: 'submit', class: 'btn primary', id: 'settingsSaveBtn', text: '保存' });

    const form = h(
      'form',
      {
        class: 'st-form',
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          if (saving) return;
          const diff = computeDiff();
          const keys = Object.keys(diff);
          if (!keys.length) {
            $('settingsDlg').close();
            toast('设置没有改动');
            return;
          }
          saving = true;
          saveBtn.disabled = true;
          saveBtn.textContent = '保存中…';
          setError('');
          try {
            const res = await api('/api/config', { method: 'POST', body: diff });
            orig = clone(res.config);
            draft = clone(res.config);
            $('settingsDlg').close();
            toast('sidebar.enabled' in diff ? '设置已保存（侧边栏开关需重开中控软件后生效）' : '设置已保存');
            refresh();
          } catch (err) {
            setError(err.message, err.data?.field || null);
          } finally {
            saving = false;
            saveBtn.disabled = false;
            saveBtn.textContent = '保存';
          }
        },
      },
      h(
        'div',
        { class: 'st-body' },
        h(
          'section',
          { class: 'st-sec' },
          h('div', { class: 'st-sec-head' }, h('h4', { text: '通知' })),
          macRow,
          jobsRow,
          doneRow,
          switchRow('sidebar.enabled', '屏幕边缘侧边栏', '在中控软件里贴屏幕右边缘显示侧边栏，改动后重开中控软件生效。'),
        ),
        h(
          'section',
          { class: 'st-sec' },
          h('div', { class: 'st-sec-head' }, h('h4', { text: '免打扰' })),
          quietSwitchRow,
          quietRangeRow,
        ),
        h(
          'section',
          { class: 'st-sec' },
          h('div', { class: 'st-sec-head' }, h('h4', { text: '额度' })),
          pctRow('failover.warnAt', '快用完预警线', '5 小时额度用到这个比例时提前提醒留交接、安排顶班；设成 0 为关闭。', { first: true }),
          pctRow('pause.threshold', '暂停派活线', '5 小时或 7 天额度达到这个比例时暂停给这家派新活；设成 0 为关闭。'),
          switchRow('failover.enabled', '额度用完自动换人', '某一家额度用完或被限流时，自动换下一家接着做（写代码会沿用同一个隔离副本）。'),
          minutesRow('failover.cooldownMin', '额度用完暂停时长', '报错里没写多久恢复时，默认暂停派给这一家多久（5～600 分钟）。', { min: 5, max: 600 }),
        ),
        h(
          'section',
          { class: 'st-sec' },
          h(
            'div',
            { class: 'st-sec-head' },
            h('h4', { text: '换人顺序' }),
            h('p', { class: 'st-sec-desc', text: '某一家额度用完或暂停时，按从上到下的顺序找下一家顶上。停用的工具已标出，仍可调整顺序。' }),
          ),
          h(
            'div',
            { class: 'st-order-grid' },
            orderCard('failover.order', '只读的活', '审查、调研、方案、文案等'),
            orderCard('failover.writeOrder', '写代码的活', '在同一个隔离副本里接着改'),
          ),
        ),
        buildListSection('projects.ignore', {
          title: '忽略的项目文件夹', description: '不希望自动接入中控的文件夹名单。可以直接输入文件夹名，也可以从电脑里选择。',
          placeholder: '输入文件夹名（或完整路径），回车添加', empty: '当前没有忽略任何文件夹',
        }),
        buildListSection('research.webFetchDomains', {
          title: '调研能打开的网站', description: '使用 Claude Code 的只读职位可打开这些网站读全文；其他网站只能搜索、看摘要。别加谁都能建站的域名（比如 github.io）。',
          placeholder: '输入域名（如 docs.github.com），回车添加', empty: '名单为空，只能搜索、看摘要',
        }),
        h(
          'section',
          { class: 'st-sec' },
          h(
            'div',
            { class: 'st-sec-head' },
            h('h4', { text: '提醒间隔' }),
            h('p', { class: 'st-sec-desc', text: '长时间没有动静或一直在等操作时，超过多少分钟发一次提醒。' }),
          ),
          minutesRow('watchdog.mainSilentMin', '主控无动静提醒', '主控干活中途超过这么久没动静，提醒你可能已卡住。', { first: true }),
          minutesRow('watchdog.jobSilentMin', '外派任务无动静提醒', '外派任务超过这么久没输出，自动停止并重试，仍不行再提醒。'),
          minutesRow('watchdog.permissionRemindMin', '等待批准再提醒', `主控${inMainApp('里')}等你批准超过这么久，再提醒一次。`),
        ),
        buildReadOnlyModels(),
        window.onboarding?.settingsSection?.(leave) || null,
      ),
      h(
        'div',
        { class: 'st-foot' },
        h('p', { class: 'form-error', id: 'settingsError' }),
        h(
          'div',
          { class: 'st-foot-row' },
          h('button', {
            type: 'button',
            class: 'btn',
            text: '恢复默认',
            onclick: () => {
              if (!defaults || saving) return;
              draft = clone(defaults);
              renderForm();
              updateDirtyBadge();
              toast('已填入默认设置，点「保存」后生效');
            },
          }),
          h(
            'div',
            { class: 'st-foot-right' },
            h('button', { type: 'button', class: 'btn', text: '取消', 'data-close': '' }),
            saveBtn,
          ),
        ),
      ),
    );
    fill($('settingsPrefs'), form);
    updateDirtyBadge();
  }

  function renderLoadError(msg) {
    fill(
      $('settingsPrefs'),
      h(
        'div',
        { class: 'st-state' },
        h('span', { text: `读取设置失败：${msg}` }),
        h('button', { type: 'button', class: 'btn small', text: '重试', onclick: () => openSettings() }),
      ),
    );
  }

  // 弹窗的架子：标题行两个分页共用，下面两块一显一藏（换分页不重画偏好设置，没保存的改动都还在）
  function renderFrame() {
    fill(
      $('settingsBody'),
      h(
        'div',
        { class: 'st-head' },
        h('h3', { text: '设置' }),
        h(
          'div',
          { class: 'seg', role: 'tablist', 'aria-label': '设置' },
          TABS.map(([key, label]) =>
            h('button', { role: 'tab', type: 'button', 'data-st': key, onclick: () => showTab(key) }, label, key === 'check' ? h('span', { class: 'side-dot', id: 'settingsCheckDot', hidden: true }) : null),
          ),
        ),
        h('span', { class: 'st-dirty', id: 'settingsDirty', text: '未保存', hidden: true }),
        h('button', { class: 'btn small', type: 'button', text: '关闭', 'data-close': '' }),
      ),
      h('div', { class: 'st-pane', id: 'settingsPrefs' }, h('div', { class: 'st-state', text: '读取设置中…' })),
      h('div', { class: 'st-pane st-body', id: 'settingsCheck', hidden: true }),
    );
  }

  function showTab(key) {
    tab = key === 'check' ? 'check' : 'prefs';
    $('settingsPrefs').hidden = tab !== 'prefs';
    $('settingsCheck').hidden = tab !== 'check';
    for (const b of $('settingsBody').querySelectorAll('[data-st]')) {
      const on = b.dataset.st === tab;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    }
    syncDot();
    // 每次点开都重新检查一遍
    if (tab === 'check') views.history.systemCheck($('settingsCheck'), leave);
  }

  // 查出问题时，「系统检查」这一格也挂上红点（和左栏「设置」上的看同一份 S.health）
  function syncDot() {
    $('settingsCheckDot').hidden = !S.health?.length;
  }

  // 偏好设置改过、还没保存（包括填了还没点「添加」的文件夹、域名）
  function dirty() {
    return Object.keys(computeDiff()).length > 0 || [...$('settingsBody').querySelectorAll('.st-ignore-input')].some((el) => el.value.trim());
  }

  // 在「系统检查」里点外派任务、要去「记录」页时先关掉设置；偏好设置还有没保存的改动就先问一句，不想离开返回 false
  async function leave() {
    if (dirty() && !(await confirmDlg('离开设置？', '「偏好设置」里有没保存的改动，离开后会丢掉。', '不保存，离开', true))) return false;
    $('settingsDlg').close();
    return true;
  }

  // which：打开后停在哪个分页，默认「偏好设置」
  async function openSettings(which = 'prefs') {
    const seq = ++loadSeq;
    const dlg = $('settingsDlg');
    orig = defaults = draft = null;
    renderFrame();
    showTab(which);
    if (!dlg.open) dlg.showModal();
    try {
      const data = await api('/api/config');
      if (seq !== loadSeq || !dlg.open) return;
      orig = clone(data.config);
      defaults = clone(data.defaults);
      draft = clone(data.config);
      renderForm();
    } catch (err) {
      if (seq !== loadSeq || !dlg.open) return;
      renderLoadError(err.message);
    }
  }

  $('settingsBtn').addEventListener('click', () => openSettings());
  window.openSettings = openSettings;
  // snapshot、restore：中控后台重启、页面重新载入时，记下并放回开着的分页（app.js 的 saveForReload）；
  // dirty：有没保存的改动就先不自动重新载入（hasUnsavedInput）；update：每 2 秒的刷新后调
  views.settings = {
    snapshot: () => ($('settingsDlg').open ? { tab } : null),
    restore: (saved) => openSettings(saved?.tab),
    dirty,
    update() {
      if (!$('settingsDlg').open) return;
      syncDot();
      if (tab === 'check') views.history.systemSync();
    },
  };
})();
