'use strict';
/**
 * store.js — 本地数据层
 * 设计要点：标签 / 刮削元数据 / 发射记录 各自落在独立文件里，
 * 彼此没有外键依赖，只在渲染时按 videoId 合并。
 * stats.json 仅作为历史存档保留以兼容旧备份，界面不再统计与展示播放次数。
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { ROOT } = require('./paths');
const datadir = require('./datadir');

/** 「发射 N 次」自动标签的固定色：粉红，和用户手动建的标签一眼能分开 */
const LAUNCH_TAG_COLOR = '#f0518b';

/**
 * 存档目录可以在设置里随时改，所以 DIRS 必须「原地改键」而不是重新赋值：
 * 其它模块（thumbs / scrape / actresses / server…）都持有这个对象的引用，
 * 原地改键才能让它们立刻写到新位置。
 */
function dirsFor(root) {
  return {
    data: root,
    thumbs: path.join(root, 'thumbs'),
    posters: path.join(root, 'posters'),
    samples: path.join(root, 'samples'),   // 样张预览图（从刮削站点抓下来后缓存在本地，按视频 id 分目录）
    avatars: path.join(root, 'avatars'),   // 女优头像（从刮削站点抓下来后缓存在本地）
    cache: path.join(root, 'cache'),
    tmp: path.join(root, 'tmp'),
    backups: path.join(root, 'backups'),
  };
}

function rebind(root) {
  for (const k of Object.keys(DIRS)) delete DIRS[k];
  Object.assign(DIRS, dirsFor(root));
  return DIRS;
}

const DATA = datadir.current();
const DIRS = dirsFor(DATA);

const VIDEO_EXTS = [
  '.ts', '.m2ts', '.mts', '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv',
  '.webm', '.rmvb', '.rm', '.mpg', '.mpeg', '.m4v', '.3gp', '.vob', '.ogv', '.divx', '.f4v',
];

const NATIVE_EXTS = ['.mp4', '.m4v', '.webm', '.ogv', '.mov'];

function md5(s) {
  return crypto.createHash('md5').update(String(s)).digest('hex');
}

function uid(prefix) {
  return (prefix || '') + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function bucketOf(count) {
  const n = Number(count) || 0;
  if (n <= 5) return 'low';
  if (n <= 10) return 'mid';
  return 'high';
}

const BUCKET_LABEL = { low: '≤5 次', mid: '6-10 次', high: '>10 次' };

/** 从文件名猜标题 / 年份，用于刮削检索 */
function guessTitle(fileName) {
  let base = fileName.replace(/\.[^.]+$/, '');
  const yearMatch = base.match(/(19\d{2}|20\d{2})/);
  const year = yearMatch ? yearMatch[1] : '';
  base = base.replace(/[\[\(\{【（][^\]\)\}】]*[\]\)\}】]/g, ' ');
  base = base.replace(/[._]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const noise = /\b(1080p|2160p|720p|480p|4k|8k|uhd|hdr|hdr10|dv|dolby|vision|bluray|blu-ray|bdrip|brrip|webrip|web-dl|webdl|hdtv|dvdrip|remux|x264|x265|h264|h265|hevc|avc|aac|ac3|dts|truehd|atmos|10bit|8bit|2audio|3audio|chs|cht|eng|gb|big5|sub|proper|repack|complete|extended)\b/gi;
  base = base.replace(noise, ' ');
  base = base.replace(/\s{2,}/g, ' ').trim();
  if (year && base.endsWith(year)) base = base.slice(0, -4).trim();
  return { title: base || fileName, year };
}

