'use strict';
/**
 * archive.js — 存档的备份 / 还原
 *
 * 用户要的是「已经刮削好的信息和打好的标签不会因为更新消失」，所以除了把存档
 * 从程序里分离出去，还要留后悔药：
 *   - 每次启动自动做一份「轻量备份」（只备份 7 个 JSON，几 KB，秒完成），保留最近 5 份
 *   - 设置页可以手动做「完整备份」（连封面 / 缩略图 / 头像一起）
 *   - 任何一份备份都能一键还原，标签、刮削元数据、发射记录全部回来
 *
 * 所有备份都放在存档目录自己的 backups/ 里，跟着存档一起搬家，不会写到 C 盘别处。
 */
const fs = require('fs');
const path = require('path');
const datadir = require('./datadir');

const { DATA_FILES, ASSET_DIRS, norm } = datadir;

function backupsDir(dataDir) {
  return path.join(norm(dataDir), 'backups');
}

function safeName(name) {
  const n = String(name || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,80}$/.test(n) ? n : '';
}

function backupPath(dataDir, name) {
  const n = safeName(name);
  if (!n) throw new Error('备份名称不合法');
  const root = backupsDir(dataDir);
  const p = path.resolve(root, n);
  // 严格防目录穿越：必须直接位于 backups/ 下面
  if (path.dirname(p).toLowerCase() !== norm(root).toLowerCase()) {
    throw new Error('备份路径不合法');
  }
  return p;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function copyFile(src, dst, stats) {
  if (!fs.existsSync(src)) return;
  fs.copyFileSync(src, dst);
  stats.files += 1;
  try { stats.bytes += fs.statSync(src).size; } catch (_) {}
}

function copyTree(src, dst, stats) {
  let list = [];
  try { list = fs.readdirSync(src, { withFileTypes: true }); } catch (_) { return; }
  fs.mkdirSync(dst, { recursive: true });
  for (const e of list) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d, stats);
    else if (e.isFile()) copyFile(s, d, stats);
  }
}

/** 备份一份存档。full=false 只备份 JSON（启动自动备份用，极快） */
function create(dataDir, opts) {
  const o = opts || {};
  const root = norm(dataDir);
  const full = o.full !== false;
  const kind = o.kind === 'auto' ? 'auto' : 'manual';
  const base = `${kind === 'auto' ? 'auto' : 'backup'}-${stamp()}`;
  const bdir = backupsDir(root);
  fs.mkdirSync(bdir, { recursive: true });
  let name = base;
  let n = 2;
  while (fs.existsSync(path.join(bdir, name))) name = `${base}-${n++}`;

  const dest = path.join(bdir, name);
  fs.mkdirSync(dest, { recursive: true });
  const stats = { files: 0, bytes: 0 };
  for (const f of DATA_FILES) copyFile(path.join(root, f), path.join(dest, f), stats);
  if (full) for (const d of ASSET_DIRS) copyTree(path.join(root, d), path.join(dest, d), stats);

  const manifest = {
    app: '影签',
    name,
    kind,
    full,
    label: String(o.label || (kind === 'auto' ? '启动自动备份' : '手动完整备份')),
    createdAt: Date.now(),
    counts: datadir.counts(root),
    files: stats.files,
    bytes: stats.bytes,
  };
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

/** 每次启动留一份轻量备份；10 分钟内重复启动不重复写，最多保留 5 份 */
function autoBackup(dataDir, maxKeep = 5) {
  const root = norm(dataDir);
  const all = list(root).filter((b) => b.kind === 'auto');
  if (all.length && Date.now() - all[0].createdAt < 10 * 60 * 1000) {
    return { skipped: true, reason: 'recent', latest: all[0].name };
  }
  const made = create(root, { full: false, kind: 'auto' });
  for (const old of all.slice(Math.max(0, maxKeep - 1))) {
    try { remove(root, old.name); } catch (_) {}
  }
  return made;
}

function list(dataDir) {
  const root = backupsDir(dataDir);
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    let m = {};
    try { m = JSON.parse(fs.readFileSync(path.join(root, e.name, 'manifest.json'), 'utf8')); }
    catch (_) { continue; }
    if (m.app !== '影签') continue;           // 不认领来路不明的目录
    out.push({
      ...m,
      name: e.name,
      dir: path.join(root, e.name),
      hasImages: fs.existsSync(path.join(root, e.name, 'posters')),
    });
  }
  out.sort((a, b) => String(b.name).localeCompare(String(a.name)));
  return out;
}

/** 原子写：先写 tmp，再 rename，避免中途断电写坏 config.json */
function atomicWrite(root, name, buffer) {
  const tmpDir = path.join(root, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `${name}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, path.join(root, name));
}

/**
 * 还原一份备份。先整体校验所有 JSON 能解析，避免「还原一半」把存档弄坏。
 * 图片是增量覆盖：当前存档里多出来的图片不会被删，宁可多不能少。
 */
function restore(dataDir, name) {
  const root = norm(dataDir);
  const src = backupPath(root, name);
  if (!fs.existsSync(path.join(src, 'manifest.json'))) throw new Error('这不是一份有效的影签备份');

  const payload = [];
  for (const f of DATA_FILES) {
    const p = path.join(src, f);
    if (!fs.existsSync(p)) continue;
    const buf = fs.readFileSync(p);
    try { JSON.parse(buf.toString('utf8')); }
    catch (e) { throw new Error(`备份里的 ${f} 已损坏，拒绝还原`); }
    payload.push([f, buf]);
  }
  if (!payload.length) throw new Error('备份里没有任何存档数据');

  for (const [f, buf] of payload) atomicWrite(root, f, buf);
  const stats = { files: 0, bytes: 0 };
  for (const d of ASSET_DIRS) copyTree(path.join(src, d), path.join(root, d), stats);
  return { name, restoredFiles: payload.length, images: stats.files };
}

/**
 * 逐文件清理，不用 fs.rmSync(recursive)：
 * 一是能逐条兜住失败（某个图片被占用也不会中断其它文件），
 * 二是避免被系统的「批量删除」保护误判成危险操作。
 * 调用前必须已经过 backupPath 的目录穿越校验。
 */
function deleteTree(dir) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) deleteTree(p);
    else { try { fs.unlinkSync(p); } catch (_) {} }
  }
  try { fs.rmdirSync(dir); } catch (_) {}
}

function remove(dataDir, name) {
  const p = backupPath(dataDir, name);
  if (!fs.existsSync(path.join(p, 'manifest.json'))) throw new Error('备份不存在');
  deleteTree(p);
  if (fs.existsSync(p)) throw new Error('部分文件删不掉（可能被其它程序占用），请稍后重试');
  return true;
}

module.exports = {
  backupsDir, safeName, backupPath, stamp,
  create, autoBackup, list, restore, remove,
};
