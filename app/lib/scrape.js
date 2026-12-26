'use strict';
/**
 * scrape.js — 多源刮削引擎（仅在用户主动点击刮削时联网）
 * 支持的源类型：
 *   json : 任何返回 JSON 的 API / 站点（字段用点路径，数组用 [*]）
 *   html : 任何 HTML 站点（字段用 CSS 选择器，可 @attr 取属性）
 * 多个源按 order 排序，逐个尝试，直到拿到候选结果。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { DIRS } = require('./store');
const htmlLib = require('./html');
const diag = require('./log').line;
const net = require('./net');
const { guessCode } = require('./code');
const javbus = require('./providers/javbus');
const javdb = require('./providers/javdb');
const javlibrary = require('./providers/javlibrary');
const metatube = require('./providers/metatube');

const UA = net.UA;
const MAX_BYTES = 6 * 1024 * 1024;

/** 当前请求使用的代理设置（'auto' / 'off' / 'host:port'），由调用方每次带入 */
let PROXY_SETTING = 'auto';
function setProxySetting(v) {
  PROXY_SETTING = v === undefined || v === null || v === '' ? 'auto' : String(v);
}

function parseHeaders(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  const out = {};
  for (const line of String(raw).split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function buildUrl(tpl, { query, link, apiKey, page }) {
  if (!tpl) return '';
  let url = String(tpl)
    .replace(/\{query\}|\{q\}/g, encodeURIComponent(query || ''))
    .replace(/\{key\}|\{apiKey\}|\{api_key\}/g, encodeURIComponent(apiKey || ''))
    .replace(/\{link\}|\{id\}/g, link === undefined || link === null ? '' : String(link))
    .replace(/\{page\}/g, String(page || 1));
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  return url;
}

async function fetchText(url, headers, timeout = 12000) {
  const res = await net.fetchText(url, {
    proxySetting: PROXY_SETTING,
    timeout,
    maxBytes: MAX_BYTES,
    headers: { ...parseHeaders(headers) },
  });
  return { text: res.text, url: res.url, contentType: res.contentType };
}

/* ---------- 取值工具 ---------- */
function pick(obj, pathStr) {
  if (obj === undefined || obj === null) return '';
  if (!pathStr) return '';
  const segs = String(pathStr).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const s of segs) {
    if (cur === null || cur === undefined) return '';
    if (typeof cur !== 'object') return '';
    cur = cur[s];
  }
  return cur === null || cur === undefined ? '' : cur;
}

function pickList(obj, pathStr) {
  const parts = String(pathStr || '').split('.').filter(Boolean);
  const starIdx = parts.findIndex((p) => p.includes('[*]'));
  if (starIdx < 0) {
    const v = pick(obj, pathStr);
    return Array.isArray(v) ? v : v ? [v] : [];
  }
  const head = parts.slice(0, starIdx).join('.');
  const starKey = parts[starIdx].replace('[*]', '').replace(/\[\]/g, '');
  const tail = parts.slice(starIdx + 1).join('.');
  let base = head ? pick(obj, head) : obj;
  if (!base) return [];
  let list = starKey ? (Array.isArray(base[starKey]) ? base[starKey] : []) : (Array.isArray(base) ? base : []);
  if (tail) list = list.map((it) => pick(it, tail)).filter((v) => v !== '' && v !== null);
  return list;
}

function cleanText(s, max = 1000) {
  if (s === '' || s === null || s === undefined) return '';
  let t = typeof s === 'string' ? s : String(s);
  t = t.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ');
  t = htmlLib.parse('').children ? t : t;
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function extractYear(v) {
  if (!v) return '';
  const m = String(v).match(/(19|20)\d{2}/);
  return m ? m[0] : '';
}

function parseRating(v) {
  const n = parseFloat(String(v).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n)) return '';
  return n > 10 ? (n / 10).toFixed(1) : n.toFixed(1);
}

function normalizeGenres(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : x && (x.name || x.title))).filter(Boolean).slice(0, 6);
  return String(v).split(/[\/,，、|]/).map((s) => s.trim()).filter(Boolean).slice(0, 6);
}

/** 标题相似度（用于挑选最佳匹配） */
function similarity(a, b) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[\s\-_:.·,，。!！?？'"“”‘’()（）\[\]【】]/g, '');
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return 0.85;
  const setB = new Set();
  for (let i = 0; i < y.length - 1; i += 1) setB.add(y.slice(i, i + 2));
  let hit = 0;
  for (let i = 0; i < x.length - 1; i += 1) if (setB.has(x.slice(i, i + 2))) hit += 1;
  return (2 * hit) / Math.max(1, x.length + y.length - 2);
}