const DEFAULT_SETTINGS = {
  theme: 'dark',
  view: 'grid',
  cardAspect: '16:9',
  cardWidth: 258,
  sort: 'added-desc',
  pinNew: true,
  scanDepth: 4,
  filterTagIds: [],
  filterBucket: 'all',
  filterFolderId: 'all',
  search: '',
  defaultPlayer: 'system',
  density: 'comfortable',
  showMetaOnCard: true,
  lastViewedAt: 0,
  proxy: 'auto',          // auto = 自动探测本机代理（Clash/v2ray 等）；off = 直连；也可填 127.0.0.1:7897
  proxyTestUrl: 'https://www.javbus.com/',
  // 播放内核（解码）
  decode: 'auto',         // auto = 有硬件编码器就用；hw = 同时强制硬件解码；sw = 纯软件
  perfMode: 'balanced',   // fast / balanced / quality
  bufferAhead: 60,        // 预缓冲秒数
  segDur: 20,             // 分段长度（秒）
  // 播放音量：每次改动都会写回 config.json，下次打开视频自动恢复，不再每次都是 100%
  volume: 0.5,            // 0 ~ 1
  muted: false,
  // 自动扫描：已添加的文件夹里出现新视频时自动入库，不用手动点「扫描全部」
  autoScan: true,
  autoScanInterval: 10,   // 兜底轮询间隔（秒），文件系统事件会更快触发
  // 视频库顶部的女优 / 片商分类筛选（左侧标签栏继续负责自定义标签）
  filterActress: 'all',
  filterStudio: 'all',
  // mpv 播放偏好（PotPlayer 风格）：倍速、硬解、画面调节，均随存档记忆
  mpvSpeed: 1,
  mpvHwdec: 'd3d11va',
  videoAdjust: { brightness: 0, contrast: 0, saturation: 0, gamma: 0 },
};

const PRESET_SOURCES = [
  {
    id: 'src_javbus',
    order: 0,
    name: 'JavBus 番号刮削（内置，无需配置）',
    enabled: true,
    type: 'javbus',
    searchUrl: 'https://www.javbus.com/search/{query}',
    detailLimit: 2,
    note: '按文件名里的番号（如 XRLE-028）搜索，取标题/封面/女优/类型/片商/发行日。该站需要走代理，'
      + '请在「设置 → 网络」里确认代理已开启（默认自动探测本机 Clash / v2ray）。',
  },
  {
    id: 'src_javdb',
    order: 1,
    name: 'JavDB 番号刮削（内置，含样张预览图）',
    enabled: true,
    type: 'javdb',
    searchUrl: 'https://javdb.com/search?q={query}&f=all',
    detailLimit: 2,
    note: '按番号搜索，取标题/评分/女优/标签/片商/发行日，并抓取详情页的样张预览图（本地缓存）。'
      + '国内需要走代理；站点偶有 Cloudflare 验证，遇到时稍后重试。',
  },
  {
    id: 'src_javlibrary',
    order: 2,
    name: 'JavLibrary 番号刮削（内置，备用源）',
    enabled: false,
    type: 'javlibrary',
    searchUrl: 'https://www.javlibrary.com/cn/vl_searchbyid.php?keyword={query}',
    detailLimit: 2,
    note: '老牌站点，番号匹配准、10 分制评分自动折算为 5 分。默认关闭以免请求过多，需要时可在刮削源页启用；'
      + '国内需要走代理。',
  },
  {
    id: 'src_metatube',
    order: 3,
    name: 'Metatube Server（需先部署服务）',
    enabled: false,
    type: 'metatube',
    baseUrl: 'http://127.0.0.1:8888',
    token: '',
    note: '按教程用 Docker 部署 metatube-server 后启用：baseUrl 填服务地址（如 http://192.168.1.10:8888），'
      + 'token 填启动时 -token 设的值（没设就留空）。服务端需要能访问 javbus/javdb 等站点，'
      + '国内环境建议给容器加代理，见 deploy/metatube/README.md。',
  },
  {
    id: 'src_tmdb',
    order: 4,
    name: 'TMDB（JSON API，需填 Key）',
    enabled: false,
    type: 'json',
    apiKey: '',
    searchUrl: 'https://api.themoviedb.org/3/search/movie?api_key={key}&query={query}&language=zh-CN&include_adult=false',
    detailUrl: 'https://www.themoviedb.org/movie/{link}',
    itemPath: 'results[*]',
    jsonFields: {
      title: 'title', originalTitle: 'original_title', year: 'release_date',
      plot: 'overview', poster: 'poster_path', rating: 'vote_average', link: 'id',
    },
    posterBase: 'https://image.tmdb.org/t/p/w500',
    headers: '',
    note: '在 apiKey 里填入你自己的 TMDB API Key。适合普通影视，不适合番号类视频。',
  },
  {
    id: 'src_html',
    order: 5,
    name: '自定义 HTML 站点（示例模板）',
    enabled: false,
    type: 'html',
    apiKey: '',
    searchUrl: 'https://example.com/search?q={query}',
    detailUrl: '',
    itemSelector: '.result-item',
    fields: {
      title: { sel: '.title', attr: '' },
      year: { sel: '.year', attr: '' },
      poster: { sel: 'img', attr: 'src' },
      plot: { sel: '.summary', attr: '' },
      rating: { sel: '.rating', attr: '' },
      link: { sel: 'a', attr: 'href' },
    },
    posterBase: '',
    headers: '',
    note: 'HTML 源按 CSS 选择器抓取。itemSelector 定位结果条目，各字段选择器在条目内生效，可加 @attr 取属性。',
  },
];

