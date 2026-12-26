'use strict';
/**
 * providers/javbus.js — JavBus 内置刮削源（按番号取元数据）
 * 搜索页：https://www.javbus.com/search/{番号}
 * 详情页：https://www.javbus.com/{番号}
 * 取：标题、封面、女优、类型、发行日期、片商、时长
 */
const htmlLib = require('../html');
const net = require('../net');
const browserFetch = require('../browser');
const { guessCode, normalizeCode } = require('../code');

const BASE = 'https://www.javbus.com';
const ORIGIN = new URL(BASE).origin;

function abs(url, base = BASE) {
  if (!url) return '';
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith('//')) return 'https:' + url;
  return htmlLib.resolveUrl(base, url);
}

function txt(node) {
  return htmlLib.textOf(node).replace(/\s+/g, ' ').trim();
}

/**
 * 详情页样张（预览图）：JavBus 把剧照放在 #sample-waterfall 里，
 * 每个 a.sample-box 的 href 是大图，内部 img 是缩略图。优先取大图。
 */
function extractSamples(doc, pageUrl) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const url = abs(raw, pageUrl || BASE);
    if (!url || !/^https?:/i.test(url) || seen.has(url)) return;
    if (/\.(mp4|m3u8|mkv|avi|mov|webm)(\?|$)/i.test(url)) return;
    seen.add(url);
    out.push(url);
  };
  for (const a of htmlLib.selectAll(doc, '#sample-waterfall a[href]')) push(htmlLib.attr(a, 'href'));
  if (!out.length) {
    for (const img of htmlLib.selectAll(doc, '#sample-waterfall img')) {
      push(htmlLib.attr(img, 'src') || htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original'));
    }
  }
  if (!out.length) {
    for (const a of htmlLib.selectAll(doc, 'a[href]')) {
      const h = htmlLib.attr(a, 'href') || '';
      if (/\/pics\/sample\//i.test(h)) push(h);
    }
  }
  return out.slice(0, 20);
}

/** 搜索页 → 候选列表 */
function parseSearch(doc, source, query) {
  const q = String(query || '').toUpperCase().replace(/[\s_]+/g, '-');
  const boxes = htmlLib.selectAll(doc, '.movie-box');
  const out = [];
  for (const box of boxes) {
    const href = abs(htmlLib.attr(box, 'href'));
    const img = htmlLib.selectFirst(box, 'img');
    const info = htmlLib.selectFirst(box, '.photo-info');
    const dates = htmlLib.selectAll(info, 'date').map(txt).filter(Boolean);
    const code = dates[0] || '';
    const date = dates[1] || '';
    // 标题：photo-info 里的第一个 span 文本，去掉尾部的番号/日期
    let title = txt(htmlLib.selectFirst(info, 'span'));
    if (date) title = title.replace(date, '');
    if (code) title = title.replace(code, '');
    title = title.replace(/\s*\/\s*$/, '').trim();
    const thumb = abs(htmlLib.attr(img, 'src'));
    if (!href) continue;
    out.push({
      title: title || code,
      originalTitle: '',
      code: code || guessCode(href) || '',
      releaseDate: date,
      year: (date.match(/(19|20)\d{2}/) || [])[0] || '',
      plot: '',
      rating: '',
      genres: [],
      actresses: [],
      studio: '',
      runtime: '',
      posterUrl: thumb,
      link: href,
      sourceId: source.id,
      sourceName: source.name,
      exact: !!q && (code.toUpperCase() === q || code.toUpperCase().replace(/-/g, '') === q.replace(/-/g, '')),
      score: 0,
    });
  }
  return out;
}

/** 详情页 → 补全候选 */
function parseDetail(doc, cand, pageUrl) {
  const h3 = htmlLib.selectFirst(doc, 'h3');
  let title = h3 ? txt(h3) : '';
  const code = cand.code || '';
  if (code) title = title.replace(new RegExp(code.replace(/[-]/g, '[-\\s]?'), 'i'), '').trim();

  // 封面：.bigImage 的 href 是大图，img 是同一张
  const bigA = htmlLib.selectFirst(doc, '.bigImage');
  let poster = bigA ? abs(htmlLib.attr(bigA, 'href')) : '';
  if (!poster) {
    const bigImg = htmlLib.selectFirst(doc, '.bigImage img') || htmlLib.selectFirst(doc, '#bigImage');
    poster = abs(htmlLib.attr(bigImg, 'src'));
  }

  // 字段：<span class="header">發行日期:</span> 2022-01-21
  const info = htmlLib.selectFirst(doc, '.info');
  const fields = {};
  if (info) {
    for (const p of htmlLib.selectAll(info, 'p')) {
      const header = htmlLib.selectFirst(p, '.header');
      if (!header) continue;
      const key = txt(header).replace(/[:：]\s*$/, '').trim();
      const val = txt(p).replace(txt(header), '').replace(/^[:：]\s*/, '').trim();
      if (key) fields[key] = val;
    }
  }
  const pickField = (...keys) => {
    for (const k of keys) {
      for (const fk of Object.keys(fields)) {
        if (fk.includes(k)) return fields[fk];
      }
    }
    return '';
  };

  const releaseDate = pickField('發行日期', '发行日期', '配信開始日', '発売日') || cand.releaseDate || '';
  const runtimeRaw = pickField('長度', '长度', '収録時間', '時間');
  const runtimeMin = (runtimeRaw.match(/(\d+)/) || [])[1] || '';
  const studio = pickField('製作商', '制作商', 'スタジオ') || '';
  const label = pickField('發行商', '发行商', 'レーベル') || '';
  const director = pickField('導演', '导演', '監督') || '';

  const genres = htmlLib.selectAll(doc, '.genre a').map(txt).filter(Boolean);
  const actresses = htmlLib.selectAll(doc, '.star-name a')
    .map((a) => htmlLib.attr(a, 'title') || txt(a))
    .map((s) => s.trim())
    .filter(Boolean);

  // 演员头像：详情页的 .avatar-box 里有 img，title / 文本通常是姓名；
  // 没有名字时按出现顺序和 .star-name 里的姓名配对。
  const actressAvatars = {};
  const avatarBoxes = htmlLib.selectAll(doc, '.avatar-box');
  avatarBoxes.forEach((box, i) => {
    const img = htmlLib.selectFirst(box, 'img');
    if (!img) return;
    const url = abs(htmlLib.attr(img, 'src') || htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original'), pageUrl);
    if (!url) return;
    let nm = (htmlLib.attr(img, 'title') || htmlLib.attr(img, 'alt')
      || htmlLib.attr(box, 'title') || txt(box) || '').replace(/\s+/g, ' ').trim();
    if (nm.length > 40) nm = '';
    if (!nm && actresses[i]) nm = actresses[i];
    if (nm) actressAvatars[nm] = url;
  });

  return {
    ...cand,
    title: title || cand.title,
    originalTitle: '',
    code: code || pickField('識別碼', '识别码', '品番') || '',
    posterUrl: poster || cand.posterUrl,
    plot: buildPlot({ code: code || cand.code, releaseDate, runtimeMin, studio, label, director, genres, actresses }),
    genres: genres.slice(0, 8),
    actresses: actresses.slice(0, 8),
    actressAvatars,
    studio: studio || label,
    runtime: runtimeMin,
    releaseDate,
    year: (releaseDate.match(/(19|20)\d{2}/) || [])[0] || cand.year || '',
    link: pageUrl || cand.link,
    // 站内没有评分，用「信息完整度」当排序权重
    rating: '',
    samples: (() => { const s = extractSamples(doc, pageUrl); return s.length ? s : (cand.samples || []); })(),
  };
}

function buildPlot({ code, releaseDate, runtimeMin, studio, label, director, genres, actresses }) {
  const bits = [];
  if (code) bits.push(`番号 ${code}`);
  if (releaseDate) bits.push(`发行 ${releaseDate}`);
  if (runtimeMin) bits.push(`时长 ${runtimeMin} 分钟`);
  if (studio) bits.push(`片商 ${studio}`);
  if (label && label !== studio) bits.push(`厂牌 ${label}`);
  if (director) bits.push(`导演 ${director}`);
  if (actresses && actresses.length) bits.push(`女优 ${actresses.join('、')}`);
  if (genres && genres.length) bits.push(`类型 ${genres.join('、')}`);
  return bits.join(' · ');
}

/**
 * 搜索 + 详情
 * @param {object} source 源配置（searchUrl 可覆盖站点地址）
 * @param {string} query  番号或关键词
 * @param {{proxySetting?:string, detailLimit?:number}} ctx
 */
async function search(source, query, ctx = {}) {
  const base = (source.searchUrl || `${BASE}/search/{query}`).replace(/\{query\}/g, encodeURIComponent(query)).replace(/\/+$/, '');
  const code = guessCode(query) || (/^[A-Za-z0-9-]{4,}$/.test(query) ? normalizeCode(query) : '');
  const url = /\{query\}/.test(source.searchUrl || '') || /search\//.test(base)
    ? base
    : `${base}/search/${encodeURIComponent(query)}`;

  let res;
  try {
    res = await net.fetchText(url, { proxySetting: ctx.proxySetting, timeout: ctx.timeout || 15000 });
  } catch (e) {
    if (!browserFetch.available()) throw e;
    // 需要人机验证时窗口会自动弹出来；连不上时把原因说人话
    try {
      const b = await browserFetch.fetchHtml(url, { timeout: 50000, challengeWait: 40000, visible: 'auto' });
      res = { text: b.text, url: b.url, status: 200, proxy: b.proxy };
    } catch (e2) {
      const m = String((e2 && e2.message) || '');
      if (/ERR_/.test(m) || /页面打不开/.test(m)) {
        throw new Error(`JavBus 打不开（${m}）：检查「设置 → 网络 / 代理」，或确认站点域名是否还能访问`);
      }
      throw e2;
    }
  }
  console.log(`[刮削] JavBus GET ${url} → ${res.status} ${res.bytes || 0}B proxy=${res.proxy || '直连'}`);
  const doc = htmlLib.parse(res.text);
  let list = parseSearch(doc, source, query);
  if (!list.length) {
    // 可能直接被重定向到了详情页（番号唯一命中时）
    if (/<h3>|<title>/i.test(res.text) && htmlLib.selectFirst(doc, '.bigImage')) {
      const cand = {
        title: query, code, posterUrl: '', link: res.url,
        sourceId: source.id, sourceName: source.name, exact: true, score: 0,
        genres: [], actresses: [],
      };
      list = [parseDetail(doc, cand, res.url)];
    }
  } else {
    // 按命中优先级排序，只对最靠前的几条取详情
    list.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0));
    const limit = Math.min(ctx.detailLimit || 2, list.length);
    for (let i = 0; i < limit; i += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        let d;
        try {
          d = await net.fetchText(list[i].link, { proxySetting: ctx.proxySetting, timeout: ctx.timeout || 15000 });
        } catch (e) {
          if (!browserFetch.available()) throw e;
          d = await browserFetch.fetchHtml(list[i].link, { timeout: 50000, challengeWait: 35000 });
        }
        list[i] = parseDetail(htmlLib.parse(d.text), list[i], list[i].link);
      } catch (e) { /* 详情失败就用搜索页的信息 */ }
    }
  }
  // 兜底：搜索页拿不到封面时，用详情页 href 推导略缩图
  for (const c of list) {
    if (!c.posterUrl && c.link) {
      const m = /javbus\.com\/([A-Za-z]+-\d+)/i.exec(c.link);
      if (m) c.posterUrl = '';
    }
  }
  return list;
}

module.exports = { search, parseSearch, parseDetail, BASE };
