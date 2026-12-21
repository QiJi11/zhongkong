'use strict';
// 切换项目经理用哪家：右栏额度切换入口与徽标、快没额度顶栏提醒、两步切换窗口、命令面板项。
// 没有 S.main 时整块不出现，页面照旧能用；所有来自后台与文件的文字一律用 textContent（h() 的 text），不拼 innerHTML。
(() => {
  const ENGINES = ['claude', 'codex', 'gemini'];
  const DISMISS_PREFIX = 'zk.mainSwitch.dismiss.';
  const pad2 = (n) => String(n).padStart(2, '0');

  const st = {
    lastBannerSig: null,
    step: 'confirm', // 'confirm' | 'done' | 'unavailable'
    target: null,
    fromEngine: null,
    pickable: false,
    switching: false,
    opening: false,
    switchSeq: 0,
    openSeq: 0,
    switchErr: '',
    switchRes: null,
    openRes: null, // { ok, how, prompt, copy, copied, copyFailed, needTrust, error, url }
    returnFocus: null,
  };

  function mainData() {
    return S && S.main && typeof S.main === 'object' && S.main.engine ? S.main : null;
  }

  function hasMain() {
    return !!mainData();
  }

  function engineName(eng) {
    return ENGINE_NAME[eng] || eng || '';
  }

  function optionOf(eng, main = mainData()) {
    if (!main || !Array.isArray(main.options)) return null;
    return main.options.find((o) => o && o.engine === eng) || null;
  }

  function isOff(eng, opt) {
    if (opt?.off) return true;
    return S.pauses?.[eng]?.window === 'off' || !!S.enginesOff?.[eng];
  }

  function unavailableReason(eng, opt) {
    const state = opt?.state;
    if (state === 'missing') return '没装';
    if (state === 'signed-out') return '没登录';
    const setupAuto = S.enginesOff?.[eng]?.auto;
    if (setupAuto === 'missing') return '没装';
    if (setupAuto === 'signed-out') return '没登录';
    const lack = window.onboarding?.engineStatus?.(eng);
    if (lack?.state === 'missing') return '没装';
    if (lack?.state === 'signed-out') return '没登录';
    if (isOff(eng, opt)) return '已停用';
    return '';
  }

  function canSwitchTo(eng, main = mainData()) {
    if (!main || !eng || eng === main.engine) return false;
    const opt = optionOf(eng, main);
    return !unavailableReason(eng, opt);
  }

  function formatResetAt(ts, now = Date.now()) {
    if (!Number.isFinite(ts) || ts <= 0) return '';
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    const cur = new Date(now);
    const sameDay = d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate();
    if (sameDay) return `约 ${hm} 恢复`;
    if (ts - now < 86400000 && ts > now) return `明天 ${hm} 恢复`;
    return `${d.getMonth() + 1}月${d.getDate()}日恢复`;
  }

  function suggestResetAt(main) {
    if (!main) return 0;
    const eng = main.engine;
    if (Number.isFinite(main.suggest?.resetsAt) && main.suggest.resetsAt > 0) return main.suggest.resetsAt;
    const curOpt = optionOf(eng, main);
    if (Number.isFinite(curOpt?.resetsAt) && curOpt.resetsAt > 0) return curOpt.resetsAt;
    const low = S.lowQuota?.[eng];
    if (Number.isFinite(low?.resetsAt) && low.resetsAt > 0) return low.resetsAt;
    const pause = S.pauses?.[eng];
    if (Number.isFinite(pause?.resetAt) && pause.resetAt > 0) return pause.resetAt;
    const u = S.usage?.[eng];
    if (u) {
      const pick = [u.long?.used >= 90 ? u.long?.resetsAt : null, u.short?.resetsAt, u.long?.resetsAt].find((t) => Number.isFinite(t) && t > 0);
      if (pick) return pick;
    }
    return 0;
  }

  function dismissKey(main) {
    if (!main?.engine) return '';
    return `${DISMISS_PREFIX}${main.engine}.${suggestResetAt(main)}`;
  }

  function dismissStore(main) {
    // 有明确恢复时间记在 localStorage（本额度周期不再出）；缺恢复时间只记在 sessionStorage（仅本次会话）
    return suggestResetAt(main) > 0 ? localStorage : sessionStorage;
  }

  function isDismissed(main) {
    const key = dismissKey(main);
    if (!key) return false;
    try {
      return dismissStore(main).getItem(key) === '1';
    } catch {
      return false;
    }
  }

  function dismissSuggest(main) {
    const key = dismissKey(main);
    if (!key) return;
    try {
      dismissStore(main).setItem(key, '1');
    } catch {}
    syncBanner();
  }

  function safeHttpUrl(url) {
    const s = String(url || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function friendlyErr(err, fallback = '操作失败，请稍后重试') {
    const msg = String(err?.message || '').trim();
    if (!msg || /^请求失败（\d+）$/.test(msg) || !/[\u4e00-\u9fff]/.test(msg)) return fallback;
    return msg;
  }

  async function copyToClipboard(text) {
    const val = String(text || '');
    if (!val) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(val);
        return true;
      }
    } catch {}
    try {
      const host = document.querySelector('dialog[open]') || document.body;
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.setAttribute('readonly', '');
      ta.setAttribute('aria-hidden', 'true');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      host.append(ta);
      ta.select?.();
      const ok = typeof document.execCommand === 'function' ? !!document.execCommand('copy') : false;
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function engineAvatar(eng, cls = '') {
    const lib = S.avatarLibrary || [];
    const l = lib.find((x) => x.engine === eng);
    const pm = mainRole();
    const el = h('span', { class: `av ${cls}`.trim(), title: engineName(eng) });
    el.style.setProperty('--tint', ENGINE_COLOR[eng] || 'var(--ink3)');
    if (l) {
      setBg(el, l.faceUrl, l.crop?.face);
    } else if (pm) {
      const onEng = roleOnEngine(pm, eng);
      if (onEng?.faceUrl) setBg(el, onEng.faceUrl, onEng.crop?.face);
    }
    return el;
  }

  function quotaNumbers(eng, opt) {
    const u = S.usage?.[eng];
    const now = Date.now();
    const freshUsed = (w) => {
      if (!w) return null;
      if (w.resetsAt && w.resetsAt <= now) return null;
      return w.used != null ? w.used : null;
    };
    const usedShort = opt && opt.usedShort !== undefined ? opt.usedShort : freshUsed(u?.short);
    const usedLong = opt && opt.usedLong !== undefined ? opt.usedLong : freshUsed(u?.long);
    return {
      shortLabel: u?.shortLabel || '5 小时',
      longLabel: u?.longLabel || '7 天',
      usedShort: usedShort != null ? Math.round(usedShort) : null,
      usedLong: usedLong != null ? Math.round(usedLong) : null,
    };
  }

  // ---------- 1. 快没额度时的顶栏提示条 ----------
  function syncBanner() {
    const el = $('mswGlobalBanner');
    if (!el) return;
    const main = mainData();
    const obBanner = $('obGlobalBanner');
    // 「Claude Code 还没连上」优先，不同时出现
    const obVisible = !!(obBanner && !obBanner.hidden);
    const sug = main?.suggest || null;
    const toEng = sug?.engine || '';
    const show = !!main && !obVisible && !!toEng && canSwitchTo(toEng, main) && !isDismissed(main);
    const fromName = main ? engineName(main.engine) : '';
    const toName = toEng ? engineName(toEng) : '';
    const text = show ? `${fromName} 快没额度了，项目经理可以换到 ${toName} 接着干` : '';
    const sig = show ? `show:${main.engine}->${toEng}:${suggestResetAt(main)}:${text}` : 'hide';
    if (st.lastBannerSig === sig && el.hidden === !show) return;
    st.lastBannerSig = sig;
    if (!show) {
      el.hidden = true;
      fill(el);
      return;
    }
    el.hidden = false;
    fill(
      el,
      h(
        'div',
        { class: 'ob-global-msg' },
        h('span', { class: 'ob-global-dot', 'aria-hidden': 'true' }),
        h('span', { text }),
      ),
      h(
        'div',
        { class: 'msw-banner-acts' },
        h('button', {
          class: 'btn small primary',
          type: 'button',
          'data-msw-act': 'switch',
          text: '换过去',
          'aria-label': `项目经理换到 ${toName}`,
          onclick: (e) => open(toEng, e.currentTarget),
        }),
        h('button', {
          class: 'btn small secondary',
          type: 'button',
          'data-msw-act': 'dismiss',
          text: '先不换',
          onclick: () => dismissSuggest(main),
        }),
      ),
    );
  }

  // ---------- 2. 切换小窗口（两步流程） ----------
  let dlgEl = null;

  function ensureDialog() {
    if (dlgEl?.isConnected) return dlgEl;
    let d = $('mainSwitchDlg');
    if (!d) {
      d = h('dialog', { id: 'mainSwitchDlg', class: 'glass-dlg msw-dlg', 'aria-labelledby': 'mswDlgTitle' });
      document.body.append(d);
    }
    if (!d._mswBound) {
      d._mswBound = true;
      d.addEventListener('cancel', (e) => {
        if (st.switching) e.preventDefault();
      });
      d.addEventListener('click', (e) => {
        if (e.target.closest?.('[data-close]') && !st.switching) d.close();
      });
      d.addEventListener('close', () => {
        st.switchSeq++;
        st.openSeq++;
        st.switching = false;
        st.opening = false;
        const ret = st.returnFocus;
        st.returnFocus = null;
        if (ret && ret.isConnected && !ret.disabled) {
          try {
            ret.focus({ preventScroll: true });
          } catch {}
        }
      });
    }
    dlgEl = d;
    return d;
  }

  function pickDefaultTarget(main) {
    if (!main) return null;
    if (main.suggest?.engine && canSwitchTo(main.suggest.engine, main)) return main.suggest.engine;
    const others = ENGINES.filter((e) => e !== main.engine && canSwitchTo(e, main));
    if (!others.length) return null;
    const notFull = others.find((e) => !optionOf(e, main)?.full);
    return notFull || others[0];
  }

  function targetProjectName() {
    return st.switchRes?.project || currentProject()?.name || (S.projects || [])[0]?.name || '';
  }

  function open(targetEngine = null, triggerEl = null) {
    const main = mainData();
    if (!main) return false;
    const dlg = ensureDialog();
    st.returnFocus = triggerEl || (document.activeElement && document.activeElement !== document.body ? document.activeElement : null);
    st.fromEngine = main.engine;
    st.switchSeq++;
    st.openSeq++;
    st.switching = false;
    st.opening = false;
    st.switchErr = '';
    st.switchRes = null;
    st.openRes = null;

    if (targetEngine && canSwitchTo(targetEngine, main)) {
      st.target = targetEngine;
      st.pickable = false;
      st.step = 'confirm';
    } else {
      const picked = pickDefaultTarget(main);
      st.target = picked;
      st.pickable = true;
      st.step = picked ? 'confirm' : 'unavailable';
    }

    renderDialog();
    if (!dlg.open) dlg.showModal();
    const firstBtn = dlg.querySelector('button.primary:not(:disabled)') || dlg.querySelector('button:not(:disabled)');
    firstBtn?.focus?.({ preventScroll: true });
    return true;
  }

  function close() {
    const d = $('mainSwitchDlg');
    if (d?.open) d.close();
  }

  function sideCard(eng, roleTag, opt) {
    const q = quotaNumbers(eng, opt);
    const line = (label, used) => {
      const valEl = h('b', { text: used != null ? `${used}%` : '暂无' });
      if (used != null) valEl.style.color = quotaColor(used);
      return h('div', { class: 'msw-q-line' }, h('span', { class: 'msw-q-lbl', text: label }), valEl);
    };
    return h(
      'div',
      { class: 'msw-side' },
      h('span', { class: 'msw-side-tag', text: roleTag }),
      h(
        'div',
        { class: 'msw-side-head' },
        engineAvatar(eng, 'msw-av'),
        h('span', { class: 'msw-side-name', text: engineName(eng) }),
      ),
      h('div', { class: 'msw-q' }, line(q.shortLabel, q.usedShort), line(q.longLabel, q.usedLong)),
    );
  }

  function promptCopyBlock(promptText) {
    if (!promptText) return null;
    const copyBtn = h('button', {
      class: 'btn small',
      type: 'button',
      'data-msw-copy': '1',
      text: '复制',
      onclick: async () => {
        const ok = await copyToClipboard(promptText);
        if (ok) {
          toast('已复制第一句');
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            if (copyBtn.isConnected) copyBtn.textContent = '复制';
          }, 1600);
        } else {
          toast('复制失败，请手动选中复制', true);
        }
      },
    });
    return h(
      'div',
      { class: 'msw-prompt-box' },
      h('div', { class: 'msw-prompt-head' }, h('span', { text: '第一句' }), copyBtn),
      h('p', { class: 'msw-prompt-text', text: promptText }),
    );
  }

  async function doSwitch() {
    if (st.switching || !st.target) return;
    const seq = ++st.switchSeq;
    st.switching = true;
    st.switchErr = '';
    renderDialog();
    const proj = currentProject()?.name || (S.projects || [])[0]?.name || '';
    const body = proj ? { engine: st.target, project: proj } : { engine: st.target };
    try {
      const res = await api('/api/main', { method: 'POST', body });
      if (seq !== st.switchSeq) return;
      if (res && res.ok === false) {
        st.switching = false;
        st.switchErr = res.error || '切换失败，请稍后重试';
        renderDialog();
        return;
      }
      st.switching = false;
      st.switchRes = res || {};
      if (res?.main) S.main = res.main;
      else if (S.main) {
        S.main = {
          ...S.main,
          from: st.fromEngine,
          engine: st.target,
          options: Array.isArray(S.main.options) ? S.main.options.map((o) => ({ ...o, current: o.engine === st.target })) : S.main.options,
        };
      }
      st.step = 'done';
      st.openRes = null;
      syncAllViews();
      renderDialog();
      const dlg = ensureDialog();
      const primary = dlg.querySelector('button.primary:not(:disabled)') || dlg.querySelector('button:not(:disabled)');
      primary?.focus?.({ preventScroll: true });
      refresh();
    } catch (err) {
      if (seq !== st.switchSeq) return;
      st.switching = false;
      st.switchErr = friendlyErr(err, '切换失败，请稍后重试');
      renderDialog();
    }
  }

  async function doOpenMain() {
    const projName = targetProjectName();
    if (st.opening || !projName) return;
    const seq = ++st.openSeq;
    st.opening = true;
    st.openRes = null;
    renderDialog();
    const targetName = engineName(st.target);
    const fallbackPrompt = String(st.switchRes?.open?.prompt || '').trim();
    const reqBody = fallbackPrompt ? { prompt: fallbackPrompt } : {};
    try {
      const res = await api(`/api/projects/${enc(projName)}/open-main`, { method: 'POST', body: reqBody });
      if (seq !== st.openSeq) return;
      st.opening = false;
      if (!res || res.ok === false) {
        st.openRes = {
          ok: false,
          error: res?.error || `没能自动打开 ${targetName}`,
          url: res?.url || '',
          prompt: res?.prompt || fallbackPrompt,
        };
      } else {
        const prompt = String(res.prompt || fallbackPrompt || '').trim();
        let copied = false;
        let copyFailed = false;
        if (res.copy && prompt) {
          copied = await copyToClipboard(prompt);
          if (seq !== st.openSeq) return;
          copyFailed = !copied;
        }
        st.openRes = {
          ok: true,
          how: res.how || 'link',
          prompt,
          copy: !!res.copy,
          copied,
          copyFailed,
          needTrust: !!res.needTrust,
        };
      }
    } catch (err) {
      if (seq !== st.openSeq) return;
      st.opening = false;
      st.openRes = {
        ok: false,
        error: friendlyErr(err, `没能自动打开 ${targetName}`),
        url: err?.data?.url || '',
        prompt: err?.data?.prompt || fallbackPrompt,
      };
    }
    renderDialog();
  }

  function renderUnavailable(dlg, main) {
    const reasons = ENGINES.filter((e) => e !== main.engine)
      .map((e) => {
        const why = unavailableReason(e, optionOf(e, main)) || '暂不可用';
        return `${engineName(e)}（${why}）`;
      })
      .join('、');
    fill(
      dlg,
      h(
        'div',
        { class: 'dlg msw-dlg-body' },
        h('h3', { id: 'mswDlgTitle', text: '暂时没有别家可换' }),
        h('p', { class: 'dlg-text', text: `其他两家现在都不可用：${reasons}。请先安装、登录，或在「团队」页启用后再换。` }),
        h('div', { class: 'dlg-actions' }, h('button', { class: 'btn primary', type: 'button', text: '知道了', 'data-close': '' })),
      ),
    );
  }

  function renderConfirmStep(dlg, main) {
    const fromEng = main.engine;
    const toEng = st.target;
    const fromOpt = optionOf(fromEng, main);
    const toOpt = optionOf(toEng, main);
    const toName = engineName(toEng);
    const others = ENGINES.filter((e) => e !== fromEng);

    const picker = st.pickable
      ? h(
          'div',
          { class: 'seg msw-pick', role: 'group', 'aria-label': '选择要换到的工具' },
          others.map((eng) => {
            const opt = optionOf(eng, main);
            const why = unavailableReason(eng, opt);
            const on = eng === toEng;
            return h('button', {
              type: 'button',
              class: on ? 'on' : '',
              disabled: !!why || st.switching,
              'aria-pressed': String(on),
              title: why ? `${engineName(eng)} ${why}` : engineName(eng),
              text: why ? `${engineName(eng)}（${why}）` : engineName(eng),
              onclick: () => {
                if (why || st.switching || eng === st.target) return;
                st.target = eng;
                st.switchErr = '';
                renderDialog();
              },
            });
          }),
        )
      : null;

    let fullWarn = null;
    if (toOpt?.full) {
      const when = formatResetAt(toOpt.resetsAt);
      fullWarn = h('div', {
        class: 'msw-full-warn',
        role: 'status',
        text: when ? `它现在也满了，${when}` : '它现在也满了，但仍可以换过去',
      });
    }

    const switchBtn = h(
      'button',
      {
        class: 'btn primary',
        type: 'button',
        'data-msw-confirm': '1',
        disabled: st.switching,
        onclick: () => doSwitch(),
      },
      st.switching ? h('span', { class: 'spin light', 'aria-hidden': 'true' }) : null,
      st.switching ? '正在切换…' : '换过去',
    );

    fill(
      dlg,
      h(
        'div',
        { class: 'dlg msw-dlg-body' },
        h('h3', { id: 'mswDlgTitle', text: `项目经理换到 ${toName}` }),
        picker,
        h(
          'div',
          { class: 'msw-compare' },
          sideCard(fromEng, '现在', fromOpt),
          h('span', { class: 'msw-arrow', 'aria-hidden': 'true', text: '→' }),
          sideCard(toEng, '换到', toOpt),
        ),
        h(
          'ul',
          { class: 'msw-notes' },
          h('li', { text: '进度不会丢，任务图和交接它都看得到' }),
          h('li', { text: '写代码、审查的分工不变' }),
          h('li', { text: '随时能换回来' }),
        ),
        fullWarn,
        st.switchErr ? h('p', { class: 'form-error', role: 'alert', text: st.switchErr }) : null,
        h(
          'div',
          { class: 'dlg-actions' },
          h('button', { class: 'btn', type: 'button', text: '取消', disabled: st.switching, 'data-close': '' }),
          switchBtn,
        ),
      ),
    );
  }

  function renderDoneStep(dlg) {
    const toEng = st.target || mainData()?.engine || 'claude';
    const toName = engineName(toEng);
    const projName = targetProjectName();
    const warnText = String(st.switchRes?.warning || '').trim();
    const warnEl = warnText
      ? h('div', { class: 'msw-feedback is-warn', 'data-msw-warning': '1', role: 'alert' }, h('p', { class: 'msw-fb-text', text: warnText }))
      : null;

    if (!projName) {
      fill(
        dlg,
        h(
          'div',
          { class: 'dlg msw-dlg-body' },
          h('h3', { id: 'mswDlgTitle', text: '换好了' }),
          h('p', { class: 'dlg-text', text: `项目经理已换到 ${toName}。建好项目后就能直接去找它开工。` }),
          warnEl,
          h('div', { class: 'dlg-actions' }, h('button', { class: 'btn primary', type: 'button', text: '知道了', 'data-close': '' })),
        ),
      );
      return;
    }

    const r = st.openRes;
    let feedback = null;
    if (r) {
      if (!r.ok) {
        const url = safeHttpUrl(r.url);
        feedback = h(
          'div',
          { class: 'msw-feedback is-fail', role: 'status', 'aria-live': 'polite' },
          h(
            'p',
            { class: 'msw-fb-text' },
            r.error || `没能打开 ${toName}`,
            url ? h('a', { class: 'link msw-fb-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: '去下载' }) : null,
          ),
          promptCopyBlock(r.prompt),
        );
      } else if (r.copy) {
        const lines = [];
        // 需要复制的那家没有直接打开项目的链接：文件夹要用户自己在里面选
        if (r.prompt) {
          const next = `在 ${toName} 里选「${projName}」文件夹，新开对话，粘贴、回车。`;
          if (r.copied) lines.push(`第一句已经复制好。${next}`);
          else lines.push(`没能自动复制第一句，先点下面的按钮复制。${next}`);
        } else {
          lines.push(`已打开 ${toName}。在 ${toName} 里选「${projName}」文件夹，直接开始对话就行。`);
        }
        if (r.needTrust) lines.push('它会问要不要信任中控的钩子，点信任。');
        feedback = h(
          'div',
          { class: 'msw-feedback' + (r.copyFailed ? ' is-warn' : ' is-ok'), role: 'status', 'aria-live': 'polite' },
          h('p', { class: 'msw-fb-text', text: lines.join('') }),
          r.copyFailed ? promptCopyBlock(r.prompt) : null,
        );
      } else if (r.how === 'link') {
        const lines = [r.prompt ? '第一句已经填好，按回车就行。' : `已打开 ${toName}。`];
        if (r.needTrust) lines.push('它会问要不要信任中控的钩子，点信任。');
        feedback = h(
          'div',
          { class: 'msw-feedback is-ok', role: 'status', 'aria-live': 'polite' },
          h('p', { class: 'msw-fb-text', text: lines.join('') }),
        );
      } else {
        const lines = [`已打开 ${toName}。`];
        if (r.needTrust) lines.push('它会问要不要信任中控的钩子，点信任。');
        feedback = h(
          'div',
          { class: 'msw-feedback is-ok', role: 'status', 'aria-live': 'polite' },
          h('p', { class: 'msw-fb-text', text: lines.join('') }),
          promptCopyBlock(r.prompt),
        );
      }
    }

    const openBtn = h(
      'button',
      {
        class: 'btn primary',
        type: 'button',
        'data-msw-open': '1',
        disabled: st.opening,
        onclick: () => doOpenMain(),
      },
      st.opening ? h('span', { class: 'spin light', 'aria-hidden': 'true' }) : null,
      st.opening ? '正在打开…' : `打开 ${toName}`,
    );

    fill(
      dlg,
      h(
        'div',
        { class: 'dlg msw-dlg-body' },
        h('h3', { id: 'mswDlgTitle', text: '换好了。去跟它说第一句' }),
        h('p', { class: 'msw-proj-line', text: `项目：${projName}` }),
        warnEl,
        feedback,
        h(
          'div',
          { class: 'dlg-actions' },
          h('button', { class: 'btn', type: 'button', text: '完成', 'data-close': '' }),
          openBtn,
        ),
      ),
    );
  }

  function renderDialog() {
    const dlg = ensureDialog();
    const main = mainData();
    if (st.step === 'done') return renderDoneStep(dlg);
    if (!main || st.step === 'unavailable' || !st.target) return renderUnavailable(dlg, main || { engine: 'claude', options: [] });
    return renderConfirmStep(dlg, main);
  }

  function syncAllViews() {
    window.onboarding?.onRoute?.();
    syncBanner();
    if (typeof renderEngines === 'function') renderEngines();
    if (typeof renderTeam === 'function') renderTeam();
    if (typeof renderEnvCtx === 'function') renderEnvCtx();
    views.overview?.rerender?.();
    views.now?.rerender?.();
    if (page === 'roles') {
      views.roles?.invalidate?.();
      views.roles?.render?.();
    }
  }

  // ---------- 3. 右栏额度行辅助（给 app.js renderEngines 调用） ----------
  function engineAction(eng) {
    const main = mainData();
    if (!main) return null;
    const opt = optionOf(eng, main);
    if (opt?.current || main.engine === eng) {
      return { kind: 'current', label: '项目经理' };
    }
    const why = unavailableReason(eng, opt);
    if (why) {
      return { kind: 'unavailable', reason: why };
    }
    return { kind: 'switch', label: '换过去', engine: eng, name: engineName(eng) };
  }

  // ---------- 4. 命令面板项（非当前的两家，供命令面板接入） ----------
  function commandItems() {
    const main = mainData();
    if (!main) return [];
    return ENGINES.filter((eng) => eng !== main.engine).map((eng) => {
      const opt = optionOf(eng, main);
      const why = unavailableReason(eng, opt);
      const name = engineName(eng);
      return {
        id: `main-switch:${eng}`,
        engine: eng,
        label: `项目经理换到 ${name}`,
        disabled: !!why,
        reason: why || '',
        run: (triggerEl) => !why && open(eng, triggerEl),
      };
    });
  }

  function sync() {
    syncBanner();
  }

  window.mainSwitch = {
    hasMain,
    engineName,
    optionOf,
    engineAction,
    commandItems,
    open,
    close,
    sync,
    syncBanner,
    formatResetAt,
    dismissKey: () => dismissKey(mainData()),
    _state: st,
  };
})();
