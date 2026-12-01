'use strict';
// 终端视图：接上项目里真正的 Claude Code（tmux 会话）。对话视图处理不了的情况都可以来这里。
(() => {
  let term = null;
  let fitAddon = null;
  let ws = null;
  let wsProject = null;
  let wsOpenedAt = 0;
  let quickFails = 0;
  let termError = '';
  let visible = false;

  function ensureTerm() {
    if (term) return true;
    if (!window.Terminal || !window.FitAddon) return false;
    term = new window.Terminal({
      fontFamily: '"SF Mono", Menlo, Monaco, "PingFang SC", monospace',
      fontSize: 13,
      lineHeight: 1.18,
      cursorBlink: true,
      scrollback: 2000,
      macOptionClickForcesSelection: true,
      theme: { background: '#15161a', foreground: '#e8e6e1', cursor: '#e8e6e1', selectionBackground: '#3d4250', black: '#1d1f24', brightBlack: '#5c6370' },
    });
    fitAddon = new window.FitAddon.FitAddon();
    term.loadAddon(fitAddon);
    term.open($('term'));
    term.onData((d) => wsSend({ t: 'i', d }));
    term.onResize(({ cols, rows }) => wsSend({ t: 'r', c: cols, r: rows }));
    new ResizeObserver(() => {
      if (!visible) return;
      try {
        fitAddon.fit();
      } catch {}
    }).observe($('term'));
    return true;
  }
  function wsSend(m) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(m));
  }
  function note(kind) {
    const el = $('termNote');
    if (!kind) return (el.hidden = true);
    el.hidden = false;
    const p = currentProject();
    let card;
    if (kind === 'nosetup') card = h('div', { class: 'empty-card' }, h('h2', { text: '终端组件还没装好' }), h('p', { text: '在 _zhongkong 文件夹里双击「安装.command」，装完重新打开中控。' }));
    else if (kind === 'error')
      card = h(
        'div',
        { class: 'empty-card' },
        h('h2', { text: '终端连不上' }),
        h('p', { text: termError || '连接反复断开。' }),
        h(
          'div',
          { class: 'acts' },
          h('button', {
            class: 'btn primary',
            type: 'button',
            text: '重试',
            onclick: () => {
              quickFails = 0;
              termError = '';
              sync();
            },
          }),
        ),
      );
    else
      card = h(
        'div',
        { class: 'empty-card' },
        h('h2', { text: '项目经理还没上班' }),
        h('p', { text: `开始后，Claude 会在「${p?.name || ''}」里读规则、按分工派活。关掉中控它也会继续跑。` }),
        h(
          'div',
          { class: 'acts' },
          h('button', { class: 'btn primary', type: 'button', text: '开始新对话', onclick: () => startClaude(p, 'new') }),
          h('button', { class: 'btn', type: 'button', text: '接着上次的对话', onclick: () => startClaude(p, 'continue') }),
        ),
      );
    fill(el, card);
  }
  function sync() {
    if (!visible) return;
    const p = currentProject();
    if (!S.setupOk) {
      disconnect();
      return note('nosetup');
    }
    if (!p || p.state === 'off') {
      disconnect();
      return note('off');
    }
    if (quickFails >= 3) return note('error');
    if (wsProject === p.name && ws) return;
    note(null);
    connect(p.name);
  }
  function connect(name) {
    disconnect();
    if (!ensureTerm()) return note('nosetup');
    term.reset();
    try {
      fitAddon.fit();
    } catch {}
    const q = new URLSearchParams({ project: name, token: TOKEN, cols: term.cols, rows: term.rows });
    const sock = new WebSocket(`ws://${location.host}/ws/term?${q}`);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    wsProject = name;
    wsOpenedAt = Date.now();
    sock.onopen = () => term.focus();
    sock.onmessage = (e) => term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      wsProject = null;
      if (Date.now() - wsOpenedAt < 2500) {
        quickFails++;
        termError = '终端连上就断开了。可能是 tmux 或 python3 没装好，或者 Claude 一启动就退出了（没登录、模型名不对）。';
      } else quickFails = 0;
      setTimeout(refresh, 300);
    };
  }
  function disconnect() {
    if (!ws) return;
    const w = ws;
    ws = null;
    wsProject = null;
    w.onclose = null;
    try {
      w.close();
    } catch {}
  }

  views.term = {
    show() {
      visible = true;
      sync();
      setTimeout(() => {
        try {
          fitAddon?.fit();
        } catch {}
        term?.focus();
      }, 30);
    },
    hide() {
      visible = false;
      // 切走就断开，回来再接；tmux 里的会话不受影响
      disconnect();
    },
    reset() {
      quickFails = 0;
      termError = '';
      disconnect();
    },
    update: sync,
    disconnect,
  };
})();
