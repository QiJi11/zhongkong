'use strict';
// 侧边栏窗口与 Electron 主进程的桥：展开/收起窗口尺寸、按胶囊大小更新收起尺寸、点击条目交给主窗口打开
const { contextBridge, ipcRenderer } = require('electron');

const IS_WIN = process.platform === 'win32';
let lastIgnore = null;

function syncIgnoreMouse(ignore) {
  if (!IS_WIN) return;
  const next = !!ignore;
  if (next === lastIgnore) return;
  lastIgnore = next;
  ipcRenderer.send('sidebar:ignore-mouse', next);
}

contextBridge.exposeInMainWorld('zkSidebar', {
  expand: () => {
    syncIgnoreMouse(false);
    ipcRenderer.send('sidebar:expand');
  },
  collapse: () => {
    syncIgnoreMouse(true);
    ipcRenderer.send('sidebar:collapse');
  },
  size: (s) => ipcRenderer.send('sidebar:size', s),
  open: (link) => ipcRenderer.send('sidebar:open', String(link || '')),
  onCollapse: (fn) => {
    if (typeof fn === 'function') ipcRenderer.on('sidebar:force-collapse', () => fn());
  },
});

// Windows 上让透明区域不挡住下面窗口的点击：鼠标碰到胶囊或已展开的卡片时关闭穿透，滑到透明空白处时打开穿透（带 forward 继续收 mousemove）
if (IS_WIN) {
  const isSolidAt = (target, x, y) => {
    const check = (el) => {
      if (!el || typeof el.closest !== 'function') return false;
      if (el.closest('.sb-cap')) return true;
      const drawer = el.closest('.sb-drawer');
      if (drawer && drawer.getAttribute('aria-hidden') === 'false') return true;
      return false;
    };
    if (check(target)) return true;
    const hit = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
    return check(hit);
  };

  window.addEventListener('DOMContentLoaded', () => {
    syncIgnoreMouse(true);
    window.addEventListener(
      'mousemove',
      (e) => {
        syncIgnoreMouse(!isSolidAt(e.target, e.clientX, e.clientY));
      },
      { passive: true },
    );
    document.addEventListener('mouseleave', () => {
      const root = document.getElementById('sbRoot');
      if (!root || !root.classList.contains('expanded')) syncIgnoreMouse(true);
    });
  });
}