/* ---------- 解析 ---------- */
function resolvePoster(src, raw, pageUrl) {
  if (!raw) return '';
  const v = String(raw).trim();
  if (/^https?:\/\//i.test(v)) return v;
  if (v.startsWith('//')) return 'https:' + v;
  if (src.posterBase) return src.posterBase.replace(/\/$/, '') + '/' + v.replace(/^\//, '');
  return htmlLib.resolveUrl(pageUrl || 'https://example.com', v);
}

function fieldSpecToSel(spec) {
  if (!spec) return { sel: '', attr: '' };
  if (typeof spec === 'object') return { sel: spec.sel || spec.selector || '', attr: spec.attr || '' };
  const s = String(spec);
  const at = s.lastIndexOf('@');
  if (at > 0) return { sel: s.slice(0, at).trim(), attr: s.slice(at + 1).trim() };
  return { sel: s, attr: '' };
}

function candidatesFromJson(source, json, pageUrl, query) {
  const items = pickList(json, source.itemPath || '[*]');
  const f = source.jsonFields || {};
  return items.slice(0, 24).map((it) => {
    const title = cleanText(pick(it, f.title), 200);
    const originalTitle = cleanText(pick(it, f.originalTitle), 200);
    const candidates = {
      title: title || originalTitle,
      originalTitle,
      year: extractYear(pick(it, f.year)),
      plot: cleanText(pick(it, f.plot), 1200),
      rating: parseRating(pick(it, f.rating)),
      genres: normalizeGenres(pick(it, f.genres)),
      posterUrl: resolvePoster(source, pick(it, f.poster), pageUrl),
      link: String(pick(it, f.link) || ''),
      sourceId: source.id,
      sourceName: source.name,
      score: similarity(query, title || originalTitle),
    };
    return candidates;
  }).filter((c) => c.title);
}

function candidatesFromHtml(source, doc, pageUrl, query) {
  const nodeList = htmlLib.selectAll(doc, source.itemSelector || 'body');
  const f = source.fields || {};
  const get = (node, key) => {
    if (!f[key]) return '';   // 没配置的字段就留空，避免把整条文本当成海报地址之类
    const { sel, attr } = fieldSpecToSel(f[key]);
    if (!node) return '';
    if (!sel) return htmlLib.textOf(node);
    const target = htmlLib.selectFirst(node, sel);
    if (!target) return '';
    return attr ? htmlLib.attr(target, attr) : htmlLib.textOf(target);
  };
  return nodeList.slice(0, 24).map((node) => {
    const title = cleanText(get(node, 'title'), 200);
    const originalTitle = cleanText(get(node, 'originalTitle'), 200);
    const linkRaw = get(node, 'link');
    return {
      title: title || originalTitle,
      originalTitle,
      year: extractYear(get(node, 'year')),
      plot: cleanText(get(node, 'plot'), 1200),
      rating: parseRating(get(node, 'rating')),
      genres: normalizeGenres(get(node, 'genres')),
      posterUrl: resolvePoster(source, get(node, 'poster'), pageUrl),
      link: linkRaw ? htmlLib.resolveUrl(pageUrl, linkRaw) : '',
      sourceId: source.id,
      sourceName: source.name,
      score: similarity(query, title || originalTitle),
    };
  }).filter((c) => c.title);
}

/** 详情页补充字段（可选能力） */
async function enrichFromDetail(source, cand, headers) {
  if (!source.fetchDetail || !source.detailUrl || !cand.link) return cand;
  try {
    const url = buildUrl(source.detailUrl, { link: cand.link, query: '' });
    const { text, url: finalUrl } = await fetchText(url, headers);
    const doc = htmlLib.parse(text);
    const f = source.fields || {};
    const get = (key) => {
      if (!f[key]) return '';
      const { sel, attr } = fieldSpecToSel(f[key]);
      if (!sel) return '';
      const target = htmlLib.selectFirst(doc, sel);
      if (!target) return '';
      return attr ? htmlLib.attr(target, attr) : htmlLib.textOf(target);
    };
    const t = cleanText(get('title'), 200);
    if (t) cand.title = t;
    const y = extractYear(get('year'));
    if (y) cand.year = y;
    const p = cleanText(get('plot'), 1600);
    if (p) cand.plot = p;
    const poster = resolvePoster(source, get('poster'), finalUrl);
    if (poster) cand.posterUrl = poster;
    const rating = parseRating(get('rating'));
    if (rating) cand.rating = rating;
    const genres = normalizeGenres(get('genres'));
    if (genres.length) cand.genres = genres;
    return cand;
  } catch (e) {
    return cand;
  }
}

/** 统一打分：番号精确命中优先，其次标题相似度 */
function finalize(list, query) {
  const q = String(query || '').toUpperCase().replace(/[\s_]+/g, '-');
  const flat = q.replace(/-/g, '');
  return list.map((c) => {
    const code = String(c.code || '').toUpperCase();
    const codeHit = !!code && (code === q || code.replace(/-/g, '') === flat);
    const score = codeHit ? 1 : Math.max(c.exact ? 0.95 : 0, similarity(query, c.title));
    return { ...c, score };
  }).sort((a, b) => (b.score || 0) - (a.score || 0));
}

async function searchSourceInner(source, query, opts = {}) {
  if (opts.proxySetting !== undefined) setProxySetting(opts.proxySetting);
  const ctx = { proxySetting: PROXY_SETTING, timeout: opts.timeout || 15000, detailLimit: source.detailLimit || 2 };

  if (source.type === 'javbus') {
    const list = await javbus.search(source, query, ctx);
    return finalize(list, query);
  }
  if (source.type === 'javdb') {
    const list = await javdb.search(source, query, ctx);
    return finalize(list, query);
  }
  if (source.type === 'javlibrary') {
    const list = await javlibrary.search(source, query, ctx);
    return finalize(list, query);
  }
  if (source.type === 'metatube') {
    const list = await metatube.search(source, query, ctx);
    return finalize(list, query);
  }

  const headers = parseHeaders(source.headers);
  const url = buildUrl(source.searchUrl, { query, apiKey: source.apiKey, page: 1 });
  const { text, url: finalUrl } = await fetchText(url, headers);
  let list = [];
  if (source.type === 'json') {
    let json;
    try {
      json = JSON.parse(text);
    } catch (e) {
      throw new Error('返回内容不是合法 JSON，请检查 searchUrl 或改用 HTML 类型');
    }
    list = candidatesFromJson(source, json, finalUrl, query);
  } else {
    const doc = htmlLib.parse(text);
    list = candidatesFromHtml(source, doc, finalUrl, query);
  }
  list.sort((a, b) => b.score - a.score);
  if (source.fetchDetail) {
    const top = list.slice(0, 6);
    const enriched = await Promise.all(top.map((c) => enrichFromDetail(source, c, headers)));
    list = enriched.concat(list.slice(6));
  }
  return list;
}

/**
 * 包一层：记录每个源的成败与耗时到 app.log。
 * 用户反馈「某个源刮不到」时，日志里能直接看到 HTTP 状态码、走了哪个代理、
 * 是超时还是解析出 0 条，不用再猜。
 */
async function searchSource(source, query, opts = {}) {
  const t0 = Date.now();
  const tag = `${source.name || source.id}[${source.type}]`;
  try {
    const list = await searchSourceInner(source, query, opts);
    diag(`[刮削] ${tag} 关键词=${query} → ${list.length} 条，${Date.now() - t0}ms`);
    return list;
  } catch (e) {
    const status = e && e.status ? ` HTTP ${e.status}` : '';
    diag(`[刮削] ${tag} 关键词=${query} 失败${status}：${e.message}（${Date.now() - t0}ms）`);
    throw e;
  }
}

/**
 * 单个源的等待上限。
 * 以前只要有一个源卡住（比如 Cloudflare 兜底去开浏览器，最长能等 50 秒），
 * 整个刮削就一起卡着不返回，用户以为程序死了、连点好几下。
 * 现在每个源各自计时，谁慢就先跳过它，把其它源的结果先给用户。
 */
const SOURCE_TIMEOUT_MS = 18000;
/** 已经有源拿到结果后，再给其它源多少时间「补刀」。过了就先返回，不让慢源拖住整次刮削 */
const SOFT_WAIT_MS = 5000;

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`${label} 响应太慢（超过 ${Math.round(ms / 1000)} 秒），这次先跳过它`);
      e.timeout = true;
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

/** 启用的源并发查询，结果按匹配度排序、同分时按源的排序优先 */
async function scrapeVideo(store, video, opts = {}) {
  const { guessTitle } = require('./store');
  if (opts.proxySetting !== undefined) setProxySetting(opts.proxySetting);
  else if (store && store.config && store.config.settings) setProxySetting(store.config.settings.proxy);
  const guess = guessTitle(video.fileName);
  const code = guessCode(video.fileName);
  const query = (opts.query || video.customTitle || code || guess.title || '').trim();
  const sources = (store.config.sources || [])
    .filter((s) => (opts.sourceIds && opts.sourceIds.length ? opts.sourceIds.includes(s.id) : s.enabled))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  if (!sources.length) throw new Error('没有启用的刮削源，请先在「刮削源」页启用或添加');
  if (!query) throw new Error('无法从文件名推断标题，请手动输入关键词');
  const errors = [];
  // 被 Cloudflare 挡住的源单独记一份：上层据此自动弹出验证窗口，
  // 让用户看得见「网页」，也才有机会点一下人机验证。
  const cfList = [];
  // 并发查所有启用的源，但不等最慢的那个：
  // 只要有源先拿到结果，最多再等 SOFT_WAIT_MS 就收工，把已经拿到的候选先给用户。
  const settled = new Array(sources.length);
  await new Promise((resolve) => {
    let pending = sources.length;
    let softTimer = null;
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      if (softTimer) { clearTimeout(softTimer); softTimer = null; }
      resolve();
    };
    if (!sources.length) { finish(); return; }
    sources.forEach((source, idx) => {
      withTimeout(
        searchSource(source, query, { ...opts, proxySetting: PROXY_SETTING }),
        Number(opts.sourceTimeout) || SOURCE_TIMEOUT_MS,
        source.name || source.id,
      )
        .then((list) => { settled[idx] = { source, list }; })
        .catch((e) => {
          settled[idx] = { source, error: e.message };
          if (e && e.cf) {
            cfList.push({
              sourceId: source.id,
              name: source.name || source.id,
              type: source.type,
              url: e.cfUrl || '',
              domain: e.cfDomain || '',
              message: e.message,
            });
          }
        })
        .finally(() => {
          pending -= 1;
          if (pending === 0) { finish(); return; }
          // 已经有源出结果了 —— 给剩下的源 5 秒，然后先返回
          if (!softTimer && settled.some((r) => r && Array.isArray(r.list) && r.list.length)) {
            softTimer = setTimeout(() => {
              const late = settled.map((r, i) => (r ? '' : (sources[i].name || sources[i].id))).filter(Boolean);
              if (late.length) diag(`[刮削] 先返回已有结果，未等的源：${late.join('、')}`);
              finish();
            }, SOFT_WAIT_MS);
          }
        });
    });
  });
  let all = [];
  for (const r of settled) {
    if (!r) continue;                      // 软截止时还没回来的源
    if (r.error) { errors.push(`${r.source.name}: ${r.error}`); continue; }
    all = all.concat(r.list.map((c) => ({ ...c, order: r.source.order || 0 })));
  }
  all.sort((a, b) => (b.score || 0) - (a.score || 0) || (a.order || 0) - (b.order || 0));
  // 去重（同源同番号/同名的重复条目）
  const seen = new Set();
  all = all.filter((c) => {
    const key = `${c.sourceId}|${c.code || c.title}|${c.year}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (!all.length) {
    // 全源失败：错误上带 cfList，让前端弹窗/提示有据可依
    const listed = (store.config.sources || []).filter((s) => !s.enabled);
    const usable = listed.find((s) => s.type === 'javbus');
    let hint = '';
    if (cfList.length) {
      hint = usable
        ? `；提示：「${usable.name}」当前是关闭状态，启用它通常能直接刮到`
        : '；可以换一个代理节点后重试';
    } else if (usable) {
      hint = `；「${usable.name}」当前是关闭状态，启用它可能就能刮到`;
    }
    const err = new Error((errors.length ? errors.join('；') : `没有找到「${query}」的匹配结果`) + hint);
    err.cfList = cfList;
    err.disabledUsable = usable ? { sourceId: usable.id, name: usable.name } : null;
    err.query = query;
    throw err;
  }
  return { query, code, candidates: all.slice(0, 12), errors: errors.slice(0, 4), cfList, year: guess.year };
}

/** 下载海报到本地，返回文件名 */
async function cachePoster(videoId, url) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  // 不少站点（javbus 等）校验 Referer，不带会被 403
  let referer = '';
  try { referer = new URL(url).origin + '/'; } catch (e) { referer = ''; }
  const { buffer: buf, contentType: ct } = await net.fetchBuffer(url, {
    proxySetting: PROXY_SETTING,
    timeout: 25000,
    headers: { Referer: referer },
  });
  if (!/image\//i.test(ct)) throw new Error('海报地址返回的不是图片');
  if (buf.length < 1024) throw new Error('海报文件过小');
  const ext = /png/i.test(ct) ? '.png' : /webp/i.test(ct) ? '.webp' : '.jpg';
  for (const old of ['.jpg', '.png', '.webp']) {
    try { await fsp.unlink(path.join(DIRS.posters, videoId + old)); } catch (_) {}
  }
  const name = videoId + ext;
  await fsp.writeFile(path.join(DIRS.posters, name), buf);
  return name;
}

function posterPath(videoId, metaItem) {
  if (!metaItem) return null;
  const name = metaItem.posterFile;
  if (name) {
    const p = path.join(DIRS.posters, name);
    if (fs.existsSync(p)) return p;
  }
  for (const ext of ['.jpg', '.png', '.webp']) {
    const p = path.join(DIRS.posters, videoId + ext);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** 下载一张图片到指定路径，成功返回文件名 */
async function downloadImage(url, dir, baseName, timeout = 20000) {
  if (!url || !/^https?:\/\//i.test(url)) return '';
  let referer = '';
  try { referer = new URL(url).origin + '/'; } catch (e) { referer = ''; }
  const { buffer: buf, contentType: ct } = await net.fetchBuffer(url, {
    proxySetting: PROXY_SETTING,
    timeout,
    headers: { Referer: referer },
  });
  if (!/image\//i.test(ct)) throw new Error('地址返回的不是图片');
  if (buf.length < 1024) throw new Error('图片文件过小');
  const ext = /png/i.test(ct) ? '.png' : /webp/i.test(ct) ? '.webp' : /gif/i.test(ct) ? '.gif' : '.jpg';
  const name = baseName + ext;
  await fsp.writeFile(path.join(dir, name), buf);
  return name;
}

/**
 * 批量缓存样张预览图到本地 samples/<videoId>/ 目录。
 * 返回落盘后的文件名数组（按顺序），失败的单张自动跳过，不影响其它图。
 */
async function cacheSamples(videoId, urls) {
  if (!Array.isArray(urls) || !urls.length) return [];
  const dir = path.join(DIRS.samples, String(videoId));
  await fsp.mkdir(dir, { recursive: true });
  // 清空旧样张，避免换源后残留
  for (const f of await fsp.readdir(dir)) {
    try { await fsp.unlink(path.join(dir, f)); } catch (_) {}
  }
  const uniq = [];
  const seen = new Set();
  for (const u of urls) {
    const key = String(u || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniq.push(key);
  }
  const results = await Promise.all(uniq.slice(0, 20).map(async (url, i) => {
    try {
      return await downloadImage(url, dir, String(i).padStart(2, '0'));
    } catch (e) {
      return '';
    }
  }));
  return results.filter(Boolean);
}

/** 列出某个视频已缓存的样张文件（绝对路径） */
function samplePaths(videoId, metaItem) {
  const out = [];
  const dir = path.join(DIRS.samples, String(videoId));
  if (!fs.existsSync(dir)) return out;
  const order = (metaItem && Array.isArray(metaItem.sampleFiles)) ? metaItem.sampleFiles : [];
  for (const name of order) {
    const p = path.join(dir, name);
    if (fs.existsSync(p)) out.push(p);
  }
  // meta 里记录了但文件缺失时，兜底扫描目录
  if (!out.length) {
    for (const f of fs.readdirSync(dir).sort()) {
      if (/\.(jpe?g|png|webp|gif)$/i.test(f)) out.push(path.join(dir, f));
    }
  }
  return out;
}

async function testSource(source, query, opts = {}) {
  if (source.type === 'metatube' && source.pingOnly) return metatube.ping(source);
  const list = await withTimeout(
    searchSource(source, query, opts),
    Number(opts.sourceTimeout) || SOURCE_TIMEOUT_MS,
    source.name || source.id,
  );
  return { count: list.length, candidates: list.slice(0, 8) };
}

module.exports = {
  scrapeVideo, searchSource, testSource, cachePoster, posterPath, setProxySetting,
  cacheSamples, samplePaths, downloadImage,
  parseHeaders, similarity, buildUrl, fetchText,
};