class Store {
  constructor() {
    this.config = null;
    this.library = null;
    this.tags = null;
    this.stats = null;
    this.meta = null;
    this.launches = null;   // 「发射」点击记录，独立落在 data/launches.json
    this.actresses = null;  // 女优头像档案，独立落在 data/actresses.json
    this._timers = {};
    this._writing = {};
  }

  async init() {
    await Promise.all(Object.values(DIRS).map((d) => fsp.mkdir(d, { recursive: true })));
    this.config = await this._load('config.json', () => ({
      folders: [],
      settings: { ...DEFAULT_SETTINGS },
      sources: PRESET_SOURCES.map((s) => ({ ...s })),
      players: [],
    }));
    this.library = await this._load('library.json', () => ({ videos: {}, seq: 0 }));
    this.tags = await this._load('tags.json', () => ({ tags: [], assignments: {} }));
    this.stats = await this._load('stats.json', () => ({ items: {} }));
    this.meta = await this._load('meta.json', () => ({ items: {} }));
    this.launches = await this._load('launches.json', () => ({ items: [], total: 0 }));
    this.actresses = await this._load('actresses.json', () => ({ items: {} }));
    // 补全缺省字段（老数据升级用）
    this.config.settings = { ...DEFAULT_SETTINGS, ...(this.config.settings || {}) };
    this.config.folders = this.config.folders || [];
    this.config.sources = this.config.sources || [];
    this.config.players = this.config.players || [];
    this._ensurePresetSources();
    this.library.videos = this.library.videos || {};
    this.tags.tags = this.tags.tags || [];
    this.tags.assignments = this.tags.assignments || {};
    this.stats.items = this.stats.items || {};
    this.meta.items = this.meta.items || {};
    this.launches.items = Array.isArray(this.launches.items) ? this.launches.items : [];
    this.launches.total = Number(this.launches.total) || this.launches.items.length;
    this.actresses.items = this.actresses.items || {};
    this._reconcileLaunchTags();
  }

  /** 启动校准：自动标签只跟实际发射记录走 —— 次数对齐、没人挂的旧标签清掉，
   *  保证「发射 N 次」只会由点击发射生成，不会自己冒出来。 */
  _reconcileLaunchTags() {
    const autoIds = new Set(this.tags.tags.filter((t) => t.auto === 'launch').map((t) => t.id));
    const vids = new Set();
    for (const it of this.launches.items) if (it.videoId) vids.add(it.videoId);
    for (const [vid, ids] of Object.entries(this.tags.assignments)) {
      if ((ids || []).some((id) => autoIds.has(id))) vids.add(vid);
    }
    if (!vids.size && !autoIds.size) return;
    for (const vid of vids) this.syncLaunchTag(vid);
    this.pruneLaunchTags();
  }

