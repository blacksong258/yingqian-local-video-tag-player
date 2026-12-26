'use strict';
/**
 * autoscrape.js — 「只填一个网址」的刮削源自动识别
 *
 * 用户只提供一个网址，这里负责把它变成可用的刮削源配置：
 *   1. 网址里已经带关键词的（?q=xxx / {query}）→ 直接把关键词换成占位符
 *   2. 站点首页 → 自动找页面里的搜索表单（action + 输入框 name），拼出检索地址
 *   3. 找不到表单 → 猜几个最常见的检索路径，用示例关键词试探哪个真能搜出来
 *   4. 拉一次搜索结果页，自动识别「结果条目」的重复结构，再推断标题/海报/年份/评分/简介
 *   5. 返回 JSON 接口的 → 自动挑出结果数组与常见字段名（title/vod_name/name…）
 *
 * 识别完返回的 source 与 scrape.js 完全兼容，可以直接存进 config.sources。
 */
const htmlLib = require('./html');
const scrape = require('./scrape');

const { parse, selectAll, selectFirst, textOf, attr, resolveUrl } = htmlLib;

/** 常见的关键词参数名 */
const QKEYS = ['q', 'wd', 's', 'kw', 'keyword', 'keywords', 'search', 'query', 'key',
  'text', 'searchword', 'word', 'k', 'searchkey', 'search_word', 'name'];

/** 这些容器下的重复结构基本都是导航/广告/页脚，不像搜索结果 */
const BAD_CONTAINER = /(^|[\s\-_])(nav|navbar|menu|breadcrumb|crumb|header|footer|sidebar|aside|pagination|pager|page-nav|advert|ads?|banner|comment|comments|related|recommend|hot-?list|rank|cate|cates|category-nav|tabs?|switcher|filter|sorter|toolbar|topbar)([\s\-_]|$)/i;

/* ---------------- 小工具 ---------------- */
function walk(node, cb) {
  for (const child of node.children || []) {
    if (child.type !== 'tag') continue;
    cb(child);
    walk(child, cb);
  }
}

function classesOf(node) {
  return String((node && node.attrs && node.attrs.class) || '').split(/\s+/).filter(Boolean);
}

function ancestorCls(node) {
  const out = [];
  let n = node.parent;
  let guard = 0;
  while (n && guard < 6) {
    out.push((n.attrs && n.attrs.class) || '');
    n = n.parent;
    guard += 1;
  }
  return out.join(' ');
}

function clean(s, max) {
  let t = String(s === undefined || s === null ? '' : s)
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (max && t.length > max) t = t.slice(0, max);
  return t;
}

/** 把「没有意义的 class」过滤掉，避免选到 item active 这种会变的 */
const GENERIC_CLASS = /^(active|on|current|first|last|odd|even|hover|selected|show|open|clearfix|row|col|col-\d+|grid|wrap|wrapper|container|inner|box|item|list|entry|cell|block|flex|relative|hidden)$/i;

function compound(node) {
  const tag = node.name === '#root' ? 'body' : node.name;
  const id = node.attrs && node.attrs.id ? '#' + node.attrs.id : '';
  const cls = classesOf(node).filter((c) => !GENERIC_CLASS.test(c)).slice(0, 2);
  return tag + id + (cls.length ? '.' + cls.join('.') : '');
}

/** 从某个节点往上拼一个可用的后代选择器（最多 4 层） */
function selectorOf(node) {
  const parts = [];
  let n = node;
  let guard = 0;
  while (n && n.type === 'tag' && n.name !== '#root' && guard < 4) {
    parts.unshift(compound(n));
    n = n.parent;
    guard += 1;
  }
  return parts.join(' ');
}

