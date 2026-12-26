'use strict';
/**
 * server.js — 本地服务（127.0.0.1）
 * 不监听外网地址、不上传任何文件；除「主动刮削」外全程离线。
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const url = require('url');
const { execFile } = require('child_process');

const { Store, DIRS, guessTitle, md5, uid } = require('./lib/store');
const scanner = require('./lib/scanner');
const { Watcher } = require('./lib/watcher');
const thumbs = require('./lib/thumbs');
const media = require('./lib/media');
const scrape = require('./lib/scrape');
const actresses = require('./lib/actresses');
const net = require('./lib/net');
const browserFetch = require('./lib/browser');
const { guessCode } = require('./lib/code');
const autoscrape = require('./lib/autoscrape');
const dialog = require('./lib/dialog');
const players = require('./lib/players');
const desktop = require('./lib/desktop');
const datadir = require('./lib/datadir');
const archive = require('./lib/archive');

const PORT = Number(process.env.PORT || 7788);
const HOST = '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const store = new Store();
const watcher = new Watcher(store);

// 桌面版：把「用 Chromium 取页面」的能力交给刮削器
// （Cloudflare 保护的站点，普通 HTTP 请求会被指纹识别拦掉，只能走真浏览器）
if (process.versions && process.versions.electron) {
  try {
    browserFetch.setImpl(require('../cf-login.js').fetchHtml);
  } catch (e) {
    console.error('[刮削] 浏览器抓取不可用：' + e.message);
  }
}

const MIME_STATIC = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res, code, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function fail(res, code, message) {
  sendJson(res, code, { ok: false, error: message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/* ---------------- 视频相关的磁盘操作（重命名 / 移动） ---------------- */