  /* ---------------- 存档热切换 ----------------
   * 切换位置 / 还原备份后，丢弃内存里的旧状态，从磁盘重新读一遍。
   * 注意：reload 故意不 flush，否则会用内存里的旧数据把刚还原的文件覆盖掉。
   */
  async reload() {
    for (const k of Object.keys(this._timers)) clearTimeout(this._timers[k]);
    this._timers = {};
    this.config = null; this.library = null; this.tags = null; this.stats = null;
    this.meta = null; this.launches = null; this.actresses = null;
    await this.init();
    return this;
  }

  /** 换存档目录：先把当前内存写回旧目录，再切 DIRS，最后从新目录重读 */
  async switchDir(dir) {
    const target = datadir.norm(dir);
    if (target.toLowerCase() === DIRS.data.toLowerCase()) {
      await this.reload();
      return this;
    }
    await this.flush();
    datadir.setCurrent(target);
    rebind(target);
    await this.reload();
    return this;
  }

  /** 老配置升级：补齐新增的内置源（不动用户已有的源，也不覆盖用户改过的字段） */
  _ensurePresetSources() {
    const has = new Set(this.config.sources.map((s) => s.id));
    let changed = false;
    for (const preset of PRESET_SOURCES) {
      if (!has.has(preset.id)) {
        this.config.sources.push({ ...preset });
        changed = true;
      }
    }
    if (changed) {
      this.config.sources.forEach((s, i) => { s.order = i; });
      this.save('config');
    }
  }

  async _load(name, fallback) {    const p = path.join(DIRS.data, name);
    try {
      const raw = await fsp.readFile(p, 'utf8');
      return JSON.parse(raw);
    } catch (e) {
      if (e.code !== 'ENOENT') {
        try { await fsp.copyFile(p, `${p}.broken-${Date.now()}`); } catch (_) {}
      }
      const v = fallback();
      await this._write(name, v);
      return v;
    }
  }

  _write(name, value) {
    const p = path.join(DIRS.data, name);
    const tmp = path.join(DIRS.tmp, `${name}.${Date.now()}.tmp`);
    const body = JSON.stringify(value, null, 2);
    return fsp.writeFile(tmp, body, 'utf8').then(() => fsp.rename(tmp, p));
  }

  save(which) {
    clearTimeout(this._timers[which]);
    this._timers[which] = setTimeout(() => {
      const value = this[which];
      if (!value) return;
      this._writing[which] = this._write(`${which}.json`, value).catch((err) => {
        console.error('[store] save failed', which, err.message);
      });
    }, 120);
    return this._timers[which];
  }

  async flush() {
    for (const k of ['config', 'library', 'tags', 'stats', 'meta', 'launches', 'actresses']) {
      clearTimeout(this._timers[k]);
      const v = this[k];
      if (v) await this._write(`${k}.json`, v);
    }
  }

  /* ---------------- 文件夹 ---------------- */
  addFolder(rawPath) {
    const p = path.resolve(rawPath);
    const exists = this.config.folders.find((f) => f.path.toLowerCase() === p.toLowerCase());
    if (exists) return { folder: exists, existed: true };
    const folder = {
      id: uid('fld_'),
      name: path.basename(p) || p,
      path: p,
      addedAt: Date.now(),
      lastScanAt: 0,
      videoCount: 0,
    };
    this.config.folders.push(folder);
    this.save('config');
    return { folder, existed: false };
  }

  removeFolder(id) {
    const idx = this.config.folders.findIndex((f) => f.id === id);
    if (idx < 0) return false;
    this.config.folders.splice(idx, 1);
    const removed = [];
    for (const [vid, v] of Object.entries(this.library.videos)) {
      if (v.folderId === id) {
        removed.push(vid);
        delete this.library.videos[vid];
        delete this.tags.assignments[vid];
        delete this.stats.items[vid];
        delete this.meta.items[vid];
      }
    }
    this.save('config'); this.save('library'); this.save('tags'); this.save('stats'); this.save('meta');
    return { removedCount: removed.length };
  }

