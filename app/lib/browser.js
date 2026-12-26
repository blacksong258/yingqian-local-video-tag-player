'use strict';
/**
 * browser.js — 用内置 Chromium 取页面（仅在桌面版可用）
 *
 * 像 JavDB 这种被 Cloudflare 保护的站点，即使拿到了 cf_clearance，
 * 用普通 HTTP 客户端请求照样 403 —— Cloudflare 除了 Cookie 还会核对 TLS/浏览器指纹。
 * 唯一可靠的办法是用程序自己的 Chromium 打开页面，再把渲染后的 HTML 交给解析器。
 *
 * 具体实现由 Electron 主进程注入（cf-login.js 的 fetchHtml），
 * 开发模式（node app/server.js）没有这层，available() 返回 false。
 */
let impl = null;

function setImpl(fn) { impl = typeof fn === 'function' ? fn : null; }
function available() { return !!impl; }

async function fetchHtml(url, opts) {
  if (!impl) {
    const err = new Error('当前环境不支持浏览器抓取（只有桌面版可用）');
    err.code = 'ENO_BROWSER';
    throw err;
  }
  return impl(url, opts || {});
}

module.exports = { setImpl, available, fetchHtml };