async function renameVideo(video, newName) {
  const clean = String(newName || '').replace(/[\\/:*?"<>|]/g, '').trim();
  if (!clean) throw new Error('新文件名不能为空');
  const ext = path.extname(video.fileName);
  const withExt = path.extname(clean) ? clean : clean + ext;
  const target = path.join(video.dir, withExt);
  if (target.toLowerCase() === video.path.toLowerCase()) return video;
  if (fs.existsSync(target)) throw new Error('目标文件已存在');
  await fsp.rename(video.path, target);
  video.path = target;
  video.fileName = withExt;
  video.ext = path.extname(withExt).toLowerCase();
  store.save('library');
  return video;
}

async function moveVideo(video, targetDir) {
  const stat = await fsp.stat(targetDir).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new Error('目标目录不存在');
  const target = path.join(targetDir, video.fileName);
  if (target.toLowerCase() === video.path.toLowerCase()) return video;
  if (fs.existsSync(target)) throw new Error('目标目录已有同名文件');
  try {
    await fsp.rename(video.path, target);
  } catch (e) {
    if (e.code === 'EXDEV') {
      await fsp.copyFile(video.path, target);
      await fsp.unlink(video.path);
    } else throw e;
  }
  video.path = target;
  video.dir = targetDir;
  const folder = store.config.folders.find((f) => targetDir.toLowerCase().startsWith(f.path.toLowerCase()));
  if (folder) video.folderId = folder.id;
  store.save('library');
  return video;
}

/* ---------------- 路由 ---------------- */
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:[a-zA-Z]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
}

/* 应用窗口每 5 秒发一次心跳：窗口关掉后服务据此自动退出，不留后台进程 */
route('GET', '/api/app/ping', (req, res) => {
  desktop.notePing();
  const addr = server.address();
  sendJson(res, 200, { ok: true, app: 'yingqian', port: addr ? addr.port : 0 });
});

/* 桌面端：再双击图标时，把已有窗口拉到前面（只接受本机带自定义头的请求） */
route('POST', '/api/app/focus', (req, res) => {
  if (req.headers['x-yq-focus'] !== '1') return sendJson(res, 403, { ok: false, error: 'forbidden' });
  try { process.emit('yingqian-focus'); } catch (_) {}
  sendJson(res, 200, { ok: true });
});

/**
 * 桌面端：打开「人机验证窗口」，让人过 Cloudflare，然后把 Cookie / UA 交回来。
 * 走服务端接口而不是只走 preload，好处是这条路可以直接被 curl 测通，
 * 不再出现「点了没反应又查不到原因」的情况。
 */
route('POST', '/api/app/cf-login', async (req, res) => {
  if (!(process.versions && process.versions.electron)) {
    return fail(res, 400, '只有桌面版支持打开验证窗口');
  }
  let mod;
  try { mod = require('../cf-login.js'); } catch (e) { return fail(res, 500, '验证模块不可用：' + e.message); }
  const body = await readBody(req);
  try {
    // 窗口一开就返回，前端靠 /state 轮询结果（长连接容易被超时或页面刷新打断）
    const r = await mod.start({ url: body.url, domain: body.domain }, (result) => saveCfCookie(body.sourceId, result));
    sendJson(res, 200, r || { ok: false, error: '未知错误' });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

/** 桌面端：轮询验证窗口状态 / 取回结果 */
route('GET', '/api/app/cf-login/state', (req, res) => {
  let st = { desktop: !!(process.versions && process.versions.electron), busy: false, result: null };
  try { st = require('../cf-login.js').getState(); } catch (_) {}
  sendJson(res, 200, { ok: true, ...st });
});

/** 桌面端：关掉验证窗口（前端「取消」按钮 / 排查用） */
route('POST', '/api/app/cf-login/cancel', (req, res) => {
  let closed = false;
  try { closed = require('../cf-login.js').cancel(); } catch (_) {}
  sendJson(res, 200, { ok: true, closed });
});

/**
 * 诊断：用 Chromium 打开任意页面，回报标题 / 最终地址 / 字节数 / 片段。
 * 排查「站点到底拦没拦、拦在哪一层」时非常省事。
 */
route('POST', '/api/app/fetch-html', async (req, res) => {
  if (!(process.versions && process.versions.electron)) return fail(res, 400, '只有桌面版支持');
  const body = await readBody(req);
  if (!body.url) return fail(res, 400, '请提供 url');
  try {
    const r = await require('../cf-login.js').fetchHtml(body.url, {
      timeout: body.timeout || 45000,
      challengeWait: body.challengeWait || 20000,
    });
    const title = (String(r.text).match(/<title>([^<]*)<\/title>/i) || [])[1] || '';
    sendJson(res, 200, {
      ok: true,
      title,
      url: r.url,
      bytes: String(r.text || '').length,
      proxy: r.proxy || '',
      head: String(r.text || '').replace(/\s+/g, ' ').slice(0, 300),
    });
  } catch (e) {
    fail(res, 502, e.message);
  }
});

/* --- 基础数据 --- */
route('GET', '/api/bootstrap', async (req, res) => {
  const snap = store.snapshot();
  const playerList = players.list(store);
  sendJson(res, 200, {
    ok: true,
    ...snap,
    players: playerList,
    meta_info: {
      tools: { ffmpeg: !!media.TOOLS.ffmpeg, ffprobe: !!media.TOOLS.ffprobe },
      dataDir: DIRS.data,
      archiveDir: DIRS.data,
      archiveSource: datadir.source(),
      archiveDefault: datadir.defaultDir(),
      version: '1.0.0',
    },
  });
});

/* --- 「发射」记录：每次点击记下时间、日期与当时的累计次数 --- */
route('GET', '/api/launches', async (req, res) => {
  sendJson(res, 200, {
    ok: true,
    items: store.launches.items,
    total: store.launches.total,
  });
});

route('POST', '/api/launches', async (req, res) => {
  let body = {};
  try { body = (await readBody(req)) || {}; } catch (_) { body = {}; }
  const videoId = body.videoId ? String(body.videoId) : '';
  const item = store.addLaunch({ videoId, title: body.title });
  sendJson(res, 200, {
    ok: true,
    item,
    total: store.launches.total,
    // 这部片子累计几次：播放页直接显示「本片第 N 次」，不用前端再算一遍
    videoCount: item.videoId ? store.launchCountOf(item.videoId) : 0,
  });
});

route('DELETE', '/api/launches', async (req, res) => {
  const cleared = store.clearLaunches();
  sendJson(res, 200, { ok: true, cleared, total: 0 });
});

/* 误触时可以把整个「发射日期」连记录一起删掉 */
route('DELETE', '/api/launches/day/:day', async (req, res, p) => {
  const removed = store.removeLaunchDay(p.day);
  if (!removed) return fail(res, 404, '这个日期没有发射记录');
  sendJson(res, 200, { ok: true, removed, total: store.launches.total });
});

route('DELETE', '/api/launches/:id', async (req, res, p) => {
  if (!store.removeLaunch(p.id)) return fail(res, 404, '这条发射记录不存在');
  sendJson(res, 200, { ok: true, total: store.launches.total });
});

route('GET', '/api/system', async (req, res) => {
  sendJson(res, 200, {
    ok: true,
    tools: { ffmpeg: !!media.TOOLS.ffmpeg, ffprobe: !!media.TOOLS.ffprobe, ffmpegPath: media.TOOLS.ffmpeg },
    dataDir: DIRS.data,
    archiveSource: datadir.source(),
    node: process.version,
    platform: process.platform,
  });
});

/* ---------------- 存档 ----------------
 * 存档和程序彻底分开：程序怎么覆盖、怎么换版本，都不动这个目录。
 * 这里提供「看位置 / 换位置 / 备份 / 还原 / 找回旧存档」五个能力。
 */
function archiveState() {
  const info = datadir.info();
  const backups = archive.list(DIRS.data);
  const result = { ok: true, ...info, backups, backupsDir: archive.backupsDir(DIRS.data) };
  // 新版解压到空文件夹、指针丢了时，主动把附近找到的旧存档提示给用户
  if (!info.counts.videos) result.suggestions = datadir.discover().filter((x) => !x.isCurrent);
  return result;
}

route('GET', '/api/archive', (req, res) => {
  sendJson(res, 200, archiveState());
});

route('GET', '/api/archive/discover', (req, res) => {
  sendJson(res, 200, { ok: true, items: datadir.discover() });
});

route('POST', '/api/archive/location', async (req, res) => {
  const body = await readBody(req);
  const useDefault = body.useDefault === true;
  if (!useDefault && !String(body.path || '').trim()) return fail(res, 400, '请填写存档位置');
  const target = useDefault ? datadir.defaultDir() : datadir.norm(String(body.path).trim());
  const previous = DIRS.data;

  const risk = datadir.systemRisk(target);
  if (risk && !body.force) {
    return fail(res, 400, `「${target}」在${risk}里，程序不会往系统目录写数据。请换成普通文件夹（例如 D:\\影签存档）。`);
  }
  if (!datadir.probeWritable(target)) return fail(res, 400, '这个位置没有写入权限，请换一个可写的文件夹');

  if (target.toLowerCase() === previous.toLowerCase()) {
    datadir.persist(target);
    return sendJson(res, 200, { ...archiveState(), changed: false, message: '存档位置没有变化，已重新写入位置文件' });
  }

  // 目标已有存档 → 直接接管，绝不覆盖；空目录 → 把当前存档整份复制过去
  let copy;
  try {
    copy = datadir.copyArchive(previous, target, { full: body.copyAssets !== false });
  } catch (e) {
    return fail(res, 500, '复制存档失败：' + e.message);
  }

  try {
    await store.switchDir(target);
  } catch (e) {
    try { await store.switchDir(previous); } catch (_) {}
    datadir.persist(previous);
    return fail(res, 500, '切换存档失败，已回退：' + e.message);
  }
  datadir.persist(target);
  watcher.refresh();
  desktop.log(`[存档] 位置已切换：${previous} → ${target}（${copy.adopted ? '接管已有存档' : copy.files + ' 个文件已复制'}）`);
  sendJson(res, 200, {
    ...archiveState(), changed: true, copy,
    message: copy.adopted ? '已接管该目录里的存档' : '已把当前存档复制到新位置，原位置保持不动',
  });
});

route('GET', '/api/archive/backups', (req, res) => {
  sendJson(res, 200, { ok: true, dir: archive.backupsDir(DIRS.data), backups: archive.list(DIRS.data) });
});

route('POST', '/api/archive/backups', async (req, res) => {
  const body = await readBody(req).catch(() => ({}));
  // 先落盘，保证备份里包含刚刚改过的标签 / 刮削信息
  await store.flush();
  const made = archive.create(DIRS.data, {
    full: body.full !== false,
    label: String(body.label || '手动完整备份'),
  });
  desktop.log(`[存档] 已备份 ${made.name}（${made.files} 个文件）`);
  sendJson(res, 200, { ok: true, backup: made, backups: archive.list(DIRS.data) });
});

route('DELETE', '/api/archive/backups/:name', (req, res, p) => {
  try {
    archive.remove(DIRS.data, p.name);
    sendJson(res, 200, { ok: true, backups: archive.list(DIRS.data) });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('POST', '/api/archive/restore', async (req, res) => {
  const body = await readBody(req);
  if (!String(body.name || '').trim()) return fail(res, 400, '请指定要还原的备份');
  let result;
  try {
    result = archive.restore(DIRS.data, String(body.name).trim());
  } catch (e) {
    return fail(res, 400, e.message);
  }
  // reload 不会 flush，避免用内存里的旧状态把刚还原的文件覆盖掉
  await store.reload();
  watcher.refresh();
  desktop.log(`[存档] 已从 ${result.name} 还原 ${result.restoredFiles} 个数据文件`);
  sendJson(res, 200, { ok: true, ...result, ...archiveState() });
});

/* --- 文件夹 --- */
route('POST', '/api/folders', async (req, res) => {
  const body = await readBody(req);
  const target = String(body.path || '').trim();
  if (!target) return fail(res, 400, '请选择目录');
  const stat = await fsp.stat(target).catch(() => null);
  if (!stat || !stat.isDirectory()) return fail(res, 400, '目录不存在或不可访问');
  const { folder, existed } = store.addFolder(target);
  let scan = null;
  // 手动添加 / 扫描：允许把之前右键隐藏过的视频重新加回库
  if (!existed || body.rescan !== false) scan = await scanner.scanFolder(store, folder, { reviveHidden: true });
  watcher.refresh();
  sendJson(res, 200, { ok: true, folder, scan, existed });
});

route('DELETE', '/api/folders/:id', async (req, res, p) => {
  const result = store.removeFolder(p.id);
  if (!result) return fail(res, 404, '文件夹不存在');
  watcher.refresh();
  sendJson(res, 200, { ok: true, ...result });
});

route('POST', '/api/folders/:id/scan', async (req, res, p) => {
  const folder = store.config.folders.find((f) => f.id === p.id);
  if (!folder) return fail(res, 404, '文件夹不存在');
  const scan = await scanner.scanFolder(store, folder, { reviveHidden: true });
  sendJson(res, 200, { ok: true, scan });
});

route('POST', '/api/scan', async (req, res) => {
  // 手动「扫描全部」也是解除隐藏的入口之一
  const results = await scanner.scanAll(store, { reviveHidden: true });
  sendJson(res, 200, { ok: true, results });
});

/* 自动扫描状态：前端每隔几秒轮询一次，rev 变化就刷新视频库并提示新增数量 */
route('GET', '/api/scan/status', async (req, res) => {
  sendJson(res, 200, { ok: true, ...watcher.status() });
});

route('POST', '/api/scan/check', async (req, res) => {
  // 手动点「立即检查」就该真扫一遍，不该被「自动扫描」开关挡住
  const r = await watcher.check('manual', { force: true });
  sendJson(res, 200, { ok: true, result: r, ...watcher.status() });
});

route('GET', '/api/fs/list', async (req, res, p, query) => {
  const listing = await scanner.listDir(query.get('path') || '');
  sendJson(res, 200, { ok: true, ...listing });
});

/* --- 视频的「从库中移除」：只隐藏索引，绝不碰磁盘文件 --- */
route('GET', '/api/videos/hidden', async (req, res) => {
  sendJson(res, 200, { ok: true, items: store.hiddenVideos() });
});

route('POST', '/api/videos/hide', async (req, res) => {
  const body = await readBody(req);
  const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : (body.id ? [body.id] : []);
  if (!ids.length) return fail(res, 400, '没有指定要移除的视频');
  const hidden = store.hideVideos(ids);
  sendJson(res, 200, { ok: true, hidden, remaining: store.hiddenVideos().length });
});

route('POST', '/api/videos/restore-hidden', async (req, res) => {
  const body = await readBody(req).catch(() => ({}));
  const ids = Array.isArray(body.ids) ? body.ids : null;
  const restored = store.restoreHidden(ids);
  sendJson(res, 200, { ok: true, restored, remaining: store.hiddenVideos().length });
});

/* --- 视频 --- */
route('PATCH', '/api/videos/:id', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const body = await readBody(req);
  if (body.customTitle !== undefined) {
    video.customTitle = String(body.customTitle).slice(0, 200);
    store.save('library');
  }
  if (body.isNew !== undefined) {
    video.isNew = !!body.isNew;
    store.save('library');
  }
  sendJson(res, 200, { ok: true, video });
});

route('POST', '/api/videos/:id/rename', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const body = await readBody(req);
  const updated = await renameVideo(video, body.name);
  thumbs.invalidate(video.id);
  sendJson(res, 200, { ok: true, video: updated });
});

route('POST', '/api/videos/:id/move', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const body = await readBody(req);
  let targetDir = body.targetDir;
  if (!targetDir && body.folderId) {
    const folder = store.config.folders.find((f) => f.id === body.folderId);
    if (!folder) return fail(res, 404, '目标文件夹不存在');
    targetDir = folder.path;
  }
  if (!targetDir) return fail(res, 400, '请指定目标目录');
  const updated = await moveVideo(video, targetDir);
  sendJson(res, 200, { ok: true, video: updated });
});

route('POST', '/api/videos/:id/tags', async (req, res, p) => {
  const body = await readBody(req);
  const tags = store.setVideoTags(p.id, { add: body.add || [], remove: body.remove || [] });
  sendJson(res, 200, { ok: true, tags });
});

route('POST', '/api/videos/batch', async (req, res) => {
  const body = await readBody(req);
  const ids = (body.ids || []).filter((id) => store.videoById(id));
  const action = body.action;
  let affected = 0;
  for (const id of ids) {
    try {
      if (action === 'addTag' && body.tagId) { store.setVideoTags(id, { add: [body.tagId] }); affected += 1; }
      else if (action === 'removeTag' && body.tagId) { store.setVideoTags(id, { remove: [body.tagId] }); affected += 1; }
      else if (action === 'seeNew') { store.videoById(id).isNew = false; affected += 1; }
      else if (action === 'move' && body.targetDir) { await moveVideo(store.videoById(id), body.targetDir); affected += 1; }
    } catch (e) { /* 单条失败不影响其它 */ }
  }
  if (action === 'seeNew') store.save('library');
  sendJson(res, 200, { ok: true, affected });
});

route('POST', '/api/videos/see-all-new', async (req, res) => {
  let n = 0;
  for (const v of Object.values(store.library.videos)) if (v.isNew) { v.isNew = false; n += 1; }
  store.save('library');
  store.patchSettings({ lastViewedAt: Date.now() });
  sendJson(res, 200, { ok: true, affected: n });
});

/* --- 缩略图 / 海报 --- */
route('GET', '/api/videos/:id/thumb', async (req, res, p, query) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const size = Math.min(Math.max(Number(query.get('size')) || 480, 160), 960);
  const file = await thumbs.ensureThumb(video, size);
  if (!file) {
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270"><rect width="480" height="270" fill="#1b1e26"/><text x="50%" y="52%" fill="#6b7280" font-size="18" font-family="sans-serif" text-anchor="middle">无缩略图</text></svg>`);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' });
  fs.createReadStream(file).pipe(res);
});

route('GET', '/api/videos/:id/poster', async (req, res, p) => {
  const metaItem = store.meta.items[p.id];
  const file = scrape.posterPath(p.id, metaItem);
  if (!file) return fail(res, 404, '没有海报');
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg',
    'Cache-Control': 'public, max-age=86400',
  });
  fs.createReadStream(file).pipe(res);
});

/** 样张预览图：返回本地缓存的文件名列表（前端按 index 取图） */
route('GET', '/api/videos/:id/samples', async (req, res, p) => {
  const metaItem = store.meta.items[p.id];
  const files = scrape.samplePaths(p.id, metaItem);
  sendJson(res, 200, { ok: true, count: files.length, files: files.map((f) => path.basename(f)) });
});

route('GET', '/api/videos/:id/sample/:index', async (req, res, p) => {
  const metaItem = store.meta.items[p.id];
  const files = scrape.samplePaths(p.id, metaItem);
  const idx = Number(p.index);
  const file = files[idx];
  if (!file || !Number.isInteger(idx) || idx < 0) return fail(res, 404, '没有该样张');
  const ext = path.extname(file).toLowerCase();
  const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
  fs.createReadStream(file).pipe(res);
});

/* --- 女优图鉴：头像档案 / 刮削 / 本地缓存 --- */
route('GET', '/api/actresses', (req, res) => {
  sendJson(res, 200, { ok: true, ...actresses.list(store) });
});

route('GET', '/api/actress-avatar/:name', async (req, res, p) => {
  const file = await actresses.ensureLocal(store, p.name);
  if (!file) {
    // 没有头像时给一张中性占位图，避免控制台刷 404
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=300' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="160" height="200"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#2a3040"/><stop offset="1" stop-color="#4a3a6b"/></linearGradient></defs><rect width="160" height="200" fill="url(#g)"/><circle cx="80" cy="76" r="27" fill="#8b93ab" opacity=".45"/><path d="M32 176c4-30 22-48 48-48s44 18 48 48" fill="#8b93ab" opacity=".45"/></svg>');
    return;
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, {
    'Content-Type': ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg',
    'Cache-Control': 'public, max-age=86400',
  });
  fs.createReadStream(file).pipe(res);
});

route('GET', '/api/actresses/avatars/status', (req, res) => {
  sendJson(res, 200, { ok: true, job: actresses.status() });
});

route('POST', '/api/actresses/avatars/refresh', async (req, res) => {
  const body = await readBody(req);
  const job = actresses.startRefresh(store, {
    names: Array.isArray(body.names) ? body.names : null,
    force: !!body.force,
    maxPages: Number(body.maxPages) || 8,
  });
  sendJson(res, 200, { ok: true, job });
});

route('POST', '/api/actresses/avatars/cancel', (req, res) => {
  sendJson(res, 200, { ok: true, job: actresses.cancelRefresh() });
});

/** 手动指定某位女优的头像地址（也可以用来修正自动抓取的结果） */
route('POST', '/api/actresses/:name/avatar', async (req, res, p) => {
  const body = await readBody(req);
  try {
    const item = await actresses.setManual(store, p.name, body.url);
    sendJson(res, 200, { ok: true, item });
  } catch (e) { fail(res, 400, e.message); }
});

route('DELETE', '/api/actresses/:name/avatar', async (req, res, p) => {
  const removed = await actresses.clearAvatar(store, p.name);
  sendJson(res, 200, { ok: true, removed });
});

route('POST', '/api/videos/:id/thumb/refresh', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  thumbs.invalidate(video.id);
  await thumbs.ensureThumb(video, 480);
  sendJson(res, 200, { ok: true });
});

