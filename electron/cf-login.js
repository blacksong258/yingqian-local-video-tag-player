'use strict';
/**
 * cf-login.js — 「人机验证窗口」
 *
 * 有些刮削站点（JavDB 等）被 Cloudflare 保护，普通 HTTP 请求永远拿不到结果，
 * 必须由人点一次验证。这里开一个真实窗口让用户操作，然后把 Cookie + User-Agent 收回来。
 *
 * 注意：cf_clearance 绑定「出口 IP + User-Agent」，所以窗口必须走和刮削完全相同的代理，
 * 并把窗口 UA 一起存下来，刮削时原样带上，否则验证过了也照样 403。
 *
 * 接口设计成「启动 + 轮询」两步：
 *   start() 立即返回，不占用一个长连接的 HTTP 请求（长连接很容易被前端超时/刷新打断）；
 *   前端每 1.5 秒问一次 getState()，窗口结束就能拿到结果。
 *
 * 由主进程（main.js）与本地服务（app/server.js）共用。
 */
const fs = require('fs');
const path = require('path');
const { BrowserWindow, session } = require('electron');

const PARTITION = 'persist:cf';
const APP_DIR = path.join(__dirname, 'app');
const IS_ELECTRON = !!(process.versions && process.versions.electron);

let cfWin = null;
let lastResult = null;      // 最近一次结果，供前端轮询取走
let startedAt = 0;
let domain = '';
let onDoneHook = null;

/** 直接写进 app.log：Electron 版 console.log 不进日志文件，诊断信息必须自己落盘 */
function logLine(msg) {
  const text = String(msg);
  try { console.log(text); } catch (_) { /* 无控制台 */ }
  if (!IS_ELECTRON) return;
  try {
    const { DIRS } = require(path.join(APP_DIR, 'lib', 'store.js'));
    const dir = DIRS.data;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'app.log');
    let size = 0;
    try { size = fs.statSync(file).size; } catch (_) {}
    if (size > 256 * 1024) fs.writeFileSync(file, '');
    fs.appendFileSync(file, `[${new Date().toLocaleString('zh-CN')}] ${text}\n`, 'utf8');
  } catch (_) { /* 日志失败不影响主流程 */ }
}

function domainMatch(cookieDomain, target) {
  const a = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
  const b = String(target || '').replace(/^\./, '').toLowerCase();
  return !!a && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));
}

function isBusy() {
  return !!(cfWin && !cfWin.isDestroyed());
}

/** 读「设置 → 网络」里的代理，和刮削用同一条出口 */
async function currentProxy() {
  try {
    const { DIRS } = require(path.join(APP_DIR, 'lib', 'store.js'));
    const cfg = JSON.parse(fs.readFileSync(path.join(DIRS.data, 'config.json'), 'utf8'));
    const setting = (cfg.settings && cfg.settings.proxy) || 'auto';
    const net = require(path.join(APP_DIR, 'lib', 'net.js'));
    const proxy = await net.resolveProxy(setting);
    return { proxy, setting };
  } catch (e) {
    logLine('[cf] 读取代理设置失败：' + e.message);
    return { proxy: '', setting: 'auto' };
  }
}

function getState() {
  return {
    desktop: IS_ELECTRON,
    busy: isBusy(),
    startedAt,
    domain,
    result: lastResult,
  };
}

/**
 * 打开验证窗口；立即返回，不等验证完成。
 * @param {object} opts { url, domain }
 * @param {function} onDone 结束回调（可用来把 Cookie 写回刮削源）
 */
