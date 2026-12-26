'use strict';
/**
 * providers/javlibrary.js — JavLibrary 内置刮削源（按番号取元数据）
 * 搜索页：https://www.javlibrary.com/cn/vl_searchbyid.php?keyword={番号}
 * 详情页：https://www.javlibrary.com/cn/?v=javliXXXX（搜索唯一命中会直接跳转）
 * 取：标题、番号、封面、演员、标签、片商、发行日、10分制评分（折算为5分）
 *
 * 说明：JavLibrary 是老式固定 ID 的页面结构，选择器稳定；10 分制评分统一折算为 5 分。
 */
const htmlLib = require('../html');
const net = require('../net');
const browserFetch = require('../browser');
const { guessCode, normalizeCode } = require('../code');

const BASE = 'https://www.javlibrary.com';
const LANG = '/cn';
// JavLibrary 有 18 岁确认门，必须带 cookie，否则只返回确认页
const BASE_COOKIE = 'over18=18';

/** 组装请求头：源上保存了 Cookie / UA 就用保存的（过完人机验证后取得） */
function headersFor(source) {
  const h = { Referer: BASE + LANG + '/' };
  h.Cookie = (source && source.cookie) || BASE_COOKIE;
  if (source && source.userAgent) h['User-Agent'] = source.userAgent;
  String((source && source.headers) || '').split(/\r?\n/).forEach((line) => {
    const i = line.indexOf(':');
    if (i < 0) return;
    const k = line.slice(0, i).trim();
    const v = line.slice(i + 1).trim();
    if (!k || !v) return;
    if (/^cookie$/i.test(k)) h.Cookie = v;
    else if (/^user-agent$/i.test(k)) h['User-Agent'] = v;
    else h[k] = v;
  });
  return h;
}
const BLOCK_RE = /just a moment|cf-browser-verification|cf_chl|checking your browser|attention required/i;

function abs(url, base = BASE) {
  if (!url) return '';
  const u = String(url).trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('//')) return 'https:' + u;
  return htmlLib.resolveUrl(base, u);
}

function txt(node) {
  return htmlLib.textOf(node).replace(/\s+/g, ' ').trim();
}

function first(root, selectors) {
  for (const sel of selectors) {
    const n = htmlLib.selectFirst(root, sel);
    if (n) return n;
  }
  return null;
}

function textOf(root, selectors) {
  const n = first(root, selectors);
  return n ? txt(n) : '';
}

/** 搜索页 → 候选列表 */
function parseSearch(doc, source, query, pageUrl) {
  const q = String(query || '').toUpperCase().replace(/[\s_]+/g, '-');
  const flat = q.replace(/-/g, '');
  const boxes = htmlLib.selectAll(doc, '.video, .videos .video, .video-thumb, #video_list .video');
  const out = [];
  for (const box of boxes) {
    const a = htmlLib.attr(box, 'href')
      ? box
      : first(box, ['a[href*="?v="]', 'a.video-thumb', 'a[href]']);
    let href = a ? htmlLib.attr(a, 'href') : '';
    href = abs(href, pageUrl || BASE + LANG);
    if (!href || !/[?&]v=/.test(href)) continue;

    const img = first(box, ['img', '.video-thumb img']);
    const poster = abs(img ? (htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'src')) : '', pageUrl || BASE);
    let title = textOf(box, ['.video-title', 'a.title', '[class*="title"]'])
      || (img ? (htmlLib.attr(img, 'title') || htmlLib.attr(img, 'alt') || '') : '');
    const code = guessCode(title) || guessCode(href) || normalizeCode(title) || '';
    const exact = !!code && (code.toUpperCase() === q || code.toUpperCase().replace(/-/g, '') === flat);
    out.push({
      title: title || code,
      originalTitle: '',
      code,
      year: '',
      plot: '',
      rating: '',
      genres: [],
      actresses: [],
      posterUrl: poster,
      samples: [],
      link: href,
      sourceId: source.id,
      sourceName: source.name,
      exact,
      score: 0,
    });
  }
  return out;
}