/* --- 播放 / 流 --- */
/** 把设置里的解码偏好同步给播放内核（每次取播放信息时调用，改完设置立刻生效） */
function applyMediaOptions() {
  const s = store.config.settings || {};
  media.setOptions({ decode: s.decode, perfMode: s.perfMode });
}

route('GET', '/api/videos/:id/info', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  if (!video.probe || !video.probe.ok) {
    video.probe = await media.probe(video.path);
    if (video.probe && video.probe.ok) store.save('library');
  }
  const plan = media.playPlan(video.ext, video.probe);
  sendJson(res, 200, { ok: true, probe: video.probe, plan, guess: guessTitle(video.fileName) });
});

/** 播放方案：direct（原文件 Range）/ mse-copy（转封装分段）/ mse-transcode（转码分段） */
async function ensureProbe(video) {
  if (!video.probe || !video.probe.ok || !video.probe.duration) {
    // 大文件首次 ffprobe 偶尔会失败/超时，重试一次，避免直接掉到没有时长的兼容模式
    let info = await media.probe(video.path);
    if (!info || !info.ok || !info.duration) {
      await new Promise((r) => setTimeout(r, 300));
      info = await media.probe(video.path);
    }
    if (info && info.ok) {
      video.probe = info;
      store.save('library');
    }
  }
  return video.probe;
}

