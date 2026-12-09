'use strict';
// 侧边栏展开/收起状态机（不依赖 DOM，页面和 Node 测试共用）。
// 解决收起动画期间收到 force-collapse 或鼠标划过又移开导致收起定时器被误清、窗口卡在展开尺寸的问题；
// 页面已收起且没有在等收起时再收到 force-collapse，直接再发一次 collapse 把主进程状态拉回来。
(function (global) {
  function createSidebarState({
    peekDelayMs = 120,
    leaveDelayMs = 180,
    collapseAnimMs = 260,
    reducedMotion = () => false,
    isHovered = () => false,
    isTyping = () => false,
    onPeekChange = () => {},
    onExpand = () => {},
    onCollapseStart = () => {},
    onCollapseEnd = () => {},
    setTimer = (...args) => setTimeout(...args),
    clearTimer = (id) => clearTimeout(id),
  } = {}) {
    let expanded = false;
    let peeking = false;
    let peekTimer = null;
    let leaveTimer = null;
    let collapseTimer = null;

    function setPeeking(next) {
      const v = !!next;
      if (peeking === v) return;
      peeking = v;
      onPeekChange(peeking);
    }

    function cancelPeek() {
      if (peekTimer !== null) {
        clearTimer(peekTimer);
        peekTimer = null;
      }
      setPeeking(false);
    }

    function cancelLeave() {
      if (leaveTimer !== null) {
        clearTimer(leaveTimer);
        leaveTimer = null;
      }
    }

    function cancelCollapse() {
      if (collapseTimer !== null) {
        clearTimer(collapseTimer);
        collapseTimer = null;
      }
    }

    function expand() {
      cancelPeek();
      cancelLeave();
      cancelCollapse();
      if (expanded) return false;
      expanded = true;
      onExpand();
      return true;
    }

    function collapseNow() {
      cancelPeek();
      cancelLeave();
      // 已经不在展开态时直接返回，不能把正在等动画结束的那次 collapseTimer 清掉
      if (!expanded) return false;
      cancelCollapse();
      expanded = false;
      onCollapseStart();
      const shrink = () => {
        collapseTimer = null;
        if (!expanded) onCollapseEnd();
      };
      if (reducedMotion()) shrink();
      else collapseTimer = setTimer(shrink, collapseAnimMs);
      return true;
    }

    function scheduleCollapse() {
      cancelLeave();
      leaveTimer = setTimer(() => {
        leaveTimer = null;
        if (isHovered() || isTyping()) return;
        collapseNow();
      }, leaveDelayMs);
    }

    // 收起态触发区域移入：只挂探出，不清 collapseTimer（真展开时由 expand 自己清）
    function rootEnter() {
      cancelLeave();
      if (expanded) return;
      setPeeking(true);
      if (peekTimer !== null) clearTimer(peekTimer);
      peekTimer = setTimer(() => {
        peekTimer = null;
        expand();
      }, peekDelayMs);
    }

    function rootLeave() {
      if (!expanded) {
        cancelPeek();
        return;
      }
      scheduleCollapse();
    }

    function drawerEnter() {
      cancelLeave();
    }

    function drawerLeave() {
      if (expanded) scheduleCollapse();
    }

    // 主进程光标轮询要求收起：打字时不收；展开时正常收；已收起且无待发定时器时补发一次 collapse 自愈
    function forceCollapse() {
      if (isTyping()) return;
      if (expanded) {
        collapseNow();
        return;
      }
      if (collapseTimer === null) onCollapseEnd();
    }

    return {
      expand,
      collapseNow,
      scheduleCollapse,
      rootEnter,
      rootLeave,
      drawerEnter,
      drawerLeave,
      forceCollapse,
      cancelPeek,
      isExpanded: () => expanded,
      isPeeking: () => peeking,
      isCollapsing: () => collapseTimer !== null,
    };
  }

  const api = { createSidebarState };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  global.zkSidebarState = api;
})(globalThis);
