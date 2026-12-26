'use strict';
/**
 * providers/javdb.js — JavDB 内置刮削源（按番号取元数据 + 样张画廊）
 * 搜索页：https://javdb.com/search?q={番号}&f=all
 * 详情页：https://javdb.com/v/{id}
 * 取：标题、番号、封面、演员、标签、片商、发行日、评分、样张预览图
 *
 * 说明：站点 DOM 偶尔改版，这里对每个字段都准备了多套选择器并逐一回退，
 * 尽量保证改版后仍能取到数据。样张提取会过滤掉视频链接与非图片链接。
 */
const htmlLib = require('../html');
const net = require('../net');
const browserFetch = require('../browser');
const { guessCode, normalizeCode } = require('../code');

const BASE = 'https://javdb.com';
// JavDB 有年龄门与 Cloudflare。基础 Cookie 只是年龄门/语言；
// 真正能过 Cloudflare 的是用户在「过验证」窗口里拿到的 cf_clearance，存在 source.cookie。
const BASE_COOKIE = 'over18=1; locale=zh';
// Cloudflare 挑战页的典型特征
const BLOCK_RE = /just a moment|cf-browser-verification|cf_chl|checking your browser|cf-error-details|attention required|enable javascript and cookies/i;

function blockedHint(text) {
  return BLOCK_RE.test(String(text || ''));
}

/**
 * 造一个「被 Cloudflare 挡住」的错误对象。
 * 带上 cf/cfUrl/cfDomain，上层（server.js）看到就知道该替用户把验证窗口弹出来，
 * 而不是只丢一句「刮削失败」。
 */
const CF_MSG_IP = 'JavDB 被 Cloudflare 按出口 IP 拦截（Attention Required），不是点一下能过的验证。换一个代理节点或开全局后重试；期间可用 JavBus 刮削。';
function cfError(msg, url, extra) {
  const e = new Error(msg);
  e.cf = true;
  e.cfUrl = String(url || BASE);
  try { e.cfDomain = new URL(e.cfUrl).hostname; } catch (_) { e.cfDomain = 'javdb.com'; }
  Object.assign(e, extra || {});
  return e;
}

/** 组装请求头：优先用源上保存的 Cookie / UA（cf_clearance 与 UA 绑定，必须原样带上） */
function headersFor(source) {
  const h = { Referer: BASE + '/' };
  h.Cookie = (source && source.cookie) || BASE_COOKIE;
  if (source && source.userAgent) h['User-Agent'] = source.userAgent;
  // 兜底：允许直接在「请求头」里手工粘 Cookie / User-Agent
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

function abs(url, base = BASE) {
  if (!url) return '';
  const u = String(url).trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('//')) return 'https:' + u;
  if (/^data:/i.test(u)) return '';
  return htmlLib.resolveUrl(base, u);
}

function txt(node) {
  return htmlLib.textOf(node).replace(/\s+/g, ' ').trim();
}

/** 依次尝试多个选择器，返回第一个命中节点的文本 */
function textOf(root, selectors) {
  for (const sel of selectors) {
    const n = htmlLib.selectFirst(root, sel);
    if (n) {
      const t = txt(n);
      if (t) return t;
    }
  }
  return '';
}

/** 依次尝试多个选择器，返回第一个命中的属性 */
function attrOf(root, selectors, attrName) {
  for (const sel of selectors) {
    const n = htmlLib.selectFirst(root, sel);
    if (n) {
      const v = htmlLib.attr(n, attrName) || htmlLib.attr(n, 'data-src') || htmlLib.attr(n, 'data-original');
      if (v) return v;
    }
  }
  return '';
}

const IMG_RE = /\.(jpe?g|png|webp|gif)(\?|$)/i;