function cachedPath(video) {
  return path.join(DIRS.cache, video.id + '.mp4');
}

route('GET', '/api/videos/:id/play-info', async (req, res, p, query) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  if (!fs.existsSync(video.path)) return fail(res, 410, '源文件已不存在');
  applyMediaOptions();
  const force = String(query.get('force') || 'auto').toLowerCase();
  const q = force === 'auto' ? '' : '?force=' + encodeURIComponent(force);
  const hasCache = fs.existsSync(cachedPath(video));
  if (hasCache) {
    const info = await ensureProbe(video);
    return sendJson(res, 200, {
      ok: true, mode: 'direct', mime: 'video/mp4', duration: (info && info.duration) || 0,
      cached: true, probe: info,
    });
  }
  const info = await ensureProbe(video);
  const base = media.playPlan(video.ext, info);
  const plan = media.forcePlan(base, info, video.ext, force);
  // native 直出的容器有时浏览器解析不了（结构异常的 mp4），准备一个转封装备选方案
  const fallback = plan.mode === 'direct'
    ? (() => {
      const alt = media.forcePlan(media.playPlan('.mkv', info), info, '.mkv', 'copy'); // 强制走「容器转换 + 分段」路径
      return alt.mode === 'direct' ? null : { mode: alt.mode, mime: alt.mime, segUrl: `/api/videos/${video.id}/seg` };
    })()
    : null;
  sendJson(res, 200, {
    ok: true,
    mode: plan.mode,
    mime: plan.mime,
    duration: plan.duration || 0,
    reason: plan.reason || '',
    forced: force,
    probe: info,
    fallback,
    segUrl: `/api/videos/${video.id}/seg${q}`,
    streamUrl: `/api/videos/${video.id}/stream${q}`,
    cached: false,
    // 播放内核参数 + 实际使用的编码器，前端用来做缓冲策略和状态显示
    engine: plan.mode === 'mse-transcode' ? (media.options().encoder || 'libx264') : (plan.mode === 'mse-copy' ? 'copy' : ''),
    bufferAhead: Number(store.config.settings.bufferAhead) || 60,
    segDur: Number(store.config.settings.segDur) || 20,
  });
});

/** 分段转封装：?start=秒&dur=秒&init=1|0 */
route('GET', '/api/videos/:id/seg', async (req, res, p, query) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  if (!fs.existsSync(video.path)) return fail(res, 410, '源文件已不存在');
  applyMediaOptions();
  const info = await ensureProbe(video);
  const force = String(query.get('force') || 'auto').toLowerCase();
  let plan = media.playPlan(video.ext, info);
  // 直出容器解析失败时，前端会改用「强制转封装」的分段，这里同样按转封装处理
  if (plan.mode === 'direct') plan = media.playPlan('.mkv', info);
  if (force !== 'auto') plan = media.forcePlan(plan, info, video.ext, force === 'direct' ? 'copy' : force);
  if (plan.mode !== 'mse-copy' && plan.mode !== 'mse-transcode') return fail(res, 409, '该视频不需要分段转封装');
  const start = Math.max(0, Number(query.get('start')) || 0);
  const dur = Math.min(300, Math.max(2, Number(query.get('dur')) || 30));
  const withInit = query.get('init') !== '0';
  media.streamSegment(req, res, video.path, plan, start, dur, withInit);
});