async function start(opts = {}, onDone) {
  const url = String(opts.url || 'https://javdb.com/');
  let host = String(opts.domain || '');
  if (!host) { try { host = new URL(url).hostname; } catch (_) { host = ''; } }

  if (isBusy()) return { ok: false, busy: true, error: '验证窗口已经打开了，先在里面完成验证' };

  domain = host;
  startedAt = Date.now();
  lastResult = null;
  onDoneHook = typeof onDone === 'function' ? onDone : null;

  const { proxy, setting } = await currentProxy();
  logLine(`[cf] 打开验证窗口 ${url}（代理设置=${setting}，实际出口=${proxy || '直连'}）`);

  try {
    cfWin = new BrowserWindow({
      width: 1180,
      height: 840,
      title: '完成人机验证后会自动保存并关闭 · 影签',
      autoHideMenuBar: true,
      backgroundColor: '#0f1117',
      webPreferences: {
        partition: PARTITION,
        nodeIntegration: false,
        contextIsolation: true,
        spellcheck: false,
        sandbox: false,
      },
    });
  } catch (e) {
    cfWin = null;
    logLine('[cf] 创建验证窗口失败：' + e.message);
    lastResult = { ok: false, error: '创建验证窗口失败：' + e.message };
    return { ok: false, error: lastResult.error };
  }

  const ses = cfWin.webContents.session;
  // 自动弹出来时一定要抢到前台，不然用户点了「刮削」还是什么都没看到
  try {
    cfWin.once('ready-to-show', () => {
      if (!cfWin || cfWin.isDestroyed()) return;
      try { cfWin.show(); cfWin.moveTop(); cfWin.focus(); cfWin.flashFrame(true); } catch (_) {}
    });
  } catch (_) {}
  // 关窗后再读 UA 会是空串，先留一份兜底值
  let fallbackUa = '';
  try { fallbackUa = cfWin.webContents.getUserAgent() || ''; } catch (_) {}

  let settled = false;
  let timer = null;
  let autoClosing = false;
  let hardTimer = null;

  const finish = async (reason, detail) => {
    if (settled) return;
    settled = true;
    if (timer) clearInterval(timer);
    if (hardTimer) clearTimeout(hardTimer);
    let result;
    try {
      const cookies = await ses.cookies.get({});
      const list = cookies.filter((c) => domainMatch(c.domain, domain));
      const cookie = list.map((c) => `${c.name}=${c.value}`).join('; ');
      // 关键：只有拿到 cf_clearance 才算真的过了验证。
      // 光有 over18 / locale 这些 Cookie 也会被当成「成功」，结果刮削照样 403，
      // 用户就会以为是「验证了还是刮不到」。
      const clearance = list.filter((c) => c.name === 'cf_clearance');
      let ua = fallbackUa;
      try { if (cfWin && !cfWin.isDestroyed()) ua = cfWin.webContents.getUserAgent() || fallbackUa; } catch (_) {}
      const title = (() => { try { return cfWin && !cfWin.isDestroyed() ? cfWin.webContents.getTitle() : ''; } catch (_) { return ''; } })();
      const blocked = /attention required/i.test(title || '');
      result = {
        ok: clearance.length > 0,
        cookie,
        userAgent: ua,
        count: list.length,
        cfClearance: clearance.length > 0,
        blocked,
        proxy,
        reason,
        detail: blocked
          ? '页面显示 Attention Required：当前代理出口 IP 被 Cloudflare 直接拦，换节点/开全局再试'
          : (detail || ''),
      };
    } catch (e) {
      result = { ok: false, error: e.message };
    }
    if (cfWin && !cfWin.isDestroyed()) { try { cfWin.destroy(); } catch (_) {} }
    cfWin = null;
    lastResult = result;
    logLine(result.ok
      ? `[cf] 验证结束：已拿到 cf_clearance（共 ${result.count} 条 Cookie，${result.reason}）`
      : `[cf] 验证结束：没拿到 cf_clearance（${result.reason || result.error}）${result.detail ? ' ' + result.detail : ''}`);
    if (onDoneHook) {
      try { await onDoneHook(result); } catch (e) { logLine('[cf] 回调失败：' + e.message); }
      onDoneHook = null;
    }
  };

  try {
    await ses.setProxy(proxy
      ? { proxyRules: 'http://' + proxy, proxyBypassRules: '<-loopback>' }
      : { proxyRules: 'direct://', proxyBypassRules: '<-loopback>' });
  } catch (e) {
    logLine('[cf] 设置代理失败：' + e.message);
  }

  cfWin.on('closed', () => { if (!settled) finish(autoClosing ? '已自动识别验证完成' : '用户关闭窗口'); });

  // 站内页面会不停改标题，验证期间锁住提示语，让用户知道该点哪里
  let titleHint = '勾选「确认您是人类」后会自动保存并关闭 · 影签';
  cfWin.on('page-title-updated', (e) => {
    if (!isBusy()) return;
    e.preventDefault();
    try { cfWin.setTitle(titleHint); } catch (_) {}
  });

  // 打不开页面时把真实原因带出来（代理不通 / DNS 失败），不然用户只看到白屏
  cfWin.webContents.on('did-fail-load', (_e, code, desc, failedUrl) => {
    if (code === -3) return;  // ERR_ABORTED：正常跳转
    logLine(`[cf] 页面加载失败 ${code} ${desc} ${failedUrl}`);
    finish('页面打不开', `${desc}（${code}）`);
  });

  cfWin.loadURL(url).catch((e) => { logLine('[cf] loadURL 异常：' + e.message); });

  // 自动收盘：拿到 cf_clearance 且标题不再是验证页，就认为过了
  let blockedNotified = false;
  timer = setInterval(async () => {
    if (settled || !cfWin || cfWin.isDestroyed()) return;
    try {
      const pageTitle = (cfWin.webContents.getTitle() || '');
      if (/attention required/i.test(pageTitle) && !blockedNotified) {
        blockedNotified = true;
        titleHint = '⚠ 当前代理节点被 Cloudflare 直接拦截，换个节点/开全局再来 · 影签';
        try { cfWin.setTitle(titleHint); cfWin.flashFrame(true); } catch (_) {}
        logLine('[cf] 验证窗口里显示 Attention Required：出口 IP 被按风险拦掉，换节点才有用');
      }
      const cookies = await ses.cookies.get({});
      const cleared = cookies.some((c) => c.name === 'cf_clearance' && domainMatch(c.domain, domain));
      if (!cleared) return;
      const title = (cfWin.webContents.getTitle() || '');
      if (/just a moment|attention required|请稍候|verifying/i.test(title)) return;
      if (timer) clearInterval(timer);
      timer = null;
      autoClosing = true;
      logLine('[cf] 已拿到 cf_clearance，1.5 秒后自动关闭窗口');
      setTimeout(() => { if (cfWin && !cfWin.isDestroyed()) cfWin.close(); }, 1500);
    } catch (_) {}
  }, 1500);

  hardTimer = setTimeout(() => finish('超时'), 300000);

  return { ok: true, started: true, proxy, setting };
}

