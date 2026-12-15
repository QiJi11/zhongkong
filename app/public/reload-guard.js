'use strict';
// 通行码过期了就自动重新载入页面（主页面和侧边栏共用；不依赖 DOM，页面和 Node 测试共用，同 sidebar-state.js）。
// 中控后台每次启动都换一把新通行码，开着的页面拿旧通行码请求 /api/... 一律回 403。遇到 403 时问一下免通行码的 /healthz：
// 后台还活着，就是通行码过期了，重新载入页面拿新的；连不上照旧算「未连接」，由页面每隔一会儿再试。
// 防止来回刷新：上次自动重新载入的时间和连续自动载入了几次记在 sessionStorage。30 秒内刚载入过先不再载入（页面写「中控刚重启过，正在重新连接…」），
// 过了 30 秒再试一次；连续自动载入 2 次还是 403，就不再自动载入，页面停在「页面过期了，请重新打开中控」，只留「重试」。请求成功了（ok()）次数清零。
// 页面上有没保存的东西时（canReload 返回 false）先不载入，交给页面挂提示，等用户自己点刷新（reloadNow：先问后台在不在，不在就不载入）。
// onForbidden() 的结果：'reload' 正在重新载入；'hold' 有没保存的东西、先不载入；'wait' 30 秒内刚自动载入过、过一会儿再试；
// 'expired' 连续自动载入了 2 次还是 403、不再自动载入；'offline' 后台连不上
(function (global) {
  const RELOAD_WINDOW_MS = 30000;
  // 调了重新载入、10 秒后页面还在（没载入成）：放开，下一次 403 照常判断
  const RELOAD_WAIT_MS = 10000;
  // 连续自动载入几次还是 403 就不再自动载入
  const MAX_AUTO_RELOADS = 2;

  function sessionStore() {
    try {
      return global.sessionStorage || null;
    } catch {
      return null;
    }
  }

  // 后台活着：/healthz 不要通行码，回 { ok: true }
  async function pingHealth() {
    const r = await fetch('/healthz', { cache: 'no-store' });
    if (!r.ok) return false;
    const body = await r.json().catch(() => null);
    return !!(body && body.ok);
  }

  function createReloadGuard({
    key = 'zk.autoReloadAt',
    windowMs = RELOAD_WINDOW_MS,
    waitMs = RELOAD_WAIT_MS,
    maxAuto = MAX_AUTO_RELOADS,
    storage = sessionStore(),
    now = () => Date.now(),
    ping = pingHealth,
    reload = () => global.location.reload(),
    canReload = () => true,
    beforeReload = () => {},
    setTimer = (fn, ms) => setTimeout(fn, ms),
  } = {}) {
    // 连续自动载入了几次（每次自动载入加一，请求成功清零）
    const countKey = `${key}.count`;
    let pending = null;
    let reloading = false;

    function readNum(k) {
      try {
        const v = Number(storage?.getItem(k));
        return Number.isFinite(v) && v > 0 ? v : 0;
      } catch {
        return 0;
      }
    }

    function clear(k) {
      try {
        if (storage?.getItem(k) != null) storage.removeItem(k);
      } catch {}
    }

    const lastReloadAt = () => readNum(key);
    const autoCount = () => readNum(countKey);

    function doReload() {
      try {
        beforeReload();
      } catch {}
      try {
        storage?.setItem(key, String(now()));
      } catch {}
      reloading = true;
      setTimer(() => {
        reloading = false;
      }, waitMs);
      reload();
    }

    async function alive() {
      try {
        return !!(await ping());
      } catch {
        return false;
      }
    }

    async function check() {
      if (!(await alive())) return 'offline';
      if (reloading) return 'reload';
      const count = autoCount();
      if (count >= maxAuto) return 'expired';
      const last = lastReloadAt();
      const age = now() - last;
      if (last && age >= 0 && age < windowMs) return 'wait';
      let ok = false;
      try {
        ok = !!canReload();
      } catch {}
      if (!ok) return 'hold';
      try {
        storage?.setItem(countKey, String(count + 1));
      } catch {}
      doReload();
      return 'reload';
    }

    // 页面上几处请求同时拿到 403：只问一次 /healthz、只重载一次
    function onForbidden() {
      if (reloading) return Promise.resolve('reload');
      if (!pending) {
        pending = check().finally(() => {
          pending = null;
        });
      }
      return pending;
    }

    // 用户自己点的「点这里刷新」「重试」：不受 30 秒和次数的限制，照样记下时间；
    // 但先问一下后台在不在，不在就不载入、返回 false（载入失败的话 Mac 软件的主窗口会变成一片空白）
    async function reloadNow() {
      if (reloading) return true;
      if (!(await alive())) return false;
      doReload();
      return true;
    }

    // 请求成功了（通行码是对的）：清掉上次载入的时间和连续次数，下次后台重启照常马上载入
    function ok() {
      clear(key);
      clear(countKey);
    }

    return { onForbidden, reloadNow, ok, lastReloadAt, autoCount, isReloading: () => reloading };
  }

  const api = { createReloadGuard, RELOAD_WINDOW_MS, MAX_AUTO_RELOADS };
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  global.zkReloadGuard = api;
})(globalThis);