route('GET', '/api/videos/:id/stream', async (req, res, p, query) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  if (!fs.existsSync(video.path)) return fail(res, 410, '源文件已不存在');
  applyMediaOptions();
  const cached = cachedPath(video);
  if (fs.existsSync(cached)) return media.serveRange(req, res, cached, 'video/mp4');
  const info = await ensureProbe(video);
  const force = String(query.get('force') || 'auto').toLowerCase();
  const plan = media.forcePlan(media.playPlan(video.ext, info), info, video.ext, force);
  if (plan.mode === 'direct') return media.serveRange(req, res, video.path, plan.mime);
  // 兜底：不支持 MSE 时整段推流（无总时长、不可拖动）
  media.pipeStream(req, res, video.path, plan);
});

route('GET', '/api/videos/:id/cache', async (req, res, p) => {
  const cached = path.join(DIRS.cache, p.id + '.mp4');
  const exists = fs.existsSync(cached);
  sendJson(res, 200, { ok: true, cached: exists, size: exists ? fs.statSync(cached).size : 0 });
});

/* --- 解码能力 --- */
route('GET', '/api/media/caps', async (req, res) => {
  try {
    const caps = await media.probeHw();
    sendJson(res, 200, {
      ok: true,
      ...caps,
      options: { decode: store.config.settings.decode || 'auto', perfMode: store.config.settings.perfMode || 'balanced', bufferAhead: Number(store.config.settings.bufferAhead) || 60, segDur: Number(store.config.settings.segDur) || 20 },
      ffmpeg: !!media.TOOLS.ffmpeg,
      encoderLabel: caps.encoder === 'h264_nvenc' ? 'NVIDIA NVENC' : caps.encoder === 'h264_qsv' ? 'Intel Quick Sync' : caps.encoder === 'h264_amf' ? 'AMD AMF' : '软件编码 (libx264)',
    });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

/** 实测一段转码耗时，返回「几倍速」，用来判断设置是否跟得上播放 */
route('POST', '/api/media/bench', async (req, res) => {
  const body = await readBody(req).catch(() => ({}));
  applyMediaOptions();
  let video = body.videoId ? store.videoById(body.videoId) : null;
  if (!video) {
    const all = Object.values(store.library.videos || {});
    video = all.find((v) => v.probe && v.probe.ok && v.probe.vcodec && v.probe.vcodec !== 'h264')
      || all.find((v) => v.probe && v.probe.ok) || all[0];
  }
  if (!video) return fail(res, 404, '库里还没有视频，没法测速');
  const info = await ensureProbe(video);
  if (!info || !info.ok) return fail(res, 400, '读取文件信息失败');
  const plan = media.forcePlan(media.playPlan(video.ext, info), info, video.ext, 'transcode');
  try {
    const r = await media.bench(video.path, body.seconds || 8, plan);
    sendJson(res, 200, { ok: true, file: video.fileName, ...r });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

route('POST', '/api/videos/:id/cache', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const dst = path.join(DIRS.cache, video.id + '.mp4');
  if (fs.existsSync(dst)) return sendJson(res, 200, { ok: true, cached: true });
  const info = (video.probe && video.probe.ok) ? video.probe : await media.probe(video.path);
  video.probe = info;
  if (info && info.ok) store.save('library');
  try {
    const result = await media.buildCache(video.path, dst, media.playPlan(video.ext, info));
    sendJson(res, 200, { ok: true, cached: true, size: result.size });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

route('DELETE', '/api/videos/:id/cache', async (req, res, p) => {
  try { await fsp.unlink(path.join(DIRS.cache, p.id + '.mp4')); } catch (_) {}
  sendJson(res, 200, { ok: true });
});

/* --- 标签 --- */
route('POST', '/api/tags', async (req, res) => {
  const body = await readBody(req);
  const tag = store.createTag(body.name, body.color);
  sendJson(res, 200, { ok: true, tag });
});

route('PATCH', '/api/tags/:id', async (req, res, p) => {
  const body = await readBody(req);
  const tag = store.updateTag(p.id, body);
  sendJson(res, 200, { ok: true, tag });
});

route('DELETE', '/api/tags/:id', async (req, res, p) => {
  const ok = store.deleteTag(p.id);
  sendJson(res, 200, { ok });
});

/* --- 刮削源 --- */
route('POST', '/api/sources/auto', async (req, res) => {
  const body = await readBody(req);
  const target = String(body.url || '').trim();
  if (!target) return fail(res, 400, '请填写一个网址');
  try {
    const result = await autoscrape.autoSource(target, body.query);
    if (body.save !== false && result.source && result.source.searchUrl) {
      const same = store.config.sources.find((s) => s.searchUrl === result.source.searchUrl && s.type === result.source.type);
      if (same) {
        // 同一个站点重复添加时直接更新，不要堆一堆重复源
        Object.assign(same, { ...result.source, id: same.id, order: same.order, createdAt: same.createdAt || Date.now() });
        result.source = same;
      } else {
        result.source.id = uid('src_');
        result.source.order = store.config.sources.length;
        result.source.createdAt = Date.now();
        store.config.sources.push(result.source);
      }
      store.save('config');
      result.saved = true;
    }
    sendJson(res, 200, { ok: true, ...result });
  } catch (e) {
    fail(res, 502, e.message);
  }
});

route('POST', '/api/sources', async (req, res) => {
  const body = await readBody(req);
  const source = {
    id: uid('src_'),
    name: body.name || '新刮削源',
    enabled: body.enabled !== false,
    type: body.type === 'html' ? 'html' : 'json',
    apiKey: body.apiKey || '',
    searchUrl: body.searchUrl || '',
    detailUrl: body.detailUrl || '',
    fetchDetail: !!body.fetchDetail,
    itemPath: body.itemPath || '[*]',
    jsonFields: body.jsonFields || {},
    itemSelector: body.itemSelector || '',
    fields: body.fields || {},
    posterBase: body.posterBase || '',
    headers: body.headers || '',
    note: body.note || '',
    auto: !!body.auto,
    order: store.config.sources.length,
    createdAt: Date.now(),
  };
  store.config.sources.push(source);
  store.save('config');
  sendJson(res, 200, { ok: true, source });
});

route('PATCH', '/api/sources/:id', async (req, res, p) => {
  const source = store.config.sources.find((s) => s.id === p.id);
  if (!source) return fail(res, 404, '刮削源不存在');
  const body = await readBody(req);
  const allowed = ['name', 'enabled', 'type', 'apiKey', 'searchUrl', 'detailUrl', 'fetchDetail',
    'itemPath', 'jsonFields', 'itemSelector', 'fields', 'posterBase', 'headers', 'note', 'order',
    // 手动/自动获取的站点登录态：过 Cloudflare 后保存，刮削时带上
    'cookie', 'userAgent'];
  for (const k of allowed) if (body[k] !== undefined) source[k] = body[k];
  store.save('config');
  sendJson(res, 200, { ok: true, source });
});

route('DELETE', '/api/sources/:id', async (req, res, p) => {
  const idx = store.config.sources.findIndex((s) => s.id === p.id);
  if (idx < 0) return fail(res, 404, '刮削源不存在');
  store.config.sources.splice(idx, 1);
  store.config.sources.forEach((s, i) => { s.order = i; });
  store.save('config');
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/sources/reorder', async (req, res) => {
  const body = await readBody(req);
  const ids = body.ids || [];
  store.config.sources.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  store.config.sources.forEach((s, i) => { s.order = i; });
  store.save('config');
  sendJson(res, 200, { ok: true, sources: store.config.sources });
});

route('POST', '/api/sources/test', async (req, res) => {
  const body = await readBody(req);
  const source = body.source && body.source.id
    ? body.source
    : store.config.sources.find((s) => s.id === body.sourceId);
  if (!source) return fail(res, 404, '刮削源不存在');
  const query = String(body.query || source.sample || '').trim();
  // metatube 只测连通性时不要求关键词
  if (!query && source.type !== 'metatube') return fail(res, 400, '请输入测试用的关键词');
  try {
    const result = await scrape.testSource(source, query || 'SSIS-001', {
      proxySetting: body.proxy !== undefined ? body.proxy : store.config.settings.proxy,
    });
    sendJson(res, 200, { ok: true, ...result });
  } catch (e) {
    const cf = autoOpenCfLogin(e.cf ? [{ sourceId: source.id, name: source.name, url: e.cfUrl, domain: e.cfDomain }] : []);
    sendJson(res, 502, { ok: false, error: e.message, cf });
  }
});

/* --- 网络 / 代理 --- */
route('POST', '/api/net/test', async (req, res) => {
  const body = await readBody(req);
  const setting = body.proxy !== undefined ? body.proxy : store.config.settings.proxy;
  const target = body.url || store.config.settings.proxyTestUrl || 'https://www.javbus.com/';
  const result = await net.testProxy(setting, target);
  sendJson(res, 200, { ok: true, ...result, setting: setting || 'auto', target });
});

route('POST', '/api/net/detect', async (req, res) => {
  const found = await net.detectProxy(true);
  sendJson(res, 200, { ok: true, detected: found, candidates: net.COMMON_PORTS.map((p) => `127.0.0.1:${p}`) });
});

/* --- 番号识别（给刮削对话框做提示用） --- */
route('POST', '/api/code/guess', async (req, res) => {
  const body = await readBody(req);
  sendJson(res, 200, { ok: true, code: guessCode(String(body.name || body.fileName || '')) });
});

/** 验证完成后把 Cookie / UA 写回刮削源（手动验证窗口与自动弹窗共用） */
function saveCfCookie(sourceId, result) {
  if (!sourceId || !result || !result.ok) return;
  const src = store.config.sources.find((x) => x.id === sourceId);
  if (!src) return;
  if (result.cookie) src.cookie = result.cookie;
  if (result.userAgent) src.userAgent = result.userAgent;
  store.save('config');
}

/** 自动弹验证窗口的节流：同一个源 8 秒内只弹一次，避免连点刮削时窗口叠出来 */
let cfAutoAt = 0;
let cfAutoKey = '';
const cfHardPopped = new Set();   // 硬拦截（Attention Required）每个域名只自动弹一次
function autoOpenCfLogin(list) {
  if (!(process.versions && process.versions.electron)) return null;
  if (!Array.isArray(list) || !list.length) return null;
  const first = list[0];
  let mod;
  try { mod = require('../cf-login.js'); } catch (e) { return null; }
  const key = `${first.sourceId}|${first.domain}`;
  const hard = /attention required/i.test(String(first.message || ''));
  try {
    if (mod.isBusy()) {
      return { opened: false, busy: true, sourceId: first.sourceId, name: first.name, url: first.url, domain: first.domain, hard };
    }
    if (hard && cfHardPopped.has(first.domain)) {
      // 已经为用户弹过一次「Attention Required」页面：再弹只是打扰，改为让前端说明清楚
      return { opened: false, blocked: true, sourceId: first.sourceId, name: first.name, url: first.url, domain: first.domain, hard };
    }
    if (key === cfAutoKey && Date.now() - cfAutoAt < 8000) {
      return { opened: false, recent: true, sourceId: first.sourceId, name: first.name, url: first.url, domain: first.domain, hard };
    }
    cfAutoKey = key;
    cfAutoAt = Date.now();
    if (hard) cfHardPopped.add(first.domain);
    mod.start({ url: first.url, domain: first.domain }, (result) => saveCfCookie(first.sourceId, result));
    return { opened: true, sourceId: first.sourceId, name: first.name, url: first.url, domain: first.domain, hard };
  } catch (e) {
    try { require('../cf-login.js').logLine('[cf] 自动弹窗失败：' + e.message); } catch (_) {}
    return null;
  }
}

/* --- 刮削 --- */
route('POST', '/api/videos/:id/scrape', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const body = await readBody(req);
  try {
    const result = await scrape.scrapeVideo(store, video, {
      query: body.query,
      sourceIds: body.sourceIds,
      proxySetting: body.proxy !== undefined ? body.proxy : store.config.settings.proxy,
    });
    sendJson(res, 200, { ok: true, ...result });
  } catch (e) {
    // 被 Cloudflare 挡住时，主动把验证窗口弹出来 —— 用户点「刮削」却毫无反应是最难受的
    const cf = autoOpenCfLogin(e.cfList || []);
    sendJson(res, 502, {
      ok: false,
      error: e.message,
      cf,
      cfList: e.cfList || [],
      disabledUsable: e.disabledUsable || null,
      query: e.query || body.query || '',
      videoId: p.id,
    });
  }
});

/** 把候选写入元数据（含海报落盘），apply-meta 与批量刮削共用 */
async function applyCandidate(video, cand, query) {
  let posterFile = '';
  if (cand.posterUrl) {
    try { posterFile = await scrape.cachePoster(video.id, cand.posterUrl); } catch (e) { posterFile = ''; }
  }
  // 样张预览图：下载到本地缓存；失败不影响其它元数据写入
  let sampleFiles = [];
  const sampleUrls = cand.samples || (cand.sampleUrls || []);
  if (sampleUrls.length) {
    try { sampleFiles = await scrape.cacheSamples(video.id, sampleUrls); } catch (e) { sampleFiles = []; }
  }
  const item = store.setMeta(video.id, {
    title: cand.title,
    originalTitle: cand.originalTitle || '',
    year: cand.year || '',
    plot: cand.plot || '',
    rating: cand.rating || '',
    genres: cand.genres || [],
    code: cand.code || '',
    actresses: cand.actresses || [],
    studio: cand.studio || '',
    releaseDate: cand.releaseDate || '',
    runtime: cand.runtime || '',
    posterUrl: cand.posterUrl || '',
    posterFile,
    sampleFiles,
    sampleUrls: sampleUrls.slice(0, 20),
    link: cand.link || '',
    sourceId: cand.sourceId || '',
    sourceName: cand.sourceName || '',
    query: query || '',
    score: cand.score || 0,
  });
  // 详情页里带出来的演员头像顺手入档并缓存（后台进行，不拖慢刮削响应）
  if (cand.actressAvatars && Object.keys(cand.actressAvatars).length) {
    actresses.mergeFromDetail(store, cand.actressAvatars, cand.sourceName || cand.sourceId || '').catch(() => {});
  }
  return item;
}

route('POST', '/api/videos/:id/apply-meta', async (req, res, p) => {
  const video = store.videoById(p.id);
  if (!video) return fail(res, 404, '视频不存在');
  const body = await readBody(req);
  const cand = body.candidate;
  if (!cand || !cand.title) return fail(res, 400, '缺少候选数据');
  const item = await applyCandidate(video, cand, body.query || '');
  sendJson(res, 200, { ok: true, meta: item });
});

/* --- 批量刮削（整库一键） --- */
const batchJob = { running: false, cancelled: false, scope: '', days: 0, total: 0, done: 0, ok: 0, failed: 0, skipped: 0, current: '', log: [], startedAt: 0, finishedAt: 0 };

/** 「最近加入」可选的时间窗（天）。按视频的入库时间 addedAt 判断，与 NEW（未看）标记无关 */
const RECENT_DAYS_OPTIONS = [1, 3, 7, 30];
const DEFAULT_RECENT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function recentDays(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 3650) : DEFAULT_RECENT_DAYS;
}

/**
 * 批量刮削的候选范围：
 *   missing = 全库还没刮削的；
 *   recent  = 最近 N 天内「加入视频库」（addedAt）的、且还没刮削的。
 * 注意：不能用 isNew 判断「新加入」—— 那是「还没看过」的新片标记，老视频也可能带着它。
 * 已经刮削过的视频一律不进候选 —— 批量是为了「补齐」，重复联网查同一个片子只是浪费时间。
 * 想重新刮削某个视频：右键它 →「重新刮削影视信息…」，那是单条手动操作，不受这里限制。
 */
function batchCandidates(scope, days) {
  const list = Object.values(store.library.videos || {}).filter((v) => !v.missing);
  const unscraped = list.filter((v) => !store.meta.items[v.id]);
  if (scope === 'recent') {
    const cutoff = Date.now() - recentDays(days) * DAY_MS;
    // 最新的排前面：万一中途点停止，先刮到的也是刚加进来的那批
    return unscraped
      .filter((v) => Number(v.addedAt) >= cutoff)
      .sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0));
  }
  return unscraped;
}

route('GET', '/api/scrape/batch', async (req, res) => {
  sendJson(res, 200, { ok: true, job: { ...batchJob, log: batchJob.log.slice(-60) } });
});

/** 各范围各有多少个视频：批量刮削面板用来把数量直接写在下拉框里 */
route('GET', '/api/scrape/batch/preview', async (req, res) => {
  const all = Object.values(store.library.videos || {}).filter((v) => !v.missing);
  const hasMeta = (v) => !!store.meta.items[v.id];
  const unscraped = all.filter((v) => !hasMeta(v));
  const now = Date.now();
  // 每个时间窗里「最近加入且还没刮削」的数量
  const recent = {};
  for (const d of RECENT_DAYS_OPTIONS) {
    const cutoff = now - d * DAY_MS;
    recent[d] = unscraped.filter((v) => Number(v.addedAt) >= cutoff).length;
  }
  sendJson(res, 200, {
    ok: true,
    counts: {
      all: all.length,
      scraped: all.length - unscraped.length,
      missing: unscraped.length,
      recent,
    },
    dayOptions: RECENT_DAYS_OPTIONS,
    defaultDays: DEFAULT_RECENT_DAYS,
  });
});

route('POST', '/api/scrape/batch/cancel', async (req, res) => {
  if (batchJob.running) batchJob.cancelled = true;
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/scrape/batch', async (req, res) => {
  if (batchJob.running) return fail(res, 409, '已有一批刮削正在进行');
  const body = await readBody(req);
  // 批量只做「补齐」：已经刮削过的一律跳过。scope 只决定在哪个集合里补 ——
  // recent=最近 N 天加入库的，其余（含老参数 all / new / onlyMissing:false）一律按「未刮削」处理。
  const scope = body.scope === 'recent' ? 'recent' : 'missing';
  const days = recentDays(body.days);
  let list = batchCandidates(scope, days);
  if (body.ids && body.ids.length) list = list.filter((v) => body.ids.includes(v.id));
  if (!list.length) {
    const msg = scope === 'recent'
      ? `最近 ${days} 天内加入的视频都已经刮削过了（想重刮某个视频：右键它 → 刮削影视信息）`
      : '所有视频都已经有刮削信息了（想重刮某个视频：右键它 → 刮削影视信息）';
    return fail(res, 400, msg);
  }
  if (body.limit) list = list.slice(0, Number(body.limit));

  Object.assign(batchJob, {
    running: true, cancelled: false, scope, days, total: list.length, done: 0, ok: 0, failed: 0, skipped: 0,
    current: '', log: [], startedAt: Date.now(), finishedAt: 0,
  });
  sendJson(res, 200, { ok: true, total: list.length });

  // 后台顺序跑，避免把刮削站打挂
  (async () => {
    for (const v of list) {
      if (batchJob.cancelled) break;
      // 排队期间可能已经被单独刮过了（比如用户右键手动刮了它）：再查一次，直接跳过
      if (store.meta.items[v.id]) {
        batchJob.skipped += 1;
        batchJob.done += 1;
        batchJob.log.push({ id: v.id, fileName: v.fileName, ok: true, skipped: true });
        continue;
      }
      batchJob.current = v.fileName;
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await scrape.scrapeVideo(store, v, { proxySetting: store.config.settings.proxy });
        const best = (r.candidates || [])[0];
        if (best) {
          // eslint-disable-next-line no-await-in-loop
          await applyCandidate(v, best, r.query);
          batchJob.ok += 1;
          batchJob.log.push({ id: v.id, fileName: v.fileName, ok: true, title: best.title, code: best.code || '' });
        } else {
          batchJob.failed += 1;
          batchJob.log.push({ id: v.id, fileName: v.fileName, ok: false, error: '没有匹配结果' });
        }
      } catch (e) {
        batchJob.failed += 1;
        batchJob.log.push({ id: v.id, fileName: v.fileName, ok: false, error: e.message });
      }
      batchJob.done += 1;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r2) => setTimeout(r2, 450));
    }
    batchJob.running = false;
    batchJob.current = '';
    batchJob.finishedAt = Date.now();
  })();
});

/* --- 设置 --- */
route('PATCH', '/api/settings', async (req, res) => {
  const body = await readBody(req);
  const settings = store.patchSettings(body);
  if (body.autoScan !== undefined || body.autoScanInterval !== undefined) watcher.refresh();
  sendJson(res, 200, { ok: true, settings });
});

/* --- 系统动作 --- */
route('POST', '/api/open-folder', async (req, res) => {
  const body = await readBody(req);
  const video = body.videoId ? store.videoById(body.videoId) : null;
  const target = video ? video.path : body.path;
  if (!target) return fail(res, 400, '缺少路径');
  try {
    if (process.platform === 'win32') {
      execFile('explorer.exe', ['/select,', path.normalize(target)], { windowsHide: false }, () => {});
    } else if (process.platform === 'darwin') {
      execFile('open', ['-R', target]);
    } else {
      execFile('xdg-open', [path.dirname(target)]);
    }
    sendJson(res, 200, { ok: true });
  } catch (e) {
    fail(res, 500, e.message);
  }
});

/* --- 系统对话框（原生文件 / 文件夹选择） --- */
route('POST', '/api/dialog/pick-exe', async (req, res) => {
  const body = await readBody(req).catch(() => ({}));
  try {
    const p = await dialog.pickExe(body.title || '选择播放器程序');
    sendJson(res, 200, { ok: true, path: p });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('POST', '/api/dialog/pick-folder', async (req, res) => {
  const body = await readBody(req).catch(() => ({}));
  try {
    const p = await dialog.pickFolder(body.title || '选择文件夹');
    sendJson(res, 200, { ok: true, path: p });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

/* --- 外部播放器 --- */
route('GET', '/api/players', async (req, res) => {
  sendJson(res, 200, { ok: true, players: players.list(store) });
});

route('POST', '/api/players/open', async (req, res) => {
  const body = await readBody(req);
  const video = body.videoId ? store.videoById(body.videoId) : null;
  const target = video ? video.path : body.path;
  if (!target) return fail(res, 400, '缺少文件路径');
  try {
    const r = players.open(body.playerId || store.config.settings.defaultPlayer || 'system', target, store);
    sendJson(res, 200, { ok: true, player: r.player });
  } catch (e) {
    fail(res, 400, e.message);
  }
});

route('POST', '/api/players', async (req, res) => {
  const body = await readBody(req);
  // 浏览器/对话框回传的路径可能带引号、反斜杠、环境变量，先统一成标准写法
  const exe = players.normPath(body.path);
  if (!exe) return fail(res, 400, '没有拿到程序路径');
  if (!/\.exe$/i.test(exe)) return fail(res, 400, `「${exe}」不是可执行程序（.exe），请选择播放器的主程序`);
  if (!players.exists(exe)) return fail(res, 400, `找不到这个程序：${exe}　（请确认路径没有被移动，或重新选择）`);
  const p = store.addPlayer(body.name || path.basename(exe, path.extname(exe)), exe);
  players.invalidate();
  sendJson(res, 200, { ok: true, player: p, players: players.list(store) });
});

/** 校验某个播放器是否还能用（设置页显示路径、右键菜单兜底用） */
route('GET', '/api/players/check', async (req, res, p, query) => {
  const r = players.resolve(query.get('id') || '', store);
  sendJson(res, 200, {
    ok: true,
    player: r,
    exists: !!(r && r.path && players.exists(r.path)),
  });
});

route('DELETE', '/api/players/:id', async (req, res, p) => {
  store.removePlayer(p.id);
  sendJson(res, 200, { ok: true, players: players.list(store) });
});

/* --- 静态文件 --- */
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) {
      if (path.extname(rel)) { res.writeHead(404); return res.end('not found'); }
      const index = path.join(PUBLIC, 'index.html');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return fs.createReadStream(index).pipe(res);
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_STATIC[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache, must-revalidate',
    });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------------- 启动 ---------------- */
const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(parsed.query || {})) {
    query.set(k, Array.isArray(v) ? String(v[0]) : String(v));
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = {};
        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
        await r.handler(req, res, params, query);
        return;
      }
      return fail(res, 404, '接口不存在');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, pathname);
  } catch (e) {
    console.error('[server]', pathname, e.message);
    if (!res.headersSent) fail(res, 500, e.message || '服务器错误');
    else try { res.end(); } catch (_) {}
  }
});

async function shutdown() {
  watcher.stop();
  try { await store.flush(); } catch (_) {}
  try { server.close(); } catch (_) {}
  setTimeout(() => process.exit(0), 30).unref();
}

async function main() {
  await store.init();
  // 每次启动留一份轻量备份（只有 7 个 JSON），标签 / 刮削信息出问题时可以一键回滚
  try {
    const made = archive.autoBackup(DIRS.data);
    if (!made.skipped) desktop.log(`[存档] 启动自动备份：${made.name}`);
  } catch (e) {
    desktop.log('[存档] 启动自动备份失败：' + e.message);
  }
  watcher.onChange = (info) => {
    desktop.log(`[自动扫描] 发现 ${info.added} 个新视频`);
  };
  watcher.start();
  // 桌面版让系统自动分配空闲端口：这样和开发版、或第二个实例同时运行也不会撞端口闪退。
  const listenPort = desktop.enabled ? 0 : PORT;
  server.listen(listenPort, HOST, () => {
    const realPort = server.address().port;
    const lines = [
      '视频标签播放器已启动',
      '→ http://' + HOST + ':' + realPort,
      '存档目录: ' + DIRS.data + '（' + datadir.source() + '）',
      'ffmpeg: ' + (media.TOOLS.ffmpeg ? '已就绪' : '未找到（TS/MKV 无法播放）'),
      'ffprobe: ' + (media.TOOLS.ffprobe ? '已就绪' : '未找到'),
    ];
    try {
      const pubFiles = fs.readdirSync(PUBLIC);
      lines.push('页面资源: ' + (pubFiles.includes('index.html') ? `${pubFiles.length} 项，就绪` : '缺失 index.html！'));
    } catch (e) { lines.push('页面资源: 读取失败 ' + e.message); }
    lines.forEach((l) => { desktop.log(l); if (!desktop.enabled) console.log('  ' + l); });
    // Electron 主进程监听这个事件，拿到真实端口后创建窗口（PORT=0 时由系统分配）
    process.emit('yingqian-ready', realPort);

    if (desktop.enabled) {
      // 独立应用窗口：不打开默认浏览器、没有地址栏和标签栏
      desktop.launch(realPort, shutdown);
    } else if (process.env.AUTO_OPEN !== '0') {
      try {
        if (process.platform === 'win32') execFile('cmd.exe', ['/c', 'start', '', 'http://' + HOST + ':' + realPort], { windowsHide: true }, () => {});
        else if (process.platform === 'darwin') execFile('open', ['http://' + HOST + ':' + realPort]);
      } catch (_) {}
    }
  });
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      const msg = `端口 ${PORT} 已被占用，请设置环境变量 PORT 使用其它端口，或关闭已运行的实例。`;
      desktop.log(msg);
      console.error(msg);
      process.exit(1);
    }
    desktop.log('服务启动失败: ' + e.message);
    console.error(e);
  });
}

['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, async () => {
    watcher.stop();
    try { await store.flush(); } catch (_) {}
    process.exit(0);
  });
});

main();
