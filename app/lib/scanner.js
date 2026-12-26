'use strict';
/**
 * scanner.js — 本地目录扫描（只读，不移动/不删除用户文件）
 * 扫描到的新文件会标记 isNew，用于「新视频高亮置顶」。
 */
const fsp = require('fs').promises;
const path = require('path');
const { VIDEO_EXTS, md5 } = require('./store');

const SKIP_DIRS = new Set([
  '$recycle.bin', 'system volume information', 'node_modules', '.git',
  'windows', 'program files', 'program files (x86)', 'appdata',
  'recovery', 'perflogs', 'msocache', '.workbuddy', 'data', 'bin', 'app',
  // 存档目录与浏览器缓存：里面没有影片，别把缩略图/缓存当视频扫进来
  '影签存档', 'backups', 'electron-userdata', 'edge-profile', 'crashdumps', 'logs', 'session',
]);

function extOf(name) {
  return path.extname(name).toLowerCase();
}

async function walk(dir, depth, maxDepth, out) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const lower = ent.name.toLowerCase();
      if (ent.name.startsWith('.') || SKIP_DIRS.has(lower)) continue;
      if (depth >= maxDepth) continue;
      await walk(full, depth + 1, maxDepth, out);
    } else if (ent.isFile()) {
      const ext = extOf(ent.name);
      if (!VIDEO_EXTS.includes(ext)) continue;
      try {
        const st = await fsp.stat(full);
        out.push({ path: full, dir, fileName: ent.name, ext, size: st.size, mtime: Math.round(st.mtimeMs) });
      } catch (_) {}
    }
  }
  return out;
}

/**
 * opts.reviveHidden = true 只允许「手动扫描」使用：把右键隐藏过的视频重新加回库。
 * 自动扫描（watcher）永远用 false，否则刚移除的视频下一秒又冒出来。
 * opts.quiet = true 时不刷新「上次扫描」时间、不写 config（自动扫描用）。
 */
async function scanFolder(store, folder, opts = {}) {
  const reviveHidden = !!opts.reviveHidden;
  const quiet = !!opts.quiet;
  const maxDepth = Math.min(Math.max(Number(opts.depth ?? store.config.settings.scanDepth) || 4, 1), 8);
  const files = await walk(folder.path, 0, maxDepth, []);
  let added = 0;
  let updated = 0;
  let dirty = false;
  const seen = new Set();
  for (const f of files) {
    const id = md5(f.path.toLowerCase());
    seen.add(id);
    const old = store.library.videos[id];
    if (old && old.hidden && !reviveHidden) continue;   // 隐藏项：自动扫描不重新加回
    const { isNew, video } = store.upsertVideo({ ...f, id, folderId: folder.id });
    if (old && old.hidden && reviveHidden) {
      video.hidden = false;
      delete video.hiddenAt;
      video.isNew = true;
      added += 1;
      dirty = true;
    } else if (isNew) { added += 1; dirty = true; }
    else updated += 1;
  }
  let missing = 0;
  for (const v of Object.values(store.library.videos)) {
    if (v.folderId !== folder.id) continue;
    if (v.hidden && !reviveHidden) continue;
    if (!seen.has(v.id) && !v.missing) { v.missing = true; missing += 1; dirty = true; }
    if (seen.has(v.id) && v.missing) { v.missing = false; dirty = true; }
  }
  if (!quiet) folder.lastScanAt = Date.now();
  folder.videoCount = files.length;
  folder.exists = true;
  // 自动扫描没发现变化时不要反复重写 library.json
  if (dirty || !quiet) store.save('library');
  if (!quiet) store.save('config');
  return { added, updated, missing, total: files.length, folderId: folder.id };
}

async function scanAll(store, opts = {}) {
  const results = [];
  for (const folder of store.config.folders) {
    try {
      const st = await fsp.stat(folder.path).catch(() => null);
      if (!st || !st.isDirectory()) {
        folder.exists = false;
        results.push({ folderId: folder.id, error: '目录不可访问', total: 0, added: 0 });
        continue;
      }
      results.push(await scanFolder(store, folder, opts));
    } catch (e) {
      results.push({ folderId: folder.id, error: e.message, total: 0, added: 0 });
    }
  }
  if (!opts.quiet) store.save('config');
  return results;
}

/** 列出磁盘与子目录，供前端「浏览文件夹」使用 */
async function listDir(target) {
  const p = target && target.trim() ? path.resolve(target) : null;
  if (!p) {
    const drives = [];
    for (let c = 65; c <= 90; c += 1) {
      const drive = `${String.fromCharCode(c)}:\\`;
      try {
        await fsp.access(drive);
        drives.push({ name: drive, path: drive, isDir: true });
      } catch (_) {}
    }
    return { path: '', parent: null, dirs: drives };
  }
  const entries = await fsp.readdir(p, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory())
    .filter((e) => !SKIP_DIRS.has(e.name.toLowerCase()))
    .map((e) => ({ name: e.name, path: path.join(p, e.name), isDir: true }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const parent = path.dirname(p);
  return { path: p, parent: parent === p ? null : parent, dirs };
}

module.exports = { scanFolder, scanAll, listDir, walk };
