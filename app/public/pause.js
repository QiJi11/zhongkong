'use strict';
// 右侧额度面板上的暂停提示：5 小时额度展示预计恢复时间，7 天额度给「继续」按钮解除本周期暂停。
(() => {
  const pad2 = (n) => String(n).padStart(2, '0');
  function pauseClock(t) {
    const d = new Date(t);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function enginePauseNote(engine) {
    const p = S.pauses?.[engine];
    if (p?.window === 'off' || S.enginesOff?.[engine]) {
      return h(
        'div',
        { class: 'epause epause-off', title: '你手动停用的，在职位页启用' },
        h('span', { class: 'epause-txt', text: '已停用' }),
      );
    }
    if (!p?.paused) return null;
    if (p.window === '7d') {
      const btn = h('button', {
        class: 'pause-resume-btn',
        type: 'button',
        text: '继续',
        onclick: async (e) => {
          e.stopPropagation();
          btn.disabled = true;
          try {
            const r = await api('/api/pause/resume', { method: 'POST', body: { engine } });
            const n = r.dispatched?.length || 0;
            toast(n ? `已恢复 ${ENGINE_NAME[engine] || engine} 派活，已派出 ${n} 项排队任务` : `已恢复 ${ENGINE_NAME[engine] || engine} 派活`);
            await refresh();
          } catch (err) {
            toast(err.message, true);
            btn.disabled = false;
          }
        },
      });
      return h(
        'div',
        { class: 'epause epause-7d' },
        h('span', { class: 'epause-txt', text: `7 天额度 ${p.pct}%，等你说继续` }),
        btn,
      );
    }
    const at = p.resetAt ? pauseClock(p.resetAt) : '';
    return h(
      'div',
      { class: 'epause epause-5h' },
      h('span', { class: 'epause-txt', text: `已暂停派活：5 小时额度 ${p.pct}%${at ? `，约 ${at} 恢复` : ''}` }),
    );
  }

  window.enginePauseNote = enginePauseNote;
})();
