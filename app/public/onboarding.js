'use strict';
// 新手引导：总览三步上手卡片、项目页「去跟项目经理说」、原地 4 格演示、每页小提示、全局 Claude 提示条、设置重看入口。
// 所有文字一律用 textContent（h() 的 text），不拼 innerHTML；没有 S.setup 时整块不出现，页面照旧能用。
(() => {
  const TIPS_ELIGIBLE_KEY = 'zk.onboarding.tipsEligible';
  const DONE_HIDE_MS = 4000;
  const DEMO_STEP_MS = 1500;

  const EXAMPLES = [
    {
      label: '做一个记账小网页',
      name: '记账小网页',
      idea: '做一个记账小网页，能记每天的收入和支出，按分类看这个月花了多少钱。',
    },
    {
      label: '写一条产品介绍短视频的脚本',
      name: '产品介绍短视频脚本',
      idea: '写一条产品介绍短视频的脚本，1 分钟左右，开头先抓注意力，再讲核心卖点和行动号召。',
    },
    {
      label: '整理一份租房对比表',
      name: '租房对比表',
      idea: '整理一份租房对比表，按地段、通勤、房租、采光和周边配套把看过的房子列清楚，方便做决定。',
    },
  ];

  const PAGE_TIPS = {
    flow: '从左往右看：正在做的、可以开始的、排在后面的。点一张卡片看详情。',
    roles: '每个职位都能换人、换工具。先用默认的就行。',
    meeting: '拿不准的事，叫几个职位一起商量，最后你来定。',
    report: '每天早上自动整理前一天花了多少，不用管它。',
  };

  const TIP_CARD_ID = {
    flow: 'projectView',
    roles: 'rolesView',
    meeting: 'meetingView',
    report: 'reportView',
  };

  const st = {
    seenSetup: false,
    prevDone: null,
    prevSteps: { claude: false, project: false, talk: false },
    justChecked: new Set(),
    justDone: false,
    doneTimer: null,
    reviewMode: false,
    checking: false,
    liveText: '',
    // 项目页 / 第 3 步：「去跟项目经理说」状态
    openingProjects: new Set(),
    manualFallback: new Map(), // projectName -> { message, dir, url } 手动步骤；打开成功是 { opened: true, prefilled }
    rememberedIdeas: new Map(), // projectName -> idea（新建项目当次记住）
    // 4 格演示状态
    demoOpen: false,
    demoStep: 0,
    demoPlaying: false,
    demoTimers: [],
    demoEnter: false, // 刚点开那一下才有展开动画，数据刷新时不重放
    enteredStep: null, // 哪一步的展开动画放过了，同上
    // 每页小提示状态
    shownTipId: null,
    ackedTips: new Set(),
    tipEl: null,
    // 全局顶栏上次渲染签名（状态不变不碰 DOM，避免丢焦点、读屏重复念）
    lastBannerSig: null,
    // 团队页工具状态变化签名
    lastEngineSig: '',
  };

  function setupData() {
    return S && S.setup && typeof S.setup === 'object' ? S.setup : null;
  }

  function reducedMotion() {
    try {
      return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  function readEligible() {
    try {
      return localStorage.getItem(TIPS_ELIGIBLE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function markEligible() {
    try {
      localStorage.setItem(TIPS_ELIGIBLE_KEY, '1');
    } catch {}
  }

  function safeHttpUrl(url) {
    const s = String(url || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  async function copyText(text, okMsg = '已复制') {
    const val = String(text || '');
    if (!val) return false;
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(val);
        ok = true;
      }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select?.();
        ok = typeof document.execCommand === 'function' ? !!document.execCommand('copy') : false;
        ta.remove();
      } catch {}
    }
    if (ok) toast(okMsg);
    else toast('复制失败，请手动选中复制', true);
    return ok;
  }

  function checkSvg() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'ob-check-svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M3.5 8.5 6.6 11.5 12.7 4.8');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.append(path);
    return svg;
  }

  // 有 S.main 时按当前项目经理用哪家算；没有 S.main 时和以前一字不变（始终看 Claude Code）
  function pmEngine() {
    return S?.main?.engine || 'claude';
  }

  function pmEngineName() {
    const eng = pmEngine();
    return ENGINE_NAME[eng] || eng;
  }

  function otherEngineNames(eng) {
    return ['claude', 'codex', 'gemini'].filter((e) => e !== eng).map((e) => ENGINE_NAME[e] || e).join('、');
  }

  function claudeUnavailable(setup) {
    const s = setup?.engines?.[pmEngine()]?.state;
    return s === 'missing' || s === 'signed-out';
  }

  function applySetupResponse(res) {
    if (!res || typeof res !== 'object') return false;
    const next = res.engines ? res : res.setup?.engines ? res.setup : null;
    if (!next) return false;
    S.setup = next;
    return true;
  }

  function rerenderCards() {
    views.overview?.rerender?.();
    if (page === 'project' && !currentProject() && typeof renderHead === 'function') renderHead();
  }

  function notifyViews() {
    renderGlobalBanner();
    syncPageTip();
    rerenderCards();
    views.now?.rerender?.();
    if (page === 'roles') {
      const bar = $('teamSwitchBar');
      if (bar && !bar.hidden) {
        window.teamSwitch?.renderBar?.(bar);
        window.teamSwitch?.syncAnchor?.();
      }
    }
  }

  // ---------- 后台同步：状态变化、对勾动画、4 秒完成提示 ----------
  function syncFromState() {
    const setup = setupData();
    if (!setup) {
      st.seenSetup = false;
      st.prevDone = null;
      st.justDone = false;
      st.reviewMode = false;
      clearTimeout(st.doneTimer);
      st.doneTimer = null;
      renderGlobalBanner();
      hideTip();
      return;
    }

    if (!setup.done) markEligible();

    const steps = setup.steps || {};
    const curSteps = {
      claude: !!steps.claude,
      project: !!steps.project,
      talk: !!steps.talk,
    };

    if (!st.seenSetup) {
      st.seenSetup = true;
      st.prevDone = !!setup.done;
      st.prevSteps = curSteps;
    } else {
      const newlyDone = [];
      for (const k of ['claude', 'project', 'talk']) {
        if (!st.prevSteps[k] && curSteps[k]) {
          newlyDone.push(k);
          st.justChecked.add(k);
          setTimeout(() => st.justChecked.delete(k), 500);
        }
      }
      if (newlyDone.length) {
        const names = { claude: `连上 ${pmEngineName()}`, project: '建第一个项目', talk: '跟项目经理说第一句话' };
        st.liveText = `已完成：${newlyDone.map((k) => names[k]).join('、')}`;
      }
      if (st.prevDone === false && setup.done === true) {
        st.reviewMode = false;
        if (!setup.dismissed) {
          st.justDone = true;
          st.liveText = '上手完成，剩下的交给项目经理';
          clearTimeout(st.doneTimer);
          st.doneTimer = setTimeout(() => {
            st.justDone = false;
            st.doneTimer = null;
            rerenderCards();
          }, DONE_HIDE_MS);
        }
      }
      st.prevDone = !!setup.done;
      st.prevSteps = curSteps;
    }

    renderGlobalBanner();
    syncPageTip();

    const engSig = JSON.stringify(setup.engines || {});
    if (engSig !== st.lastEngineSig) {
      st.lastEngineSig = engSig;
      if (page === 'roles') {
        const bar = $('teamSwitchBar');
        if (bar && !bar.hidden) {
          window.teamSwitch?.renderBar?.(bar);
          window.teamSwitch?.syncAnchor?.();
        }
      }
    }
  }

  // ---------- 1. 全局顶栏：当前项目经理工具不可用提示 ----------
  function renderGlobalBanner() {
    const el = $('obGlobalBanner');
    if (!el) return;
    const setup = setupData();
    // 总览上三步卡片正停在第 1 步，说的是同一件事，顶上就不重复了
    const onCard = page === 'overview' && !setup?.steps?.claude && shouldShowCard(setup);
    const show = !!setup && claudeUnavailable(setup) && !onCard;
    const text = show ? `${pmEngineName()} 还没连上，项目经理开不了工` : '';
    const sig = show ? `show:${text}` : 'hide';
    if (st.lastBannerSig === sig && el.hidden === !show) return;
    st.lastBannerSig = sig;
    if (!show) {
      el.hidden = true;
      fill(el);
      window.mainSwitch?.syncBanner?.();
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
      h('button', {
        class: 'btn small',
        type: 'button',
        text: '去看看',
        onclick: () => goSeeClaudeSetup(),
      }),
    );
    window.mainSwitch?.syncBanner?.();
  }

  async function goSeeClaudeSetup() {
    const setup = setupData();
    if (!setup) return;
    if (setup.dismissed) {
      setup.dismissed = false;
      try {
        const res = await api('/api/setup/dismiss', { method: 'POST', body: { dismissed: false } });
        applySetupResponse(res);
      } catch {}
    }
    if (setup.done) st.reviewMode = true;
    if (page !== 'overview') showPage('overview');
    renderGlobalBanner();
    views.overview?.rerender?.();
    const card = $('ovBody')?.querySelector('.ob-card');
    card?.scrollIntoView?.({ block: 'start' });
  }

  // ---------- 2. 重新检查工具 ----------
  async function recheck() {
    if (st.checking) return setupData();
    st.checking = true;
    notifyViews();
    try {
      const res = await api('/api/setup/check', { method: 'POST' });
      const applied = applySetupResponse(res);
      st.checking = false;
      if (applied) {
        syncFromState();
        notifyViews();
      } else {
        await refresh();
      }
      const next = setupData();
      if (next?.engines?.[pmEngine()]?.state === 'ready') st.liveText = `${pmEngineName()} 已连上`;
      return next;
    } catch (err) {
      st.checking = false;
      toast(err.message || '检查失败，请稍后重试', true);
      notifyViews();
      return setupData();
    }
  }

  // ---------- 3. 「先不看」与设置「重新看一遍」 ----------
  async function dismissCard() {
    const setup = setupData();
    if (!setup) return;
    const prevDismissed = setup.dismissed;
    const prevReview = st.reviewMode;
    setup.dismissed = true;
    st.reviewMode = false;
    st.justDone = false;
    clearTimeout(st.doneTimer);
    st.doneTimer = null;
    stopDemo();
    notifyViews();
    toast('可以在设置里重新打开');
    try {
      const res = await api('/api/setup/dismiss', { method: 'POST', body: { dismissed: true } });
      applySetupResponse(res);
    } catch (err) {
      setup.dismissed = prevDismissed;
      st.reviewMode = prevReview;
      toast(err.message || '操作失败，请稍后重试', true);
      notifyViews();
    }
  }

  async function reopenFromSettings(leaveFn) {
    const setup = setupData();
    if (!setup) return;
    if (typeof leaveFn === 'function') {
      const ok = await leaveFn();
      if (ok === false) return;
    } else {
      $('settingsDlg')?.close?.();
    }
    markEligible();
    st.ackedTips.clear();
    st.shownTipId = null;
    st.justDone = false;
    clearTimeout(st.doneTimer);
    st.doneTimer = null;
    setup.dismissed = false;
    setup.tips = [];
    st.reviewMode = !!setup.done;
    try {
      const [r1, r2] = await Promise.all([
        api('/api/setup/dismiss', { method: 'POST', body: { dismissed: false } }),
        api('/api/setup/tips', { method: 'POST', body: { reset: true } }),
      ]);
      applySetupResponse(r2) || applySetupResponse(r1);
      if (S.setup) {
        S.setup.dismissed = false;
        if (!Array.isArray(S.setup.tips)) S.setup.tips = [];
      }
    } catch (err) {
      toast(err.message || '恢复新手引导失败，请稍后重试', true);
    }
    showPage('overview');
    syncFromState();
    views.overview?.rerender?.();
  }

  // ---------- 4. 通用命令条与修复块 ----------
  function commandRow(command) {
    const copyBtn = h('button', {
      class: 'btn small',
      type: 'button',
      text: '复制命令',
      onclick: async () => {
        if (await copyText(command, '已复制命令')) {
          copyBtn.textContent = '已复制';
          setTimeout(() => (copyBtn.textContent = '复制命令'), 1600);
        }
      },
    });
    // 不懂命令行的人不知道往哪粘，写明白
    const how = IS_WIN ? '点开始菜单，搜「PowerShell」打开，粘贴后按回车' : '按 ⌘ 空格，搜「终端」打开，粘贴后按回车';
    return h(
      'div',
      { class: 'ob-cmd' },
      h('div', { class: 'ob-cmd-row' }, h('code', { class: 'ob-cmd-code', text: command }), copyBtn),
      h('p', { class: 'ob-cmd-how', text: how }),
    );
  }

  function pathRow(dir) {
    const copyBtn = h('button', {
      class: 'btn small',
      type: 'button',
      text: '复制路径',
      onclick: async () => {
        if (await copyText(dir, '已复制路径')) {
          copyBtn.textContent = '已复制';
          setTimeout(() => (copyBtn.textContent = '复制路径'), 1600);
        }
      },
    });
    return h('div', { class: 'ob-cmd-row' }, h('code', { class: 'ob-cmd-code', text: dir }), copyBtn);
  }

  // ---------- 5. 项目页 & 总览第 3 步：「去跟项目经理说」 ----------
  function hasTalkedBefore(p) {
    if (!p) return false;
    if (typeof p.hasTalked === 'boolean') return p.hasTalked;
    if (typeof p.talked === 'boolean') return p.talked;
    if (p.state && p.state !== 'off') return true;
    if (p.since != null) return true;
    if (Array.isArray(p.sessions) && p.sessions.length > 0) return true;
    if (p.context != null) return true;
    if ((S.jobs || []).some((j) => j && j.project === p.name)) return true;
    if (typeof T !== 'undefined' && T.project === p.name && Array.isArray(T.tasks) && T.tasks.length > 0) return true;
    if (typeof MON !== 'undefined' && MON.project === p.name) {
      if ((MON.context || []).length > 0) return true;
      if ((MON.events || []).some((e) => ['start', 'prompt', 'stop', 'idle', 'end', 'dispatch', 'ask', 'decision', 'permission', 'resume'].includes(e.event))) {
        return true;
      }
    }
    return false;
  }

  // 刚建好、还没说过话的项目：标题直接说下一步，不写「未运行」
  function offTitle(p) {
    return setupData() && p && !hasTalkedBefore(p) ? '项目建好了，跟项目经理说一句就开工' : '';
  }

  function firstPromptText(p) {
    const raw = String(p?.idea || p?.desc || st.rememberedIdeas.get(p?.name) || '').trim();
    if (!raw) return '我想做……，先问我几个问题再开始';
    const short = firstLine(raw, 40).replace(/[。！？.!?]+$/, '');
    return `按我写的想法开始（${short}），先告诉我你打算怎么做`;
  }

  async function openClaudeFor(p) {
    if (!p?.name || st.openingProjects.has(p.name)) return;
    st.openingProjects.add(p.name);
    notifyViews();
    const appName = mainAppName();
    const useOpenMain = !!(S.main?.engine && S.main.engine !== 'claude');
    const endpoint = useOpenMain ? `/api/projects/${enc(p.name)}/open-main` : `/api/projects/${enc(p.name)}/open-claude`;
    try {
      // 没说过话的项目把第一句话一起带过去，工具会直接填进输入框，由用户自己按回车
      const prefilled = !hasTalkedBefore(p);
      const reqBody = prefilled ? { prompt: firstPromptText(p) } : {};
      const res = await api(endpoint, { method: 'POST', body: reqBody });
      st.openingProjects.delete(p.name);
      if (res && res.ok === false) {
        st.manualFallback.set(p.name, {
          message: res.error || res.message || `没能自动打开 ${appName}`,
          dir: res.dir || p.dir || '',
          url: res.url || '',
        });
        st.liveText = '未能自动打开，已展开手动打开步骤';
      } else {
        const promptToCopy = prefilled ? (res?.prompt || reqBody.prompt || '') : (res?.prompt || '');
        const hasPrompt = !!String(promptToCopy || '').trim();
        let copied = false;
        if (res?.copy && hasPrompt) {
          copied = await copyText(promptToCopy, '已复制第一句话');
        }
        const opened = { opened: true, prefilled: hasPrompt, copy: !!res?.copy, copied, needTrust: !!res?.needTrust };
        st.manualFallback.set(p.name, opened);
        // 一分钟后收起这句提示，人已经在对话里了
        setTimeout(() => {
          if (st.manualFallback.get(p.name) !== opened) return;
          st.manualFallback.delete(p.name);
          notifyViews();
        }, 60000);
        st.liveText = `正在打开 ${appName}`;
      }
    } catch (err) {
      st.openingProjects.delete(p.name);
      st.manualFallback.set(p.name, {
        message: err.message || `没能自动打开 ${appName}`,
        dir: err.data?.dir || p.dir || '',
        url: err.data?.url || '',
      });
      st.liveText = '未能自动打开，已展开手动打开步骤';
    }
    notifyViews();
  }

  function renderTalkBlock(p, { where = 'now', forceFirstSentence = false } = {}) {
    if (!setupData()) return null;
    const appName = mainAppName();
    if (!p) {
      const openDesc = /[A-Za-z0-9]$/.test(appName) ? `打开 ${appName} 开工` : `打开 ${appName}开工`;
      return h('div', { class: 'ob-talk' }, h('p', { class: 'ob-step-note', text: `先建好项目，就可以直接${openDesc}。` }));
    }
    const opening = st.openingProjects.has(p.name);
    const fail = st.manualFallback.get(p.name) || null;
    const showPrompt = forceFirstSentence || !hasTalkedBefore(p);

    const openBtn = h(
      'button',
      {
        class: 'btn primary ob-open-claude',
        type: 'button',
        disabled: opening,
        onclick: () => openClaudeFor(p),
      },
      opening ? h('span', { class: 'spin light', 'aria-hidden': 'true' }) : null,
      opening ? '正在打开…' : '去跟项目经理说',
    );

    let promptBox = null;
    if (showPrompt) {
      const sentence = firstPromptText(p);
      const copyBtn = h('button', {
        class: 'btn small',
        type: 'button',
        text: '复制',
        onclick: async () => {
          if (await copyText(sentence, '已复制第一句话')) {
            copyBtn.textContent = '已复制';
            setTimeout(() => (copyBtn.textContent = '复制'), 1600);
          }
        },
      });
      promptBox = h(
        'div',
        { class: 'ob-prompt-box' },
        h('div', { class: 'ob-prompt-head' }, h('span', { text: '第一句可以这样说' }), copyBtn),
        h('p', { class: 'ob-prompt-text', text: sentence }),
      );
    }

    let manualBox = null;
    if (fail?.opened) {
      const isClaudeApp = !S?.main?.engine || S.main.engine === 'claude';
      const appSp = /[A-Za-z0-9]$/.test(appName) ? ' ' : '';
      let openedMsg;
      if (fail.prefilled) {
        if (fail.copy) {
          openedMsg = fail.copied
            ? `第一句已经复制好。${inMainApp('里')}选「${p.name}」文件夹，新开对话，粘贴、回车。`
            : `打开后，${inMainApp('里')}选「${p.name}」文件夹，新开对话，粘贴第一句、回车。`;
        } else if (fail.needTrust) {
          openedMsg = '第一句已经填好，按回车就行。它会问要不要信任中控的钩子，点信任。';
        } else if (isClaudeApp) {
          openedMsg = `${appName}${appSp}会问要不要信任这个文件夹，点信任。第一句已经填好，按回车就开工。`;
        } else {
          openedMsg = '第一句已经填好，按回车就行。';
        }
      } else if (fail.copy) {
        openedMsg = `已打开 ${appName}，选「${p.name}」文件夹后在里面接着说就行。`;
      } else if (fail.needTrust) {
        openedMsg = `已打开 ${appName}，它会问要不要信任中控的钩子，点信任就能接着说。`;
      } else if (isClaudeApp) {
        openedMsg = `${appName}${appSp}会问要不要信任这个文件夹，点信任就能接着说。`;
      } else {
        openedMsg = `已打开 ${appName}，在里面接着说就行。`;
      }
      manualBox = h(
        'p',
        { class: 'ob-opened', role: 'status' },
        h('span', { text: openedMsg }),
        h('button', {
          class: 'link',
          type: 'button',
          text: '没弹出来？',
          onclick: () => {
            st.manualFallback.set(p.name, { message: '手动打开也很快', dir: p.dir || '' });
            notifyViews();
          },
        }),
      );
    } else if (fail) {
      const dir = fail.dir || p.dir || '';
      const url = safeHttpUrl(fail.url);
      const isClaudeApp = !S.main?.engine || S.main.engine === 'claude';
      manualBox = h(
        'div',
        { class: 'ob-manual', role: 'region', 'aria-live': 'polite', 'aria-label': '手动打开步骤' },
        h('p', { class: 'ob-manual-why' }, fail.message, url ? h('a', { class: 'link', href: url, target: '_blank', rel: 'noopener noreferrer', text: '去下载' }) : null),
        h(
          'ol',
          { class: 'ob-manual-steps' },
          h('li', { text: `打开 ${appName}` }),
          isClaudeApp ? h('li', { text: '点 Code' }) : null,
          h('li', { text: '选这个文件夹' }),
        ),
        dir ? pathRow(dir) : null,
      );
    }

    return h(
      'div',
      { class: `ob-talk ob-talk-${where}`, 'data-ob-talk': p.name },
      h('div', { class: 'ob-talk-acts' }, openBtn),
      manualBox,
      promptBox,
    );
  }

  // ---------- 6. 「看看它怎么干活」4 格原地演示 ----------
  function clearDemoTimers() {
    for (const id of st.demoTimers) clearTimeout(id);
    st.demoTimers = [];
  }

  function stopDemo() {
    clearDemoTimers();
    st.demoOpen = false;
    st.demoStep = 0;
    st.demoPlaying = false;
  }

  function paintDemoPanels() {
    // 总览和「没有项目」的项目页可能各画了一份，都要跟着走
    document.querySelectorAll('.ob-demo-panel').forEach((panel) => {
      const stepNo = Number(panel.dataset.demoStep);
      panel.classList.toggle('lit', stepNo <= st.demoStep);
      panel.classList.toggle('active', st.demoPlaying && stepNo === st.demoStep);
    });
  }

  function playDemo() {
    clearDemoTimers();
    if (reducedMotion()) {
      st.demoStep = 4;
      st.demoPlaying = false;
      paintDemoPanels();
      return;
    }
    st.demoStep = 1;
    st.demoPlaying = true;
    paintDemoPanels();
    st.demoTimers.push(
      setTimeout(() => {
        st.demoStep = 2;
        paintDemoPanels();
      }, DEMO_STEP_MS),
      setTimeout(() => {
        st.demoStep = 3;
        paintDemoPanels();
      }, DEMO_STEP_MS * 2),
      setTimeout(() => {
        st.demoStep = 4;
        paintDemoPanels();
      }, DEMO_STEP_MS * 3),
      setTimeout(() => {
        st.demoPlaying = false;
        paintDemoPanels();
      }, DEMO_STEP_MS * 4),
    );
  }

  function demoRoles() {
    const pm = mainRole() || { id: 'pm', name: '项目经理', color: 'var(--claude)' };
    // 三个人尽量来自三家，头像颜色不一样，一眼看得出是几个人在干
    const rest = (S.roles || []).filter((r) => r && !r.main);
    const pick = [];
    for (const r of rest) if (pick.length < 3 && !pick.some((x) => x.engine === r.engine)) pick.push(r);
    for (const r of rest) if (pick.length < 3 && !pick.includes(r)) pick.push(r);
    const others = pick;
    const workers = [
      others[0] || { id: 'w1', name: '设计师', color: 'var(--gemini)' },
      others[1] || { id: 'w2', name: '前端', color: 'var(--accent)' },
      others[2] || { id: 'w3', name: '审查', color: 'var(--codex)' },
    ];
    return { pm, workers };
  }

  function renderDemoSection() {
    const toggleBtn = h('button', {
      class: 'link ob-demo-toggle',
      type: 'button',
      'aria-expanded': String(st.demoOpen),
      text: st.demoOpen ? '收起演示' : '看看它怎么干活',
      onclick: () => {
        if (st.demoOpen) {
          stopDemo();
          rerenderCards();
        } else {
          st.demoOpen = true;
          st.demoStep = reducedMotion() ? 4 : 1;
          st.demoPlaying = !reducedMotion();
          st.demoEnter = true;
          rerenderCards();
          st.demoEnter = false;
          playDemo();
          // 展开在屏幕下面的话，滚到看得见的地方
          const host = page === 'project' ? $('projectEmpty') : $('ovBody');
          host?.querySelector('.ob-demo-box')?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
        }
      },
    });

    if (!st.demoOpen) {
      return h('div', { class: 'ob-card-foot' }, h('div', { class: 'ob-demo-bar' }, toggleBtn));
    }

    const { pm, workers } = demoRoles();
    const taskNames = ['设计页面', '写功能', '检查'];
    const panelCls = (n) =>
      'ob-demo-panel' + (n <= st.demoStep || reducedMotion() ? ' lit' : '') + (st.demoPlaying && n === st.demoStep && !reducedMotion() ? ' active' : '');

    const demoBox = h(
      'div',
      { class: 'ob-demo-box' + (st.demoEnter ? ' enter' : ''), role: 'region', 'aria-label': '工作流程演示' },
      h(
        'div',
        { class: 'ob-demo-head' },
        h('span', { class: 'ob-demo-tag', text: '这是演示' }),
        h('button', {
          class: 'btn small secondary',
          type: 'button',
          text: '重播',
          onclick: () => playDemo(),
        }),
      ),
      h(
        'div',
        { class: 'ob-demo-grid' },
        h(
          'div',
          { class: panelCls(1), 'data-demo-step': '1' },
          h('div', { class: 'ob-demo-panel-head' }, avatar('user', 'ob-demo-av'), h('span', { text: '你' })),
          h('p', { class: 'ob-demo-quote', text: '「做一个记账小网页」' }),
        ),
        h(
          'div',
          { class: panelCls(2), 'data-demo-step': '2' },
          h('div', { class: 'ob-demo-panel-head' }, avatar(pm, 'ob-demo-av'), h('span', { text: '项目经理' })),
          h('p', { class: 'ob-demo-quote', text: '拆成 3 件' }),
          h(
            'div',
            { class: 'ob-demo-chips' },
            taskNames.map((t) => h('span', { class: 'ob-demo-chip', text: t })),
          ),
        ),
        h(
          'div',
          { class: panelCls(3), 'data-demo-step': '3' },
          h(
            'div',
            { class: 'ob-demo-panel-head' },
            h('span', { class: 'ov-badge is-running' }, h('span', { class: 'spin', 'aria-hidden': 'true' }), '并行干活'),
          ),
          h(
            'div',
            { class: 'ob-demo-workers' },
            workers.map((w, i) =>
              h(
                'div',
                { class: 'ob-demo-worker' },
                avatar(w, 'ob-demo-av'),
                h('span', { class: 'ob-demo-wname', text: taskNames[i] }),
                h('span', { class: 'spin', 'aria-hidden': 'true' }),
              ),
            ),
          ),
        ),
        h(
          'div',
          { class: panelCls(4), 'data-demo-step': '4' },
          h(
            'div',
            { class: 'ob-demo-panel-head' },
            avatar(pm, 'ob-demo-av'),
            h('span', { class: 'ov-badge is-done', text: '已完成' }),
          ),
          h('p', { class: 'ob-demo-quote', text: '「做好了，等你看一眼」' }),
        ),
      ),
    );

    return h('div', { class: 'ob-card-foot' }, h('div', { class: 'ob-demo-bar' }, toggleBtn), demoBox);
  }

  // ---------- 7. 总览页「三步上手」卡片 ----------
  function shouldShowCard(setup) {
    if (!setup) return false;
    if (st.justDone) return true;
    if (setup.dismissed) return false;
    if (!setup.done) return true;
    return st.reviewMode;
  }

  function renderClaudeStepBody(setup) {
    const eng = pmEngine();
    const engName = pmEngineName();
    const cur = setup.engines?.[eng] || {};
    const busy = st.checking || cur.state === 'checking';
    const fix = cur.fix || null;
    const fixText =
      fix?.text ||
      (busy
        ? `正在检查 ${engName}…`
        : cur.state === 'signed-out'
          ? `还没登录 ${engName}`
          : `还没装 ${engName}，装好并登录后点重新检查`);
    const url = safeHttpUrl(fix?.url);

    return h(
      'div',
      { class: 'ob-step-body' },
      h('p', { class: 'ob-fix-text', text: fixText }),
      fix?.command ? commandRow(fix.command) : null,
      url ? h('a', { class: 'ob-pop-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: '查看安装说明' }) : null,
      h(
        'div',
        { class: 'ob-step-acts' },
        h(
          'button',
          {
            class: 'btn small primary',
            type: 'button',
            disabled: busy,
            onclick: () => recheck(),
          },
          busy ? h('span', { class: 'spin light', 'aria-hidden': 'true' }) : null,
          busy ? '检查中…' : '重新检查',
        ),
      ),
      h('p', { class: 'ob-step-note', text: `${otherEngineNames(eng)} 可以以后再接，接上后写代码和查资料会分给它们` }),
    );
  }

  function renderProjectStepBody() {
    return h(
      'div',
      { class: 'ob-step-body' },
      h(
        'div',
        { class: 'ob-step-acts' },
        h('button', {
          class: 'btn primary',
          type: 'button',
          text: '新建项目',
          onclick: () => openNewProject(),
        }),
      ),
      h(
        'div',
        { class: 'ob-examples' },
        h('span', { class: 'ob-examples-lbl', text: '还没想好？挑一个试试' }),
        EXAMPLES.map((ex) =>
          h('button', {
            class: 'ob-example-btn',
            type: 'button',
            text: ex.label,
            onclick: () => openNewProject({ name: ex.name, idea: ex.idea }),
          }),
        ),
      ),
    );
  }

  function renderTalkStepBody() {
    const p = currentProject() || (S.projects || [])[0] || null;
    return h('div', { class: 'ob-step-body' }, renderTalkBlock(p, { where: 'overview', forceFirstSentence: true }));
  }

  function renderOnboardingCard() {
    const setup = setupData();
    if (!shouldShowCard(setup)) return null;

    if (st.justDone) {
      return h(
        'div',
        { class: 'ob-done-banner', role: 'status', 'aria-live': 'polite' },
        h('span', { class: 'ob-step-num just-checked' }, checkSvg()),
        h('span', { text: '上手完成，剩下的交给项目经理' }),
      );
    }

    const steps = setup.steps || {};
    const doneMap = {
      claude: !!steps.claude,
      project: !!steps.project || st.reviewMode,
      talk: !!steps.talk || st.reviewMode,
    };
    const activeKey = !doneMap.claude
      ? 'claude'
      : st.reviewMode
        ? null
        : !doneMap.project
          ? 'project'
          : !doneMap.talk
            ? 'talk'
            : null;

    const defs = [
      { key: 'claude', num: 1, title: `连上 ${pmEngineName()}`, status: doneMap.claude ? '已连上' : '', body: () => renderClaudeStepBody(setup) },
      { key: 'project', num: 2, title: '建第一个项目', status: '', body: () => renderProjectStepBody() },
      { key: 'talk', num: 3, title: '跟项目经理说第一句话', status: '', body: () => renderTalkStepBody() },
    ];

    const onEmptyCard = page === 'overview' || (page === 'project' && !currentProject());
    const stepEnter = onEmptyCard && activeKey !== st.enteredStep;
    if (onEmptyCard) st.enteredStep = activeKey;

    const listEl = h(
      'ol',
      { class: 'ob-steps' },
      defs.map((d) => {
        const isDone = doneMap[d.key];
        const isActive = activeKey === d.key;
        const cls = 'ob-step' + (isDone ? ' is-done' : isActive ? ' is-active' + (stepEnter ? ' enter' : '') : ' is-pending');
        const numCls = 'ob-step-num' + (isDone && st.justChecked.has(d.key) ? ' just-checked' : '');
        return h(
          'li',
          { class: cls, 'data-ob-step': d.key },
          h(
            'div',
            { class: 'ob-step-head' },
            h('span', { class: numCls, 'aria-hidden': 'true' }, isDone ? checkSvg() : String(d.num)),
            h('span', { class: 'ob-step-title', text: d.title }),
            d.status ? h('span', { class: 'ob-step-status', text: d.status }) : null,
          ),
          isActive ? d.body() : null,
        );
      }),
    );

    return h(
      'section',
      { class: 'ob-card', 'aria-label': '新手三步上手' },
      h('button', {
        class: 'ob-dismiss',
        type: 'button',
        text: '先不看',
        onclick: () => dismissCard(),
      }),
      h(
        'div',
        { class: 'ob-card-head' },
        h('div', { class: 'empty-faces' }, teamFaces()),
        h('h2', { text: '三步，派出第一件事' }),
        h('p', { class: 'ob-card-sub', text: '你说想做什么，项目经理拆活、派活、验收' }),
      ),
      listEl,
      renderDemoSection(),
      h('div', { class: 'ob-sr-only', 'aria-live': 'polite', text: st.liveText }),
    );
  }

  function renderOverviewEmpty() {
    const card = renderOnboardingCard();
    if (!card) return null;
    return h('div', { class: 'card-empty ob-empty-host' }, card);
  }

  function renderOverviewTop() {
    return renderOnboardingCard();
  }

  function overviewSig() {
    const setup = setupData();
    if (!setup) return '';
    const eng = pmEngine();
    const p = currentProject() || (S.projects || [])[0] || null;
    const fail = p ? st.manualFallback.get(p.name) : null;
    return JSON.stringify([
      setup.done,
      setup.dismissed,
      setup.steps || {},
      eng,
      setup.engines?.[eng] || null,
      st.justDone,
      st.reviewMode,
      st.checking,
      st.demoOpen,
      p?.name || '',
      p?.desc || '',
      p ? st.openingProjects.has(p.name) : false,
      fail ? [fail.message, fail.dir, !!fail.opened, !!fail.prefilled, !!fail.copy, !!fail.copied, !!fail.needTrust] : null,
    ]);
  }

  function nowSig(p) {
    const setup = setupData();
    if (!setup || !p) return '';
    const fail = st.manualFallback.get(p.name);
    return JSON.stringify([
      true,
      p.name,
      p.desc || '',
      p.idea || '',
      p.hasTalked ?? p.talked ?? null,
      st.rememberedIdeas.get(p.name) || '',
      st.openingProjects.has(p.name),
      fail ? [fail.message, fail.dir, !!fail.opened, !!fail.prefilled, !!fail.copy, !!fail.copied, !!fail.needTrust] : null,
      S.main?.engine || '',
    ]);
  }

  // ---------- 8. 每页一句小提示 ----------
  function activeTipId() {
    if (page === 'project') {
      if (view === 'flow' && currentProject()) return 'flow';
      return null;
    }
    if (page === 'roles') return 'roles';
    if (page === 'meeting') return 'meeting';
    if (page === 'report') return 'report';
    return null;
  }

  function canShowTips(setup) {
    if (!setup) return false;
    if (page === 'overview' && !setup.done) return false;
    if (!setup.done) return true;
    return readEligible();
  }

  function isTipSeen(setup, id) {
    if (st.ackedTips.has(id)) return true;
    const list = Array.isArray(setup?.tips) ? setup.tips : [];
    return list.includes(id);
  }

  function hideTip() {
    if (st.tipEl) {
      st.tipEl.remove();
      st.tipEl = null;
    }
    st.shownTipId = null;
  }

  function markTipSeen(id) {
    if (!id) return;
    const setup = setupData();
    const already = st.ackedTips.has(id) || (Array.isArray(setup?.tips) && setup.tips.includes(id));
    st.ackedTips.add(id);
    if (setup) {
      if (!Array.isArray(setup.tips)) setup.tips = [];
      if (!setup.tips.includes(id)) setup.tips.push(id);
    }
    if (st.shownTipId === id) hideTip();
    if (!already && setup) {
      api('/api/setup/tips', { method: 'POST', body: { id } })
        .then((res) => applySetupResponse(res))
        .catch(() => {});
    }
  }

  function syncPageTip() {
    const setup = setupData();
    const nextId = activeTipId();

    // 离开正在展示提示的页面：立刻记下已看过，不再出现
    if (st.shownTipId && st.shownTipId !== nextId) {
      const leaving = st.shownTipId;
      hideTip();
      markTipSeen(leaving);
    }

    if (!setup || !nextId || !PAGE_TIPS[nextId] || !canShowTips(setup) || isTipSeen(setup, nextId)) {
      hideTip();
      return;
    }

    const card = $(TIP_CARD_ID[nextId]);
    if (!card) {
      hideTip();
      return;
    }

    if (st.shownTipId === nextId && st.tipEl?.isConnected && st.tipEl.parentNode === card) {
      return;
    }

    hideTip();
    const el = h(
      'div',
      { class: 'ob-page-tip', role: 'status', 'aria-live': 'polite', 'data-ob-tip': nextId },
      h('span', { class: 'ob-page-tip-text', text: PAGE_TIPS[nextId] }),
      h('button', {
        class: 'btn small secondary',
        type: 'button',
        text: '知道了',
        onclick: () => markTipSeen(nextId),
      }),
    );
    const head = card.querySelector('.card-head');
    if (head && head.parentNode === card) head.after(el);
    else card.prepend(el);
    st.tipEl = el;
    st.shownTipId = nextId;
  }

  // ---------- 9. 团队页三家状态标签与弹层内容 ----------
  function engineStatus(eng) {
    const setup = setupData();
    const info = setup?.engines?.[eng];
    if (!info) return null;
    if (info.state === 'missing') return { state: 'missing', label: '没装', fix: info.fix || null };
    if (info.state === 'signed-out') return { state: 'signed-out', label: '没登录', fix: info.fix || null };
    return null;
  }

  function renderEngineFixContent(eng, { onUpdated, onReady, onClose } = {}) {
    const setup = setupData();
    const info = setup?.engines?.[eng] || {};
    const fix = info.fix || null;
    const busy = st.checking || info.state === 'checking';
    const name = ENGINE_NAME[eng] || eng;
    const desc =
      fix?.text ||
      (info.state === 'missing' ? `还没装 ${name}` : info.state === 'signed-out' ? `还没登录 ${name}` : `${name} 还没连上`);
    const url = safeHttpUrl(fix?.url);

    return h(
      'div',
      { class: 'ob-pop-body' },
      h('p', { class: 'ts-note', text: desc }),
      fix?.command ? commandRow(fix.command) : null,
      url ? h('a', { class: 'ob-pop-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: '查看说明' }) : null,
      h(
        'div',
        { class: 'ts-acts' },
        h('button', { class: 'btn small', type: 'button', text: '关闭', onclick: () => onClose?.() }),
        h(
          'button',
          {
            class: 'btn small primary',
            type: 'button',
            disabled: busy,
            onclick: async () => {
              const p = recheck();
              onUpdated?.();
              const next = await p;
              const cur = next?.engines?.[eng];
              if (cur?.state === 'ready') {
                toast(`${name} 已连上`);
                onReady?.();
              } else {
                onUpdated?.();
              }
            },
          },
          busy ? h('span', { class: 'spin light', 'aria-hidden': 'true' }) : null,
          busy ? '检查中…' : '重新检查',
        ),
      ),
    );
  }

  // ---------- 10. 设置页「新手引导」一行 ----------
  function settingsSection(leaveFn) {
    if (!setupData()) return null;
    return h(
      'section',
      { class: 'st-sec ob-settings-sec' },
      h(
        'div',
        { class: 'st-row first' },
        h(
          'div',
          { class: 'st-info' },
          h('span', { class: 'st-label', text: '新手引导' }),
          h('span', { class: 'st-hint', text: '重新打开三步上手卡片，并恢复各页面的提示条。' }),
        ),
        h('button', {
          type: 'button',
          class: 'btn small',
          text: '重新看一遍',
          onclick: () => reopenFromSettings(leaveFn),
        }),
      ),
    );
  }

  function onProjectCreated(p, body) {
    if (!p?.name) return;
    if (body?.idea && String(body.idea).trim()) {
      st.rememberedIdeas.set(p.name, String(body.idea).trim());
    }
    st.manualFallback.delete(p.name);
  }

  function onRoute() {
    renderGlobalBanner();
    syncPageTip();
  }

  window.onboarding = {
    hasSetup: () => !!setupData(),
    claudeOff: () => claudeUnavailable(setupData()),
    renderOverviewEmpty,
    renderOverviewTop,
    overviewSig,
    renderTalkBlock,
    offTitle,
    nowSig,
    engineStatus,
    renderEngineFixContent,
    settingsSection,
    onProjectCreated,
    recheck,
    reopenFromSettings,
    sync: syncFromState,
    onRoute,
    // 供测试检查状态用
    _state: st,
  };
})();
