'use strict';
/**
 * providers/metatube.js — Metatube Server 客户端
 *
 * 对应部署教程里的 metatube-server（默认 8080，教程映射到宿主机 8888）：
 *   GET /v1/movies/search?q={番号}&provider=&fallback=true
 *   GET /v1/movies/{provider}/{id}
 *   GET /v1/providers
 *
 * 该接口在社区里有两种返回形态，这里都兼容：
 *   { data: { javbus: [ {...} ] } }   /   { data: [ {...} ] }   /   [ {...} ]
 * Token 采用教程里的做法：URL 参数 ?token=xxx（同时兼容 Authorization 头）。
 */
const net = require('../net');
const { guessCode } = require('../code');

function joinUrl(base, path) {
  return String(base || '').replace(/\/+$/, '') + path;
}

function withToken(url, token) {
  if (!token) return url;
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

function headers(token) {
  const h = { Accept: 'application/json' };
  if (token) h.Authorization = 'Bearer ' + token;
  return h;
}

/** 从多种返回形态里取出结果数组 */
function extractList(json) {
  if (!json) return [];
  if (Array.isArray(json)) return json;
  const d = json.data !== undefined ? json.data : json;
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object') {
    // { data: { javbus: [...], javdb: [...] } }
    const buckets = Object.entries(d).filter(([, v]) => Array.isArray(v));
    if (buckets.length) {
      return buckets.flatMap(([provider, arr]) => arr.map((it) => ({ ...it, __provider: it.__provider || provider })));
    }
  }
  if (Array.isArray(json.results)) return json.results;
  return [];
}

function extractOne(json) {
  if (!json) return null;
  const d = json.data !== undefined ? json.data : json;
  if (d && typeof d === 'object' && !Array.isArray(d)) return d;
  return null;
}

function pickFirst(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) return v;
  }
  return '';
}

function actorsOf(it) {
  const raw = pickFirst(it.actors, it.actress, it.actresses, it.stars, []);
  if (!Array.isArray(raw)) return [];
  return raw.map((a) => (typeof a === 'string' ? a : (a && (a.name || a.full_name)) || '')).filter(Boolean);
}