/** 详情页 → 补全候选 */
function parseDetail(doc, cand, pageUrl) {
  const title = textOf(doc, ['#video_title a', '#video_title', '.video-title']);
  const code = cand.code || normalizeCode(textOf(doc, ['#video_id .text', '#video_id', '.video-id']))
    || guessCode(title) || '';
  const poster = abs(attrImg(doc, ['#video_jacket_img', '.video-jacket img', '#video_jacket img']), pageUrl)
    || cand.posterUrl;

  const releaseDate = textOf(doc, ['#video_date .text', '#video_date', '.video-date']);
  const studio = textOf(doc, ['#video_maker .text a', '#video_maker a', '#video_maker .text', '#video_maker']);
  const label = textOf(doc, ['#video_label .text a', '#video_label a', '#video_label']);
  const director = textOf(doc, ['#video_director .text a', '#video_director a', '#video_director']);
  const runtimeRaw = textOf(doc, ['#video_length .text', '#video_length']);
  const runtimeMin = (runtimeRaw.match(/(\d+)/) || [])[1] || '';

  const genres = htmlLib.selectAll(doc, '#video_tags .genre a, .genre a, #video_tags a')
    .map(txt).filter(Boolean);
  const actresses = htmlLib.selectAll(doc, '#video_cast .star a, .star a, #video_cast a')
    .map(txt).filter(Boolean).filter((s) => !/^\d+$/.test(s));

  // 评分统一按 10 分制入库
  let rating = textOf(doc, ['#video_review .score', '.score', '#video_review']);
  let ratingOut = '';
  const rm = rating.match(/(\d+(?:\.\d+)?)/);
  if (rm) {
    const n = parseFloat(rm[1]);
    ratingOut = (n > 10 ? n / 10 : n).toFixed(1);
  }

  const bits = [];
  if (code) bits.push(`番号 ${code}`);
  if (releaseDate) bits.push(`发行 ${releaseDate}`);
  if (runtimeMin) bits.push(`时长 ${runtimeMin} 分钟`);
  if (studio) bits.push(`片商 ${studio}`);
  if (label && label !== studio) bits.push(`厂牌 ${label}`);
  if (director) bits.push(`导演 ${director}`);
  if (actresses.length) bits.push(`演员 ${actresses.join('、')}`);
  if (genres.length) bits.push(`标签 ${genres.join('、')}`);

  return {
    ...cand,
    title: title || cand.title,
    code: code || cand.code,
    posterUrl: poster || cand.posterUrl,
    releaseDate,
    year: (releaseDate.match(/(19|20)\d{2}/) || [])[0] || cand.year || '',
    studio: studio || label || cand.studio || '',
    runtime: runtimeMin || cand.runtime || '',
    genres: genres.length ? genres.slice(0, 10) : (cand.genres || []),
    actresses: actresses.length ? actresses.slice(0, 10) : (cand.actresses || []),
    rating: ratingOut || cand.rating,
    plot: bits.join(' · ') || cand.plot,
    samples: cand.samples || [],
    link: pageUrl || cand.link,
  };
}

function attrImg(root, selectors) {
  for (const sel of selectors) {
    const n = htmlLib.selectFirst(root, sel);
    if (n) {
      const v = htmlLib.attr(n, 'data-src') || htmlLib.attr(n, 'data-original') || htmlLib.attr(n, 'src');
      if (v) return v;
    }
  }
  return '';
}

/**
 * 搜索 + 详情（唯一命中会直接跳详情页）
 * @param {object} source 源配置
 * @param {string} query  番号或关键词
 * @param {{proxySetting?:string, detailLimit?:number, timeout?:number}} ctx
 */
