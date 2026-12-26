'use strict';
/**
 * net.js — 带代理支持的极简 HTTP 客户端（零依赖）
 *
 * 为什么需要它：本机很多刮削站点（javbus 等）不能直连，必须走 Clash / v2ray 之类的
 * 本地 HTTP 代理；而 Node 自带的 fetch 不认 HTTP_PROXY 环境变量，也不支持 CONNECT 隧道。
 * 这里手写一个：支持 CONNECT 隧道、gzip/br 解压、字符集识别、重定向跟随、超时。
 *
 * 代理配置取值：
 *   'auto'  → 依次探测本机常见代理端口
 *   'off'   → 直连
 *   '127.0.0.1:7897' / 'http://127.0.0.1:7897' → 指定代理
 */
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { URL } = require('url');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_BYTES = 8 * 1024 * 1024;
const COMMON_PORTS = [7897, 7890, 7891, 10809, 10808, 1080, 2080, 8889];

const TZ = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai' });

/* ---------------- 代理探测 ---------------- */

let detectCache = { at: 0, value: '' };

function normalizeProxy(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  if (!s) return '';
  if (/^(auto|off|none|direct|直连|自动)$/i.test(s)) return s.toLowerCase().replace(/^(none|direct|直连)$/, 'off').replace('自动', 'auto');
  s = s.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!/:\d+$/.test(s)) s += ':8080';
  return s;
}

function probePort(host, port, timeout = 260) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (e) {} resolve(ok); };
    sock.setTimeout(timeout);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

/** 自动探测本机代理端口（结果缓存 20 秒，避免频繁探测拖慢请求） */
async function detectProxy(force = false) {
  if (!force && Date.now() - detectCache.at < 20000) return detectCache.value;
  for (const port of COMMON_PORTS) {
    // eslint-disable-next-line no-await-in-loop
    if (await probePort('127.0.0.1', port)) {
      detectCache = { at: Date.now(), value: `127.0.0.1:${port}` };
      return detectCache.value;
    }
  }
  detectCache = { at: Date.now(), value: '' };
  return '';
}

async function resolveProxy(setting) {
  const s = normalizeProxy(setting);
  if (s === 'off') return '';
  if (s && s !== 'auto') return s;
  const env = normalizeProxy(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
  if (s === 'auto') {
    const local = await detectProxy();
    return local || (env && env !== 'off' ? env : '');
  }
  return env && env !== 'off' ? env : '';
}

/* ---------------- 底层请求 ---------------- */

function once(emitter, name, timeout) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('请求超时')), timeout);
    emitter.once(name, (v) => { clearTimeout(timer); resolve(v); });
    emitter.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/**
 * 单次请求（不跟随重定向）
 * @returns {Promise<{status:number, headers:Object, body:Buffer, url:string}>}
 */
async function requestOnce(rawUrl, opts = {}) {
  const {
    headers = {}, proxy = '', timeout = 15000, method = 'GET', maxBytes = MAX_BYTES,
  } = opts;
  const u = new URL(rawUrl);
  const isHttps = u.protocol === 'https:';
  const port = u.port || (isHttps ? 443 : 80);
  const hostPort = `${u.hostname}:${port}`;

  const h = {
    Host: u.host,
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'zh-TW,zh;q=0.9,zh-CN;q=0.8,en;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Upgrade-Insecure-Requests': '1',
    ...headers,
  };

  let socket;
  let head = '';

  if (proxy) {
    const [ph, pp] = proxy.split(':');
    socket = net.connect({ host: ph, port: Number(pp) || 8080 });
    await once(socket, 'connect', timeout);
    if (isHttps) {
      socket.write(`CONNECT ${hostPort} HTTP/1.1\r\nHost: ${hostPort}\r\nProxy-Connection: Keep-Alive\r\n\r\n`);
      let buf = Buffer.alloc(0);
      // 读到代理应答头
      // eslint-disable-next-line no-constant-condition
      while (true) {
        // eslint-disable-next-line no-await-in-loop
        const chunk = await once(socket, 'data', timeout);
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx >= 0) {
          const statusLine = buf.slice(0, idx).toString().split('\r\n')[0];
          if (!/ 200/.test(statusLine)) throw new Error(`代理拒绝连接（${statusLine}）`);
          const rest = buf.slice(idx + 4);
          if (rest.length) socket.unshift(rest);
          break;
        }
      }
      socket = tls.connect({ socket, servername: u.hostname, ALPNProtocols: ['http/1.1'] });
      await once(socket, 'secureConnect', timeout);
      head = `${method} ${u.pathname}${u.search} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nConnection: close\r\n\r\n`;
      socket.write(head);
    } else {
      // 明文 HTTP 走代理：请求行用绝对地址
      head = `${method} ${u.href} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nConnection: close\r\n\r\n`;
      socket.write(head);
    }
  } else {
    socket = net.connect({ host: u.hostname, port: Number(port) });
    await once(socket, 'connect', timeout);
    if (isHttps) {
      socket = tls.connect({ socket, servername: u.hostname, ALPNProtocols: ['http/1.1'] });
      await once(socket, 'secureConnect', timeout);
    }
    head = `${method} ${u.pathname}${u.search} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\nConnection: close\r\n\r\n`;
    socket.write(head);
  }

  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => { try { socket.destroy(); } catch (e) {} reject(new Error('读取响应超时')); }, timeout);
    socket.on('data', (c) => {
      chunks.push(c);
      size += c.length;
      if (size > maxBytes) { clearTimeout(timer); try { socket.destroy(); } catch (e) {} reject(new Error('响应过大，已中止')); }
    });
    socket.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    socket.on('close', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    socket.on('error', (e) => { clearTimeout(timer); reject(e); });
  });

  const idx = raw.indexOf('\r\n\r\n');
  if (idx < 0) throw new Error('响应格式异常');
  const headerText = raw.slice(0, idx).toString('latin1');
  let body = raw.slice(idx + 4);
  const lines = headerText.split('\r\n');
  const status = Number((lines[0].match(/^HTTP\/\d\.\d (\d{3})/) || [])[1] || 0);
  const respHeaders = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) {
      const k = line.slice(0, i).trim().toLowerCase();
      const v = line.slice(i + 1).trim();
      respHeaders[k] = respHeaders[k] ? `${respHeaders[k]}, ${v}` : v;
    }
  }
  if (respHeaders['transfer-encoding'] && /chunked/i.test(respHeaders['transfer-encoding'])) {
    body = dechunk(body);
  }
  const enc = (respHeaders['content-encoding'] || '').toLowerCase();
  try {
    if (enc.includes('gzip')) body = zlib.gunzipSync(body);
    else if (enc.includes('br')) body = zlib.brotliDecompressSync(body);
    else if (enc.includes('deflate')) body = zlib.inflateSync(body);
  } catch (e) { /* 解压失败就用原始字节 */ }
  return { status, headers: respHeaders, body, url: rawUrl };
}

