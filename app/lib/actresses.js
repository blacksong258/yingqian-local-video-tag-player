'use strict';
/**
 * actresses.js — 女优图鉴的数据聚合与头像刮削
 *
 * 数据来源分两路，都只在「用户主动刮削 / 主动点更新」时才联网：
 *   1) 刮削某个视频的详情页时，页面里的演员头像会顺带写进档案并缓存到本地；
 *   2) 图鉴里点「从网站更新头像」时，批量读取 JavBus 演员目录页，按姓名匹配后下载。
 * 头像文件落在 data/avatars/，档案落在 data/actresses.json；之后完全离线可用。
 */
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { DIRS } = require('./store');
const htmlLib = require('./html');
const net = require('./net');

const JAVBUS = 'https://www.javbus.com';
const IMAGE_EXT = ['.jpg', '.png', '.webp'];

/** 站点地址可通过环境变量覆盖（域名变动 / 本地离线测试时用），默认 JavBus */
function siteBase() {
  const v = String(process.env.YQ_ACTRESS_BASE || '').trim().replace(/\/+$/, '');
  return v || JAVBUS;
}
function isLocal(u) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(String(u));
}
const failedOnce = new Map();   // 避免下载失败的图片在每次请求时反复重试

function md5(s) { return crypto.createHash('md5').update(String(s)).digest('hex'); }

/** 姓名归一化：去空白、中点、大小写差异，用于跨页面匹配 */
function normName(s) {
  return String(s || '').trim().replace(/\s+/g, '').replace(/[・･·．.。]/g, '').toLowerCase();
}

function abs(v, base = JAVBUS) {
  const u = String(v || '').trim();
  if (!u) return '';
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('data:')) return '';
  return htmlLib.resolveUrl(base, u);
}

function namesOf(meta) {
  if (!meta) return [];
  const raw = meta.actresses || meta.actress || meta.actors || meta.cast || [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,，、\/|]/);
  return arr
    .map((x) => (typeof x === 'string' ? x : (x && (x.name || x.full_name)) || ''))
    .map((x) => String(x).trim())
    .filter(Boolean);
}

/** 汇总当前库中（排除隐藏项）每位女优的作品数 */
function collect(store) {
  const counts = new Map();
  for (const v of Object.values(store.library.videos)) {
    if (v.hidden) continue;
    const m = store.meta.items[v.id];
    if (!m) continue;
    for (const n of namesOf(m)) counts.set(n, (counts.get(n) || 0) + 1);
  }
  return counts;
}

function entryFor(store, name) {
  return store.actressEntry(name);
}

/** 给前端的图鉴列表 */
function list(store) {
  const counts = collect(store);
  const items = [...counts.entries()].map(([name, count]) => {
    const e = entryFor(store, name);
    const hasAvatar = !!(e && (e.file || e.avatarUrl));
    return {
      name,
      count,
      hasAvatar,
      avatar: hasAvatar ? `/api/actress-avatar/${encodeURIComponent(name)}` : '',
      source: (e && e.source) || '',
      updatedAt: (e && e.updatedAt) || 0,
    };
  }).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ja'));
  return { items, total: items.length, withAvatar: items.filter((x) => x.hasAvatar).length };
}

/** 解析 JavBus 演员目录页 / 影片详情页里的 .avatar-box */
function parseAvatarBoxes(text, pageUrl = JAVBUS) {
  const doc = htmlLib.parse(text);
  const out = [];
  const seen = new Set();
  const boxes = htmlLib.selectAll(doc, '.avatar-box');
  for (const box of boxes) {
    const img = htmlLib.selectFirst(box, 'img');
    if (!img) continue;
    const url = abs(htmlLib.attr(img, 'src') || htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original'), pageUrl);
    let name = (htmlLib.attr(img, 'title') || htmlLib.attr(img, 'alt')
      || htmlLib.attr(box, 'title') || htmlLib.textOf(box) || '').replace(/\s+/g, ' ').trim();
    if (name.length > 40) name = '';
    const key = normName(name);
    if (!url || !key || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, url });
  }
  // 详情页常见结构：.star-name a 给名字，同页 .avatar-box img 给图；按顺序兜底配对
  const starNames = htmlLib.selectAll(doc, '.star-name a')
    .map((a) => (htmlLib.attr(a, 'title') || htmlLib.textOf(a) || '').trim()).filter(Boolean);
  if (starNames.length && boxes.length === starNames.length && out.length < starNames.length) {
    boxes.forEach((box, i) => {
      const img = htmlLib.selectFirst(box, 'img');
      const url = abs(htmlLib.attr(img, 'src') || htmlLib.attr(img, 'data-src'), pageUrl);
      const key = normName(starNames[i]);
      if (url && key && !seen.has(key)) { seen.add(key); out.push({ name: starNames[i], url }); }
    });
  }
  return out;
}

