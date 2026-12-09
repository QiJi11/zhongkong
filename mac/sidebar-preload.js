'use strict';
// 侧边栏窗口与 Electron 主进程的桥：展开/收起窗口尺寸、按胶囊大小更新收起尺寸、点击条目交给主窗口打开
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zkSidebar', {
  expand: () => ipcRenderer.send('sidebar:expand'),
  collapse: () => ipcRenderer.send('sidebar:collapse'),
  size: (s) => ipcRenderer.send('sidebar:size', s),
  open: (link) => ipcRenderer.send('sidebar:open', String(link || '')),
  onCollapse: (fn) => {
    if (typeof fn === 'function') ipcRenderer.on('sidebar:force-collapse', () => fn());
  },
});