/** 部分 Metatube provider 的 actors 里会带头像地址 */
function actorAvatarsOf(it) {
  const raw = pickFirst(it.actors, it.actress, it.actresses, it.stars, []);
  if (!Array.isArray(raw)) return {};
  const out = {};
  for (const a of raw) {
    if (!a || typeof a !== 'object') continue;
    const name = a.name || a.full_name;
    const url = a.avatar_url || a.avatar || a.image_url || a.image
      || (Array.isArray(a.images) ? a.images[0] : '');
    if (name && typeof url === 'string' && /^https?:\/\//i.test(url)) out[String(name).trim()] = url;
  }
  return out;
}

function genresOf(it) {
  const raw = pickFirst(it.genres, it.tags, it.categories, []);
  if (!Array.isArray(raw)) return [];
  return raw.map((g) => (typeof g === 'string' ? g : (g && g.name) || '')).filter(Boolean);
}

function toCandidate(it, source, provider) {
  const info = extractOne(it) || it;
  const code = String(pickFirst(info.number, info.id, info.code, '') || '');
  const title = String(pickFirst(info.title, info.name, '') || code);
  const cover = String(pickFirst(
    info.big_cover_url, info.cover_url, info.poster_url, info.thumb_url, info.cover, '',
  ) || '');
  const date = String(pickFirst(info.release_date, info.releaseDate, info.date, '') || '');
  const runtime = String(pickFirst(info.runtime, info.duration, '') || '').replace(/[^\d]/g, '');
  const score = pickFirst(info.score, info.rating, '');
  return {
    title,
    originalTitle: String(pickFirst(info.original_title, info.originalTitle, '') || ''),
    code,
    releaseDate: date.slice(0, 10),
    year: (String(date).match(/(19|20)\d{2}/) || [])[0] || '',
    plot: String(pickFirst(info.plot, info.summary, info.description, '') || '').replace(/\s+/g, ' ').trim(),
    rating: score === '' ? '' : String(score),
    genres: genresOf(info).slice(0, 8),
    actresses: actorsOf(info).slice(0, 8),
    actressAvatars: actorAvatarsOf(info),
    studio: String(pickFirst(info.maker, info.studio, info.label, '') || ''),
    runtime,
    posterUrl: cover,
    link: provider && info.id ? `${provider}/${info.id}` : '',
    metaProvider: provider || '',
    metaId: String(info.id || ''),
    sourceId: source.id,
    sourceName: source.name,
    exact: false,
    score: 0,
  };
}

async function getJson(url, opts) {
  const res = await net.fetchText(url, opts);
  try {
    return JSON.parse(res.text);
  } catch (e) {
    throw new Error('Metatube 返回的不是合法 JSON，请检查地址是否正确');
  }
}

/**
 * @param {object} source { baseUrl, token, searchUrl? }
 * @param {string} query
 * @param {{proxySetting?:string, timeout?:number}} ctx
 */
async function search(source, query, ctx = {}) {
  const base = source.baseUrl || source.searchUrl || 'http://127.0.0.1:8888';
  if (/search/.test(base)) {
    // 允许直接把完整检索地址填进来
    const url = withToken(base.replace(/\{query\}/g, encodeURIComponent(query)), source.token);
    const json = await getJson(url, { proxySetting: 'off', timeout: ctx.timeout || 12000, headers: headers(source.token) });
    return extractList(json).map((it) => toCandidate(it, source, it.__provider || ''));
  }
  const code = source.codeFirst === false ? query : (guessCode(query) || query);
  const url = withToken(joinUrl(base, `/v1/movies/search?q=${encodeURIComponent(code)}&fallback=true`), source.token);
  let json;
  try {
    json = await getJson(url, { proxySetting: 'off', timeout: ctx.timeout || 12000, headers: headers(source.token) });
  } catch (e) {
    throw new Error(`${e.message}（请确认 Metatube 服务已启动：${base}）`);
  }
  const raw = extractList(json);
  const list = raw.map((it) => toCandidate(it, source, it.__provider));
  // 搜索结果通常不带详情，逐条补全（最多 2 条，避免拖慢）
  const limit = Math.min(2, list.length);
  for (let i = 0; i < limit; i += 1) {
    const provider = list[i].metaProvider;
    const id = list[i].metaId;
    if (!provider || !id) continue;
    try {
      const detailUrl = withToken(joinUrl(base, `/v1/movies/${provider}/${encodeURIComponent(id)}`), source.token);
      // eslint-disable-next-line no-await-in-loop
      const detail = await getJson(detailUrl, { proxySetting: 'off', timeout: ctx.timeout || 12000, headers: headers(source.token) });
      const merged = toCandidate(extractOne(detail) || {}, source, provider);
      list[i] = {
        ...list[i],
        ...Object.fromEntries(Object.entries(merged).filter(([, v]) =>
          v !== '' && !(Array.isArray(v) && !v.length)
          && !(v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length))),
      };
    } catch (e) { /* 详情失败就用搜索结果的字段 */ }
  }
  return list;
}

/** 供「测试连接」用：读 /v1/providers */
async function ping(source) {
  const base = source.baseUrl || source.searchUrl || 'http://127.0.0.1:8888';
  const url = withToken(joinUrl(base, '/v1/providers'), source.token);
  const json = await getJson(url, { proxySetting: 'off', timeout: 8000, headers: headers(source.token) });
  const list = extractList(json);
  return { count: list.length, providers: list.map((p) => (typeof p === 'string' ? p : p.name || p.id)).filter(Boolean).slice(0, 20) };
}

module.exports = { search, ping, extractList, toCandidate };
