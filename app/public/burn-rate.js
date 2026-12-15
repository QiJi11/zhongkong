'use strict';
// 侧边栏额度小字：最近 1 小时的消耗速度（lib/sidebar.mjs 的 burnRate）换成看得懂的说法（不依赖 DOM，页面和 Node 测试共用，同 sidebar-state.js）。
// 照现在的速度在重置之前就会用完：写「照这速度约 N 分钟用完」，超过 90 分钟写「照这速度约 X 小时用完」（保留到半小时）；
// 没有重置时间时，速度到每小时 100% 及以上也这样写；撑得到重置：照旧写「每小时约 X%」；速度是 0、没有数据或不知道用了多少：不显示。
// 撑得到重置、但速度到每小时 100% 及以上（离重置只剩几分钟时才会这样）：也不显示，免得又写出「每小时约 231.2%」这种看不懂的说法。
// 鼠标停上去的提示（tip）里保留原始数字：「最近 1 小时每小时约用掉 X%」
(function (global) {
  const HOUR_MS = 3600000;
  const num = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''));
  const known = (v) => v != null && v !== '' && Number.isFinite(Number(v));

  // q：{ burnRate, used, resetsAt }（同 /api/sidebar 的 quotas[]，resetsAt 是毫秒时间戳）；返回 { text, tip }，不显示时是空字符串
  function burnRateText(q, now = Date.now()) {
    const { burnRate, used, resetsAt } = q || {};
    if (!known(burnRate) || Number(burnRate) <= 0 || !known(used)) return { text: '', tip: '' };
    const rate = Number(burnRate);
    const tip = `最近 1 小时每小时约用掉 ${num(rate)}%`;
    const left = 100 - Number(used);
    if (left <= 0) return { text: '', tip };
    const hoursLeft = left / rate;
    const reset = known(resetsAt) && Number(resetsAt) > 0 ? Number(resetsAt) : null;
    const runsOut = reset != null ? now + hoursLeft * HOUR_MS < reset : rate >= 100;
    if (!runsOut) return { text: rate >= 100 ? '' : `每小时约 ${num(rate)}%`, tip };
    const minutes = Math.max(1, Math.round(hoursLeft * 60));
    if (minutes <= 90) return { text: `照这速度约 ${minutes} 分钟用完`, tip };
    return { text: `照这速度约 ${num(Math.round(minutes / 30) / 2)} 小时用完`, tip };
  }

  const api = { burnRateText };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  global.zkBurnRate = api;
})(globalThis);