/** 判断一个 href/src 是否是图片地址（排除视频、data:、空） */
function isImageUrl(u) {
  if (!u) return false;
  if (/^data:/i.test(u)) return false;
  if (/\.(mp4|m3u8|mkv|avi|mov|webm)(\?|$)/i.test(u)) return false;
  if (IMG_RE.test(u)) return true;
  // 有些图床路径不带扩展名，但含 preview/sample/image 关键词
  return /\/(preview|sample|gallery|image|pics)\//i.test(u);
}

/** 从详情页提取样张画廊（自动过滤预告片视频与非图片链接） */
function extractSamples(doc, pageUrl) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    const url = abs(raw, pageUrl);
    if (!url || !isImageUrl(url) || seen.has(url)) return;
    seen.add(url);
    out.push(url);
  };
  // 1) 优先：画廊容器里的链接（大图）。同一 <a> 内若已有图片链接，就不再收它的缩略图，避免重复。
  const containers = [
    '.video-preview', '.preview-images', '.image-preview', '.preview-box',
    '#preview-images', '#preview', '.sample-images', '.gallery', '.tile-grid',
  ];
  let found = false;
  for (const sel of containers) {
    const box = htmlLib.selectFirst(doc, sel);
    if (!box) continue;
    for (const a of htmlLib.selectAll(box, 'a[href]')) {
      const href = htmlLib.attr(a, 'href') || '';
      if (isImageUrl(href)) {
        push(href);
      } else if (/\.(mp4|m3u8|mkv|avi|mov|webm)(\?|$)/i.test(href)) {
        // 预告片视频链接：整条跳过，不收它内部的缩略图（避免混入预告）
        continue;
      } else {
        // 链接是详情页之类，就退而取它内部的 img
        const img = htmlLib.selectFirst(a, 'img');
        if (img) push(htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original') || htmlLib.attr(img, 'src'));
      }
    }
    // 只收不在任何 <a> 里的裸 img（有 <a> 包裹的上面已处理）
    for (const img of htmlLib.selectAll(box, 'img')) {
      if (img.parent && img.parent.type === 'tag' && img.parent.name === 'a') continue;
      push(htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original') || htmlLib.attr(img, 'src'));
    }
    if (out.length) { found = true; break; }
  }
  // 2) 兜底：全页筛选标题/ alt 含 sample/preview 的图片，或路径含 preview 的链接
  if (!found) {
    for (const a of htmlLib.selectAll(doc, 'a[href]')) {
      const href = htmlLib.attr(a, 'href') || '';
      if (isImageUrl(href)) push(href);
    }
    for (const img of htmlLib.selectAll(doc, 'img')) {
      const src = htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original') || htmlLib.attr(img, 'src') || '';
      const alt = htmlLib.attr(img, 'alt') || '';
      if (isImageUrl(src) && /preview|sample|screenshot|剧照|预览/i.test(alt + ' ' + src)) push(src);
    }
  }
  return out.slice(0, 20);
}

/**
 * 兜底解析：完全按「链接指向 /v/xxx」来找条目，不依赖任何 class 名。
 * 站点改版（换类名）时仍然能出结果。注意本地选择器不支持 [href*="x"]，
 * 所以这里先取所有 a[href]，再用正则筛。
 */
function parseSearchGeneric(doc, source, query, pageUrl) {
  const out = [];
  const seen = new Set();
  for (const a of htmlLib.selectAll(doc, 'a[href]')) {
    const href = abs(htmlLib.attr(a, 'href') || '', pageUrl || BASE);
    if (!/\/v\/[A-Za-z0-9]+/.test(href)) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    const img = htmlLib.selectFirst(a, 'img');
    const rawTitle = htmlLib.attr(a, 'title') || txt(htmlLib.selectFirst(a, '.video-title')) || (img ? htmlLib.attr(img, 'alt') : '') || txt(a);
    const title = String(rawTitle).replace(/\s+/g, ' ').trim();
    const poster = img ? abs(htmlLib.attr(img, 'data-src') || htmlLib.attr(img, 'data-original') || htmlLib.attr(img, 'src'), pageUrl || BASE) : '';
    const code = guessCode(title) || '';
    const q = String(query || '').toUpperCase().replace(/[\s_]+/g, '-');
    out.push({
      title: title || code || query,
      originalTitle: '',
      code,
      year: (title.match(/(19|20)\d{2}/) || [])[0] || '',
      plot: '',
      rating: '',
      genres: [],
      actresses: [],
      posterUrl: poster,
      samples: [],
      link: href,
      sourceId: source.id,
      sourceName: source.name,
      exact: !!code && (code.toUpperCase() === q || code.toUpperCase().replace(/-/g, '') === q.replace(/-/g, '')),
      score: 0,
      _generic: true,
    });
  }
  return out;
}

/** 搜索页 → 候选列表 */
function parseSearch(doc, source, query, pageUrl) {
  const q = String(query || '').toUpperCase().replace(/[\s_]+/g, '-');
  const flat = q.replace(/-/g, '');
  const boxes = htmlLib.selectAll(doc, '.item, .movie-box, .video-item');
  const out = [];
  for (const box of boxes) {
    // 链接：优先 .box / a[href*="/v/"]，否则本节点若就是 a
    let href = htmlLib.attr(box, 'href');
    if (!href) {
      const a = htmlLib.selectFirst(box, 'a[href*="/v/"], a.box, a[href]');
      href = a ? htmlLib.attr(a, 'href') : '';
    }
    href = abs(href, pageUrl || BASE);
    if (!href || !/\/v\//.test(href)) continue;

    const title = textOf(box, ['.title', '.item-info .title', '.video-title', '[class*="title"]', 'img[alt]'])
      || (htmlLib.attr(htmlLib.selectFirst(box, 'img'), 'alt') || '');
    const posterRaw = attrOf(box, ['img', '.item-image img', 'img[src]'], 'src');
    const poster = abs(posterRaw, pageUrl || BASE);
    const codeInBox = textOf(box, ['.uid', '.code']) || guessCode(title) || guessCode(href) || '';
    const code = normalizeCode(codeInBox) || guessCode(codeInBox) || '';
    const scoreRaw = textOf(box, ['.score', '.rating', '.score-value']);
    const rating = scoreRaw ? (parseFloat(scoreRaw.replace(/[^\d.]/g, '')) || '') : '';
    const exact = !!code && (code.toUpperCase() === q || code.toUpperCase().replace(/-/g, '') === flat);
    out.push({
      title: title || code,
      originalTitle: '',
      code,
      year: '',
      plot: '',
      // 评分统一按 10 分制入库（与本站其它源一致）；>10 的按百分制折算
      rating: rating === '' ? '' : (Number(rating) > 10 ? (Number(rating) / 10).toFixed(1) : String(rating)),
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
  const title = textOf(doc, ['.video-detail .title', 'h2.title', '.title', 'h1', '[class*="video-title"]']);
  const code = cand.code || normalizeCode(textOf(doc, ['.video-meta .value', '[class*="uid"]', '.number']))
    || guessCode(pageUrl || '') || '';
  const poster = abs(attrOf(doc, ['.video-cover img', '.detail-cover img', '.cover img', 'img[class*="cover"]'], 'src'), pageUrl)
    || cand.posterUrl;

  // 元数据块：JavDB 常见为 .video-meta 里的 <div class="meta-label">番号:</div><div class="meta-value">...</div>
  const fields = {};
  const metaBox = htmlLib.selectFirst(doc, '.video-meta, .video-info, .panel-block');
  if (metaBox) {
    for (const row of htmlLib.selectAll(metaBox, 'div, p')) {
      const label = htmlLib.selectFirst(row, '.meta-label, .label, strong, b');
      if (!label) continue;
      const key = txt(label).replace(/[:：]\s*$/, '').trim();
      if (!key) continue;
      const cloneText = txt(row).replace(txt(label), '').replace(/^[:：]\s*/, '').trim();
      if (cloneText) fields[key] = cloneText;
    }
  }
  const pickField = (...keys) => {
    for (const k of keys) {
      for (const fk of Object.keys(fields)) if (fk.includes(k)) return fields[fk];
    }
    return '';
  };

  const releaseDate = pickField('日期', '发行', '発売', '配信') || cand.releaseDate || '';
  const studio = pickField('片商', ' Maker', 'Maker', 'スタジオ', '制作') || '';
  const label = pickField('厂牌', 'レーベル', 'Label') || '';
  const director = pickField('导演', '監督', 'Director') || '';
  const runtimeRaw = pickField('时长', '长度', '時間', 'Runtime') || '';
  const runtimeMin = (runtimeRaw.match(/(\d+)/) || [])[1] || '';

  // 标签/演员：解析库不支持 [href*="x"] 包含选择器，统一用 class 选择器 + 按链接关系兜底
  let genres = htmlLib.selectAll(doc, '.tags a, .video-tags a, .tag a, .genre a').map(txt).filter(Boolean);
  if (!genres.length) {
    genres = htmlLib.selectAll(doc, 'a').filter((a) => /\/tags?\//i.test(htmlLib.attr(a, 'href') || '')).map(txt).filter(Boolean);
  }
  let actresses = htmlLib.selectAll(doc, '.star-name a, .cast a, .actors a, .video-meta a').map(txt).filter(Boolean);
  if (!actresses.length) {
    actresses = htmlLib.selectAll(doc, 'a').filter((a) => /\/actors?\//i.test(htmlLib.attr(a, 'href') || '')).map(txt).filter(Boolean);
  }

  // 评分统一按 10 分制入库
  let rating = textOf(doc, ['.score', '.rating']);
  rating = rating ? (parseFloat(rating.replace(/[^\d.]/g, '')) || '') : '';
  if (rating) rating = (Number(rating) > 10 ? Number(rating) / 10 : Number(rating)).toFixed(1);

  const samples = extractSamples(doc, pageUrl);
  const plotBits = [];
  if (code) plotBits.push(`番号 ${code}`);
  if (releaseDate) plotBits.push(`发行 ${releaseDate}`);
  if (runtimeMin) plotBits.push(`时长 ${runtimeMin} 分钟`);
  if (studio) plotBits.push(`片商 ${studio}`);
  if (label && label !== studio) plotBits.push(`厂牌 ${label}`);
  if (director) plotBits.push(`导演 ${director}`);
  if (actresses.length) plotBits.push(`演员 ${actresses.join('、')}`);
  if (genres.length) plotBits.push(`标签 ${genres.join('、')}`);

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
    rating: rating || cand.rating,
    plot: plotBits.join(' · ') || cand.plot,
    samples: samples.length ? samples : (cand.samples || []),
    link: pageUrl || cand.link,
  };
}

/**
 * 搜索 + 详情
 * @param {object} source 源配置（searchUrl 可覆盖站点地址）
 * @param {string} query  番号或关键词
 * @param {{proxySetting?:string, detailLimit?:number, timeout?:number}} ctx
 */
async function search(source, query, ctx = {}) {
  const base = String(source.searchUrl || `${BASE}/search?q={query}&f=all`).replace(/\/+$/, '');
  let url = base.replace(/\{query\}/g, encodeURIComponent(query));
  if (!/\{query\}/.test(base) && !/search/i.test(base)) url = `${base}/search?q=${encodeURIComponent(query)}&f=all`;
  let res;
  /**
   * 走内置浏览器抓取。弹窗策略用 'auto'：页面若是人机验证，窗口会自动出现在前台，
   * 用户手动点一下，抓取继续 —— 这样「刮削不到」时至少能看到网页。
   */
  const viaBrowser = async (target, wait) => {
    try {
      const b = await browserFetch.fetchHtml(target, { timeout: 50000, challengeWait: wait, visible: 'auto' });
      return { text: b.text, url: b.url, status: 200, proxy: b.proxy, viaBrowser: true };
    } catch (e) {
      const m = String((e && e.message) || '');
      // 先分辨「人机验证」和「压根连不上」：把网络故障说成人机验证会让用户白点半天
      if (/attention required|cloudflare|人机验证|验证页|checking your browser/i.test(m)) {
        throw cfError(/attention required/i.test(m) ? CF_MSG_IP : `JavDB 的人机验证没通过（${m}）`, target);
      }
      if (/ERR_|页面打不开|超时|ECONN|ETIMEDOUT|socket/i.test(m)) {
        throw new Error(`打开 JavDB 页面失败（${m}）：多半是代理不通或节点不可用，到「设置 → 网络 / 代理」换节点或开全局再试`);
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
    // 「Attention Required」是 Cloudflare 按出口 IP 直接拦，不是等人点的验证：
    // 再去开浏览器重试只会白白等 40 秒，直接给出可执行的提示（但错误上带 cf 标记，
    // 上层可以顺手把页面弹出来让用户亲眼确认）
    if (/attention required/i.test(res.text)) {
      throw cfError(CF_MSG_IP, url);
    }
    if (blockedHint(res.text)) {
      // Cloudflare 除了 Cookie 还核对浏览器指纹，普通 HTTP 请求带了 cf_clearance 也会被拦
      if (!browserFetch.available()) {
        throw cfError('JavDB 的人机验证需要桌面版的内置浏览器（当前是命令行模式）', url);
      }
      res = await viaBrowser(url, 45000);
    }
  } catch (e) {
    if (e && e.cf) throw e;
    // 403 的报错里已经带上了页面片段：若是 Attention Required，说明出口 IP 被按风险拦掉，
    // 浏览器重试也过不去，直接抛出可执行的提示（省掉 40 秒空等）
    if (/attention required/i.test((e && e.message) || '')) {
      throw cfError(CF_MSG_IP, url);
    }
    if (!browserFetch.available()) throw e;
    if (e && (e.status === 404 || e.status === 401)) throw e;
    res = await viaBrowser(url, 45000);
  }
  console.log(`[刮削] JavDB GET ${url} → ${res.status} ${res.bytes || 0}B proxy=${res.proxy || '直连'}`);
  const doc = htmlLib.parse(res.text);
  let list = parseSearch(doc, source, query, res.url);

  if (!list.length) {
    if (blockedHint(res.text)) {
      throw cfError('JavDB 返回的是 Cloudflare 验证页（不是正常搜索结果）。已为你弹出验证窗口，在里面过完验证后会自动重试。', url);
    }
    // 番号唯一命中时 JavDB 可能直接跳到详情页
    if (/视频|video-detail|\/v\//i.test(res.text) && htmlLib.selectFirst(doc, '.video-detail, .video-cover')) {
      const cand = {
        title: query, code: guessCode(query) || normalizeCode(query) || '',
        posterUrl: '', samples: [], link: res.url,
        sourceId: source.id, sourceName: source.name, exact: true, score: 0,
        genres: [], actresses: [],
      };
      list = [parseDetail(doc, cand, res.url)];
    }
    // 站点改版导致 class 名对不上时，按链接兜底再找一遍
    if (!list.length) list = parseSearchGeneric(doc, source, query, res.url);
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
          if (blockedHint(d.text) && browserFetch.available()) {
            d = await browserFetch.fetchHtml(list[i].link, { timeout: 50000, challengeWait: 35000, visible: 'auto' });
          }
        } catch (e) {
          if (!browserFetch.available()) throw e;
          d = await browserFetch.fetchHtml(list[i].link, { timeout: 50000, challengeWait: 35000, visible: 'auto' });
        }
        list[i] = parseDetail(htmlLib.parse(d.text), list[i], list[i].link);
      } catch (e) { /* 详情失败就用搜索页信息 */ }
    }
  }
  return list;
}

module.exports = { search, parseSearch, parseDetail, extractSamples, BASE };