async function search(source, query, ctx = {}) {
  const base = String(source.searchUrl || `${BASE}${LANG}/vl_searchbyid.php`).replace(/\/+$/, '');
  const sep = base.includes('?') ? '&' : '?';
  const url = /\{query\}/.test(base)
    ? base.replace(/\{query\}/g, encodeURIComponent(query))
    : `${base}${sep}keyword=${encodeURIComponent(query)}`;
  let res;
  // 被 Cloudflare 挡住时把标记挂在错误上，上层据此弹出验证窗口
  const cfError = (msg, target) => {
    const e = new Error(msg);
    e.cf = true;
    e.cfUrl = String(target || url);
    try { e.cfDomain = new URL(e.cfUrl).hostname; } catch (_) { e.cfDomain = 'javlibrary.com'; }
    return e;
  };
  const viaBrowser = async (target, wait) => {
    try {
      const b = await browserFetch.fetchHtml(target, { timeout: 50000, challengeWait: wait, visible: 'auto' });
      return { text: b.text, url: b.url, status: 200, proxy: b.proxy, viaBrowser: true };
    } catch (e) {
      const m = String((e && e.message) || '');
      if (/attention required|cloudflare|人机验证|验证页|checking your browser/i.test(m)) {
        throw cfError(/attention required/i.test(m)
          ? 'JavLibrary 被 Cloudflare 按出口 IP 拦截（Attention Required），换一个代理节点后再试'
          : `JavLibrary 的人机验证没通过（${m}）`, target);
      }
      if (/ERR_|页面打不开|超时|ECONN|ETIMEDOUT|socket/i.test(m)) {
        throw new Error(`打开 JavLibrary 页面失败（${m}）：多半是代理不通，到「设置 → 网络 / 代理」换个节点再试`);
      }
      throw e;
    }
  };
  try {
    res = await net.fetchText(url, {
      proxySetting: ctx.proxySetting,
      timeout: ctx.timeout || 15000,
      headers: headersFor(source),
    });
    if (/attention required/i.test(res.text)) {
      throw cfError('JavLibrary 被 Cloudflare 按出口 IP 拦截（Attention Required），换一个代理节点后再试', url);
    }
    if (BLOCK_RE.test(res.text)) {
      if (!browserFetch.available()) throw cfError('JavLibrary 需要过 Cloudflare 验证，但当前不是桌面版', url);
      res = await viaBrowser(url, 45000);
    }
  } catch (e) {
    if (e && e.cf) throw e;
    if (/attention required/i.test((e && e.message) || '')) {
      throw cfError('JavLibrary 被 Cloudflare 按出口 IP 拦截（Attention Required），换一个代理节点后再试', url);
    }
    if (!browserFetch.available()) throw e;
    res = await viaBrowser(url, 45000);
  }
  console.log(`[刮削] JavLibrary GET ${url} → ${res.status} ${res.bytes || 0}B proxy=${res.proxy || '直连'}`);
  const doc = htmlLib.parse(res.text);
  let list = parseSearch(doc, source, query, res.url);

  if (!list.length) {
    if (BLOCK_RE.test(res.text)) {
      throw cfError('JavLibrary 返回的是人机验证页，请换代理节点或开全局模式后重试', url);
    }
    // 唯一命中时直接落在详情页
    if (htmlLib.selectFirst(doc, '#video_title, #video_jacket_img')) {
      const cand = {
        title: query, code: guessCode(query) || normalizeCode(query) || '',
        posterUrl: '', samples: [], link: res.url,
        sourceId: source.id, sourceName: source.name, exact: true, score: 0,
        genres: [], actresses: [],
      };
      list = [parseDetail(doc, cand, res.url)];
    } else {
      // 兜底：按 ?v= 链接找条目
      const seen = new Set();
      for (const a of htmlLib.selectAll(doc, 'a[href]')) {
        const href = abs(htmlLib.attr(a, 'href') || '', res.url || BASE + LANG);
        if (!/[?&]v=/.test(href) || seen.has(href)) continue;
        seen.add(href);
        const img = htmlLib.selectFirst(a, 'img');
        const title = (htmlLib.attr(a, 'title') || txt(a) || (img ? htmlLib.attr(img, 'title') || htmlLib.attr(img, 'alt') : '') || '').trim();
        const code = guessCode(title) || '';
        list.push({
          title: title || code || query, originalTitle: '', code, year: '', plot: '', rating: '',
          genres: [], actresses: [],
          posterUrl: img ? abs(htmlLib.attr(img, 'src') || htmlLib.attr(img, 'data-src'), res.url) : '',
          samples: [], link: href,
          sourceId: source.id, sourceName: source.name, exact: false, score: 0, _generic: true,
        });
      }
    }
  } else {
    list.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0));
    const limit = Math.min(ctx.detailLimit || 2, list.length);
    for (let i = 0; i < limit; i += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        let d;
        try {
          d = await net.fetchText(list[i].link, {
            proxySetting: ctx.proxySetting, timeout: ctx.timeout || 15000, headers: headersFor(source),
          });
          if (BLOCK_RE.test(d.text) && browserFetch.available()) {
            d = await browserFetch.fetchHtml(list[i].link, { timeout: 50000, challengeWait: 35000 });
          }
        } catch (e) {
          if (!browserFetch.available()) throw e;
          d = await browserFetch.fetchHtml(list[i].link, { timeout: 50000, challengeWait: 35000 });
        }
        list[i] = parseDetail(htmlLib.parse(d.text), list[i], list[i].link);
      } catch (e) { /* 详情失败就用搜索页信息 */ }
    }
  }
  return list;
}

module.exports = { search, parseSearch, parseDetail, BASE };