/** 关掉窗口（前端「取消」按钮 / 测试用） */
function cancel() {
  if (cfWin && !cfWin.isDestroyed()) { try { cfWin.close(); } catch (_) {} return true; }
  return false;
}

const CF_TITLE_RE = /just a moment|attention required|请稍候|verifying|checking your browser|ddos-guard/i;

/**
 * 用 Chromium 打开页面并取回渲染后的 HTML。
 * 用于被 Cloudflare 保护的站点：普通 HTTP 请求会被指纹识别拦掉，
 * 走真实浏览器才能拿到和用户看到一致的页面。
 */
async function fetchHtml(targetUrl, opts = {}) {
  if (!IS_ELECTRON) throw new Error('浏览器抓取只在桌面版可用');
  const url = String(targetUrl || '');
  if (!/^https?:/i.test(url)) throw new Error('抓取地址不合法');
  const timeout = Math.max(8000, Math.min(90000, Number(opts.timeout) || 45000));
  const challengeWait = Math.max(0, Math.min(60000, Number(opts.challengeWait) || 40000));
  // visible: true=一直显示 / false=一直隐藏 / 'auto'(默认)=只在疑似人机验证时弹出来
  const showMode = opts.visible === false ? 'never' : (opts.visible === true ? 'always' : 'auto');
  const revealAfter = Math.max(1500, Math.min(20000, Number(opts.revealAfter) || 4000));
  // 站点名，用来写窗口标题（「正在通过 xxx 的人机验证」）
  let siteName = '';
  try { siteName = new URL(url).hostname.replace(/^www\./, ''); } catch (_) { siteName = ''; }

  const { proxy } = await currentProxy();
  const ses = session.fromPartition(PARTITION);
  try {
    await ses.setProxy(proxy
      ? { proxyRules: 'http://' + proxy, proxyBypassRules: '<-loopback>' }
      : { proxyRules: 'direct://', proxyBypassRules: '<-loopback>' });
  } catch (_) {}

  // 18 岁确认门：先塞好 Cookie，能省掉一次跳转
  try {
    const origin = new URL(url).origin;
    await ses.cookies.set({ url: origin, name: 'over18', value: '1' });
    await ses.cookies.set({ url: origin, name: 'over18', value: '18' });
  } catch (_) {}

  const w = new BrowserWindow({
    show: showMode === 'always',
    width: 1180,
    height: 840,
    title: '正在打开页面 · 影签',
    autoHideMenuBar: true,
    backgroundColor: '#0f1117',
    webPreferences: {
      partition: PARTITION,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      spellcheck: false,
      // 隐藏窗口默认会被 Chromium 降频，Cloudflare 的 JS 挑战靠定时器/rAF 推进，
      // 一降频就永远过不去，必须显式关掉后台节流
      backgroundThrottling: false,
    },
  });
  try { w.webContents.setBackgroundThrottling(false); } catch (_) {}

  let cleanupDone = false;
  let keepOpen = false;
  const cleanup = () => {
    if (cleanupDone) return;
    cleanupDone = true;
    try { if (!w.isDestroyed()) w.destroy(); } catch (_) {}
  };
  w.on('closed', () => { cleanupDone = true; });

  /* ---- 窗口标题：站内页面会不停改标题，验证期间锁住提示语 ---- */
  let forcedTitle = '';
  const setHint = (t) => { forcedTitle = t; try { w.setTitle(t); } catch (_) {} };
  w.on('page-title-updated', (e) => {
    if (!forcedTitle) return;
    e.preventDefault();
    try { w.setTitle(forcedTitle); } catch (_) {}
  });

  /* ---- 有些环境下渲染进程会崩（GPU 崩、驱动问题），此时 webContents 会被销毁，
         再碰它一律抛「Object has been destroyed」。这里统一兜住，换成能看懂的话 ---- */
  let renderGone = '';
  try {
    w.webContents.on('render-process-gone', (_e, detail) => {
      renderGone = (detail && detail.reason) || 'crashed';
      logLine('[cf] 渲染进程结束：' + renderGone);
    });
  } catch (_) {}
  const alive = () => {
    try { return !w.isDestroyed() && !!w.webContents && !w.webContents.isDestroyed(); } catch (_) { return false; }
  };

  /* ---- 需要人出手时把窗口亮出来（这就是「网页跳出来」的那一步） ---- */
  let revealed = false;
  const reveal = (why) => {
    if (revealed || showMode === 'never') return;
    if (w.isDestroyed()) return;
    revealed = true;
    setHint(`⚠ 需要你手动过一下 ${siteName} 的人机验证（完成会自动关闭）· 影签`);
    try {
      w.moveTop();
      w.show();
      w.focus();
      w.flashFrame(true);
    } catch (_) {}
    logLine(`[cf] 已把验证窗口弹到前台（${why}）`);
  };

  try {
    await ses.setProxy(proxy
      ? { proxyRules: 'http://' + proxy, proxyBypassRules: '<-loopback>' }
      : { proxyRules: 'direct://', proxyBypassRules: '<-loopback>' });
  } catch (_) {}

  try {
    await new Promise((resolve, reject) => {
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        if (err) reject(err); else resolve();
      };
      const t = setTimeout(() => finish(new Error('打开页面超时')), timeout);
      w.webContents.once('did-finish-load', () => finish(null));
      w.webContents.once('did-fail-load', (_e, code, desc) => {
        if (code === -3) return;   // 被重定向打断，忽略
        finish(new Error(`页面打不开：${desc}（${code}）`));
      });
      w.loadURL(url).catch((e) => finish(e));
    });

    // 有些站首屏是一张「Redirecting...」跳转页，等它自己跳完、地址稳定下来再取
    try {
      let lastUrl = w.webContents.getURL();
      let stableSince = Date.now();
      const settleDeadline = Date.now() + 8000;
      while (Date.now() < settleDeadline) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 400));
        const now = w.webContents.getURL();
        if (now !== lastUrl) { lastUrl = now; stableSince = Date.now(); continue; }
        const state = await w.webContents.executeJavaScript('document.readyState').catch(() => '');
        if (state === 'complete' && Date.now() - stableSince > 1200) break;
      }
    } catch (_) {}

    // Cloudflare 挑战页：等它自己过（有 cf_clearance 时通常几百毫秒就放行）
    const startedChallenge = Date.now();
    const deadline = startedChallenge + challengeWait;
    let lastTitle = '';
    let hardSince = 0;
    for (;;) {
      if (!alive()) {
        // 渲染进程崩溃 / 窗口被关：不要让它以「Object has been destroyed」这种话糊到用户脸上
        throw new Error(renderGone
          ? `内置浏览器崩了（${renderGone}），再点一次刮削即可`
          : '验证窗口被关掉了，再点一次刮削即可');
      }
      // eslint-disable-next-line no-await-in-loop
      let title = '';
      // eslint-disable-next-line no-await-in-loop
      try { title = await w.webContents.executeJavaScript('document.title || ""'); } catch (_) { title = ''; }
      if (!CF_TITLE_RE.test(title)) break;
      lastTitle = title;
      // 自己过不去就把窗口亮出来，让人点一下 —— 不然用户只会看到「刮削不到」。
      // 「Attention Required!」是按 IP 硬拦，更得让人亲眼看到，才好判断要换节点。
      if (Date.now() - startedChallenge > revealAfter) {
        reveal(/attention required/i.test(title) ? 'Cloudflare 按出口 IP 拦截' : '出现人机验证');
      }
      // Attention Required 是按出口 IP 硬拦，等满 45 秒毫无意义：
      // 窗口亮出来给人看 8 秒，确认不是自己网络问题后就判定失败，省下大半分钟
      if (/attention required/i.test(title)) {
        if (!hardSince) hardSince = Date.now();
        else if (Date.now() - hardSince > 8000) {
          keepOpen = revealed;
          logLine(`[cf] Attention Required：出口 IP 被拦，${Math.round((Date.now() - startedChallenge) / 1000)}s 判定失败`);
          throw new Error('站点被 Cloudflare 判定为风险请求（Attention Required），是当前代理出口 IP 被拦，换一个代理节点或开全局后重试');
        }
      } else {
        hardSince = 0;
      }
      if (Date.now() > deadline) {
        let cleared = false;
        // eslint-disable-next-line no-await-in-loop
        try { cleared = (await ses.cookies.get({})).some((c) => c.name === 'cf_clearance'); } catch (_) {}
        let pageUrl = '';
        try { pageUrl = alive() ? w.webContents.getURL() : ''; } catch (_) {}
        logLine(`[cf] 挑战未通过：title=${JSON.stringify(title)} url=${pageUrl} cf_clearance=${cleared}`);
        keepOpen = revealed;   // 弹过窗就别立刻关掉，让用户看清页面到底是拦还是验证
        // 「Attention Required!」不是等人点的验证，而是 Cloudflare 直接按出口 IP 拦掉
        if (/attention required/i.test(title)) {
          throw new Error('站点被 Cloudflare 判定为风险请求（Attention Required），是当前代理出口 IP 被拦，换一个代理节点或开全局后重试');
        }
        throw new Error('站点的人机验证还没过（先点一次「过 Cloudflare 验证」）');
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 700));
    }

    if (!alive()) {
      throw new Error(renderGone ? `内置浏览器崩了（${renderGone}），再点一次刮削即可` : '验证窗口被关掉了，再点一次刮削即可');
    }
    let html = '';
    try {
      html = await w.webContents.executeJavaScript('document.documentElement.outerHTML');
    } catch (e) {
      throw new Error('读取页面内容失败：' + (e && e.message ? e.message : e));
    }
    let finalUrl = '';
    try { finalUrl = w.webContents.getURL(); } catch (_) { finalUrl = url; }
    if (revealed) {
      // 验证刚过：让用户看到页面出来了，再收窗
      setHint('✔ 已通过验证，正在读取列表 · 影签');
      try { w.flashFrame(false); } catch (_) {}
      await new Promise((r) => setTimeout(r, 900));
    }
    return { text: String(html || ''), url: finalUrl, proxy, revealed, challenged: !!lastTitle };
  } finally {
    if (keepOpen) {
      // 保留 15 秒给用户看清楚（之后自动关闭，不留后台窗口）
      if (alive()) {
        try {
          setHint(`✖ 没通过验证：${/attention required/i.test(String(w.webContents.getTitle())) ? '当前代理节点被拦截' : '需要重新验证'} · 影签`);
        } catch (_) {}
      }
      setTimeout(cleanup, 15000);
    } else {
      cleanup();
    }
  }
}

module.exports = { start, cancel, getState, isBusy, logLine, currentProxy, fetchHtml };