function dechunk(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf('\r\n', pos);
    if (nl < 0) break;
    const size = parseInt(buf.slice(pos, nl).toString().trim(), 16);
    if (!size || Number.isNaN(size)) break;
    out.push(buf.slice(nl + 2, nl + 2 + size));
    pos = nl + 2 + size + 2;
  }
  return Buffer.concat(out);
}

function decodeBody(body, headers) {
  const ct = headers['content-type'] || '';
  let charset = (ct.match(/charset=["']?([-\w]+)/i) || [])[1] || '';
  if (!charset) {
    const head = body.slice(0, 4096).toString('latin1');
    charset = (head.match(/charset=["']?([-\w]+)/i) || [])[1] || 'utf-8';
  }
  charset = charset.toLowerCase();
  const map = { gb2312: 'gbk', gb18030: 'gbk', 'x-sjis': 'shift_jis', utf8: 'utf-8' };
  charset = map[charset] || charset;
  try {
    return new TextDecoder(charset).decode(body);
  } catch (e) {
    return body.toString('utf8');
  }
}

/**
 * 完整请求：自动跟随重定向
 * @param {string} rawUrl
 * @param {{headers?:Object, proxy?:string, timeout?:number, maxBytes?:number, redirect?:number, withProxySetting?:string}} opts
 */
async function httpGet(rawUrl, opts = {}) {
  const proxy = opts.proxy !== undefined ? opts.proxy : await resolveProxy(opts.proxySetting);
  let url = rawUrl;
  const maxRedirect = opts.redirect === undefined ? 5 : opts.redirect;
  for (let i = 0; i <= maxRedirect; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await requestOnce(url, { ...opts, proxy });
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location && i < maxRedirect) {
      url = new URL(res.headers.location, url).href;
      continue;
    }
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: res.headers,
      body: res.body,
      text: decodeBody(res.body, res.headers),
      url,
      proxy,
    };
  }
  throw new Error('重定向次数过多');
}

/** 取文本，非 2xx 直接抛错 */
async function fetchText(url, opts = {}) {
  const res = await httpGet(url, opts);
  if (!res.ok) {
    const snippet = String(res.text || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    const err = new Error(`HTTP ${res.status}${res.status === 403 ? '（站点拒绝访问，可能需要开启代理）' : ''}${snippet ? '：' + snippet : ''}`);
    err.status = res.status;
    err.url = res.url;
    err.snippet = snippet;
    throw err;
  }
  return {
    text: res.text,
    url: res.url,
    status: res.status,
    bytes: (res.body && res.body.length) || 0,
    contentType: res.headers['content-type'] || '',
    proxy: res.proxy,
  };
}

/** 取二进制（图片等） */
async function fetchBuffer(url, opts = {}) {
  const res = await httpGet(url, { ...opts, headers: { Accept: 'image/avif,image/webp,image/*,*/*;q=0.8', ...(opts.headers || {}) } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { buffer: res.body, contentType: res.headers['content-type'] || '', url: res.url };
}

/** 测试代理是否真的能出网（用于设置页「测试」按钮） */
async function testProxy(setting, testUrl = 'https://www.javbus.com/') {
  const started = Date.now();
  const proxy = await resolveProxy(setting);
  try {
    const res = await httpGet(testUrl, { proxy, timeout: 12000 });
    return {
      ok: res.ok,
      status: res.status,
      proxy: proxy || '直连',
      ms: Date.now() - started,
      title: (res.text.match(/<title>([^<]*)<\/title>/i) || [])[1] || '',
    };
  } catch (e) {
    return { ok: false, error: e.message, proxy: proxy || '直连', ms: Date.now() - started };
  }
}

module.exports = {
  UA, httpGet, fetchText, fetchBuffer, resolveProxy, detectProxy, normalizeProxy, testProxy, COMMON_PORTS, TZ,
};