  /* ---------------- 视频 ---------------- */
  upsertVideo(info) {
    const id = info.id;
    const now = Date.now();
    const old = this.library.videos[id];
    if (old) {
      old.path = info.path;
      old.dir = info.dir;
      old.fileName = info.fileName;
      old.ext = info.ext;
      old.size = info.size;
      old.mtime = info.mtime;
      old.missing = false;
      return { video: old, isNew: false };
    }
    this.library.seq = (this.library.seq || 0) + 1;
    const video = {
      id,
      folderId: info.folderId,
      path: info.path,
      dir: info.dir,
      fileName: info.fileName,
      ext: info.ext,
      size: info.size,
      mtime: info.mtime,
      addedAt: now,
      seq: this.library.seq,
      isNew: true,
      customTitle: '',
      missing: false,
      probe: null,
    };
    this.library.videos[id] = video;
    return { video, isNew: true };
  }

  videoById(id) {
    return this.library.videos[id] || null;
  }

  /* ---------------- 视频的「软删除」 ----------------
   * 右键「从库中移除」只把视频标成 hidden，磁盘文件与标签/统计/刮削数据全部保留。
   * 自动扫描不会把隐藏项加回来；手动「扫描全部」或「恢复显示」才会解除隐藏。
   */
  hideVideos(ids) {
    let n = 0;
    for (const id of ids || []) {
      const v = this.library.videos[id];
      if (v && !v.hidden) { v.hidden = true; v.hiddenAt = Date.now(); n += 1; }
    }
    if (n) this.save('library');
    return n;
  }

  hiddenVideos() {
    return Object.values(this.library.videos)
      .filter((v) => v.hidden)
      .map((v) => ({ id: v.id, fileName: v.fileName, path: v.path, folderId: v.folderId, hiddenAt: v.hiddenAt || 0 }));
  }

  /** ids 为空表示全部恢复 */
  restoreHidden(ids) {
    const only = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    let n = 0;
    for (const v of Object.values(this.library.videos)) {
      if (!v.hidden) continue;
      if (only && !only.has(v.id)) continue;
      v.hidden = false;
      delete v.hiddenAt;
      n += 1;
    }
    if (n) this.save('library');
    return n;
  }