/* ---------------- 1. 规范化输入 ---------------- */
function normalizeUrl(input) {
  let s = String(input || '').trim().replace(/^["'<]+|["'>]+$/g, '');
  if (!s) throw new Error('请先填写一个网址');
  if (/%s/.test(s)) s = s.replace(/%s/g, '{query}');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  return s;
}

function hasPlaceholder(u) {
  return /\{query\}|\{q\}|\{key\}/i.test(u);
}

/** 把网址里某个参数的值改成 {query}（纯字符串操作，避免 URL 把花括号转义） */
function setParam(raw, key) {
  const re = new RegExp('([?&])(' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')=[^&#]*', 'i');
  if (re.test(raw)) return raw.replace(re, (m, p, k) => `${p}${k}={query}`);
  const hashAt = raw.indexOf('#');
  const base = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
  const hash = hashAt >= 0 ? raw.slice(hashAt) : '';
  const sep = base.includes('?') ? '&' : '?';
  return base + sep + key + '={query}' + hash;
}

/** 网址自身是否已经带关键词参数 */
function queryParamOf(raw) {
  for (const k of QKEYS) {
    if (new RegExp('[?&]' + k + '=', 'i').test(raw)) return k;
  }
  return '';
}

/* ---------------- 2. 找搜索入口 ---------------- */
function findSearchForm(doc, pageUrl) {
  const forms = selectAll(doc, 'form');
  let best = null;
  for (const form of forms) {
    const action = attr(form, 'action');
    const inputs = selectAll(form, 'input');
    for (const inp of inputs) {
      const name = attr(inp, 'name');
      if (!name) continue;
      const type = (attr(inp, 'type') || 'text').toLowerCase();
      if (type === 'hidden' || type === 'submit') continue;
      if (!QKEYS.some((k) => k.toLowerCase() === name.toLowerCase())) continue;
      const score = (/search/i.test(action) ? 4 : 0) + (type === 'search' ? 2 : 0);
      if (!best || score > best.score) {
        best = { action: action ? resolveUrl(pageUrl, action) : pageUrl, name, score, via: 'form' };
      }
    }
  }
  if (best) return best;
  // 没有 form 包裹的搜索框（很多站用 JS 拦截回车）
  for (const inp of selectAll(doc, 'input')) {
    const name = attr(inp, 'name');
    if (!name) continue;
    const type = (attr(inp, 'type') || 'text').toLowerCase();
    if (type !== 'text' && type !== 'search' && type !== '') continue;
    const hint = `${attr(inp, 'id')} ${attr(inp, 'class')} ${attr(inp, 'placeholder')} ${attr(inp, 'aria-label')}`;
    if (!QKEYS.some((k) => k.toLowerCase() === name.toLowerCase()) && !/搜索|search/i.test(hint)) continue;
    return { action: pageUrl, name, score: 1, via: 'input' };
  }
  return null;
}

const GUESS_PATHS = [
  '/search?q={query}', '/search?keyword={query}', '/search?wd={query}',
  '/?s={query}', '/search?query={query}', '/index.php?m=vod-search&wd={query}',
];

/** 猜检索路径：抓回来看看页面里是否真的出现了关键词 */
async function guessSearchUrl(origin, query) {
  for (const p of GUESS_PATHS) {
    const url = origin.replace(/\/+$/, '') + p.replace('{query}', encodeURIComponent(query));
    try {
      const { text } = await scrape.fetchText(url, {}, 7000);
      const hit = (String(text).match(new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')) || []).length;
      if (hit >= 2) return origin.replace(/\/+$/, '') + p;
    } catch (e) { /* 换下一个 */ }
  }
  return '';
}

/* ---------------- 3. 推断结果条目 ---------------- */
function hasLink(node) {
  return selectAll(node, 'a').some((a) => {
    const h = attr(a, 'href');
    return h && !/^(javascript:|#|mailto:)/i.test(h);
  });
}

function hasImg(node) {
  return !!selectFirst(node, 'img');
}

function inferItem(doc, query) {
  const parents = [];
  walk(doc, (n) => parents.push(n));
  let best = null;
  for (const parent of parents) {
    const kids = (parent.children || []).filter((c) => c.type === 'tag');
    if (kids.length < 3) continue;
    const groups = new Map();
    for (const kid of kids) {
      const cls = classesOf(kid);
      const sig = kid.name + '|' + (cls[0] || '');
      if (!groups.has(sig)) groups.set(sig, []);
      groups.get(sig).push(kid);
    }
    for (const [sig, list] of groups) {
      if (list.length < 3) continue;
      if (BAD_CONTAINER.test(ancestorCls(parent))) continue;
      const txts = list.map((k) => textOf(k));
      const links = list.filter(hasLink).length;
      const imgs = list.filter(hasImg).length;
      const rich = txts.filter((t) => t.length >= 4).length;
      if (!links || !rich) continue;
      let score = list.length + links * 2 + rich + imgs * 5;
      if (query) {
        const q = String(query).toLowerCase();
        score += txts.filter((t) => t.toLowerCase().includes(q)).length * 8;
      }
      // 每条都在 3~400 字之间更像结果卡片；导航链接通常很短
      const mid = txts.filter((t) => t.length >= 8 && t.length <= 400).length;
      score += mid * 2;
      // 结果卡片几乎都会带海报；没有图片、文字又都很短的多半是导航/分类条
      const avg = txts.reduce((s, t) => s + t.length, 0) / Math.max(1, txts.length);
      if (!imgs) score -= 10;
      if (avg < 8) score -= 10;
      if (avg < 4) score -= 8;
      if (/search|result|list|movie|video|item|card|entry/i.test(ancestorCls(parent) + ' ' + parent.attrs.class)) score += 5;
      if (!best || score > best.score) best = { score, parent, kids: list, sig };
    }
  }
  return best;
}

/** 生成条目选择器：父级路径 + 子级里所有条目共有的 class */
function itemSelectorOf(hit, doc) {
  const { parent, kids } = hit;
  const tag = kids[0].name;
  const counts = new Map();
  for (const k of kids) {
    for (const c of new Set(classesOf(k))) counts.set(c, (counts.get(c) || 0) + 1);
  }
  let shared = '';
  let fallback = '';
  for (const [c, n] of counts) {
    if (n !== kids.length) continue;
    if (!GENERIC_CLASS.test(c)) { shared = c; break; }
    if (!fallback) fallback = c;
  }
  if (!shared) shared = fallback;
  const childSel = shared ? `${tag}.${shared}` : tag;
  const parentSel = selectorOf(parent);
  const candidates = [
    parentSel ? `${parentSel} ${childSel}` : childSel,
    parentSel ? `${parentSel} ${tag}` : tag,
    childSel,
  ];
  let best = candidates[0];
  let bestCount = -1;
  for (const sel of candidates) {
    if (!sel) continue;
    const n = selectAll(doc, sel).length;
    if (n >= kids.length && (bestCount < 0 || n < bestCount)) { best = sel; bestCount = n; }
  }
  return best;
}

/* ---------------- 4. 推断每个字段 ---------------- */
function nodesMatching(root, re) {
  const out = [];
  walk(root, (n) => {
    const hint = classesOf(n).join(' ');
    if (hint && re.test(hint)) out.push(n);
  });
  return out;
}

function selOf(node, root) {
  const parts = [];
  let n = node;
  let guard = 0;
  while (n && n.type === 'tag' && n !== root && guard < 3) {
    parts.unshift(compound(n));
    n = n.parent;
    guard += 1;
  }
  if (n !== root) return '';   // 目标不在条目内部，放弃
  return parts.join(' ');
}

const JUNK_TITLE = /^(hd|sd|4k|8k|高清|超清|蓝光|中文字幕|免费|在线观看|详情|播放|下载|更多|首页|登录|注册)$/i;

function looksLikeTitle(t) {
  if (!t || t.length < 2 || t.length > 180) return false;
  if (JUNK_TITLE.test(t)) return false;
  if (/^\d+(\.\d+)?$/.test(t)) return false;
  if (/^(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(t)) return false;
  return /[\u4e00-\u9fa5A-Za-z]/.test(t);
}

function pickTitle(kid) {
  const cands = [];
  const push = (node, extraScore) => {
    const sel = selOf(node, kid);
    if (!sel) return;
    let text = clean(textOf(node), 200);
    let fieldSel = sel;
    if (!text) {
      const t = attr(node, 'title') || attr(node, 'alt') || '';
      if (t) { text = clean(t, 200); fieldSel = sel + '@title'; }
    }
    if (!looksLikeTitle(text)) return;
    let score = extraScore;
    if (classesOf(node).some((c) => /title|name|subject|heading/i.test(c))) score += 6;
    if (node.name === 'a') score += 3;
    if (attr(node, 'title')) score += 2;
    if (text.length >= 6 && text.length <= 90) score += 3;
    else if (text.length > 140) score -= 4;
    if (/分钟|次播放|\d{1,2}:\d{2}/.test(text)) score -= 5;
    cands.push({ sel: fieldSel, score, text });
  };
  nodesMatching(kid, /title|name|subject|heading|tt\b/i).forEach((n) => push(n, 2));
  selectAll(kid, 'a').forEach((a) => push(a, 1));
  nodesMatching(kid, /h\d|heading/i).forEach((n) => push(n, 0));
  selectAll(kid, 'img').forEach((img) => {
    const alt = attr(img, 'alt');
    if (alt && looksLikeTitle(clean(alt))) {
      const sel = selOf(img, kid);
      if (sel) cands.push({ sel: `${sel}@alt`, score: 3, text: clean(alt, 200) });
    }
  });
  if (!cands.length) {
    const t = clean(textOf(kid), 200);
    if (looksLikeTitle(t)) return '';   // 没法定位子节点，交给默认（整条文本）
    return '';
  }
  cands.sort((a, b) => b.score - a.score || b.text.length - a.text.length);
  return cands[0].sel;
}

const IMG_ATTRS = ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-echo', 'data-url', 'data-img', 'data-srcset', 'srcset'];
const PLACEHOLDER_IMG = /(placeholder|blank|loading|lazy|grey|gray|default|noimage|no-image|spacer|transparent|1x1)/i;

function pickPoster(kid) {
  const imgs = selectAll(kid, 'img');
  for (const img of imgs) {
    for (const a of IMG_ATTRS) {
      let v = attr(img, a);
      if (!v) continue;
      if (a === 'srcset' || a === 'data-srcset') v = String(v).split(',')[0].trim().split(/\s+/)[0];
      if (!v || PLACEHOLDER_IMG.test(v)) continue;
      const sel = selOf(img, kid) || 'img';
      return `${sel}@${a}`;
    }
    // 有些站用 style="background-image:url(...)"
    const style = attr(img, 'style') || '';
    const m = /url\((['"]?)([^)'"]+)\1\)/i.exec(style);
    if (m && !PLACEHOLDER_IMG.test(m[2])) {
      const sel = selOf(img, kid) || 'img';
      return `${sel}@style`;
    }
  }
  return '';
}

function pickLink(kid) {
  let best = null;
  for (const a of selectAll(kid, 'a')) {
    const href = attr(a, 'href');
    if (!href || /^(javascript:|#|mailto:)/i.test(href)) continue;
    let score = 0;
    if (/\/(movie|video|subject|detail|vod|v|play|title|post)\//i.test(href) || /\/\d{2,}/.test(href)) score += 4;
    const t = clean(textOf(a));
    if (t.length >= 3) score += 2;
    if (/^\/[^/]+\/[^/]+/.test(href)) score += 1;
    if (!best || score > best.score) best = { score, href, node: a };
  }
  if (!best) return '';
  const sel = selOf(best.node, kid);
  return sel ? `${sel}@href` : '';
}

function pickRating(kid) {
  const nodes = nodesMatching(kid, /score|rating|vote|star|point|imdb|douban|rate/i);
  for (const n of nodes) {
    const t = clean(textOf(n));
    const m = /(\d{1,2}(?:\.\d)?)/.exec(t);
    if (m) {
      const sel = selOf(n, kid);
      if (sel) return sel;
    }
  }
  return '';
}

function pickPlot(kid, titleText) {
  const nodes = nodesMatching(kid, /desc|summary|intro|plot|overview|abstract|synopsis|content|excerpt/i);
  let best = null;
  for (const n of nodes) {
    const t = clean(textOf(n), 2000);
    if (t.length < 12 || t === titleText) continue;
    if (!best || t.length > best.len) best = { len: t.length, node: n };
  }
  if (best) {
    const sel = selOf(best.node, kid);
    if (sel) return sel;
  }
  // 没有语义 class：取条目里最长的文本块
  let longest = null;
  walk(kid, (n) => {
    const t = clean(textOf(n), 2000);
    if (t.length < 30 || t === titleText) return;
    if (!longest || t.length > longest.len) longest = { len: t.length, node: n };
  });
  if (!longest) return '';
  const sel = selOf(longest.node, kid);
  return sel || '';
}

function pickGenres(kid) {
  const nodes = nodesMatching(kid, /genre|categor|tags?\b|类型|分类/i);
  for (const n of nodes) {
    const t = clean(textOf(n));
    if (t.length >= 2 && t.length <= 40) {
      const sel = selOf(n, kid);
      if (sel) return sel;
    }
  }
  return '';
}

function inferFields(kid, doc, itemSelector) {
  const fields = {};
  const titleSel = pickTitle(kid);
  if (titleSel) fields.title = titleSel;
  const link = pickLink(kid);
  if (link) fields.link = link;
  const poster = pickPoster(kid);
  if (poster) fields.poster = poster;
  const rating = pickRating(kid);
  if (rating) fields.rating = rating;
  const plot = pickPlot(kid, titleSel ? clean(textOf(selectFirst(kid, titleSel) || kid)) : '');
  if (plot) fields.plot = plot;
  const genres = pickGenres(kid);
  if (genres) fields.genres = genres;
  // 年份没有独立字段：从条目文本里正则取，scrape 的 year 字段可以留空
  const yearSel = nodesMatching(kid, /year|date|time|年份/i).map((n) => selOf(n, kid)).filter(Boolean)[0];
  if (yearSel) fields.year = yearSel;
  return { fields, titleSel, itemSelector };
}

/* ---------------- 5. JSON 接口 ---------------- */
const KEY_TITLE = ['title', 'name', 'name_cn', 'original_title', 'original_name', 'vod_name', 'cnname', 'video_title', 'subject'];
const KEY_ORIG = ['original_title', 'original_name', 'name', 'enname', 'alias', 'foreign_name'];
const KEY_YEAR = ['year', 'release_date', 'air_date', 'date', 'pubdate', 'released', 'first_air_date', 'vod_year'];
const KEY_PLOT = ['overview', 'summary', 'plot', 'description', 'intro', 'content', 'vod_content', 'abstract', 'synopsis'];
const KEY_POSTER = ['poster_path', 'poster', 'cover', 'image', 'img', 'pic', 'vod_pic', 'poster_url', 'cover_url', 'thumb'];
const KEY_RATING = ['vote_average', 'rating', 'score', 'vote', 'rate', 'vod_score', 'douban_score', 'imdb'];
const KEY_GENRE = ['genres', 'genre', 'tags', 'categories', 'type', 'vod_class', 'category'];
const KEY_LINK = ['id', 'url', 'link', 'href', 'detail_url', 'vod_id', 'slug'];

function findArrays(json) {
  const out = [];
  const visit = (node, pathStr, depth) => {
    if (!node || typeof node !== 'object' || depth > 7) return;
    if (Array.isArray(node)) {
      const objs = node.filter((x) => x && typeof x === 'object' && !Array.isArray(x));
      if (objs.length) {
        const keys = new Set();
        objs.slice(0, 8).forEach((o) => Object.keys(o).forEach((k) => keys.add(k.toLowerCase())));
        let score = Math.min(objs.length, 20) / 4;
        const has = (list) => list.some((k) => keys.has(k));
        if (has(KEY_TITLE)) score += 8;
        if (has(KEY_POSTER)) score += 4;
        if (has(KEY_PLOT)) score += 3;
        if (has(KEY_YEAR)) score += 2;
        if (has(KEY_RATING)) score += 1;
        if (has(KEY_LINK)) score += 1;
        out.push({ path: pathStr, score, sample: objs[0] });
      }
      node.forEach((v, i) => visit(v, `${pathStr}[${i}]`, depth + 1));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      visit(v, pathStr ? `${pathStr}.${k}` : k, depth + 1);
    }
  };
  visit(json, '', 0);
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** 在对象里按候选键名找值，支持一层嵌套（如 images.large / rating.score） */
function pickKey(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  const lower = {};
  for (const [k, v] of Object.entries(obj)) lower[k.toLowerCase()] = v;
  for (const k of keys) {
    if (lower[k] !== undefined && lower[k] !== null && typeof lower[k] !== 'object') return k;
  }
  for (const k of keys) {
    const v = lower[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) {
        if (v2 && typeof v2 !== 'object') return `${k}.${k2}`;
      }
    }
  }
  return '';
}

function inferJsonFields(sample) {
  const f = {};
  const map = (key, names) => {
    const hit = pickKey(sample, names);
    if (hit) f[key] = hit;
  };
  map('title', KEY_TITLE);
  map('originalTitle', KEY_ORIG);
  map('year', KEY_YEAR);
  map('plot', KEY_PLOT);
  map('poster', KEY_POSTER);
  map('rating', KEY_RATING);
  map('genres', KEY_GENRE);
  map('link', KEY_LINK);
  if (f.originalTitle && f.originalTitle === f.title) delete f.originalTitle;
  return f;
}

/* ---------------- 主流程 ---------------- */
async function autoSource(rawInput, sampleQuery) {
  const input = normalizeUrl(rawInput);
  const query = String(sampleQuery || '').trim();
  const notes = [];

  // 先看一眼这个网址本身返回什么（首页 / 检索页 / JSON 接口）
  const first = await scrape.fetchText(input.replace('{query}', encodeURIComponent(query || 'test')), {}, 10000);
  const isJson = /json/i.test(first.contentType || '') || /^\s*[[{]/.test(first.text.trim().slice(0, 200));
  const host = (() => { try { return new URL(first.url || input).hostname; } catch (e) { return 'site'; } })();

  if (isJson) {
    let json;
    try { json = JSON.parse(first.text); } catch (e) { throw new Error('这个网址返回的不是合法 JSON'); }
    const arrays = findArrays(json);
    if (!arrays.length) throw new Error('没有在这个 JSON 里找到可用的结果列表');
    const best = arrays[0];
    const searchUrl = hasPlaceholder(input) ? input : (queryParamOf(input) ? setParam(input, queryParamOf(input)) : input);
    const fields = inferJsonFields(best.sample);
    if (!fields.title) throw new Error('识别出了列表，但没有找到标题字段，请改用手动配置');
    const source = {
      name: host, enabled: true, type: 'json', auto: true,
      searchUrl,
      itemPath: best.path ? `${best.path}[*]` : '[*]',
      jsonFields: fields,
      posterBase: '',
      headers: '', note: `自动识别（${host}）`, detailUrl: '', fetchDetail: false,
      itemSelector: '', fields: {}, apiKey: '',
    };
    notes.push('按 JSON 接口识别');
    return finish(source, query, notes, host);
  }

  const doc = parse(first.text);
  // 1) 输入网址本身已经能搜（带关键词参数） → 直接用它
  // 2) 否则找搜索表单
  let searchUrl = '';
  if (hasPlaceholder(input)) {
    searchUrl = input;
    notes.push('网址里已带关键词占位符');
  } else if (queryParamOf(input)) {
    searchUrl = setParam(input, queryParamOf(input));
    notes.push('识别到网址里的关键词参数');
  } else {
    const form = findSearchForm(doc, first.url || input);
    if (form) {
      const base = form.action || first.url || input;
      if (queryParamOf(base)) searchUrl = setParam(base, queryParamOf(base));
      else if (queryParamOf(input)) searchUrl = setParam(input, queryParamOf(input));
      else searchUrl = setParam(base, form.name);
      notes.push(form.via === 'form' ? '自动找到站内搜索表单' : '自动找到站内搜索框');
    }
  }
  if (!searchUrl) {
    const origin = (() => { try { return new URL(first.url || input).origin; } catch (e) { return input; } })();
    const guessed = await guessSearchUrl(origin, query || 'test');
    if (guessed) {
      searchUrl = guessed;
      notes.push('按常见检索路径试探成功');
    }
  }
  if (!searchUrl) {
    throw new Error('没在这个网址上找到搜索入口。可以打开站点的搜索结果页，把地址粘进来（关键词位置写成 {query}），或者手动配置。');
  }

  // 拿搜索结果页，推断列表与字段
  if (!query) {
    // 没有示例关键词时，用 site 通用词也能看出结构
  }
  const target = searchUrl.replace(/\{query\}|\{q\}/gi, encodeURIComponent(query || 'test'));
  let resultPage;
  try {
    resultPage = await scrape.fetchText(target, {}, 12000);
  } catch (e) {
    throw new Error('打不开检索页：' + e.message);
  }
  const resultDoc = parse(resultPage.text);
  const hit = inferItem(resultDoc, query);
  if (!hit) throw new Error('检索页里没有识别出结果列表。可以换一个搜索结果页地址，或手动配置选择器。');
  const itemSelector = itemSelectorOf(hit, resultDoc);
  const { fields } = inferFields(hit.kids[0], resultDoc, itemSelector);
  if (!fields.title) delete fields.title;

  const source = {
    name: host, enabled: true, type: 'html', auto: true,
    searchUrl, detailUrl: '', fetchDetail: false,
    itemSelector, fields, headers: '', posterBase: '', apiKey: '',
    itemPath: '[*]', jsonFields: {},
    note: `自动识别（${host}）`,
  };
  notes.push(`识别到 ${hit.kids.length} 个结果条目`);
  return finish(source, query, notes, host);
}

/** 用识别出来的配置真跑一次，确认能用 */
async function finish(source, query, notes, host) {
  let sample = [];
  if (query) {
    try {
      const list = await scrape.searchSource(source, query);
      sample = list.slice(0, 6);
      if (list.length) notes.push(`试搜「${query}」拿到 ${list.length} 条结果`);
      else notes.push('试搜没有结果，配置可能还需要微调');
    } catch (e) {
      notes.push('试搜失败：' + e.message);
    }
  }
  return { source, sample, notes, host, query };
}

module.exports = { autoSource, normalizeUrl, setParam, queryParamOf, inferItem, itemSelectorOf };