/** 下载头像并缓存到本地，返回文件名 */
async function download(store, name, url) {
  const u = String(url || '').trim();
  if (!/^https?:\/\//i.test(u)) throw new Error('头像地址无效');
  let referer = '';
  try { referer = new URL(u).origin + '/'; } catch (_) { /* ignore */ }
  const { buffer, contentType } = await net.fetchBuffer(u, {
    proxySetting: isLocal(u) ? 'off' : store.config.settings.proxy,
    timeout: 15000,
    headers: referer ? { Referer: referer } : {},
  });
  if (!/image\//i.test(contentType) || buffer.length < 512) throw new Error('返回的不是有效图片');
  const base = md5(normName(name));
  const ext = /png/i.test(contentType) ? '.png' : /webp/i.test(contentType) ? '.webp' : '.jpg';
  await fsp.mkdir(DIRS.avatars, { recursive: true });
  for (const e of IMAGE_EXT) { try { await fsp.unlink(path.join(DIRS.avatars, base + e)); } catch (_) {} }
  const file = base + ext;
  await fsp.writeFile(path.join(DIRS.avatars, file), buffer);
  store.setActressAvatarFile(name, file);
  failedOnce.delete(normName(name));
  return file;
}

/** 已有本地文件就直接给路径；否则拿档案里的 URL 惰性下载一次 */
async function ensureLocal(store, name) {
  const e = entryFor(store, name);
  if (!e) return null;
  if (e.file) {
    const p = path.join(DIRS.avatars, e.file);
    try { await fsp.access(p); return p; } catch (_) { /* 文件丢了，重新下 */ }
  }
  if (!e.avatarUrl) return null;
  const key = normName(name);
  if (Date.now() - (failedOnce.get(key) || 0) < 5 * 60 * 1000) return null;
  try {
    const file = await download(store, name, e.avatarUrl);
    return path.join(DIRS.avatars, file);
  } catch (err) {
    failedOnce.set(key, Date.now());
    return null;
  }
}

/** 刮削影片详情时顺带把演员头像写入档案（不阻塞刮削主流程） */
async function mergeFromDetail(store, avatarMap, source) {
  const entries = Object.entries(avatarMap || {}).slice(0, 8);
  let added = 0;
  for (const [name, url] of entries) {
    const e = entryFor(store, name);
    if (e && e.file) {
      try { await fsp.access(path.join(DIRS.avatars, e.file)); continue; } catch (_) { /* 重下 */ }
    }
    if (!store.rememberActressAvatar(name, url, source || '')) continue;
    try { await download(store, name, url); added += 1; } catch (_) { /* 地址记住了，图片下次再试 */ }
  }
  return added;
}

/** 读取 JavBus 演员目录页，构建 姓名 → 头像地址 */
async function fetchDirectory(proxySetting, maxPages = 8, onPage) {
  const map = new Map();
  const base = siteBase();
  for (let p = 1; p <= maxPages; p += 1) {
    const pageUrl = p === 1 ? `${base}/actresses` : `${base}/actresses/page/${p}`;
    let text = '';
    try {
      const r = await net.fetchText(pageUrl, {
        proxySetting: isLocal(pageUrl) ? 'off' : proxySetting, timeout: 12000,
        headers: { 'Accept-Language': 'ja,zh-CN;q=0.8,zh;q=0.6' },
      });
      text = r.text;
    } catch (e) {
      if (p === 1) throw new Error(`无法读取演员目录（${e.message}）；请检查代理设置，或先刮削影片自动收集头像`);
      break;
    }
    const boxes = parseAvatarBoxes(text, pageUrl);
    if (onPage) onPage(p, boxes.length);
    if (!boxes.length) break;
    for (const b of boxes) {
      const key = normName(b.name);
      if (key && !map.has(key)) map.set(key, b);
    }
  }
  return map;
}

const job = {
  running: false, cancelled: false,
  total: 0, done: 0, found: 0,
  current: '', message: '', errors: [],
  startedAt: 0, finishedAt: 0,
};

function status() {
  return { ...job, errors: job.errors.slice(-8) };
}

/** 启动后台批量更新（立即返回，前端轮询 status） */
function startRefresh(store, opts = {}) {
  if (job.running) return status();
  Object.assign(job, {
    running: true, cancelled: false, total: 0, done: 0, found: 0,
    current: '准备中…', message: '', errors: [], startedAt: Date.now(), finishedAt: 0,
  });
  const wanted = Array.isArray(opts.names) && opts.names.length ? opts.names.filter(Boolean) : null;
  const all = list(store).items;
  let targets = wanted || all.map((x) => x.name);
  if (!opts.force) {
    targets = targets.filter((n) => {
      const e = entryFor(store, n);
      return !(e && e.file);
    });
  }
  job.total = targets.length;

  (async () => {
    try {
      if (!targets.length) {
        job.message = !all.length ? '还没有刮削出女优信息，先对视频执行刮削'
          : opts.force ? '没有需要更新的女优'
            : '所有女优都已有头像，可勾选「重新抓取已有」';
        return;
      }
      job.current = '正在读取演员目录…';
      const dir = await fetchDirectory(store.config.settings.proxy, Math.min(Math.max(Number(opts.maxPages) || 8, 1), 20),
        (p, n) => { job.message = `演员目录第 ${p} 页：${n} 位`; });
      job.message = `目录共 ${dir.size} 位，开始匹配…`;
      for (const name of targets) {
        if (job.cancelled) break;
        job.current = name;
        const hit = dir.get(normName(name));
        if (hit) {
          store.rememberActressAvatar(name, hit.url, 'javbus');
          try { await download(store, name, hit.url); job.found += 1; } catch (e) { job.errors.push(`${name}: ${e.message}`); }
        }
        job.done += 1;
      }
      job.message = `完成：新增 ${job.found} 个头像${job.errors.length ? `，${job.errors.length} 个下载失败` : ''}`
        + (dir.size ? '' : '（演员目录没有返回数据，可先刮削影片自动收集）');
    } catch (e) {
      job.message = '更新失败：' + (e && e.message ? e.message : String(e));
    } finally {
      job.running = false;
      job.current = '';
      job.finishedAt = Date.now();
    }
  })();
  return status();
}

function cancelRefresh() {
  if (job.running) job.cancelled = true;
  return status();
}

/** 手动指定头像地址（用户自己填图源时用） */
async function setManual(store, name, url) {
  const key = String(name || '').trim();
  if (!key) throw new Error('缺少姓名');
  const u = abs(String(url || '').trim());
  if (!/^https?:\/\//i.test(u)) throw new Error('请填写 http(s) 图片地址');
  store.rememberActressAvatar(key, u, 'manual');
  try { await download(store, key, u); } catch (e) { /* 地址已保存，图片下次惰性重试 */ }
  return list(store).items.find((x) => x.name === key) || null;
}

async function clearAvatar(store, name) {
  const key = String(name || '').trim();
  const e = entryFor(store, key);
  if (e && e.file) {
    for (const ext of IMAGE_EXT) { try { await fsp.unlink(path.join(DIRS.avatars, md5(normName(key)) + ext)); } catch (_) {} }
  }
  failedOnce.delete(normName(key));
  return store.clearActressAvatar(key);
}

module.exports = {
  list, collect, namesOf, parseAvatarBoxes, mergeFromDetail,
  ensureLocal, download, setManual, clearAvatar,
  startRefresh, cancelRefresh, status, normName, JAVBUS,
};