  /* ---------------- 标签 ---------------- */
  createTag(name, color) {
    const clean = String(name || '').trim();
    if (!clean) throw new Error('标签名不能为空');
    // 「发射 N 次」是发射功能专用的自动标签，不允许手动新建，避免和自动生成的同名标签混在一起
    if (/^发射\s*\d+\s*次$/.test(clean)) throw new Error('「发射 N 次」标签由发射按钮自动生成，无需手动新建');
    if (this.tags.tags.some((t) => t.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error('标签已存在');
    }
    const tag = { id: uid('tag_'), name: clean, color: color || '', createdAt: Date.now() };
    this.tags.tags.push(tag);
    this.save('tags');
    return tag;
  }

  updateTag(id, patch) {
    const tag = this.tags.tags.find((t) => t.id === id);
    if (!tag) throw new Error('标签不存在');
    if (patch.name !== undefined) {
      const clean = String(patch.name).trim();
      if (!clean) throw new Error('标签名不能为空');
      if (/^发射\s*\d+\s*次$/.test(clean)) throw new Error('「发射 N 次」标签由发射按钮自动生成，不能手动改名');
      if (this.tags.tags.some((t) => t.id !== id && t.name.toLowerCase() === clean.toLowerCase())) {
        throw new Error('标签已存在');
      }
      tag.name = clean;
    }
    if (patch.color !== undefined) tag.color = patch.color;
    this.save('tags');
    return tag;
  }

  deleteTag(id) {
    const idx = this.tags.tags.findIndex((t) => t.id === id);
    if (idx < 0) return false;
    this.tags.tags.splice(idx, 1);
    for (const vid of Object.keys(this.tags.assignments)) {
      const arr = this.tags.assignments[vid];
      if (Array.isArray(arr)) {
        const next = arr.filter((t) => t !== id);
        if (next.length) this.tags.assignments[vid] = next;
        else delete this.tags.assignments[vid];
      }
    }
    this.config.settings.filterTagIds = (this.config.settings.filterTagIds || []).filter((t) => t !== id);
    this.save('tags'); this.save('config');
    return true;
  }

  setVideoTags(videoId, { add = [], remove = [] }) {
    if (!this.library.videos[videoId]) throw new Error('视频不存在');
    const set = new Set(this.tags.assignments[videoId] || []);
    const idByTag = new Map(this.tags.tags.map((t) => [t.id, t]));
    for (const raw of add) {
      const hit = idByTag.get(raw) || this.tags.tags.find((t) => t.name.toLowerCase() === String(raw).toLowerCase());
      // 自动标签只能由发射按钮维护，手动打标签时忽略
      if (hit && hit.auto !== 'launch') set.add(hit.id);
    }
    for (const raw of remove) {
      if (set.has(raw)) { set.delete(raw); continue; }
      const byName = this.tags.tags.find((t) => t.name.toLowerCase() === String(raw).toLowerCase());
      if (byName) set.delete(byName.id);
    }
    if (set.size) this.tags.assignments[videoId] = [...set];
    else delete this.tags.assignments[videoId];
    this.save('tags');
    return [...set];
  }

  /* ---------------- 播放统计（独立） ---------------- */
  addPlay(videoId) {
    const cur = this.stats.items[videoId] || { count: 0, lastPlayedAt: 0, firstPlayedAt: 0, recent: [] };
    cur.count += 1;
    const now = Date.now();
    if (!cur.firstPlayedAt) cur.firstPlayedAt = now;
    cur.lastPlayedAt = now;
    cur.recent = [now, ...(cur.recent || [])].slice(0, 20);
    cur.bucket = bucketOf(cur.count);
    this.stats.items[videoId] = cur;
    this.save('stats');
    return cur;
  }

  resetPlay(videoId) {
    delete this.stats.items[videoId];
    this.save('stats');
  }

  /** 批量清除播放次数；ids 为空时清空全部 */
  resetPlays(ids) {
    let n = 0;
    if (!ids || !ids.length) {
      n = Object.keys(this.stats.items).length;
      this.stats.items = {};
    } else {
      for (const id of ids) {
        if (this.stats.items[id]) { delete this.stats.items[id]; n += 1; }
      }
    }
    this.save('stats');
    return n;
  }

  /* ---------------- 自定义外部播放器 ---------------- */
  addPlayer(name, exePath) {
    this.config.players = this.config.players || [];
    // 同一个程序只保留一条，重复添加时直接复用（避免菜单里出现两个一样的）
    const same = this.config.players.find((p) => String(p.path || '').toLowerCase() === String(exePath || '').toLowerCase());
    if (same) {
      if (name) same.name = String(name).trim() || same.name;
      this.save('config');
      return same;
    }
    const p = { id: 'pl_' + uid(), name: String(name || '').trim() || '自定义播放器', path: exePath, builtin: false };
    this.config.players.push(p);
    this.save('config');
    return p;
  }

  removePlayer(id) {
    this.config.players = (this.config.players || []).filter((p) => p.id !== id);
    if (this.config.settings.defaultPlayer === id) this.config.settings.defaultPlayer = 'system';
    this.save('config');
    return true;
  }

  /* ---------------- 刮削元数据（独立） ---------------- */
  setMeta(videoId, payload) {
    const item = {
      ...payload,
      videoId,
      scrapedAt: Date.now(),
    };
    this.meta.items[videoId] = item;
    this.save('meta');
    return item;
  }

  clearMeta(videoId) {
    delete this.meta.items[videoId];
    this.save('meta');
  }

  /* ---------------- 女优头像档案（独立于刮削元数据，刮削/删除视频都不会丢） ---------------- */
  actressEntry(name) {
    return this.actresses.items[String(name || '').trim()] || null;
  }

  /** 记住刮削站点给出的头像地址；已有本地缓存且地址没变时不重复写盘 */
  rememberActressAvatar(name, url, source) {
    const key = String(name || '').trim();
    const u = String(url || '').trim();
    if (!key || !/^https?:\/\//i.test(u)) return null;
    const prev = this.actresses.items[key] || {};
    if (prev.file && prev.avatarUrl === u) return prev;
    const entry = { ...prev, name: key, avatarUrl: u, source: source || prev.source || '', updatedAt: Date.now() };
    this.actresses.items[key] = entry;
    this.save('actresses');
    return entry;
  }

  setActressAvatarFile(name, file) {
    const key = String(name || '').trim();
    const entry = this.actresses.items[key];
    if (!entry) return null;
    entry.file = file;
    entry.updatedAt = Date.now();
    this.save('actresses');
    return entry;
  }

  clearActressAvatar(name) {
    const key = String(name || '').trim();
    if (!this.actresses.items[key]) return false;
    delete this.actresses.items[key];
    this.save('actresses');
    return true;
  }

  /* ---------------- 「发射」点击记录 ----------------
   * 每条记录保存：点击时间戳、按本机时区算出的日期、当时是第几次发射。
   * total 单独保存，即使删掉单条记录也不会让「累计次数」倒退。
   * 现在还会记下「是哪一部视频」——发射记录里能看出片名，
   * 并且给这个视频自动挂一个「发射 N 次」标签，次数一变标签就跟着换。
   */
  launchDay(at) {
    const d = new Date(at);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  addLaunch(opts = {}) {
    const total = (Number(this.launches.total) || 0) + 1;
    const at = Date.now();
    const item = { id: uid('ln_'), at, day: this.launchDay(at), n: total };
    const videoId = opts.videoId ? String(opts.videoId) : '';
    const video = videoId ? this.library.videos[videoId] : null;
    if (video) {
      const meta = (this.meta.items && this.meta.items[video.id]) || {};
      item.videoId = video.id;
      item.title = String(opts.title || meta.title || video.customTitle || video.fileName || '').slice(0, 120);
      if (meta.code) item.code = String(meta.code).slice(0, 40);
    }
    this.launches.items.push(item);
    this.launches.total = total;
    this.save('launches');
    if (item.videoId) this.syncLaunchTag(item.videoId);
    return item;
  }

  /** 某个视频累计发射了多少次（更早的记录没有 videoId，无法归属，自然不计入） */
  launchCountOf(videoId) {
    const id = String(videoId || '');
    if (!id) return 0;
    return this.launches.items.filter((x) => x.videoId === id).length;
  }

  /**
   * 维护「发射 N 次」自动标签。
   * 一个视频只挂一个自动标签，名字跟着次数走（发射 1 次 → 2 次 → …）；
   * 次数变了就摘掉旧的换新的，没人挂着的旧标签顺手删掉，标签列表不会越攒越乱。
   */
  syncLaunchTag(videoId) {
    const id = String(videoId || '');
    if (!id) return null;
    const autoIds = new Set(this.tags.tags.filter((t) => t.auto === 'launch').map((t) => t.id));
    if (!this.library.videos[id]) {
      // 视频已不在库里：把残留的自动标签摘掉，避免标签目录里出现没人用的「发射 N 次」
      const cur = this.tags.assignments[id] || [];
      const next = cur.filter((t) => !autoIds.has(t));
      if (next.length !== cur.length) {
        if (next.length) this.tags.assignments[id] = next; else delete this.tags.assignments[id];
        this.save('tags');
      }
      this.pruneLaunchTags();
      return null;
    }
    const n = this.launchCountOf(id);
    let kept = (this.tags.assignments[id] || []).filter((t) => !autoIds.has(t));
    let tag = null;
    if (n > 0) {
      const name = `发射 ${n} 次`;
      tag = this.tags.tags.find((t) => t.name === name);
      if (!tag) {
        tag = { id: uid('tag_'), name, color: LAUNCH_TAG_COLOR, auto: 'launch', createdAt: Date.now() };
        this.tags.tags.push(tag);
      } else if (tag.auto !== 'launch') {
        tag.auto = 'launch';     // 用户之前手建过同名标签，直接接管它
      }
      kept = [...new Set(kept.concat(tag.id))];
    }
    if (kept.length) this.tags.assignments[id] = kept;
    else delete this.tags.assignments[id];
    this.save('tags');
    this.pruneLaunchTags();
    return tag;
  }

  /** 把已经没人挂着的「发射 N 次」标签清掉 */
  pruneLaunchTags() {
    const used = new Set();
    for (const list of Object.values(this.tags.assignments)) {
      for (const t of list || []) used.add(t);
    }
    const before = this.tags.tags.length;
    this.tags.tags = this.tags.tags.filter((t) => t.auto !== 'launch' || used.has(t.id));
    if (this.tags.tags.length !== before) this.save('tags');
  }

  removeLaunch(id) {
    const item = this.launches.items.find((x) => x.id === id);
    const before = this.launches.items.length;
    this.launches.items = this.launches.items.filter((x) => x.id !== id);
    if (this.launches.items.length === before) return false;
    // 删掉误点的记录时，累计次数同步减一，保证「一共点了多少次」和看到的记录一致
    this.launches.total = Math.max(0, (Number(this.launches.total) || 0) - 1);
    this.save('launches');
    if (item && item.videoId) this.syncLaunchTag(item.videoId);
    return true;
  }

  /** 删掉某个日期下的所有发射记录（误触发射后可以直接把这一天删掉） */
  removeLaunchDay(day) {
    const key = String(day || '');
    const hit = this.launches.items.filter((x) => (x.day || this.launchDay(x.at)) === key);
    const before = this.launches.items.length;
    this.launches.items = this.launches.items.filter((x) => (x.day || this.launchDay(x.at)) !== key);
    const removed = before - this.launches.items.length;
    if (!removed) return 0;
    this.launches.total = Math.max(0, (Number(this.launches.total) || 0) - removed);
    this.save('launches');
    for (const vid of new Set(hit.map((x) => x.videoId).filter(Boolean))) this.syncLaunchTag(vid);
    return removed;
  }

  clearLaunches() {
    const affected = new Set(this.launches.items.map((x) => x.videoId).filter(Boolean));
    const n = this.launches.items.length;
    this.launches.items = [];
    this.launches.total = 0;
    this.save('launches');
    for (const vid of affected) this.syncLaunchTag(vid);
    return n;
  }

  /* ---------------- 设置 ---------------- */
  patchSettings(patch) {
    const next = { ...this.config.settings };
    for (const [k, v] of Object.entries(patch || {})) {
      if (k in DEFAULT_SETTINGS) next[k] = v;
    }
    this.config.settings = next;
    this.save('config');
    return next;
  }

  /* ---------------- 渲染用聚合 ---------------- */
  snapshot() {
    return {
      config: this.config,
      library: { videos: Object.values(this.library.videos).filter((v) => !v.hidden), seq: this.library.seq },
      // 仅供「文件夹管理 → 已隐藏的视频」展示，前端不会把隐藏项渲染成卡片
      hidden: this.hiddenVideos(),
      tags: this.tags,
      stats: this.stats,
      meta: this.meta,
      launchTotal: (this.launches && Number(this.launches.total)) || 0,
    };
  }
}

module.exports = {
  Store, DIRS, VIDEO_EXTS, NATIVE_EXTS, DEFAULT_SETTINGS,
  md5, uid, bucketOf, BUCKET_LABEL, guessTitle, ROOT,
};
