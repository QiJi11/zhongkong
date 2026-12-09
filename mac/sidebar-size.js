'use strict';
// 收起态侧边栏窗口尺寸计算（不依赖 Electron，方便单测与 main.js 共用）。
// 宽 = 胶囊宽 + 右边距 4 + 左边留白 14（给角标和阴影），限制在 24–60；
// 高 = 胶囊高 + 上下各 14，限制在 40–160；非数字一律忽略（返回 null）。

const DEFAULT_COLLAPSED_SIZE = Object.freeze({ width: 44, height: 96 });
const PAD_RIGHT = 4; // 须与 app/public/sidebar.css 里 .sb-cap 的 right: 4px 保持一致，改一处要改另一处
const PAD_LEFT = 14;
const PAD_Y = 14;
const MIN_W = 24;
const MAX_W = 60;
const MIN_H = 40;
const MAX_H = 160;

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, Math.ceil(v)));
}

function collapsedSize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isFiniteNum(raw.width) || !isFiniteNum(raw.height)) return null;
  return {
    width: clamp(raw.width + PAD_RIGHT + PAD_LEFT, MIN_W, MAX_W),
    height: clamp(raw.height + PAD_Y * 2, MIN_H, MAX_H),
  };
}

module.exports = {
  DEFAULT_COLLAPSED_SIZE,
  MIN_W,
  MAX_W,
  MIN_H,
  MAX_H,
  collapsedSize,
};
